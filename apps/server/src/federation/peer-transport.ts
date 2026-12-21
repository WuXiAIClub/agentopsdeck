import { X509Certificate } from 'node:crypto';
import { Agent, createServer, request } from 'node:https';
import { checkServerIdentity } from 'node:tls';
import type { TLSSocket } from 'node:tls';
import { brotliCompress, brotliDecompress, constants, gunzip, gzip } from 'node:zlib';
import { promisify } from 'node:util';
import { bindingKey, principalKey } from './foundation.js';
import type { Recipient } from './invitations.js';

const brotliCompressAsync = promisify(brotliCompress);
const brotliDecompressAsync = promisify(brotliDecompress);
const gzipAsync = promisify(gzip);
const gunzipAsync = promisify(gunzip);
const COMPRESS_MIN_BYTES = 1024;
const JSON_CONTENT_TYPE_RE = /^application\/json(?:;|$)/i;

function selectPeerEncoding(acceptEncoding: string | undefined): 'br' | 'gzip' | undefined {
  if (!acceptEncoding) return undefined;
  let brQ = 0;
  let gzipQ = 0;
  for (const part of acceptEncoding.split(',')) {
    const [rawName, ...params] = part.trim().toLowerCase().split(';');
    const name = rawName?.trim();
    if (name !== 'br' && name !== 'gzip') continue;
    let q = 1;
    for (const p of params) {
      const m = /^q\s*=\s*(\d(?:\.\d{0,3})?)$/.exec(p.trim());
      if (m) q = Number(m[1]);
    }
    if (name === 'br') brQ = Math.max(brQ, q);
    else gzipQ = Math.max(gzipQ, q);
  }
  if (brQ > 0 && brQ >= gzipQ) return 'br';
  if (gzipQ > 0) return 'gzip';
  return undefined;
}

async function compressPeerBody(body: Buffer, encoding: 'br' | 'gzip'): Promise<Buffer> {
  if (encoding === 'br') {
    return brotliCompressAsync(body, { params: { [constants.BROTLI_PARAM_QUALITY]: 4 } });
  }
  return gzipAsync(body, { level: 6 });
}

async function decompressPeerBody(body: Buffer, encoding: string | undefined, limit: number): Promise<Buffer> {
  const norm = encoding?.trim().toLowerCase();
  if (!norm || norm === 'identity') return body;
  if (norm === 'br') return brotliDecompressAsync(body, { maxOutputLength: limit });
  if (norm === 'gzip') return gunzipAsync(body, { maxOutputLength: limit });
  throw new Error('Unsupported peer content-encoding');
}

