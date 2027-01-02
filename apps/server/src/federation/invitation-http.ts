import { Hono } from 'hono';
import { bindingKey, identifier, principalKey } from './foundation.js';
import type { Invitations, Recipient } from './invitations.js';
import type { MountStore } from './mount-store.js';
import { MAX_LEASE_MS, type ReadAuthority } from './read-authority.js';
import { MAX_FEDERATION_HOPS, validateHopChain, type ResharePolicy } from './reshare-policy.js';

function parseResharePolicy(raw: unknown): ResharePolicy | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const r = raw as Record<string, unknown>;
  if (typeof r.allowReshare !== 'boolean'
    || typeof r.maxHops !== 'number' || !Number.isSafeInteger(r.maxHops) || r.maxHops < 0 || r.maxHops > MAX_FEDERATION_HOPS
    || typeof r.originHubId !== 'string' || typeof r.originNodeId !== 'string' || typeof r.originGrantId !== 'string'
    || !Array.isArray(r.hopChain) || !r.hopChain.every(v => typeof v === 'string')
    || (r.maxScope !== 'read_only' && r.maxScope !== 'collaborate')
    || typeof r.upstreamExpires !== 'number' || !Number.isSafeInteger(r.upstreamExpires)) {
    return undefined;
  }
  try {
    return {
      allowReshare: r.allowReshare,
      maxHops: r.maxHops,
      originHubId: identifier(r.originHubId),
      originNodeId: identifier(r.originNodeId),
      originGrantId: identifier(r.originGrantId),
      hopChain: validateHopChain(r.hopChain),
      maxScope: r.maxScope,
      upstreamExpires: r.upstreamExpires,
    };
  } catch {
    return undefined;
  }
}

// Peer identity comes from the server transport, never from the request payload.
export function publisherHttp(invites: Invitations, owner: ReadAuthority,
  authenticate: (request: Request) => Promise<Recipient | undefined>,
  approvedUntil: (id: string) => number | undefined, now: () => number = Date.now) {
  const app = new Hono();
  app.onError((_error, c) => c.body(null, 503));
  app.post('/invitations/:id/accept', async c => {
    c.header('Cache-Control', 'private, no-store');
    const peer = await authenticate(c.req.raw);
    if (!peer) return c.notFound();
    const id = c.req.param('id');
    const expires = Math.min(approvedUntil(id) ?? 0, invites.deadline(id, peer));
    const time = now();
    if (!expires || !Number.isSafeInteger(expires) || expires <= time) return c.notFound();
    const target = invites.accept(id, peer);
    if (!target) return c.notFound();
    if (!owner.current(target)) owner.apply(target, 0, Math.min(time + MAX_LEASE_MS, expires), expires);
    const lease = owner.current(target);
    if (!lease || lease.deadline > expires) return c.notFound();
    const rawPolicy = invites.resharePolicyFor(id, peer);
    const resharePolicy = rawPolicy?.allowReshare ? rawPolicy : undefined;
    return c.json({ id, binding: bindingKey(peer.binding), actor: principalKey(peer.actor),
      alias: target.resource.alias, deadline: lease.deadline, protocol: 1,
      ...(resharePolicy ? { resharePolicy } : {}) });
  });
  return app;
}

// The dispatch is bound to an approved publisher, not an invite-supplied URL.
export function receiverHttp(mounts: MountStore,
  authenticate: (request: Request) => Promise<Recipient | undefined>,
  dispatch: (peer: Recipient, path: string, signal: AbortSignal) => Promise<Response>,
  now: () => number = Date.now, beforeAttach?: () => Promise<unknown>) {
  const app = new Hono();
  app.onError((_error, c) => c.body(null, 503));
  app.post('/invitations/:id/accept', async c => {
    c.header('Cache-Control', 'private, no-store');
    const peer = await authenticate(c.req.raw);
    const id = c.req.param('id');
    if (!peer || !/^[0-9a-f-]{36}$/.test(id)) return c.notFound();
    const signal = AbortSignal.any([c.req.raw.signal, AbortSignal.timeout(5000)]);
    const response = await dispatch(peer, '/invitations/' + id + '/accept', signal);
    if (response.status !== 200 || response.redirected) {
      await response.body?.cancel();
      return c.body(null, response.status === 404 ? 404 : 502);
    }
    const data = await response.json() as Record<string, unknown>;
    if (signal.aborted || !data || data.protocol !== 1 || data.id !== id
      || data.actor !== principalKey(peer.actor) || data.binding !== bindingKey(peer.binding)
      || typeof data.alias !== 'string' || typeof data.deadline !== 'number'
      || !Number.isSafeInteger(data.deadline) || data.deadline <= now()) return c.body(null, 502);
    await beforeAttach?.();
    if (signal.aborted || data.deadline <= now()) return c.body(null, 502);
    const mountId = mounts.attach(peer.actor, peer.binding, id,
      { kind: 'session', nodeId: peer.binding.nodeId, alias: identifier(data.alias) });
    const policy = parseResharePolicy(data.resharePolicy);
    if (policy) mounts.recordProvenance(mountId, policy);
    return c.json({ mountId, readOnly: true });
  });
  return app;
}
