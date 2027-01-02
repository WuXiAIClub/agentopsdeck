import { X509Certificate, createHash, createPrivateKey, randomBytes, sign as cryptoSign, timingSafeEqual, verify as cryptoVerify, type KeyObject } from 'node:crypto';
import { Agent, createServer, request } from 'node:https';
import { checkServerIdentity } from 'node:tls';
import type { TLSSocket } from 'node:tls';
import { brotliCompress, brotliDecompress, constants, gunzip, gzip } from 'node:zlib';
import { promisify } from 'node:util';
import { bindingKey, principalKey } from './foundation.js';
import type { Recipient } from './invitations.js';

export const PEER_RELAY_PREFIX = '/api/federation/peer/v1';

export function isFederatedPeerRequest(req: Request): boolean {
  try {
    return new URL(req.url).pathname.startsWith(PEER_RELAY_PREFIX + '/');
  } catch {
    return false;
  }
}

function normalizeFpHex(value: string): string | undefined {
  const hex = value.replaceAll(':', '').trim().toUpperCase();
  return /^[0-9A-F]{64}$/.test(hex) ? hex : undefined;
}

function formatFpColon(hex: string): string {
  return hex.match(/.{2}/g)!.join(':').toUpperCase();
}

function canonicalPeerString(methodName: string, pathAndQuery: string, ts: string, nonce: string, bodyHashHex: string): Buffer {
  return Buffer.from(`AOD-FED-V1\n${methodName.toUpperCase()}\n${pathAndQuery}\n${ts}\n${nonce}\n${bodyHashHex.toLowerCase()}`, 'utf8');
}

const PEER_SIG_MAX_SKEW_MS = 120_000;
const PEER_NONCE_RE = /^[a-f0-9]{16,64}$/;
const PEER_TS_RE = /^\d{10,16}$/;
const PEER_HASH_RE = /^[a-f0-9]{64}$/;
const PEER_SUBMIT_MAX_BYTES = 400_000;
const PEER_SSE_IDLE_TIMEOUT_MS = 45_000;

export function hasValidPeerSignatureEnvelope(headers: Headers, now = Date.now(), maxSkewMs = PEER_SIG_MAX_SKEW_MS): boolean {
  if (headers.get('x-aod-fed-version') !== '1') return false;
  const fpHex = normalizeFpHex(headers.get('x-aod-fed-fp') ?? '');
  const tsRaw = headers.get('x-aod-fed-ts') ?? '';
  const nonce = (headers.get('x-aod-fed-nonce') ?? '').toLowerCase();
  const claimedHash = (headers.get('x-aod-fed-body-sha256') ?? '').toLowerCase();
  const sigRaw = headers.get('x-aod-fed-sig') ?? '';
  if (!fpHex || !PEER_TS_RE.test(tsRaw) || !PEER_NONCE_RE.test(nonce) || !PEER_HASH_RE.test(claimedHash) || !sigRaw || sigRaw.length > 1024) {
    return false;
  }
  const ts = Number(tsRaw);
  return Number.isSafeInteger(ts) && Math.abs(now - ts) <= maxSkewMs;
}

export async function readBoundedPeerBody(
  req: Request,
  limit: number,
  timeoutMs: number,
): Promise<{ ok: true; body: Buffer } | { ok: false; status: 400 | 408 | 413 }> {
  const rawLen = req.headers.get('content-length');
  if (rawLen !== null) {
    const parsedLen = Number(rawLen);
    if (!Number.isFinite(parsedLen) || parsedLen < 0) return { ok: false, status: 400 };
    if (parsedLen > limit) return { ok: false, status: 413 };
  }
  if (!req.body) return { ok: true, body: Buffer.alloc(0) };
  const reader = req.body.getReader();
  const chunks: Buffer[] = [];
  let total = 0;
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    reader.cancel().catch(() => undefined);
  }, timeoutMs);
  timer.unref?.();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value && value.byteLength > 0) {
        total += value.byteLength;
        if (total > limit) {
          reader.cancel().catch(() => undefined);
          return { ok: false, status: 413 };
        }
        chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
      }
    }
    return { ok: true, body: total === 0 ? Buffer.alloc(0) : Buffer.concat(chunks, total) };
  } catch {
    return { ok: false, status: timedOut ? 408 : 400 };
  } finally {
    clearTimeout(timer);
    reader.releaseLock();
  }
}

type PreparedPeerSigner = { fpHex: string; key: KeyObject; algo: 'sha256' | null };

