import { parentPort, workerData } from 'node:worker_threads';
import type { ChatMessage } from '@agentopsdeck/shared';
import type { ServerConfig } from '../config.js';
import type { DeckStore } from '../projection/deck-store.js';
import { HubMemberRequestError, type AsyncHubMemberRequests } from '../hub/async-member-request.js';
import type { RemoteDeckReader } from './deck-reader.js';
import { memberHttp } from './member-http.js';
import type { NativeCreationRuntime, NativeFederationBridge, NativeRichCommandInput } from './native-bridge.js';
import { startFederation, type LocalPublication } from './runtime.js';

// Dedicated worker owning federation SQLite, mTLS publication server, peer clients,
// and authenticated member-http execution off the main event loop.
if (!parentPort) throw new Error('Federation owner requires a parent');
const port = parentPort;

export type DeckSessionsStateSnapshot = ReturnType<DeckStore['getSessionsState']>;
type DeckSessionEntry = NonNullable<ReturnType<DeckStore['getSession']>>;

export type FederationWorkerPublicationMeta = {
  nodeId: string;
  connectionId: string;
  standalone?: boolean;
  hasNativeBridge?: boolean;
  hasCreateSession?: boolean;
  availableRuntimes?: NativeCreationRuntime[];
  initialSessionsState: DeckSessionsStateSnapshot;
};

export type FederationWorkerInit = {
  options: NonNullable<ServerConfig['federation']>;
  hubId: string;
  withMemberHttp: boolean;
  relayOrigin?: string;
  publication?: FederationWorkerPublicationMeta;
};

type WorkerToMainRpcPayload =
  | { method: 'authCheck'; reqId: number }
  | { method: 'deckSnapshot'; key: string; knownRevision?: number }
  | { method: 'waitDeckChange'; afterRevision: number; timeoutMs: number }
  | { method: 'sendMessage'; sessionKey: string; input: { commandId: string; text: string } }
  | { method: 'sendRichCommand'; sessionKey: string; input: NativeRichCommandInput }
  | { method: 'fetchMedia'; sessionKey: string; messageId: string; resourceId: string }
  | { method: 'fetchToolDetail'; sessionKey: string; messageId: string }
  | { method: 'hubProxy'; input: { method: string; path: string; contentType?: string; ifNoneMatch?: string; historyDelta?: '1'; notebookFormat?: 'styled-markdown-v2'; body?: Uint8Array } }
  | { method: 'createSession'; input: { runtime: NativeCreationRuntime; title?: string; model?: string; commandId: string } };

type MainToWorkerMessage =
  | { kind: 'sessions'; sessionsState: DeckSessionsStateSnapshot }
  | {
      kind: 'http';
      reqId: number;
      method: string;
      path: string;
      headers: [string, string][];
      body?: Uint8Array;
      userId: string;
      admin: boolean;
      recoveryScope: string;
      sessionsState?: DeckSessionsStateSnapshot;
    }
  | {
      kind: 'peerHttp';
      reqId: number;
      method: string;
      path: string;
      headers: [string, string][];
      body?: Uint8Array;
    }
  | { kind: 'httpAbort'; reqId: number }
  | { kind: 'rpcResult'; id: number; ok: true; value: unknown }
  | { kind: 'rpcResult'; id: number; ok: false; errorStatus?: number; errorMessage?: string }
  | { kind: 'notebookUpdated'; targetKind: 'hub' | 'session'; targetId: string }
  | { kind: 'close' };

const init = workerData as FederationWorkerInit;

let latestSessionsState: DeckSessionsStateSnapshot = init.publication?.initialSessionsState ?? { groups: [], updatedAt: 0 } as unknown as DeckSessionsStateSnapshot;
const sessionMap = new Map<string, DeckSessionEntry>();
function replaceSessionsState(state: DeckSessionsStateSnapshot) {
  latestSessionsState = state;
  sessionMap.clear();
  for (const group of state.groups) {
    for (const s of group.sessions) {
      sessionMap.set(s.sessionKey, s as unknown as DeckSessionEntry);
    }
  }
}
if (init.publication?.initialSessionsState) {
  replaceSessionsState(init.publication.initialSessionsState);
}

let rpcSeq = 0;
let closing = false;
const pendingRpcs = new Map<number, { resolve(value: unknown): void; reject(err: Error): void }>();
const activeHttpAborts = new Map<number, AbortController>();

