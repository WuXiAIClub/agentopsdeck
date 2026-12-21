import { X509Certificate } from 'node:crypto';
import { createServer, request } from 'node:https';
import { checkServerIdentity } from 'node:tls';
import type { TLSSocket } from 'node:tls';
import { bindingKey, principalKey } from './foundation.js';
import type { Recipient } from './invitations.js';

export type PeerIdentity = { cert: Buffer; key: Buffer; ca: Buffer };
export type PeerRoute = { recipient: Recipient; certificate: Buffer };
const maxBytes = 4 * 1024 * 1024;
function method(path: string) {
  if (path === '/invitations/pending') return 'GET';
  if (/^\/sessions\/[a-f0-9-]{36}\/receipts\/[a-f0-9-]{36}$/.test(path)) return 'GET';
  if (/^\/creation\/[a-f0-9-]{36}\/[a-f0-9-]{36}$/.test(path)) return 'POST';
  if (/^\/sessions\/[a-f0-9-]{36}\/request-access$/.test(path)) return 'POST';
  if (/^\/sessions\/[a-f0-9-]{36}\/participation$/.test(path)) return 'GET';
  if (/^\/sessions\/[a-f0-9-]{36}\/submit$/.test(path)) return 'POST';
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
        if (path.endsWith('/submit')) {
          const chunks: Buffer[] = [];
          let size = 0;
          req.setTimeout(5000, () => req.destroy());
          for await (const chunk of req) {
            size += chunk.length;
            if (size > 400000) { res.writeHead(413).end(); return; }
            chunks.push(chunk);
          }
          payload = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks));
        }
        const disconnected = new AbortController();
        res.once('close', () => disconnected.abort());
        const response = await handle(structuredClone(peer), new Request('https://peer.invalid' + path,
          { method: req.method!, ...(payload !== undefined ? { body: payload } : {}),
            signal: AbortSignal.any([disconnected.signal, AbortSignal.timeout(5000)]) }));
        const body = Buffer.from(await response.arrayBuffer());
        if (body.length > maxBytes) throw new Error();
        res.setHeader('Content-Type', 'application/json');
        res.writeHead(response.status).end(body);
      } catch { res.writeHead(503).end(); }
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
  return async (target: Recipient, path: string, signal: AbortSignal,
    submission?: { requestId: string; version: number; text: string }) => {
    if (bindingKey(target.binding) !== binding || principalKey(target.actor) !== actor)
      throw new Error('Wrong peer scope');
    const verb = method(path);
    if (path.endsWith('/submit') !== !!submission) throw new Error('Invalid peer payload');
    return new Promise<Response>((resolve, reject) => {
      const req = request(endpoint, { ...identity, ca: trustedCas, path, method: verb, agent: false, rejectUnauthorized: true,
        signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]),
        checkServerIdentity: (host, cert) => checkServerIdentity(host, cert)
          ?? (cert.fingerprint256 === pin ? undefined : new Error('Wrong peer certificate')),
      }, incoming => {
        const chunks: Buffer[] = [];
        let size = 0;
        incoming.on('error', reject);
        incoming.on('data', (chunk: Buffer) => {
          size += chunk.length;
          if (size > maxBytes) incoming.destroy(new Error('Peer response too large'));
          else chunks.push(chunk);
        });
        incoming.on('end', () => {
          const status = incoming.statusCode ?? 502;
          if (status >= 300 && status < 400) return reject(new Error('Unexpected redirect'));
          resolve(new Response(status === 204 ? null : new Uint8Array(Buffer.concat(chunks)), { status }));
        });
      });
      req.on('error', reject);
      req.end(submission ? JSON.stringify(submission) : undefined);
    });
  };
}