function preparePeerSigner(identity: Pick<PeerIdentity, 'cert' | 'key'>): PreparedPeerSigner {
  const fpHex = normalizeFpHex(new X509Certificate(identity.cert).fingerprint256)!;
  const key = createPrivateKey(identity.key);
  const algo = key.asymmetricKeyType === 'ed25519' || key.asymmetricKeyType === 'ed448' ? null : 'sha256';
  return { fpHex, key, algo };
}

function signPreparedPeerRequest(
  signer: PreparedPeerSigner,
  methodName: string,
  pathAndQuery: string,
  body: Buffer,
  now = Date.now(),
): Record<string, string> {
  const ts = String(now);
  const nonce = randomBytes(16).toString('hex');
  const bodyHash = createHash('sha256').update(body).digest('hex');
  const sig = cryptoSign(signer.algo, canonicalPeerString(methodName, pathAndQuery, ts, nonce, bodyHash), signer.key).toString('base64url');
  return {
    'x-aod-fed-version': '1',
    'x-aod-fed-fp': signer.fpHex,
    'x-aod-fed-ts': ts,
    'x-aod-fed-nonce': nonce,
    'x-aod-fed-body-sha256': bodyHash,
    'x-aod-fed-sig': sig,
  };
}

export function signPeerRequest(
  identity: Pick<PeerIdentity, 'cert' | 'key'>,
  methodName: string,
  pathAndQuery: string,
  body: Buffer,
  now = Date.now(),
): Record<string, string> {
  return signPreparedPeerRequest(preparePeerSigner(identity), methodName, pathAndQuery, body, now);
}

export type PeerSignatureVerifyResult =
  | { ok: true; recipient: Recipient }
  | { ok: false; status: 400 | 401 | 403 | 429 };

export type PeerSignatureVerifier = ((input: {
  method: string;
  path: string;
  headers: Headers;
  body: Buffer;
}) => PeerSignatureVerifyResult) & {
  precheck(headers: Headers): { ok: true } | { ok: false; status: 401 | 403 };
};

