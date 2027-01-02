import { Worker } from 'node:worker_threads';
import { Hono } from 'hono';
import type { ServerConfig } from '../config.js';
import { HubMemberRequestError, type AsyncHubMemberRequests } from '../hub/async-member-request.js';
import type {
  DeckSessionsStateSnapshot,
  FederationWorkerInit,
  FederationWorkerPublicationMeta,
} from './federation-owner-worker.js';
import type { NativeCreationRuntime, NativeRichCommandInput } from './native-bridge.js';
import { hasValidPeerSignatureEnvelope, PEER_RELAY_PREFIX, readBoundedPeerBody, validatePeerMethod } from './peer-transport.js';
import type { LocalPublication, HubProxyHandler } from './runtime.js';
import { createDefaultTrafficGuard, trafficGuardResponse, trafficGuardSubject } from '../auth/traffic-guard.js';

const MAX_FORWARDED_BODY_BYTES = 8 * 1024 * 1024;
const PENDING_HTTP_TIMEOUT_MS = 90_000;
const STREAM_BACKPRESS_DROP_THRESHOLD = -64;
const SKIP_FORWARD_HEADERS = new Set([
  'host',
  'connection',
  'content-length',
  'transfer-encoding',
  'cookie',
  'authorization',
  'x-agentopsdeck-key',
]);

type WorkerMessage =
  | { kind: 'ready' }
  | { kind: 'startupError'; message: string }
  | { kind: 'closed' }
  | { kind: 'httpResult'; reqId: number; status: number; headers: [string, string][]; body: Uint8Array }
  | { kind: 'httpStreamStart'; reqId: number; status: number; headers: [string, string][] }
  | { kind: 'httpStreamChunk'; reqId: number; chunk: Uint8Array }
  | { kind: 'httpStreamEnd'; reqId: number }
  | { kind: 'rpcAbort'; id: number }
  | { kind: 'rpc'; id: number; method: 'authCheck'; reqId: number }
  | { kind: 'rpc'; id: number; method: 'deckSnapshot'; key: string; knownRevision?: number }
  | { kind: 'rpc'; id: number; method: 'waitDeckChange'; afterRevision: number; timeoutMs: number }
  | { kind: 'rpc'; id: number; method: 'sendMessage'; sessionKey: string; input: { commandId: string; text: string } }
  | { kind: 'rpc'; id: number; method: 'sendRichCommand'; sessionKey: string; input: NativeRichCommandInput }
  | { kind: 'rpc'; id: number; method: 'fetchMedia'; sessionKey: string; messageId: string; resourceId: string }
  | { kind: 'rpc'; id: number; method: 'fetchToolDetail'; sessionKey: string; messageId: string }
  | { kind: 'rpc'; id: number; method: 'hubProxy'; input: { method: string; path: string; contentType?: string; ifNoneMatch?: string; historyDelta?: '1'; notebookFormat?: 'styled-markdown-v2'; body?: Uint8Array } }
  | { kind: 'rpc'; id: number; method: 'createSession'; input: { runtime: NativeCreationRuntime; title?: string; model?: string; commandId: string } };

export type AsyncFederationService = {
  createMemberRouter(requests: Pick<AsyncHubMemberRequests, 'begin'>): Hono;
  createPeerRouter(): Hono;
  notifyNotebookUpdated(target: { kind: 'hub' | 'session'; targetId: string }): void;
  close(): Promise<void>;
};

function snapshotSessionsState(source: LocalPublication): DeckSessionsStateSnapshot {
  return source.deck.getSessionsState();
}

/**
 * Starts the federation runtime in a dedicated Worker thread so all federation
 * SQLite operations stay off the main server event loop.
 */