function callMain<T>(payload: WorkerToMainRpcPayload, signal?: AbortSignal): Promise<T> {
  if (closing) return Promise.reject(new Error('Federation owner closing'));
  if (signal?.aborted) return Promise.reject(signal.reason instanceof Error ? signal.reason : new Error('Aborted'));
  const id = ++rpcSeq;
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      if (pendingRpcs.delete(id)) {
        port.postMessage({ kind: 'rpcAbort', id });
        reject(signal?.reason instanceof Error ? signal.reason : new Error('Aborted'));
      }
    };
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
    pendingRpcs.set(id, {
      resolve(val) {
        signal?.removeEventListener('abort', onAbort);
        resolve(val as T);
      },
      reject(err) {
        signal?.removeEventListener('abort', onAbort);
        reject(err);
      },
    });
    const transfer: ArrayBuffer[] = [];
    if (payload.method === 'hubProxy' && payload.input.body instanceof Uint8Array && payload.input.body.byteLength > 0) {
      const tight = payload.input.body.byteOffset === 0
        && payload.input.body.byteLength === payload.input.body.buffer.byteLength
        && payload.input.body.buffer instanceof ArrayBuffer
        ? payload.input.body
        : new Uint8Array(payload.input.body);
      payload.input.body = tight;
      if (tight.buffer instanceof ArrayBuffer) transfer.push(tight.buffer);
    }
    port.postMessage({ kind: 'rpc', id, ...payload }, transfer);
  });
}

const VALID_MEMBER_STATUSES = new Set([400, 401, 403, 404, 409, 429, 499, 503]);

const metadataDeck = {
  getSession(key: string) {
    return sessionMap.get(key);
  },
  getSessionsState() {
    return latestSessionsState;
  },
  getMessages() {
    return [] as ChatMessage[];
  },
  changes: {
    get revision() { return 0; },
    get waiting() { return 0; },
    async wait() {},
  },
} as unknown as DeckStore;

let localPublication: LocalPublication | undefined;
if (init.publication) {
  const pubMeta = init.publication;
  const remoteDeck: RemoteDeckReader = {
    async snapshot(key, signal, knownRevision) {
      return callMain<{
        ready: boolean;
        unchangedRevision?: true;
        session: ReturnType<DeckStore['getSession']>;
        messages: ChatMessage[];
        revision: number;
      }>({ method: 'deckSnapshot', key, ...(knownRevision !== undefined ? { knownRevision } : {}) }, signal);
    },
    async waitChange(afterRevision, signal, timeoutMs) {
      await callMain<void>({ method: 'waitDeckChange', afterRevision, timeoutMs }, signal);
    },
  };
  let nativeBridge: NativeFederationBridge | undefined;
  if (pubMeta.hasNativeBridge) {
    nativeBridge = {
      availableRuntimes: () => [...(pubMeta.availableRuntimes ?? [])],
      sendMessage: (sessionKey, input) => callMain<string>({ method: 'sendMessage', sessionKey, input }),
      sendRichCommand: (sessionKey, input) => callMain<{ ok: true; commandId: string; status?: string }>({ method: 'sendRichCommand', sessionKey, input }),
      fetchMedia: (sessionKey, messageId, resourceId, signal) => callMain<{ contentType: string; bytes: Uint8Array } | undefined>({ method: 'fetchMedia', sessionKey, messageId, resourceId }, signal),
      fetchToolDetail: (sessionKey, messageId, signal) => callMain<{ message: unknown; updatedAt: number } | undefined>({ method: 'fetchToolDetail', sessionKey, messageId }, signal),
      ...(pubMeta.hasCreateSession
        ? {
            async createSession(input) {
              const res = await callMain<{
                created: { sessionKey: string };
                sessionsState?: DeckSessionsStateSnapshot;
              }>({
                method: 'createSession',
                input,
              });
              if (res.sessionsState) replaceSessionsState(res.sessionsState);
              return res.created;
            },
          }
        : {}),
    };
  }
  localPublication = {
    nodeId: pubMeta.nodeId,
    connectionId: pubMeta.connectionId,
    ...(pubMeta.standalone !== undefined ? { standalone: pubMeta.standalone } : {}),
    deck: metadataDeck,
    ready: (key: string) => sessionMap.has(key),
    remoteDeck,
    hubProxy: input => callMain<{ status: number; contentType: string; body: Uint8Array; headers?: Record<string, string> }>({
      method: 'hubProxy',
      input: {
        method: input.method,
        path: input.path,
        ...(input.contentType ? { contentType: input.contentType } : {}),
        ...(input.ifNoneMatch ? { ifNoneMatch: input.ifNoneMatch } : {}),
        ...(input.historyDelta === '1' ? { historyDelta: '1' as const } : {}),
        ...(input.notebookFormat ? { notebookFormat: input.notebookFormat } : {}),
        ...(input.body ? { body: input.body } : {}),
      },
    }, input.signal),
    ...(nativeBridge ? { nativeBridge } : {}),
  };
}