export function createPeerSignatureVerifier(
  registry: PeerRouteRegistry,
  options: { maxSkewMs?: number; now?: () => number; maxNonces?: number; maxNoncesPerPeer?: number } = {},
): PeerSignatureVerifier {
  const maxSkewMs = options.maxSkewMs ?? PEER_SIG_MAX_SKEW_MS;
  const maxNonces = options.maxNonces ?? 50_000;
  const maxNoncesPerPeer = options.maxNoncesPerPeer ?? 5_000;
  const nowFn = options.now ?? Date.now;
  // Partition replay state per peer fingerprint so one noisy peer cannot evict
  // another peer's unexpired nonces.
  const seenByPeer = new Map<string, Map<string, number>>();
  let totalNonces = 0;

  const prunePeer = (fp: string, bucket: Map<string, number>, now: number) => {
    for (const [k, exp] of bucket) {
      if (exp <= now) {
        bucket.delete(k);
        totalNonces = Math.max(0, totalNonces - 1);
      }
    }
    if (bucket.size === 0) seenByPeer.delete(fp);
  };

  const pruneAll = (now: number) => {
    for (const [fp, bucket] of seenByPeer) {
      prunePeer(fp, bucket, now);
    }
  };

  const precheck = (headers: Headers): { ok: true } | { ok: false; status: 401 | 403 } => {
    if (!hasValidPeerSignatureEnvelope(headers, nowFn(), maxSkewMs)) return { ok: false, status: 401 };
    const fpHex = normalizeFpHex(headers.get('x-aod-fed-fp') ?? '')!;
    const colonFp = formatFpColon(fpHex);
    if (!registry.get(colonFp) || !registry.certificate(colonFp)) return { ok: false, status: 403 };
    return { ok: true };
  };

  const verify = (input: {
    method: string;
    path: string;
    headers: Headers;
    body: Buffer;
  }): PeerSignatureVerifyResult => {
    if (!hasValidPeerSignatureEnvelope(input.headers, nowFn(), maxSkewMs)) return { ok: false, status: 401 };
    const fpHex = normalizeFpHex(input.headers.get('x-aod-fed-fp') ?? '')!;
    const tsRaw = input.headers.get('x-aod-fed-ts') ?? '';
    const nonce = (input.headers.get('x-aod-fed-nonce') ?? '').toLowerCase();
    const claimedHash = (input.headers.get('x-aod-fed-body-sha256') ?? '').toLowerCase();
    const sigRaw = input.headers.get('x-aod-fed-sig') ?? '';
    const now = nowFn();
    const colonFp = formatFpColon(fpHex);
    const peer = registry.get(colonFp);
    const cert = registry.certificate(colonFp);
    if (!peer || !cert) return { ok: false, status: 403 };
    const actualHash = createHash('sha256').update(input.body).digest('hex');
    const aBuf = Buffer.from(actualHash, 'hex');
    const bBuf = Buffer.from(claimedHash, 'hex');
    if (aBuf.length !== bBuf.length || !timingSafeEqual(aBuf, bBuf)) return { ok: false, status: 401 };
    let verified = false;
    try {
      const pubKey = registry.publicKey?.(colonFp) ?? new X509Certificate(cert).publicKey;
      const algo = pubKey.asymmetricKeyType === 'ed25519' || pubKey.asymmetricKeyType === 'ed448' ? null : 'sha256';
      const sigBuf = Buffer.from(sigRaw, 'base64url');
      verified = cryptoVerify(algo, canonicalPeerString(input.method, input.path, tsRaw, nonce, actualHash), pubKey, sigBuf);
    } catch {
      verified = false;
    }
    if (!verified) return { ok: false, status: 403 };
    let bucket = seenByPeer.get(colonFp);
    if (bucket) {
      prunePeer(colonFp, bucket, now);
      if (bucket.has(nonce)) return { ok: false, status: 401 };
    }
    if (totalNonces >= maxNonces) pruneAll(now);
    bucket = seenByPeer.get(colonFp);
    if ((bucket?.size ?? 0) >= maxNoncesPerPeer || totalNonces >= maxNonces) {
      // Fail closed with 429 rather than evicting unexpired replay nonces.
      return { ok: false, status: 429 };
    }
    if (!bucket) {
      bucket = new Map();
      seenByPeer.set(colonFp, bucket);
    }
    const ts = Number(tsRaw);
    bucket.set(nonce, Math.max(ts, now) + maxSkewMs + 30_000);
    totalNonces++;
    return { ok: true, recipient: structuredClone(peer) };
  };

  return Object.assign(verify, { precheck });
}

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
const maxProxyResponseBytes = 64 * 1024 * 1024;
const PROXY_PASSTHROUGH_HEADERS = [
  'content-disposition',
  'x-agentopsdeck-history-meta',
  'x-agentopsdeck-history-delta',
  'x-agentopsdeck-artifact-approval',
  'x-agentopsdeck-source-approval',
  'x-agentopsdeck-source-error',
] as const;
const proxyHeaderMaxLen = (name: string) => name === 'x-agentopsdeck-history-meta' ? 4096 : 1024;
const readHeaderString = (value: string | string[] | null | undefined) =>
  typeof value === 'string' && value.length > 0 ? value : undefined;