export async function startAsyncFederation(
  options: NonNullable<ServerConfig['federation']>,
  hubId: string,
  source?: LocalPublication,
  runtimeOpts?: { withMemberHttp?: boolean; hubProxy?: HubProxyHandler; relayOrigin?: string },
): Promise<AsyncFederationService> {
  if (source?.isolatedExecution || source?.creationProfiles?.length) {
    throw new Error('In-process federation collaboration callbacks are not supported by the worker owner');
  }

  const publicationMeta: FederationWorkerPublicationMeta | undefined = source
    ? {
        nodeId: source.nodeId,
        connectionId: source.connectionId,
        ...(source.standalone !== undefined ? { standalone: source.standalone } : {}),
        hasNativeBridge: !!source.nativeBridge,
        hasCreateSession: !!source.nativeBridge?.createSession,
        availableRuntimes: source.nativeBridge?.availableRuntimes?.() ?? [],
        initialSessionsState: snapshotSessionsState(source),
      }
    : undefined;

  const init: FederationWorkerInit = {
    options: { ...options },
    hubId,
    withMemberHttp: runtimeOpts?.withMemberHttp ?? true,
    ...(runtimeOpts?.relayOrigin ? { relayOrigin: runtimeOpts.relayOrigin } : {}),
    ...(publicationMeta ? { publication: publicationMeta } : {}),
  };

  const isTsSource = new URL(import.meta.url).pathname.endsWith('.ts');
  const entry = new URL(isTsSource ? './federation-owner-worker.ts' : './federation-owner-worker.js', import.meta.url);
  const worker = new Worker(
    `(async () => {
      const { workerData } = require('node:worker_threads');
      if (workerData.loader) {
        const { tsImport } = await import(workerData.loader);
        await tsImport(workerData.entry, workerData.entry);
      } else {
        await import(workerData.entry);
      }
    })().catch((err) => { console.error(err); process.exit(1); });`,
    {
      eval: true,
      execArgv: [],
      workerData: {
        ...init,
        entry: entry.href,
        loader: isTsSource ? import.meta.resolve('tsx/esm/api') : undefined,
      },
    },
  );

  let closed = false;
  let closingPromise: Promise<void> | undefined;
  let reqSeq = 0;
  const stop = new AbortController();
  const pendingHttp = new Map<
    number,
    {
      resolve(res: { status: number; headers: [string, string][]; body?: Uint8Array; stream?: ReadableStream<Uint8Array> }): void;
      reject(err: Error): void;
      timer: ReturnType<typeof setTimeout>;
    }
  >();

  function trackPendingHttp(
    reqId: number,
    resolve: (res: { status: number; headers: [string, string][]; body?: Uint8Array; stream?: ReadableStream<Uint8Array> }) => void,
    reject: (err: Error) => void,
  ) {
    const timer = setTimeout(() => {
      const waiter = pendingHttp.get(reqId);
      if (!waiter) return;
      pendingHttp.delete(reqId);
      if (!closed) {
        try { worker.postMessage({ kind: 'httpAbort', reqId }); } catch { /* ignore */ }
      }
      waiter.reject(new Error('Federation request timed out'));
    }, PENDING_HTTP_TIMEOUT_MS);
    timer.unref?.();
    pendingHttp.set(reqId, { resolve, reject, timer });
  }

  function settlePendingHttp(reqId: number) {
    const waiter = pendingHttp.get(reqId);
    if (!waiter) return undefined;
    clearTimeout(waiter.timer);
    pendingHttp.delete(reqId);
    return waiter;
  }
  const activeStreams = new Map<
    number,
    {
      enqueue(chunk: Uint8Array): void;
      close(): void;
      error(err: Error): void;
    }
  >();
  const activeChecks = new Map<number, () => Promise<unknown>>();
  const activeRpcAborts = new Map<number, AbortController>();

  let resolveClosed!: () => void;
  const closedAck = new Promise<void>(resolve => { resolveClosed = resolve; });
  const exited = new Promise<void>(resolve => {
    worker.once('exit', () => {
      closed = true;
      resolveClosed();
      for (const [, waiter] of pendingHttp) {
        clearTimeout(waiter.timer);
        waiter.reject(new Error('Federation owner exited'));
      }
      pendingHttp.clear();
      for (const [, s] of activeStreams) s.close();
      activeStreams.clear();
      activeChecks.clear();
      for (const [, ac] of activeRpcAborts) ac.abort();
      activeRpcAborts.clear();
      resolve();
    });
  });

  async function handleWorkerRpc(msg: Extract<WorkerMessage, { kind: 'rpc' }>) {
    const ac = new AbortController();
    const combinedSignal = AbortSignal.any([ac.signal, stop.signal]);
    activeRpcAborts.set(msg.id, ac);
    try {
      let value: unknown;
      if (msg.method === 'authCheck') {
        const check = activeChecks.get(msg.reqId);
        if (!check) throw new HubMemberRequestError(401);
        await check();
        value = true;
      } else if (msg.method === 'deckSnapshot') {
        if (!source) throw new Error('Local Connector unavailable');
        if (!source.ready(msg.key) && source.hydrate) {
          try { await source.hydrate(msg.key, combinedSignal); }
          catch { /* Fall through to readiness check below. */ }
        }
        combinedSignal.throwIfAborted();
        const ready = source.ready(msg.key);
        const session = source.deck.getSession(msg.key);
        const revision = source.deck.changes.revision;
        // Skip structured-cloning the full conversation history across IPC when
        // the caller already holds the exact deck revision (e.g. idle SSE pings).
        if (ready && session && msg.knownRevision !== undefined && revision === msg.knownRevision) {
          value = { ready, unchangedRevision: true as const, session, messages: [], revision };
        } else {
          const messages = ready && session ? source.deck.getMessages(msg.key) : [];
          value = { ready, session, messages, revision };
        }
      } else if (msg.method === 'waitDeckChange') {
        if (!source) throw new Error('Local Connector unavailable');
        await source.deck.changes.wait(msg.afterRevision, combinedSignal, msg.timeoutMs);
        value = true;
      } else if (msg.method === 'sendMessage') {
        if (!source?.nativeBridge) throw new Error('Native bridge unavailable');
        value = await source.nativeBridge.sendMessage(msg.sessionKey, msg.input);
      } else if (msg.method === 'sendRichCommand') {
        if (!source?.nativeBridge?.sendRichCommand) throw new Error('Rich command bridge unavailable');
        value = await source.nativeBridge.sendRichCommand(msg.sessionKey, msg.input);
      } else if (msg.method === 'fetchMedia') {
        if (!source?.nativeBridge?.fetchMedia) value = undefined;
        else value = await source.nativeBridge.fetchMedia(msg.sessionKey, msg.messageId, msg.resourceId, combinedSignal);
      } else if (msg.method === 'fetchToolDetail') {
        if (!source?.nativeBridge?.fetchToolDetail) value = undefined;
        else value = await source.nativeBridge.fetchToolDetail(msg.sessionKey, msg.messageId, combinedSignal);
      } else if (msg.method === 'hubProxy') {
        const proxy = runtimeOpts?.hubProxy ?? source?.hubProxy;
        if (!proxy) value = { status: 404, contentType: 'application/json', body: new Uint8Array(0) };
        else value = await proxy({ ...msg.input, signal: combinedSignal });
      } else if (msg.method === 'createSession') {
        if (!source?.nativeBridge?.createSession) throw new Error('Native session creation unavailable');
        const created = await source.nativeBridge.createSession(msg.input);
        value = { created, sessionsState: snapshotSessionsState(source) };
      } else {
        throw new Error('Unknown federation RPC');
      }
      if (!closed) {
        const transfer: ArrayBuffer[] = [];
        if (value && typeof value === 'object') {
          const rec = value as { body?: unknown; bytes?: unknown };
          for (const field of ['body', 'bytes'] as const) {
            const view = rec[field];
            if (view instanceof Uint8Array && view.byteLength > 0) {
              const tight = view.byteOffset === 0 && view.byteLength === view.buffer.byteLength && view.buffer instanceof ArrayBuffer
                ? view
                : new Uint8Array(view);
              rec[field] = tight;
              if (tight.buffer instanceof ArrayBuffer) transfer.push(tight.buffer);
            }
          }
        }
        worker.postMessage({ kind: 'rpcResult', id: msg.id, ok: true, value }, transfer);
      }
    } catch (err) {
      if (!closed) {
        const errorStatus = err instanceof HubMemberRequestError ? err.status : undefined;
        worker.postMessage({
          kind: 'rpcResult',
          id: msg.id,
          ok: false,
          ...(errorStatus !== undefined ? { errorStatus } : {}),
          errorMessage: err instanceof Error ? err.message : String(err),
        });
      }
    } finally {
      activeRpcAborts.delete(msg.id);
    }
  }

  let readySettled = false;
  let resolveReady!: () => void;
  let rejectReady!: (err: Error) => void;
  const readyPromise = new Promise<void>((resolve, reject) => {
    resolveReady = resolve;
    rejectReady = reject;
  });

  worker.on('message', (msg: WorkerMessage) => {
    if (!msg || typeof msg !== 'object') return;
    if (msg.kind === 'ready') {
      if (!readySettled) {
        readySettled = true;
        resolveReady();
      }
      return;
    }
    if (msg.kind === 'startupError') {
      if (!readySettled) {
        readySettled = true;
        rejectReady(new Error(msg.message || 'Federation worker startup failed'));
      }
      return;
    }
    if (msg.kind === 'closed') {
      resolveClosed();
      return;
    }
    if (msg.kind === 'httpResult') {
      const waiter = settlePendingHttp(msg.reqId);
      if (waiter) {
        waiter.resolve({ status: msg.status, headers: msg.headers, body: msg.body });
      }
      return;
    }
    if (msg.kind === 'httpStreamStart') {
      const waiter = settlePendingHttp(msg.reqId);
      if (!waiter || stop.signal.aborted || closed) {
        if (waiter) {
          waiter.reject(new Error('Federation owner closing'));
        }
        if (!closed) try { worker.postMessage({ kind: 'httpAbort', reqId: msg.reqId }); } catch { /* ignore */ }
        return;
      }
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          let finished = false;
          const done = () => {
            if (finished) return;
            finished = true;
            activeStreams.delete(msg.reqId);
            activeChecks.delete(msg.reqId);
            try { controller.close(); } catch { /* already closed */ }
          };
          activeStreams.set(msg.reqId, {
            enqueue(chunk) {
              if (finished) return;
              // Abort severely backpressured SSE consumers so worker chunks cannot
              // accumulate unboundedly in main-thread memory.
              if (controller.desiredSize !== null && controller.desiredSize <= STREAM_BACKPRESS_DROP_THRESHOLD) {
                if (!closed) try { worker.postMessage({ kind: 'httpAbort', reqId: msg.reqId }); } catch { /* ignore */ }
                done();
                return;
              }
              try { controller.enqueue(chunk); } catch { done(); }
            },
            close: done,
            error(err) {
              if (finished) return;
              finished = true;
              activeStreams.delete(msg.reqId);
              activeChecks.delete(msg.reqId);
              try { controller.error(err); } catch { /* already errored */ }
            },
          });
        },
        cancel() {
          activeStreams.delete(msg.reqId);
          activeChecks.delete(msg.reqId);
          if (!closed) try { worker.postMessage({ kind: 'httpAbort', reqId: msg.reqId }); } catch { /* ignore */ }
        },
      });
      waiter.resolve({ status: msg.status, headers: msg.headers, stream });
      return;
    }
    if (msg.kind === 'httpStreamChunk') {
      activeStreams.get(msg.reqId)?.enqueue(msg.chunk);
      return;
    }
    if (msg.kind === 'httpStreamEnd') {
      activeStreams.get(msg.reqId)?.close();
      return;
    }
    if (msg.kind === 'rpcAbort') {
      activeRpcAborts.get(msg.id)?.abort();
      activeRpcAborts.delete(msg.id);
      return;
    }
    if (msg.kind === 'rpc') {
      void handleWorkerRpc(msg);
    }
  });

  worker.once('error', err => {
    if (!readySettled) {
      readySettled = true;
      rejectReady(err instanceof Error ? err : new Error(String(err)));
    }
  });
  worker.once('exit', code => {
    if (!readySettled) {
      readySettled = true;
      rejectReady(new Error(`Federation worker exited during startup (${code})`));
    }
  });

  async function close(): Promise<void> {
    if (closingPromise) return closingPromise;
    closingPromise = (async () => {
      if (closed) return;
      stop.abort();
      // Immediately end active SSE streams on the main thread so HTTP listeners drain without waiting for TimeoutStopSec.
      for (const [reqId, stream] of [...activeStreams.entries()]) {
        try { worker.postMessage({ kind: 'httpAbort', reqId }); } catch { /* worker already gone */ }
        stream.close();
      }
      try { worker.postMessage({ kind: 'close' }); } catch { /* worker already gone */ }
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        Promise.all([closedAck, exited]),
        new Promise<void>(resolve => {
          timer = setTimeout(() => {
            void worker.terminate().finally(resolve);
          }, 5000);
          timer.unref?.();
        }),
      ]);
      if (timer) clearTimeout(timer);
      closed = true;
    })();
    return closingPromise;
  }

  try {
    await readyPromise;
  } catch (err) {
    await close();
    throw err;
  }

  if (source) {
    void (async () => {
      let revision = source.deck.changes.revision;
      while (!stop.signal.aborted && !closed) {
        try {
          await source.deck.changes.wait(revision, stop.signal, 5000);
        } catch {
          break;
        }
        if (stop.signal.aborted || closed) break;
        const nextRev = source.deck.changes.revision;
        if (nextRev !== revision) {
          revision = nextRev;
          try {
            worker.postMessage({ kind: 'sessions', sessionsState: snapshotSessionsState(source) });
          } catch {
            break;
          }
        }
      }
    })();
  }

  function createMemberRouter(requests: Pick<AsyncHubMemberRequests, 'begin'>): Hono {
    const app = new Hono();
    app.all('*', async c => {
      const request = c.req.raw;
      c.header('Cache-Control', 'private, no-store');
      if (closed || stop.signal.aborted) return c.body(null, 503);
      try {
        const authority = await requests.begin(request);
        const hint = request.headers.get('x-agentopsdeck-recovery-scope');
        if (hint !== null && hint !== authority.recoveryScope) return c.body(null, 409);

        const url = new URL(c.req.url);
        const prefix = '/api/hub/v1/federation';
        const subPath = url.pathname.startsWith(prefix) ? (url.pathname.slice(prefix.length) || '/') : url.pathname;
        const forwardPath = subPath + url.search;

        const headers: [string, string][] = [];
        request.headers.forEach((value, key) => {
          if (!SKIP_FORWARD_HEADERS.has(key.toLowerCase())) headers.push([key, value]);
        });

        let body: Uint8Array | undefined;
        if (request.method !== 'GET' && request.method !== 'HEAD') {
          const read = await readBoundedPeerBody(request, MAX_FORWARDED_BODY_BYTES, 20_000);
          if (!read.ok) return c.body(null, read.status);
          body = new Uint8Array(read.body);
        }
        if (request.signal.aborted) {
          return new Response(null, { status: 499, headers: { 'cache-control': 'private, no-store' } });
        }

        const reqId = ++reqSeq;
        activeChecks.set(reqId, authority.check);
        const onAbort = () => {
          if (!closed) {
            try { worker.postMessage({ kind: 'httpAbort', reqId }); } catch { /* ignore */ }
          }
        };
        request.signal.addEventListener('abort', onAbort, { once: true });

        let result: { status: number; headers: [string, string][]; body?: Uint8Array; stream?: ReadableStream<Uint8Array> };
        try {
          result = await new Promise((resolve, reject) => {
            trackPendingHttp(reqId, resolve, reject);
            const payload = {
              kind: 'http' as const,
              reqId,
              method: request.method,
              path: forwardPath,
              headers,
              ...(body ? { body } : {}),
              userId: authority.principal.userId,
              admin: authority.principal.admin,
              recoveryScope: authority.recoveryScope,
              ...(source ? { sessionsState: snapshotSessionsState(source) } : {}),
            };
            const transfer = body && body.byteLength > 0 && body.buffer instanceof ArrayBuffer ? [body.buffer] : [];
            worker.postMessage(payload, transfer);
          });
        } finally {
          settlePendingHttp(reqId);
          if (!activeStreams.has(reqId)) {
            request.signal.removeEventListener('abort', onAbort);
            activeChecks.delete(reqId);
          }
        }

        if (result.stream) {
          const resHeaders = new Headers(result.headers);
          if (!resHeaders.has('cache-control')) resHeaders.set('cache-control', 'private, no-store, no-transform');
          return new Response(result.stream, { status: result.status, headers: resHeaders });
        }

        await authority.check();
        request.signal.removeEventListener('abort', onAbort);
        activeChecks.delete(reqId);
        const resHeaders = new Headers(result.headers);
        if (!resHeaders.has('cache-control')) resHeaders.set('cache-control', 'private, no-store');
        const outBody = result.body ?? new Uint8Array(0);
        return new Response(outBody.byteLength > 0 ? Buffer.from(outBody) : null, {
          status: result.status,
          headers: resHeaders,
        });
      } catch (error) {
        const status = error instanceof HubMemberRequestError ? error.status : 503;
        return new Response(null, { status, headers: { 'Cache-Control': 'private, no-store' } });
      }
    });
    return app;
  }

  const peerGuard = createDefaultTrafficGuard('federation-peer');

  function createPeerRouter(): Hono {
    const app = new Hono();
    app.all('*', async c => {
      const request = c.req.raw;
      if (closed || stop.signal.aborted) {
        return new Response(null, { status: 503, headers: { 'cache-control': 'private, no-store' } });
      }
      const subject = trafficGuardSubject(request);
      const gate = peerGuard.check(subject);
      if (!gate.allowed) return trafficGuardResponse(gate);
      try {
        const url = new URL(c.req.url);
        const forwardPath = url.pathname + url.search;
        if (!url.pathname.startsWith(PEER_RELAY_PREFIX + '/')) {
          return new Response(null, { status: 404, headers: { 'cache-control': 'private, no-store' } });
        }
        const peerPath = url.pathname.slice(PEER_RELAY_PREFIX.length) + url.search;
        let expectedMethod: 'GET' | 'POST';
        try {
          expectedMethod = validatePeerMethod(peerPath);
          if (expectedMethod !== request.method) throw new Error();
        } catch {
          return new Response(null, { status: 404, headers: { 'cache-control': 'private, no-store' } });
        }
        // Reject unsigned, malformed, or expired requests on the edge thread
        // before buffering any body bytes or allocating worker IPC transfers.
        if (!hasValidPeerSignatureEnvelope(request.headers)) {
          peerGuard.recordFailure(subject, 'invalid_envelope');
          return new Response(null, { status: 401, headers: { 'cache-control': 'private, no-store' } });
        }
        const headers: [string, string][] = [];
        request.headers.forEach((value, key) => {
          if (!SKIP_FORWARD_HEADERS.has(key.toLowerCase())) headers.push([key, value]);
        });
        let body: Uint8Array | undefined;
        if (expectedMethod !== 'GET') {
          const isCommand = peerPath.endsWith('/command') || peerPath.endsWith('/settings') || peerPath.endsWith('/resource-write') || peerPath === '/hub-proxy';
          const limit = isCommand ? MAX_FORWARDED_BODY_BYTES : 400_000;
          const timeoutMs = peerPath === '/hub-proxy' ? 20_000 : isCommand ? 15_000 : 5_000;
          const read = await readBoundedPeerBody(request, limit, timeoutMs);
          if (!read.ok) {
            return new Response(null, { status: read.status, headers: { 'cache-control': 'private, no-store' } });
          }
          // Copy into a standalone tight ArrayBuffer so worker transfer never
          // touches Node's shared Buffer slab pool.
          body = new Uint8Array(read.body);
        }
        if (request.signal.aborted) {
          return new Response(null, { status: 499, headers: { 'cache-control': 'private, no-store' } });
        }
        const reqId = ++reqSeq;
        const onAbort = () => {
          if (!closed) {
            try { worker.postMessage({ kind: 'httpAbort', reqId }); } catch { /* ignore */ }
          }
        };
        request.signal.addEventListener('abort', onAbort, { once: true });
        let result: { status: number; headers: [string, string][]; body?: Uint8Array; stream?: ReadableStream<Uint8Array> };
        try {
          result = await new Promise((resolve, reject) => {
            trackPendingHttp(reqId, resolve, reject);
            const payload = {
              kind: 'peerHttp' as const,
              reqId,
              method: request.method,
              path: forwardPath,
              headers,
              ...(body ? { body } : {}),
            };
            const transfer = body && body.byteLength > 0 && body.buffer instanceof ArrayBuffer ? [body.buffer] : [];
            worker.postMessage(payload, transfer);
          });
        } finally {
          settlePendingHttp(reqId);
          if (!activeStreams.has(reqId)) {
            request.signal.removeEventListener('abort', onAbort);
          }
        }
        if (result.status === 401 || result.status === 403) {
          peerGuard.recordFailure(subject, `peer_http_${result.status}`);
        } else if (result.status === 200 || result.status === 204 || result.status === 304) {
          peerGuard.recordSuccess(subject);
        }
        const resHeaders = new Headers(result.headers);
        if (!resHeaders.has('cache-control')) resHeaders.set('cache-control', 'private, no-store');
        if (result.stream) return new Response(result.stream, { status: result.status, headers: resHeaders });
        const outBody = result.body ?? new Uint8Array(0);
        return new Response(result.status === 304 || result.status === 204 || outBody.byteLength === 0 ? null : Buffer.from(outBody), {
          status: result.status,
          headers: resHeaders,
        });
      } catch {
        return new Response(null, { status: 503, headers: { 'cache-control': 'private, no-store' } });
      }
    });
    return app;
  }

  function notifyNotebookUpdated(target: { kind: 'hub' | 'session'; targetId: string }) {
    if (closed) return;
    try {
      worker.postMessage({ kind: 'notebookUpdated', targetKind: target.kind, targetId: target.targetId });
    } catch { /* ignore during shutdown */ }
  }

  return { createMemberRouter, createPeerRouter, notifyNotebookUpdated, close };
}