let service: Awaited<ReturnType<typeof startFederation>> | undefined;
let memberApp: ReturnType<typeof memberHttp> | undefined;
const pendingAuth = new WeakMap<Request, { reqId: number; userId: string; admin: boolean; recoveryScope: string }>();

async function shutdown() {
  if (closing) return;
  closing = true;
  for (const [, ac] of activeHttpAborts) ac.abort();
  activeHttpAborts.clear();
  for (const [, waiter] of pendingRpcs) waiter.reject(new Error('Federation owner closed'));
  pendingRpcs.clear();
  try {
    await service?.close();
  } finally {
    port.postMessage({ kind: 'closed' });
    port.close();
  }
}

port.on('message', (raw: MainToWorkerMessage) => {
  if (!raw || typeof raw !== 'object') return;
  if (raw.kind === 'sessions') {
    replaceSessionsState(raw.sessionsState);
    return;
  }
  if (raw.kind === 'rpcResult') {
    const waiter = pendingRpcs.get(raw.id);
    if (!waiter) return;
    pendingRpcs.delete(raw.id);
    if (raw.ok) {
      waiter.resolve(raw.value);
    } else if (raw.errorStatus !== undefined && VALID_MEMBER_STATUSES.has(raw.errorStatus)) {
      waiter.reject(new HubMemberRequestError(raw.errorStatus as 400 | 401 | 403 | 404 | 409 | 429 | 499 | 503));
    } else {
      waiter.reject(new Error(raw.errorMessage || 'Federation RPC failed'));
    }
    return;
  }
  if (raw.kind === 'httpAbort') {
    activeHttpAborts.get(raw.reqId)?.abort();
    activeHttpAborts.delete(raw.reqId);
    return;
  }
  if (raw.kind === 'notebookUpdated') {
    service?.notifyNotebookUpdated?.({ kind: raw.targetKind, targetId: raw.targetId });
    return;
  }
  if (raw.kind === 'close') {
    void shutdown();
    return;
  }
  if (raw.kind === 'peerHttp') {
    const handler = service?.handleSignedPeer;
    if (!handler || closing) {
      port.postMessage({
        kind: 'httpResult',
        reqId: raw.reqId,
        status: handler ? 503 : 404,
        headers: [['cache-control', 'private, no-store']],
        body: new Uint8Array(0),
      });
      return;
    }
    const ac = new AbortController();
    activeHttpAborts.set(raw.reqId, ac);
    void (async () => {
      try {
        const headers = new Headers(raw.headers);
        const hasBody = raw.body && raw.body.byteLength > 0 && raw.method !== 'GET' && raw.method !== 'HEAD';
        const req = new Request('https://peer.local' + raw.path, {
          method: raw.method,
          headers,
          signal: ac.signal,
          ...(hasBody ? { body: Buffer.from(raw.body!) } : {}),
        });
        const res = await handler(req);
        const resHeaders = [...res.headers.entries()];
        const ct = res.headers.get('content-type') ?? '';
        if (res.status === 200 && res.body && ct.toLowerCase().startsWith('text/event-stream')) {
          if (!closing) {
            port.postMessage({ kind: 'httpStreamStart', reqId: raw.reqId, status: res.status, headers: resHeaders });
          }
          const reader = res.body.getReader();
          const onAbort = () => { reader.cancel().catch(() => undefined); };
          ac.signal.addEventListener('abort', onAbort, { once: true });
          try {
            while (!closing && !ac.signal.aborted) {
              const { done, value } = await reader.read();
              if (done) break;
              if (value && value.byteLength > 0 && !closing) {
                const copy = value.slice();
                const transfer = copy.buffer instanceof ArrayBuffer ? [copy.buffer] : [];
                port.postMessage({ kind: 'httpStreamChunk', reqId: raw.reqId, chunk: copy }, transfer);
              }
            }
          } finally {
            ac.signal.removeEventListener('abort', onAbort);
            reader.cancel().catch(() => undefined);
            try { port.postMessage({ kind: 'httpStreamEnd', reqId: raw.reqId }); } catch { /* port already closed */ }
          }
          return;
        }
        const buf = new Uint8Array(await res.arrayBuffer());
        if (!closing) {
          const transfer = buf.byteLength > 0 && buf.buffer instanceof ArrayBuffer ? [buf.buffer] : [];
          port.postMessage(
            { kind: 'httpResult', reqId: raw.reqId, status: res.status, headers: resHeaders, body: buf },
            transfer,
          );
        }
      } catch {
        if (!closing) {
          port.postMessage({
            kind: 'httpResult',
            reqId: raw.reqId,
            status: 503,
            headers: [['cache-control', 'private, no-store']],
            body: new Uint8Array(0),
          });
        }
      } finally {
        activeHttpAborts.delete(raw.reqId);
      }
    })();
    return;
  }
  if (raw.kind === 'http') {
    if (raw.sessionsState) replaceSessionsState(raw.sessionsState);
    const app = memberApp;
    if (!app || closing) {
      port.postMessage({
        kind: 'httpResult',
        reqId: raw.reqId,
        status: 503,
        headers: [['cache-control', 'private, no-store']],
        body: new Uint8Array(0),
      });
      return;
    }
    const ac = new AbortController();
    activeHttpAborts.set(raw.reqId, ac);
    void (async () => {
      try {
        const headers = new Headers(raw.headers);
        const hasBody = raw.body && raw.body.byteLength > 0 && raw.method !== 'GET' && raw.method !== 'HEAD';
        const reqInit: RequestInit = {
          method: raw.method,
          headers,
          signal: ac.signal,
          ...(hasBody ? { body: Buffer.from(raw.body!) } : {}),
        };
        const req = new Request('http://federation.internal' + raw.path, reqInit);
        pendingAuth.set(req, {
          reqId: raw.reqId,
          userId: raw.userId,
          admin: raw.admin,
          recoveryScope: raw.recoveryScope,
        });
        const res = await app.fetch(req);
        const resHeaders = [...res.headers.entries()];
        const ct = res.headers.get('content-type') ?? '';
        if (res.status === 200 && res.body && ct.toLowerCase().startsWith('text/event-stream')) {
          if (!closing) {
            port.postMessage({ kind: 'httpStreamStart', reqId: raw.reqId, status: res.status, headers: resHeaders });
          }
          const reader = res.body.getReader();
          const onAbort = () => { reader.cancel().catch(() => undefined); };
          ac.signal.addEventListener('abort', onAbort, { once: true });
          try {
            while (!closing && !ac.signal.aborted) {
              const { done, value } = await reader.read();
              if (done) break;
              if (value && value.byteLength > 0 && !closing) {
                const copy = value.slice();
                const transfer = copy.buffer instanceof ArrayBuffer ? [copy.buffer] : [];
                port.postMessage({ kind: 'httpStreamChunk', reqId: raw.reqId, chunk: copy }, transfer);
              }
            }
          } finally {
            ac.signal.removeEventListener('abort', onAbort);
            reader.cancel().catch(() => undefined);
            try { port.postMessage({ kind: 'httpStreamEnd', reqId: raw.reqId }); } catch { /* port already closed */ }
          }
          return;
        }
        const buf = new Uint8Array(await res.arrayBuffer());
        if (!closing) {
          const transfer = buf.byteLength > 0 && buf.buffer instanceof ArrayBuffer ? [buf.buffer] : [];
          port.postMessage(
            { kind: 'httpResult', reqId: raw.reqId, status: res.status, headers: resHeaders, body: buf },
            transfer,
          );
        }
      } catch {
        if (!closing) {
          port.postMessage({
            kind: 'httpResult',
            reqId: raw.reqId,
            status: 503,
            headers: [['cache-control', 'private, no-store']],
            body: new Uint8Array(0),
          });
        }
      } finally {
        activeHttpAborts.delete(raw.reqId);
      }
    })();
  }
});