function method(path: string) {
  if (path === '/invitations/pending') return 'GET';
  if (path === '/notebook-invitations/pending') return 'GET';
  if (/^\/notebook-invitations\/[a-f0-9-]{36}\/accept$/.test(path)) return 'POST';
  if (/^\/notebooks\/[a-f0-9-]{36}\/(meta|archive|search)(?:\?[a-zA-Z0-9_=&.%-]{0,512})?$/.test(path)) return 'GET';
  if (/^\/notebooks\/[a-f0-9-]{36}\/(snapshot|stream)(?:\?since=[a-f0-9]{16,64})?$/.test(path)) return 'GET';
  if (/^\/notebooks\/[a-f0-9-]{36}\/(save|save-archive|move)$/.test(path)) return 'POST';
  if (path === '/hub-proxy') return 'POST';
  if (/^\/sessions\/[a-f0-9-]{36}\/receipts\/[a-f0-9-]{36}$/.test(path)) return 'GET';
  if (path === '/creation/capabilities') return 'GET';
  if (path === '/creation/direct') return 'POST';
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

export function validatePeerMethod(path: string): 'GET' | 'POST' {
  return method(path);
}

export type PeerRouteRegistry = {
  get(fingerprint: string): Recipient | undefined;
  certificate(fingerprint: string): Buffer | undefined;
  publicKey?(fingerprint: string): KeyObject | undefined;
  add(route: PeerRoute): void;
  removeByBinding(bindingId: string): void;
  list(): Recipient[];
  certificates(): Buffer[];
  subscribe(listener: () => void): () => void;
};

export function createPeerRouteRegistry(initial: readonly PeerRoute[]): PeerRouteRegistry {
  const byFingerprint = new Map<string, { recipient: Recipient; certificate: Buffer; publicKey: KeyObject }>();
  const listeners = new Set<() => void>();
  const notify = () => {
    for (const listener of listeners) {
      try { listener(); } catch { /* Listener errors never corrupt registry state. */ }
    }
  };
  const insert = (route: PeerRoute) => {
    const parsed = new X509Certificate(route.certificate);
    const fingerprint = parsed.fingerprint256;
    const existing = byFingerprint.get(fingerprint)?.recipient;
    if (existing && (bindingKey(existing.binding) !== bindingKey(route.recipient.binding)
      || principalKey(existing.actor) !== principalKey(route.recipient.actor))) {
      throw new Error('Ambiguous peer identity');
    }
    byFingerprint.set(fingerprint, {
      recipient: structuredClone(route.recipient),
      certificate: Buffer.from(route.certificate),
      publicKey: parsed.publicKey,
    });
  };
  for (const route of initial) insert(route);
  return {
    get: fingerprint => byFingerprint.get(fingerprint)?.recipient,
    certificate: fingerprint => byFingerprint.get(fingerprint)?.certificate,
    publicKey: fingerprint => byFingerprint.get(fingerprint)?.publicKey,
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
          req.setTimeout(0);
          payload = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks));
        }
        const isStream = /^\/(?:sessions|notebooks)\/[a-f0-9-]{36}\/stream(?:\?|$)/.test(path);
        const disconnected = new AbortController();
        res.once('close', () => disconnected.abort());
        const requestSignal = isStream
          ? disconnected.signal
          : AbortSignal.any([disconnected.signal, AbortSignal.timeout(path === '/hub-proxy' ? 60000 : isCommand ? 15000 : 5000)]);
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
        const responseLimit = path === '/hub-proxy' ? maxProxyResponseBytes : maxBytes;
        if (rawBody.length > responseLimit) throw new Error();
        let outBody: Buffer = rawBody;
        const etag = response.headers.get('etag');
        if (etag) res.setHeader('ETag', etag);
        if (path === '/hub-proxy') {
          for (const name of PROXY_PASSTHROUGH_HEADERS) {
            const val = response.headers.get(name);
            if (val && val.length <= proxyHeaderMaxLen(name) && !/[\r\n\0]/.test(val)) res.setHeader(name, val);
          }
        }
        if (response.status === 304) {
          res.writeHead(304).end();
          return;
        }
        res.setHeader('Content-Type', contentType);
        let compressedUsed = false;
        const compressible = (req.method === 'GET' || path === '/hub-proxy')
          && response.status === 200
          && JSON_CONTENT_TYPE_RE.test(contentType);
        if (compressible) {
          res.setHeader('Vary', 'Accept-Encoding');
          if (rawBody.length >= COMPRESS_MIN_BYTES) {
            const accept = typeof req.headers['accept-encoding'] === 'string' ? req.headers['accept-encoding'] : undefined;
            const encoding = selectPeerEncoding(accept);
            if (encoding) {
              const compressed = await compressPeerBody(rawBody, encoding);
              if (compressed.length < rawBody.length) {
                outBody = compressed;
                compressedUsed = true;
                res.setHeader('Content-Encoding', encoding);
              }
            }
          }
        }
        if (path === '/hub-proxy' && !compressedUsed) {
          const upstreamLen = response.headers.get('content-length');
          if (upstreamLen && /^\d+$/.test(upstreamLen) && (outBody.length === 0 || Number(upstreamLen) === outBody.length)) {
            res.setHeader('content-length', upstreamLen);
          }
        }
        res.writeHead(response.status).end(outBody);
      } catch {
        if (!res.headersSent) res.writeHead(503).end();
        else if (!res.writableEnded && !res.destroyed) res.end();
      }
    });
  server.keepAliveTimeout = 65_000;
  server.headersTimeout = 70_000;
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

