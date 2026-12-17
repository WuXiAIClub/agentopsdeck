import { Hono } from 'hono';
import { HubMemberRequestError, type AsyncHubMemberRequests } from '../hub/async-member-request.js';
import { bindingKey, identifier, principalKey, type Principal } from './foundation.js';
import type { MountStore } from './mount-store.js';
import { mountedHttp } from './mounted-http.js';
import { receiverHttp } from './invitation-http.js';
import { shape } from './layouts.js';
import { bodyLimit } from 'hono/body-limit';
import type { Recipient } from './invitations.js';

export type ImportPeer = {
  recipient: Recipient;
  dispatch: Parameters<typeof receiverHttp>[2];
};

export type Management = {
  participation?(binding: string, id: string, change?: { expected: number; enabled: boolean }):
    { version: number; enabled: boolean; available: boolean } | 'conflict' | undefined;
  layoutStatus(): { binding: string; sessions: string[]; layouts: { id: string; revision: number }[] }[];
  publish(binding: string, id: string, revision: number, input: unknown): { id: string; revision: number } | undefined;
  list(): { binding: string; hub: string; subject: string; aliases: string[];
    shares: { id: string; alias: string; expires: number; state: string }[] }[];
  offer(binding: string, alias: string, hours: number): string | undefined;
  revoke(binding: string, id: string): boolean;
};