void (async () => {
  try {
    service = await startFederation(
      init.options,
      init.hubId,
      localPublication,
      init.relayOrigin ? { relayOrigin: init.relayOrigin } : undefined,
    );
    if (init.withMemberHttp) {
      const workerRequests: Pick<AsyncHubMemberRequests, 'begin'> = {
        async begin(req) {
          const auth = pendingAuth.get(req);
          if (!auth) throw new HubMemberRequestError(401);
          return {
            principal: { userId: auth.userId, admin: auth.admin },
            recoveryScope: auth.recoveryScope,
            check: async () => {
              await callMain<void>({ method: 'authCheck', reqId: auth.reqId });
              return undefined;
            },
          } as unknown as Awaited<ReturnType<AsyncHubMemberRequests['begin']>>;
        },
      };
      memberApp = memberHttp(
        init.hubId,
        workerRequests,
        service.mounts,
        service.dispatch,
        service.peers,
        service.management,
        init.publication?.nodeId,
        service.importManagement,
        { mounts: service.notebookMounts, management: service.notebookManagement },
      );
    }
    port.postMessage({ kind: 'ready' });
  } catch (err) {
    port.postMessage({ kind: 'startupError', message: err instanceof Error ? err.message : String(err) });
    port.close();
    process.exitCode = 1;
  }
})();