export async function handleSignedPeerHttp(
  req: Request,
  verify: PeerSignatureVerifier,
  handle: (recipient: Recipient, request: Request) => Promise<Response> | Response,
): Promise<Response> {
  const url = new URL(req.url);
  if (!url.pathname.startsWith(PEER_RELAY_PREFIX + '/')) {
    return new Response(null, { status: 404, headers: { 'cache-control': 'private, no-store' } });
  }
  const path = url.pathname.slice(PEER_RELAY_PREFIX.length) + url.search;
  let verb: 'GET' | 'POST';
  try {
    verb = method(path);
    if (verb !== req.method) throw new Error();
  } catch {
    return new Response(null, { status: 404, headers: { 'cache-control': 'private, no-store' } });
  }
  // Reject unsigned, expired, or unknown-peer requests before reading any body bytes.
  const pre = verify.precheck(req.headers);
  if (!pre.ok) {
    return new Response(null, { status: pre.status, headers: { 'cache-control': 'private, no-store' } });
  }
  const isCommand = path.endsWith('/command') || path.endsWith('/settings') || path.endsWith('/resource-write') || path === '/hub-proxy';
  const hasBody = path.endsWith('/submit') || isCommand;
  const isStream = /^\/(?:sessions|notebooks)\/[a-f0-9-]{36}\/stream(?:\?|$)/.test(path);
  let rawBody: Buffer = Buffer.alloc(0);
  if (hasBody) {
    const limit = isCommand ? maxBytes : PEER_SUBMIT_MAX_BYTES;
    const readTimeoutMs = path === '/hub-proxy' ? 20_000 : isCommand ? 15_000 : 5_000;
    const read = await readBoundedPeerBody(req, limit, readTimeoutMs);
    if (!read.ok) return new Response(null, { status: read.status, headers: { 'cache-control': 'private, no-store' } });
    rawBody = read.body;
  }
  const verified = verify({ method: verb, path, headers: req.headers, body: rawBody });
  if (!verified.ok) {
    return new Response(null, { status: verified.status, headers: { 'cache-control': 'private, no-store' } });
  }
  let payload: string | undefined;
  if (hasBody) {
    try {
      payload = new TextDecoder('utf-8', { fatal: true }).decode(rawBody);
    } catch {
      return new Response(null, { status: 400, headers: { 'cache-control': 'private, no-store' } });
    }
  }
  try {
    const requestSignal = isStream
      ? req.signal
      : AbortSignal.any([req.signal, AbortSignal.timeout(path === '/hub-proxy' ? 60000 : isCommand ? 15000 : 5000)]);
    const response = await handle(verified.recipient, new Request('https://peer.invalid' + path, {
      method: verb,
      ...(payload !== undefined ? { body: payload } : {}),
      signal: requestSignal,
    }));
    const contentType = response.headers.get('content-type') || 'application/json';
    if (isStream && response.status === 200 && contentType.toLowerCase().startsWith('text/event-stream') && response.body) {
      return new Response(response.body, {
        status: 200,
        headers: {
          'content-type': 'text/event-stream; charset=utf-8',
          'cache-control': 'private, no-store, no-transform',
          'x-accel-buffering': 'no',
        },
      });
    }
    const headers = new Headers({ 'cache-control': 'private, no-store' });
    const etag = response.headers.get('etag');
    if (etag) headers.set('etag', etag);
    if (path === '/hub-proxy') {
      for (const name of PROXY_PASSTHROUGH_HEADERS) {
        const val = response.headers.get(name);
        if (val && val.length <= proxyHeaderMaxLen(name) && !/[\r\n\0]/.test(val)) headers.set(name, val);
      }
    }
    if (response.status === 304) return new Response(null, { status: 304, headers });
    const body = Buffer.from(await response.arrayBuffer());
    const responseLimit = path === '/hub-proxy' ? maxProxyResponseBytes : maxBytes;
    if (body.length > responseLimit) return new Response(null, { status: 503, headers: { 'cache-control': 'private, no-store' } });
    let outBody: Buffer = body;
    let compressedUsed = false;
    headers.set('content-type', contentType);
    const compressible = (verb === 'GET' || path === '/hub-proxy')
      && response.status === 200
      && JSON_CONTENT_TYPE_RE.test(contentType);
    if (compressible) {
      headers.set('vary', 'Accept-Encoding');
      if (body.length >= COMPRESS_MIN_BYTES) {
        const encoding = selectPeerEncoding(req.headers.get('accept-encoding') ?? undefined);
        if (encoding) {
          const compressed = await compressPeerBody(body, encoding);
          if (compressed.length < body.length) {
            outBody = compressed;
            compressedUsed = true;
            headers.set('content-encoding', encoding);
          }
        }
      }
    }
    if (path === '/hub-proxy' && !compressedUsed) {
      const upstreamLen = response.headers.get('content-length');
      if (upstreamLen && /^\d+$/.test(upstreamLen) && (outBody.length === 0 || Number(upstreamLen) === outBody.length)) {
        headers.set('content-length', upstreamLen);
      }
    }
    return new Response(response.status === 204 ? null : new Uint8Array(outBody), { status: response.status, headers });
  } catch {
    return new Response(null, { status: 503, headers: { 'cache-control': 'private, no-store' } });
  }
}