// A separate subrouter: the caller owns the member request lifecycle and the
// optional federation database. No fallback to a default or administrator user.
export function memberHttp(issuer: string, requests: Pick<AsyncHubMemberRequests, 'begin'>,
  mounts: MountStore, dispatch: Parameters<typeof mountedHttp>[2], peers: readonly ImportPeer[] = [],
  management?: Management, localNode?: string) {
  identifier(issuer);
  const app = new Hono();
  const actors = new WeakMap<Request, Principal>();
  // Body limits can replace the raw Request after authentication.
  const checks = new WeakMap<object, () => Promise<unknown>>();
  const admins = new WeakSet<Request>();
  app.use('*', async (c, next) => {
    const request = c.req.raw;
    c.header('Cache-Control', 'private, no-store');
    try {
      const authority = await requests.begin(request);
      const hint = request.headers.get('x-agentopsdeck-recovery-scope');
      if (hint !== null && hint !== authority.recoveryScope) return c.body(null, 409);
      actors.set(request, { issuer, subject: identifier(authority.principal.userId) });
      checks.set(c.req, authority.check);
      if (authority.principal.admin) admins.add(request);
      await next();
      await authority.check();
    } catch (error) {
      const status = error instanceof HubMemberRequestError ? error.status : 503;
      c.res = new Response(null, { status, headers: { 'Cache-Control': 'private, no-store' } });
    } finally {
      actors.delete(request);
      checks.delete(c.req);
      admins.delete(request);
    }
  });
  app.get('/sharing', c => {
    const admin = admins.has(c.req.raw);
    return c.json({ hub: issuer, subject: actors.get(c.req.raw)!.subject, node: admin ? localNode : undefined,
      recipients: admin && management ? management.list() : [] });
  });
  app.use('/sharing/*', async (c, next) => {
    if (!management || !admins.has(c.req.raw)) return c.notFound();
    if (!c.req.header('x-agentopsdeck-recovery-scope')) return c.body(null, 409);
    await checks.get(c.req)!();
    c.req.raw.signal.throwIfAborted();
    await next();
  });
  app.get('/layouts', async c => {
    const actor = actors.get(c.req.raw)!;
    const signal = AbortSignal.any([c.req.raw.signal, AbortSignal.timeout(5000)]);
    const sources = peers.filter(p => principalKey(p.recipient.actor) === principalKey(actor));
    const incoming = await Promise.all(sources.map(async ({ recipient, dispatch }) => {
      const binding = recipient.binding.bindingId;
      try {
        const result = await dispatch(recipient, '/layouts', signal);
        if (result.status !== 200 || result.redirected) throw Error();
        const rows: unknown = await result.json();
        if (!Array.isArray(rows) || rows.length > 32) throw Error();
        return { binding, layouts: rows.map(row => {
          if (!row || typeof row.id !== 'string' || !/^[a-f0-9-]{36}$/.test(row.id)
            || !Number.isSafeInteger(row.revision) || row.revision < 1) throw Error();
          return { id: row.id, revision: row.revision, content: shape(row.content,
            grant => mounts.mountedGrant(actor, recipient.binding, grant)) };
        }) };
      } catch { return { binding, layouts: [], offline: true }; }
    }));
    return c.json({ incoming, outgoing: admins.has(c.req.raw) && management ? management.layoutStatus() : [] });
  });
  app.post('/sharing/:binding/layouts/:id/:revision', bodyLimit({ maxSize: 65536 }), async c => {
    const { binding, id, revision } = c.req.param();
    if (!/^(new|[a-f0-9-]{36})$/.test(id) || !/^\d{1,9}$/.test(revision)) return c.body(null, 400);
    const input = await c.req.json().catch(() => undefined);
    if (!input || !Object.hasOwn(input, 'content')) return c.body(null, 400);
    await checks.get(c.req)!();
    c.req.raw.signal.throwIfAborted();
    try {
      const saved = management!.publish(binding, id, Number(revision), input.content);
      return saved ? c.json(saved) : c.body(null, 409);
    } catch { return c.body(null, 400); }
  });
  app.post('/sharing/:binding/offer/:alias/:hours', c => {
    const { binding, alias, hours } = c.req.param();
    if (!['1', '24', '168'].includes(hours)) return c.body(null, 400);
    const id = management!.offer(binding, alias, Number(hours));
    return id ? c.json({ id }) : c.notFound();
  });
  app.get('/sharing/:binding/participation/:id', c => {
    const { binding, id } = c.req.param();
    const state = management!.participation?.(binding, id);
    return state && state !== 'conflict' ? c.json(state) : c.notFound();
  });
  app.post('/sharing/:binding/participation/:id/:version/:mode', c => {
    const { binding, id, version, mode } = c.req.param();
    const expected = Number(version);
    if (!/^(0|[1-9]\d*)$/.test(version) || !Number.isSafeInteger(expected)
      || (mode !== 'enable' && mode !== 'disable')) return c.body(null, 400);
    const state = management!.participation?.(binding, id, { expected, enabled: mode === 'enable' });
    if (state === 'conflict') return c.body(null, 409);
    return state ? c.json(state) : c.notFound();
  });
  app.post('/sharing/:binding/revoke/:id', c => {
    const { binding, id } = c.req.param();
    return management!.revoke(binding, id) ? c.json({ revoked: true }) : c.notFound();
  });
  app.get('/publishers', c => {
    const actor = actors.get(c.req.raw)!;
    return c.json({ publishers: peers.filter(p => principalKey(p.recipient.actor) === principalKey(actor))
      .map(p => p.recipient.binding.bindingId) });
  });
  app.post('/publishers/:binding/invitations/:id/accept', async c => {
    const req = c.req.raw;
    if (!req.headers.get('x-agentopsdeck-recovery-scope')) return c.body(null, 409);
    const actor = actors.get(req)!;
    const check = checks.get(c.req)!;
    const matches = peers.filter(p => p.recipient.binding.bindingId === c.req.param('binding')
      && principalKey(p.recipient.actor) === principalKey(actor));
    const peer = matches[0];
    const id = c.req.param('id');
    if (!peer || matches.length !== 1 || !/^[0-9a-f-]{36}$/.test(id)) return c.notFound();
    await check();
    return receiverHttp(mounts, async () => peer.recipient, peer.dispatch, Date.now, check)
      .request('/invitations/' + id + '/accept', { method: 'POST', signal: req.signal });
  });
  app.get('/mounts', async c => {
    const actor = actors.get(c.req.raw);
    if (!actor) return c.notFound();
    const after = c.req.query('after') ?? '';
    if (after && !/^[0-9a-f-]{36}$/.test(after)) return c.body(null, 400);
    const rows = mounts.candidates(actor, after);
    const signal = AbortSignal.any([c.req.raw.signal, AbortSignal.timeout(4000)]);
    const approved = new Set<number>();
    let next = 0;
    async function worker() {
      while (!signal.aborted && next < rows.length) {
        const index = next++;
        const { target } = rows[index]!;
        try {
          const response = await dispatch(target, '/sessions/' + identifier(target.grantId) + '/access', signal);
          await response.body?.cancel();
          if (!signal.aborted && !response.redirected && response.status === 204) approved.add(index);
        } catch { /* A failed source cannot contribute access to this page. */ }
      }
    }
    await Promise.all(Array.from({ length: Math.min(4, rows.length) }, worker));
    const visible = new Map<string, { mountId: string; readOnly: true; alias?: string; publisher?: string }>();
    rows.forEach(({ mountId, target }, index) => {
      if (approved.has(index) && !visible.has(mountId) && mounts.sources(actor, mountId).some(s =>
        s.grantId === target.grantId && bindingKey(s.binding) === bindingKey(target.binding))) {
        visible.set(mountId, { mountId, readOnly: true, ...(peers.length ?
          { alias: target.resource.alias, publisher: target.binding.bindingId } : {}) });
      }
    });
    return c.json({ sessions: [...visible.values()], cursor: rows.at(-1)?.mountId });
  });
  app.route('/', mountedHttp(mounts, async request => actors.get(request), dispatch));
  return app;
}