export type PeerIdentity = { cert: Buffer; key: Buffer; ca: Buffer };
export type PeerRoute = { recipient: Recipient; certificate: Buffer };
const maxBytes = 8 * 1024 * 1024;
function method(path: string) {
  if (path === '/invitations/pending') return 'GET';
  if (path === '/hub-proxy') return 'POST';
  if (/^\/sessions\/[a-f0-9-]{36}\/receipts\/[a-f0-9-]{36}$/.test(path)) return 'GET';
  if (/^\/creation\/[a-f0-9-]{36}\/[a-f0-9-]{36}$/.test(path)) return 'POST';
  if (/^\/sessions\/[a-f0-9-]{36}\/request-access$/.test(path)) return 'POST';
  if (/^\/sessions\/[a-f0-9-]{36}\/participation$/.test(path)) return 'GET';
  if (/^\/sessions\/[a-f0-9-]{36}\/submit$/.test(path)) return 'POST';
  if (/^\/sessions\/[a-f0-9-]{36}\/command$/.test(path)) return 'POST';
  if (/^\/sessions\/[a-f0-9-]{36}\/models$/.test(path)) return 'GET';
  if (/^\/sessions\/[a-f0-9-]{36}\/settings$/.test(path)) return 'POST';
  if (/^\/sessions\/[a-f0-9-]{36}\/resource\/(?:token-usage|files|skills|goal|guidance|interactions|automation)(?:\?[a-zA-Z0-9_=&.%-]{0,512})?$/.test(path)) return 'GET';
  if (/^\/sessions\/[a-f0-9-]{36}\/resource-write$/.test(path)) return 'POST';
  if (/^\/sessions\/[a-f0-9-]{36}\/snapshot(?:\?since=[a-f0-9]{16,64})?$/.test(path)) return 'GET';
  if (/^\/sessions\/[a-f0-9-]{36}\/stream(?:\?since=[a-f0-9]{16,64})?$/.test(path)) return 'GET';
  if (/^\/sessions\/[a-f0-9-]{36}\/detail\/[^/?#]{1,512}$/.test(path)) return 'GET';
  if (/^\/sessions\/[a-f0-9-]{36}\/media\/[^/?#]{1,512}\/[a-f0-9]{64}(?:\?etag=[a-f0-9]{16,64})?$/.test(path)) return 'GET';
  if (path === '/layouts') return 'GET';
  if (/^\/invitations\/[a-f0-9-]{36}\/accept$/.test(path)) return 'POST';
  if (/^\/sessions\/[a-f0-9-]{36}\/(access|meta|messages(?:\?after=\d{1,16}&checkpoint=[a-f0-9]{64}(?:&wait=1)?)?)$/.test(path)) return 'GET';
  throw new Error('Unsupported federation operation');
}

export type PeerRouteRegistry = {
  get(fingerprint: string): Recipient | undefined;
  add(route: PeerRoute): void;
  removeByBinding(bindingId: string): void;
  list(): Recipient[];
  certificates(): Buffer[];
  subscribe(listener: () => void): () => void;
};

export function createPeerRouteRegistry(initial: readonly PeerRoute[]): PeerRouteRegistry {
  const byFingerprint = new Map<string, { recipient: Recipient; certificate: Buffer }>();
  const listeners = new Set<() => void>();
  const notify = () => {
    for (const listener of listeners) {
      try { listener(); } catch { /* Listener errors never corrupt registry state. */ }
    }
  };
  const insert = (route: PeerRoute) => {
    const fingerprint = new X509Certificate(route.certificate).fingerprint256;
    const existing = byFingerprint.get(fingerprint)?.recipient;
    if (existing && (bindingKey(existing.binding) !== bindingKey(route.recipient.binding)
      || principalKey(existing.actor) !== principalKey(route.recipient.actor))) {
      throw new Error('Ambiguous peer identity');
    }
    byFingerprint.set(fingerprint, {
      recipient: structuredClone(route.recipient),
      certificate: Buffer.from(route.certificate),
    });
  };
  for (const route of initial) insert(route);
  return {
    get: fingerprint => byFingerprint.get(fingerprint)?.recipient,
    add(route: PeerRoute) {
      insert(route);
      notify();
    },
    removeByBinding(bindingId: string) {
      let changed = false;
      for (const [fp, entry] of byFingerprint) {
        if (entry.recipient.binding.bindingId === bindingId) {
          byFingerprint.delete(fp);
          changed = true;
        }
      }
      if (changed) notify();
    },
    list: () => [...byFingerprint.values()].map(entry => entry.recipient),
    certificates: () => [...byFingerprint.values()].map(entry => entry.certificate),
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
  };
}

// Dedicated listener: never forward browser cookies, incoming identity headers or request bodies.
export function peerServer(identity: PeerIdentity, routes: readonly PeerRoute[] | PeerRouteRegistry,
  handle: (recipient: Recipient, request: Request) => Promise<Response> | Response) {
  const registry = Array.isArray(routes) ? createPeerRouteRegistry(routes) : routes as PeerRouteRegistry;
  const trustedCas = () => [identity.ca, ...registry.certificates()];
  const server = createServer({ ...identity, ca: trustedCas(), requestCert: true, rejectUnauthorized: true, minVersion: 'TLSv1.2' },
    async (req, res) => {
      res.setHeader('Cache-Control', 'private, no-store');
      const socket = req.socket as TLSSocket;
      const peer = socket.authorized && registry.get(socket.getPeerCertificate().fingerprint256);
      if (!peer) { res.writeHead(403).end(); return; }
      const path = req.url ?? '';
      try {
        if (method(path) !== req.method) throw new Error();
      } catch { res.writeHead(404).end(); return; }
      try {
        let payload: string | undefined;
        const isCommand = path.endsWith('/command') || path.endsWith('/settings') || path.endsWith('/resource-write') || path === '/hub-proxy';
        const hasBody = path.endsWith('/submit') || isCommand;
        if (hasBody) {
          const limit = isCommand ? maxBytes : 400000;
          const chunks: Buffer[] = [];
          let size = 0;
          req.setTimeout(path === '/hub-proxy' ? 20000 : isCommand ? 15000 : 5000, () => req.destroy());
          for await (const chunk of req) {
            size += chunk.length;
            if (size > limit) { res.writeHead(413).end(); return; }
            chunks.push(chunk);
          }
          payload = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks));
        }
        const isStream = /^\/sessions\/[a-f0-9-]{36}\/stream(?:\?|$)/.test(path);
        const disconnected = new AbortController();
        res.once('close', () => disconnected.abort());
        const requestSignal = isStream
          ? disconnected.signal
          : AbortSignal.any([disconnected.signal, AbortSignal.timeout(path === '/hub-proxy' ? 20000 : isCommand ? 15000 : 5000)]);
        const response = await handle(structuredClone(peer), new Request('https://peer.invalid' + path,
          { method: req.method!, ...(payload !== undefined ? { body: payload } : {}), signal: requestSignal }));
        const contentType = response.headers.get('content-type') || 'application/json';
        if (isStream && response.status === 200 && contentType.toLowerCase().startsWith('text/event-stream') && response.body) {
          res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
          res.setHeader('Cache-Control', 'private, no-store, no-transform');
          res.setHeader('X-Accel-Buffering', 'no');
          res.setHeader('Connection', 'keep-alive');
          res.writeHead(200);
          res.flushHeaders();
          const reader = response.body.getReader();
          try {
            while (!disconnected.signal.aborted && !res.destroyed) {
              const { done, value } = await reader.read();
              if (done) break;
              if (value && value.byteLength > 0 && !res.destroyed) {
                const ok = res.write(value);
                if (!ok) {
                  await new Promise<void>(resolve => {
                    const doneWait = () => {
                      res.off('drain', doneWait);
                      res.off('close', doneWait);
                      resolve();
                    };
                    res.once('drain', doneWait);
                    res.once('close', doneWait);
                  });
                }
              }
            }
          } finally {
            reader.cancel().catch(() => undefined);
            if (!res.writableEnded && !res.destroyed) res.end();
          }
          return;
        }
        const rawBody = response.status === 304 ? Buffer.alloc(0) : Buffer.from(await response.arrayBuffer());
        if (rawBody.length > maxBytes) throw new Error();
        let outBody: Buffer = rawBody;
        const etag = response.headers.get('etag');
        if (etag) res.setHeader('ETag', etag);
        if (response.status === 304) {
          res.writeHead(304).end();
          return;
        }
        res.setHeader('Content-Type', contentType);
        if (req.method === 'GET' && response.status === 200 && JSON_CONTENT_TYPE_RE.test(contentType)) {
          res.setHeader('Vary', 'Accept-Encoding');
          if (rawBody.length >= COMPRESS_MIN_BYTES) {
            const accept = typeof req.headers['accept-encoding'] === 'string' ? req.headers['accept-encoding'] : undefined;
            const encoding = selectPeerEncoding(accept);
            if (encoding) {
              const compressed = await compressPeerBody(rawBody, encoding);
              if (compressed.length < rawBody.length) {
                outBody = compressed;
                res.setHeader('Content-Encoding', encoding);
              }
            }
          }
        }
        res.writeHead(response.status).end(outBody);
      } catch {
        if (!res.headersSent) res.writeHead(503).end();
        else if (!res.writableEnded && !res.destroyed) res.end();
      }
    });
  const unsubscribe = registry.subscribe(() => {
    server.setSecureContext({
      cert: identity.cert,
      key: identity.key,
      ca: trustedCas(),
      minVersion: 'TLSv1.2',
    });
  });
  server.once('close', unsubscribe);
  return server;
}

export function peerDispatch(origin: string, identity: PeerIdentity, route: PeerRoute) {
  const endpoint = new URL(origin);
  if (endpoint.protocol !== 'https:' || endpoint.origin !== origin) throw new Error('Expected HTTPS origin');
  const pin = new X509Certificate(route.certificate).fingerprint256;
  const binding = bindingKey(route.recipient.binding), actor = principalKey(route.recipient.actor);
  const trustedCas = [identity.ca, Buffer.from(route.certificate)];
  const agent = new Agent({
    ...identity,
    ca: trustedCas,
    keepAlive: true,
    keepAliveMsecs: 30_000,
    maxSockets: 16,
    maxFreeSockets: 4,
    rejectUnauthorized: true,
    checkServerIdentity: (host, cert) => checkServerIdentity(host, cert)
      ?? (cert.fingerprint256 === pin ? undefined : new Error('Wrong peer certificate')),
  });
  return async (target: Recipient, path: string, signal: AbortSignal,
    submission?: Record<string, unknown>) => {
    if (bindingKey(target.binding) !== binding || principalKey(target.actor) !== actor)
      throw new Error('Wrong peer scope');
    const verb = method(path);
    const isStream = /^\/sessions\/[a-f0-9-]{36}\/stream(?:\?|$)/.test(path);
    const isMedia = path.includes('/media/');
    const expectsBody = path.endsWith('/submit') || path.endsWith('/command') || path.endsWith('/settings') || path.endsWith('/resource-write') || path === '/hub-proxy';
    if (expectsBody !== !!submission) throw new Error('Invalid peer payload');
    const timeoutMs = path === '/hub-proxy' ? 20000
      : (path.endsWith('/command') || path.endsWith('/settings') || path.endsWith('/resource-write')) ? 15000
      : path.includes('/snapshot') ? 12000
      : 8000;
    const reqHeaders: Record<string, string> = {};
    if (isStream) {
      reqHeaders.accept = 'text/event-stream';
    } else if (verb === 'GET' && !isMedia) {
      reqHeaders['accept-encoding'] = 'br, gzip';
    }
    const sendOnce = (allowReuse: boolean): Promise<Response> => new Promise<Response>((resolve, reject) => {
      let responded = false;
      const req = request(endpoint, {
        ...identity,
        ca: trustedCas,
        path,
        method: verb,
        headers: reqHeaders,
        agent: (!isStream && allowReuse) ? agent : false,
        rejectUnauthorized: true,
        signal: isStream ? signal : AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]),
        checkServerIdentity: (host, cert) => checkServerIdentity(host, cert)
          ?? (cert.fingerprint256 === pin ? undefined : new Error('Wrong peer certificate')),
      }, incoming => {
        responded = true;
        const status = incoming.statusCode ?? 502;
        if (status >= 300 && status < 400 && status !== 304) {
          incoming.destroy();
          return reject(new Error('Unexpected redirect'));
        }
        const contentType = incoming.headers['content-type'];
        const responseEtag = typeof incoming.headers.etag === 'string' && incoming.headers.etag ? incoming.headers.etag : undefined;
        if (status === 304) {
          incoming.resume();
          const headers = responseEtag ? { etag: responseEtag } : undefined;
          resolve(new Response(null, { status: 304, ...(headers ? { headers } : {}) }));
          return;
        }
        if (isStream && status === 200 && typeof contentType === 'string' && contentType.toLowerCase().startsWith('text/event-stream')) {
          const stream = new ReadableStream<Uint8Array>({
            start(controller) {
              let closed = false;
              const finish = () => {
                if (!closed) {
                  closed = true;
                  try { controller.close(); } catch { /* already closed */ }
                }
              };
              incoming.on('data', (chunk: Buffer) => {
                if (closed) return;
                try { controller.enqueue(new Uint8Array(chunk)); } catch { closed = true; incoming.destroy(); req.destroy(); }
              });
              incoming.once('end', finish);
              incoming.once('close', finish);
              incoming.once('error', err => {
                if (!closed) {
                  closed = true;
                  try { controller.error(err); } catch { /* already errored */ }
                }
              });
            },
            cancel() {
              incoming.destroy();
              req.destroy();
            },
          });
          resolve(new Response(stream, { status: 200, headers: { 'content-type': contentType } }));
          return;
        }
        const contentEncoding = typeof incoming.headers['content-encoding'] === 'string' ? incoming.headers['content-encoding'] : undefined;
        const chunks: Buffer[] = [];
        let size = 0;
        incoming.on('error', reject);
        incoming.on('data', (chunk: Buffer) => {
          size += chunk.length;
          if (size > maxBytes) incoming.destroy(new Error('Peer response too large'));
          else chunks.push(chunk);
        });
        incoming.on('end', () => {
          void (async () => {
            try {
              const raw = status === 204 ? Buffer.alloc(0) : Buffer.concat(chunks);
              const decoded = status === 204 ? raw : await decompressPeerBody(raw, contentEncoding, maxBytes);
              const headers: Record<string, string> = {};
              if (typeof contentType === 'string' && contentType) headers['content-type'] = contentType;
              if (responseEtag) headers.etag = responseEtag;
              resolve(new Response(status === 204 ? null : new Uint8Array(decoded), { status, ...(Object.keys(headers).length ? { headers } : {}) }));
            } catch (err) {
              reject(err);
            }
          })();
        });
      });
      req.on('error', err => {
        if (!responded && !isStream && allowReuse && req.reusedSocket && verb === 'GET' && !signal.aborted) {
          sendOnce(false).then(resolve, reject);
          return;
        }
        reject(err);
      });
      req.end(submission ? JSON.stringify(submission) : undefined);
    });
    return sendOnce(true);
  };
}