export type PeerDispatcher = ((
  target: Recipient,
  path: string,
  signal: AbortSignal,
  submission?: Record<string, unknown>,
) => Promise<Response>) & { destroy?: () => void };

function createSseStreamResponse(
  incoming: import('node:http').IncomingMessage,
  req: import('node:http').ClientRequest,
  contentType: string,
  idleTimeoutMs = PEER_SSE_IDLE_TIMEOUT_MS,
): Response {
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      let closed = false;
      let idleTimer: ReturnType<typeof setTimeout> | undefined;
      const clearIdle = () => {
        if (idleTimer !== undefined) {
          clearTimeout(idleTimer);
          idleTimer = undefined;
        }
      };
      const finish = () => {
        if (!closed) {
          closed = true;
          clearIdle();
          try { controller.close(); } catch { /* already closed */ }
        }
      };
      const failIdle = () => {
        if (closed) return;
        closed = true;
        clearIdle();
        const err = new Error('Peer SSE idle timeout');
        incoming.destroy(err);
        req.destroy(err);
        try { controller.error(err); } catch { /* already errored */ }
      };
      const armIdle = () => {
        clearIdle();
        idleTimer = setTimeout(failIdle, idleTimeoutMs);
        idleTimer.unref?.();
      };
      armIdle();
      incoming.on('data', (chunk: Buffer) => {
        if (closed) return;
        armIdle();
        try { controller.enqueue(new Uint8Array(chunk)); } catch { closed = true; clearIdle(); incoming.destroy(); req.destroy(); }
      });
      incoming.once('end', finish);
      incoming.once('close', finish);
      incoming.once('error', err => {
        if (!closed) {
          closed = true;
          clearIdle();
          try { controller.error(err); } catch { /* already errored */ }
        }
      });
    },
    cancel() {
      incoming.destroy();
      req.destroy();
    },
  });
  return new Response(stream, { status: 200, headers: { 'content-type': contentType } });
}

export function httpsSignedDispatch(
  origin: string,
  identity: Pick<PeerIdentity, 'cert' | 'key'>,
  recipient: Recipient,
  options: { extraCa?: Buffer; sseIdleTimeoutMs?: number } = {},
): PeerDispatcher {
  const endpoint = new URL(origin);
  if (endpoint.protocol !== 'https:' || endpoint.origin !== origin) throw new Error('Expected HTTPS origin');
  const binding = bindingKey(recipient.binding), actor = principalKey(recipient.actor);
  const signer = preparePeerSigner(identity);
  const tlsOptions = options.extraCa ? { ca: options.extraCa } : {};
  const agent = new Agent({
    ...tlsOptions,
    keepAlive: true,
    keepAliveMsecs: 30_000,
    timeout: 60_000,
    maxSockets: 16,
    maxFreeSockets: 4,
    rejectUnauthorized: true,
  });
  const dispatch = async (target: Recipient, path: string, signal: AbortSignal,
    submission?: Record<string, unknown>) => {
    if (bindingKey(target.binding) !== binding || principalKey(target.actor) !== actor)
      throw new Error('Wrong peer scope');
    const verb = method(path);
    const isStream = /^\/(?:sessions|notebooks)\/[a-f0-9-]{36}\/stream(?:\?|$)/.test(path);
    const isMedia = path.includes('/media/');
    const expectsBody = path.endsWith('/submit') || path.endsWith('/command') || path.endsWith('/settings') || path.endsWith('/resource-write') || path.endsWith('/save') || path.endsWith('/save-archive') || path.endsWith('/move') || path === '/hub-proxy' || path === '/creation/direct';
    if (expectsBody !== !!submission) throw new Error('Invalid peer payload');
    const bodyBuf = submission ? Buffer.from(JSON.stringify(submission), 'utf8') : Buffer.alloc(0);
    const timeoutMs = path === '/hub-proxy' ? 60000
      : (path.endsWith('/command') || path.endsWith('/settings') || path.endsWith('/resource-write')) ? 15000
      : path.includes('/snapshot') ? 12000
      : 8000;
    const wirePath = PEER_RELAY_PREFIX + path;
    const sendOnce = (allowReuse: boolean): Promise<Response> => new Promise<Response>((resolve, reject) => {
      let responded = false;
      const reqHeaders: Record<string, string> = {
        'user-agent': 'AgentOpsDeck-Federation/1.0',
        ...signPreparedPeerRequest(signer, verb, path, bodyBuf),
      };
      if (isStream) {
        reqHeaders.accept = 'text/event-stream';
      } else if ((verb === 'GET' || path === '/hub-proxy') && !isMedia) {
        reqHeaders['accept-encoding'] = 'br, gzip';
      }
      if (submission) {
        reqHeaders['content-type'] = 'application/json';
        reqHeaders['content-length'] = String(bodyBuf.length);
      }
      const req = request(endpoint, {
        ...tlsOptions,
        path: wirePath,
        method: verb,
        headers: reqHeaders,
        agent: (!isStream && allowReuse) ? agent : false,
        rejectUnauthorized: true,
        signal: isStream ? signal : AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]),
      }, incoming => {
        responded = true;
        const status = incoming.statusCode ?? 502;
        if (status >= 300 && status < 400 && status !== 304) {
          incoming.destroy();
          return reject(new Error('Unexpected redirect'));
        }
        const contentType = incoming.headers['content-type'];
        const responseEtag = readHeaderString(incoming.headers.etag);
        if (status === 304) {
          incoming.resume();
          const headers: Record<string, string> = {};
          if (responseEtag) headers.etag = responseEtag;
          if (path === '/hub-proxy') {
            for (const name of PROXY_PASSTHROUGH_HEADERS) {
              const val = readHeaderString(incoming.headers[name]);
              if (val && val.length <= proxyHeaderMaxLen(name) && !/[\r\n\0]/.test(val)) headers[name] = val;
            }
          }
          resolve(new Response(null, { status: 304, ...(Object.keys(headers).length ? { headers } : {}) }));
          return;
        }
        if (isStream && status === 200 && typeof contentType === 'string' && contentType.toLowerCase().startsWith('text/event-stream')) {
          resolve(createSseStreamResponse(incoming, req, contentType, options.sseIdleTimeoutMs));
          return;
        }
        const contentEncoding = typeof incoming.headers['content-encoding'] === 'string' ? incoming.headers['content-encoding'] : undefined;
        const responseLimit = path === '/hub-proxy' ? maxProxyResponseBytes : maxBytes;
        const chunks: Buffer[] = [];
        let size = 0;
        incoming.on('error', reject);
        incoming.on('data', (chunk: Buffer) => {
          size += chunk.length;
          if (size > responseLimit) incoming.destroy(new Error('Peer response too large'));
          else chunks.push(chunk);
        });
        incoming.on('end', () => {
          void (async () => {
            try {
              const raw = status === 204 ? Buffer.alloc(0) : Buffer.concat(chunks);
              const decoded = status === 204 ? raw : await decompressPeerBody(raw, contentEncoding, responseLimit);
              const headers: Record<string, string> = {};
              if (typeof contentType === 'string' && contentType) headers['content-type'] = contentType;
              if (responseEtag) headers.etag = responseEtag;
              if (path === '/hub-proxy') {
                for (const name of PROXY_PASSTHROUGH_HEADERS) {
                  const val = readHeaderString(incoming.headers[name]);
                  if (val && val.length <= proxyHeaderMaxLen(name) && !/[\r\n\0]/.test(val)) headers[name] = val;
                }
                const upstreamLen = incoming.headers['content-length'];
                if (!contentEncoding && typeof upstreamLen === 'string' && /^\d+$/.test(upstreamLen)
                  && (decoded.length === 0 || Number(upstreamLen) === decoded.length)) {
                  headers['content-length'] = upstreamLen;
                }
              }
              resolve(new Response(status === 204 ? null : new Uint8Array(decoded), { status, ...(Object.keys(headers).length ? { headers } : {}) }));
            } catch (err) {
              reject(err);
            }
          })();
        });
      });
      req.on('error', err => {
        const canRetryIdempotent = verb === 'GET'
          || (path === '/hub-proxy' && (submission?.method === 'GET' || submission?.method === 'HEAD'));
        if (!responded && !isStream && allowReuse && req.reusedSocket && canRetryIdempotent && !signal.aborted) {
          sendOnce(false).then(resolve, reject);
          return;
        }
        reject(err);
      });
      req.end(submission ? bodyBuf : undefined);
    });
    return sendOnce(true);
  };
  return Object.assign(dispatch, { destroy: () => agent.destroy() });
}

export function peerDispatch(origin: string, identity: PeerIdentity, route: PeerRoute): PeerDispatcher {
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
    timeout: 60_000,
    maxSockets: 16,
    maxFreeSockets: 4,
    rejectUnauthorized: true,
    checkServerIdentity: (host, cert) => checkServerIdentity(host, cert)
      ?? (cert.fingerprint256 === pin ? undefined : new Error('Wrong peer certificate')),
  });
  const dispatch = async (target: Recipient, path: string, signal: AbortSignal,
    submission?: Record<string, unknown>) => {
    if (bindingKey(target.binding) !== binding || principalKey(target.actor) !== actor)
      throw new Error('Wrong peer scope');
    const verb = method(path);
    const isStream = /^\/(?:sessions|notebooks)\/[a-f0-9-]{36}\/stream(?:\?|$)/.test(path);
    const isMedia = path.includes('/media/');
    const expectsBody = path.endsWith('/submit') || path.endsWith('/command') || path.endsWith('/settings') || path.endsWith('/resource-write') || path.endsWith('/save') || path.endsWith('/save-archive') || path.endsWith('/move') || path === '/hub-proxy' || path === '/creation/direct';
    if (expectsBody !== !!submission) throw new Error('Invalid peer payload');
    const timeoutMs = path === '/hub-proxy' ? 60000
      : (path.endsWith('/command') || path.endsWith('/settings') || path.endsWith('/resource-write')) ? 15000
      : path.includes('/snapshot') ? 12000
      : 8000;
    const reqHeaders: Record<string, string> = {};
    if (isStream) {
      reqHeaders.accept = 'text/event-stream';
    } else if ((verb === 'GET' || path === '/hub-proxy') && !isMedia) {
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
        const responseEtag = readHeaderString(incoming.headers.etag);
        if (status === 304) {
          incoming.resume();
          const headers: Record<string, string> = {};
          if (responseEtag) headers.etag = responseEtag;
          if (path === '/hub-proxy') {
            for (const name of PROXY_PASSTHROUGH_HEADERS) {
              const val = readHeaderString(incoming.headers[name]);
              if (val && val.length <= proxyHeaderMaxLen(name) && !/[\r\n\0]/.test(val)) headers[name] = val;
            }
          }
          resolve(new Response(null, { status: 304, ...(Object.keys(headers).length ? { headers } : {}) }));
          return;
        }
        if (isStream && status === 200 && typeof contentType === 'string' && contentType.toLowerCase().startsWith('text/event-stream')) {
          resolve(createSseStreamResponse(incoming, req, contentType));
          return;
        }
        const contentEncoding = typeof incoming.headers['content-encoding'] === 'string' ? incoming.headers['content-encoding'] : undefined;
        const responseLimit = path === '/hub-proxy' ? maxProxyResponseBytes : maxBytes;
        const chunks: Buffer[] = [];
        let size = 0;
        incoming.on('error', reject);
        incoming.on('data', (chunk: Buffer) => {
          size += chunk.length;
          if (size > responseLimit) incoming.destroy(new Error('Peer response too large'));
          else chunks.push(chunk);
        });
        incoming.on('end', () => {
          void (async () => {
            try {
              const raw = status === 204 ? Buffer.alloc(0) : Buffer.concat(chunks);
              const decoded = status === 204 ? raw : await decompressPeerBody(raw, contentEncoding, responseLimit);
              const headers: Record<string, string> = {};
              if (typeof contentType === 'string' && contentType) headers['content-type'] = contentType;
              if (responseEtag) headers.etag = responseEtag;
              if (path === '/hub-proxy') {
                for (const name of PROXY_PASSTHROUGH_HEADERS) {
                  const val = readHeaderString(incoming.headers[name]);
                  if (val && val.length <= proxyHeaderMaxLen(name) && !/[\r\n\0]/.test(val)) headers[name] = val;
                }
                const upstreamLen = incoming.headers['content-length'];
                if (!contentEncoding && typeof upstreamLen === 'string' && /^\d+$/.test(upstreamLen)
                  && (decoded.length === 0 || Number(upstreamLen) === decoded.length)) {
                  headers['content-length'] = upstreamLen;
                }
              }
              resolve(new Response(status === 204 ? null : new Uint8Array(decoded), { status, ...(Object.keys(headers).length ? { headers } : {}) }));
            } catch (err) {
              reject(err);
            }
          })();
        });
      });
      req.on('error', err => {
        const canRetryIdempotent = verb === 'GET'
          || (path === '/hub-proxy' && (submission?.method === 'GET' || submission?.method === 'HEAD'));
        if (!responded && !isStream && allowReuse && req.reusedSocket && canRetryIdempotent && !signal.aborted) {
          sendOnce(false).then(resolve, reject);
          return;
        }
        reject(err);
      });
      req.end(submission ? JSON.stringify(submission) : undefined);
    });
    return sendOnce(true);
  };
  return Object.assign(dispatch, { destroy: () => agent.destroy() });
}
