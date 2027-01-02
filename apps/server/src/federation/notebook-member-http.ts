import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import {
  NOTEBOOK_BODY_MAX_BYTES,
  type FederatedNotebookGrant,
  type FederatedNotebookInvitation,
  type FederatedNotebookMount,
  type NotebookShareKind,
  type NotebookShareScope,
} from '@agentopsdeck/shared';
import { ALLOWED_SHARE_HOURS, bindingKey, identifier, principalKey, type Principal } from './foundation.js';
import type { ImportPeer } from './member-http.js';
import type { FederationNotebookMountStore } from './notebooks.js';
import {
  FEDERATED_NOTEBOOK_RESOURCE_PREFIX,
  proxyFederatedNotebookAgentRead,
  proxyFederatedNotebookAgentWrite,
} from './notebook-agent-proxy.js';
import type { ReadTarget } from './read-authority.js';

export type NotebookManagement = {
  list(owner: string): FederatedNotebookGrant[];
  offer(
    owner: string,
    input: {
      binding: string;
      kind: NotebookShareKind;
      targetId: string;
      title?: string | undefined;
      scope: NotebookShareScope;
      includeArchive: boolean;
      hours: number;
    },
  ): FederatedNotebookGrant | undefined;
  setPolicy(
    owner: string,
    binding: string,
    grantId: string,
    expectedPolicyVersion: number,
    next: { scope?: NotebookShareScope | undefined; includeArchive?: boolean | undefined },
  ): FederatedNotebookGrant | 'conflict' | undefined;
  revoke(owner: string, binding: string, grantId: string): boolean;
};

export function registerNotebookMemberRoutes(
  app: Hono,
  deps: {
    getActor: (req: Request) => Principal | undefined;
    check: (req: object) => Promise<unknown>;
    notebookMounts: FederationNotebookMountStore;
    dispatch: (target: ReadTarget, path: string, signal: AbortSignal, submission?: Record<string, unknown>) => Promise<Response>;
    peers: readonly ImportPeer[];
    management?: NotebookManagement | undefined;
  },
) {
  const { getActor, check, notebookMounts, dispatch, peers, management } = deps;

  app.get('/sharing/notebooks', async c => {
    const actor = getActor(c.req.raw);
    if (!actor || !management) return c.json({ grants: [] });
    await check(c.req);
    return c.json({ grants: management.list(actor.subject) });
  });

  app.post('/sharing/notebooks/offer', bodyLimit({ maxSize: 8192 }), async c => {
    const actor = getActor(c.req.raw);
    if (!actor || !management) return c.notFound();
    const raw = await c.req.json().catch(() => null) as Record<string, unknown> | null;
    if (!raw || typeof raw.binding !== 'string' || typeof raw.targetId !== 'string') {
      return c.json({ error: 'Invalid notebook share payload' }, 400);
    }
    const kind: NotebookShareKind = raw.kind === 'session' ? 'session' : 'hub';
    const scope: NotebookShareScope = raw.scope === 'edit' ? 'edit' : 'read';
    const includeArchive = Boolean(raw.includeArchive);
    const hours = typeof raw.hours === 'number' && ALLOWED_SHARE_HOURS.has(raw.hours) ? raw.hours : 0;
    const title = typeof raw.title === 'string' && raw.title.trim() ? raw.title.trim().slice(0, 200) : undefined;
    await check(c.req);
    const grant = management.offer(actor.subject, {
      binding: raw.binding,
      kind,
      targetId: raw.targetId,
      ...(title ? { title } : {}),
      scope,
      includeArchive,
      hours,
    });
    if (!grant) return c.json({ error: 'Recipient pairing not found' }, 404);
    return c.json({ grant }, 201);
  });

  app.patch('/sharing/notebooks/:binding/:grantId', bodyLimit({ maxSize: 8192 }), async c => {
    const actor = getActor(c.req.raw);
    if (!actor || !management) return c.notFound();
    const raw = await c.req.json().catch(() => null) as Record<string, unknown> | null;
    if (!raw || typeof raw.expectedPolicyVersion !== 'number' || !Number.isSafeInteger(raw.expectedPolicyVersion)) {
      return c.json({ error: 'expectedPolicyVersion required' }, 400);
    }
    const scope = raw.scope === 'edit' ? 'edit' : raw.scope === 'read' ? 'read' : undefined;
    const includeArchive = typeof raw.includeArchive === 'boolean' ? raw.includeArchive : undefined;
    await check(c.req);
    const updated = management.setPolicy(
      actor.subject,
      c.req.param('binding'),
      c.req.param('grantId'),
      raw.expectedPolicyVersion,
      { scope, includeArchive },
    );
    if (updated === 'conflict') return c.json({ error: 'Notebook share policy changed' }, 409);
    if (!updated) return c.notFound();
    return c.json({ grant: updated });
  });

  app.delete('/sharing/notebooks/:binding/:grantId', async c => {
    const actor = getActor(c.req.raw);
    if (!actor || !management) return c.notFound();
    await check(c.req);
    return management.revoke(actor.subject, c.req.param('binding'), c.req.param('grantId'))
      ? c.json({ revoked: true })
      : c.notFound();
  });

  app.get('/notebook-mounts/invitations', async c => {
    const actor = getActor(c.req.raw);
    if (!actor) return c.json({ invitations: [] });
    const signal = AbortSignal.any([c.req.raw.signal, AbortSignal.timeout(4000)]);
    const matchingPeers = peers.filter(peer => principalKey(peer.recipient.actor) === principalKey(actor));
    const perPeer = await Promise.allSettled(matchingPeers.map(async peer => {
      const res = await dispatch(
        { actor, binding: peer.recipient.binding, grantId: '00000000-0000-0000-0000-000000000000', resource: { nodeId: peer.recipient.binding.nodeId, kind: 'session', alias: 'pending' } },
        '/notebook-invitations/pending',
        signal,
      );
      if (!res.ok) return [] as FederatedNotebookInvitation[];
      const data = await res.json().catch(() => null) as { invitations?: Array<Record<string, unknown>> } | null;
      const list: FederatedNotebookInvitation[] = [];
      for (const item of data?.invitations ?? []) {
        if (typeof item?.id !== 'string' || typeof item?.alias !== 'string') continue;
        list.push({
          id: item.id,
          binding: bindingKey(peer.recipient.binding),
          publisher: peer.recipient.binding.bindingId,
          ...(peer.label ? { publisherLabel: peer.label } : {}),
          alias: item.alias,
          kind: item.kind === 'session' ? 'session' : 'hub',
          scope: item.scope === 'edit' ? 'edit' : 'read',
          includeArchive: Boolean(item.includeArchive),
          policyVersion: typeof item.policyVersion === 'number' ? item.policyVersion : 1,
          expires: typeof item.expires === 'number' ? item.expires : 0,
          ...(typeof item.title === 'string' && item.title ? { title: item.title } : {}),
        });
      }
      return list;
    }));
    const invitations = perPeer.flatMap(entry => (entry.status === 'fulfilled' ? entry.value : []));
    return c.json({ invitations });
  });

  app.post('/notebook-mounts/accept', bodyLimit({ maxSize: 8192 }), async c => {
    const actor = getActor(c.req.raw);
    if (!actor) return c.notFound();
    const raw = await c.req.json().catch(() => null) as { publisher?: string; id?: string } | null;
    if (!raw || typeof raw.publisher !== 'string' || typeof raw.id !== 'string' || !/^[a-f0-9-]{36}$/.test(raw.id)) {
      return c.json({ error: 'Invalid invitation accept payload' }, 400);
    }
    const peer = peers.find(p =>
      p.recipient.binding.bindingId === raw.publisher && principalKey(p.recipient.actor) === principalKey(actor),
    );
    if (!peer) return c.notFound();
    const signal = AbortSignal.any([c.req.raw.signal, AbortSignal.timeout(5000)]);
    const target: ReadTarget = {
      actor,
      binding: peer.recipient.binding,
      grantId: raw.id,
      resource: { nodeId: peer.recipient.binding.nodeId, kind: 'session', alias: 'accept' },
    };
    const res = await dispatch(target, `/notebook-invitations/${raw.id}/accept`, signal);
    if (!res.ok) return c.body(null, res.status === 404 ? 404 : 502);
    const meta = await res.json().catch(() => null) as { alias?: string; id?: string } | null;
    if (!meta?.alias || !meta.id) return c.body(null, 502);
    await check(c.req);
    const mountId = notebookMounts.attach(actor, peer.recipient.binding, meta.id, identifier(meta.alias));
    return c.json({ mountId, alias: meta.alias }, 201);
  });

  app.get('/notebook-mounts', async c => {
    const actor = getActor(c.req.raw);
    if (!actor) return c.json({ notebooks: [] });
    const rows = notebookMounts.candidates(actor);
    const signal = AbortSignal.any([c.req.raw.signal, AbortSignal.timeout(4000)]);
    const perMount = await Promise.allSettled(rows.map(async row => {
      const target: ReadTarget = {
        actor,
        binding: row.binding,
        grantId: row.grantId,
        resource: { nodeId: row.binding.nodeId, kind: 'session', alias: row.alias },
      };
      const res = await dispatch(target, `/notebooks/${row.grantId}/meta`, signal);
      if (!res.ok) return undefined;
      const meta = await res.json().catch(() => null) as Record<string, unknown> | null;
      if (!meta) return undefined;
      const peer = peers.find(p => bindingKey(p.recipient.binding) === bindingKey(row.binding));
      return {
        mountId: row.mountId,
        publisher: row.binding.bindingId,
        ...(peer?.label ? { publisherLabel: peer.label } : {}),
        alias: row.alias,
        kind: meta.kind === 'session' ? 'session' : 'hub',
        scope: meta.scope === 'edit' ? 'edit' : 'read',
        includeArchive: Boolean(meta.includeArchive),
        policyVersion: typeof meta.policyVersion === 'number' ? meta.policyVersion : 1,
        expires: typeof meta.expires === 'number' ? meta.expires : 0,
        ...(typeof meta.title === 'string' && meta.title ? { title: meta.title } : {}),
      } satisfies FederatedNotebookMount;
    }));
    const notebooks: FederatedNotebookMount[] = [];
    for (const entry of perMount) {
      if (entry.status === 'fulfilled' && entry.value) notebooks.push(entry.value);
    }
    return c.json({ notebooks });
  });

  const resolveMount = (actor: Principal, mountId: string) => {
    if (!/^[a-f0-9-]{36}$/.test(mountId)) return undefined;
    const sources = notebookMounts.sources(actor, mountId);
    const first = sources[0];
    if (!first) return undefined;
    return {
      first,
      target: {
        actor,
        binding: first.binding,
        grantId: first.grantId,
        resource: { nodeId: first.binding.nodeId, kind: 'session' as const, alias: first.alias },
      },
    };
  };

  app.get('/notebook-mounts/:mountId/snapshot', async c => {
    const actor = getActor(c.req.raw);
    if (!actor) return c.notFound();
    const resolved = resolveMount(actor, c.req.param('mountId'));
    if (!resolved) return c.notFound();
    const since = c.req.query('since');
    const query = since && /^[a-f0-9]{16,64}$/.test(since) ? `?since=${since}` : '';
    const signal = AbortSignal.any([c.req.raw.signal, AbortSignal.timeout(5000)]);
    const res = await dispatch(resolved.target, `/notebooks/${resolved.first.grantId}/snapshot${query}`, signal);
    if (res.status === 304) {
      const etag = res.headers.get('etag');
      if (etag) c.header('ETag', etag);
      return c.body(null, 304);
    }
    if (!res.ok) return c.body(null, res.status === 404 ? 404 : res.status === 403 ? 403 : 502);
    const data = await res.json().catch(() => null) as Record<string, unknown> | null;
    if (!data) return c.body(null, 502);
    if (typeof data.etag === 'string') c.header('ETag', data.etag);
    return c.json({ ...data, mountId: resolved.first.mountId });
  });

  app.get('/notebook-mounts/:mountId/stream', async c => {
    const actor = getActor(c.req.raw);
    if (!actor) return c.notFound();
    const resolved = resolveMount(actor, c.req.param('mountId'));
    if (!resolved) return c.notFound();
    const since = c.req.query('since');
    const query = since && /^[a-f0-9]{16,64}$/.test(since) ? `?since=${since}` : '';
    const res = await dispatch(resolved.target, `/notebooks/${resolved.first.grantId}/stream${query}`, c.req.raw.signal);
    if (!res.ok || !res.body) return c.body(null, res.status === 404 ? 404 : 502);
    return new Response(res.body, {
      status: 200,
      headers: {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache, no-transform',
        connection: 'keep-alive',
      },
    });
  });

  app.get('/notebook-mounts/:mountId/archive', async c => {
    const actor = getActor(c.req.raw);
    if (!actor) return c.notFound();
    const resolved = resolveMount(actor, c.req.param('mountId'));
    if (!resolved) return c.notFound();
    const signal = AbortSignal.any([c.req.raw.signal, AbortSignal.timeout(5000)]);
    const res = await dispatch(resolved.target, `/notebooks/${resolved.first.grantId}/archive`, signal);
    if (!res.ok) return c.body(null, res.status === 403 ? 403 : res.status === 404 ? 404 : 502);
    const body = await res.json().catch(() => null);
    return body ? c.json(body) : c.body(null, 502);
  });

  app.get('/notebook-mounts/:mountId/search', async c => {
    const actor = getActor(c.req.raw);
    if (!actor) return c.notFound();
    const resolved = resolveMount(actor, c.req.param('mountId'));
    if (!resolved) return c.notFound();
    const q = (c.req.query('q') ?? '').trim();
    if (!q || q.length > 200) return c.json({ error: 'Invalid search query' }, 400);
    const signal = AbortSignal.any([c.req.raw.signal, AbortSignal.timeout(5000)]);
    const res = await dispatch(
      resolved.target,
      `/notebooks/${resolved.first.grantId}/search?q=${encodeURIComponent(q)}`,
      signal,
    );
    if (!res.ok) return c.body(null, res.status === 403 ? 403 : res.status === 404 ? 404 : 502);
    const body = await res.json().catch(() => null);
    return body ? c.json(body) : c.body(null, 502);
  });

  app.put('/notebook-mounts/:mountId', bodyLimit({ maxSize: NOTEBOOK_BODY_MAX_BYTES + 4096 }), async c => {
    const actor = getActor(c.req.raw);
    if (!actor) return c.notFound();
    const resolved = resolveMount(actor, c.req.param('mountId'));
    if (!resolved) return c.notFound();
    const textBody = await c.req.text();
    if (Buffer.byteLength(textBody, 'utf8') > NOTEBOOK_BODY_MAX_BYTES + 4096) return c.body(null, 413);
    const parsed = (() => { try { return JSON.parse(textBody) as unknown; } catch { return null; } })();
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return c.json({ error: 'Invalid notebook payload' }, 400);
    const payload = parsed as Record<string, unknown>;
    if (typeof payload.text !== 'string' || typeof payload.expectedRevision !== 'number' || typeof payload.policyVersion !== 'number') {
      return c.json({ error: 'Invalid notebook payload' }, 400);
    }
    await check(c.req);
    c.req.raw.signal.throwIfAborted();
    const signal = AbortSignal.any([c.req.raw.signal, AbortSignal.timeout(8000)]);
    const res = await dispatch(resolved.target, `/notebooks/${resolved.first.grantId}/save`, signal, {
      expectedRevision: payload.expectedRevision,
      text: payload.text,
      policyVersion: payload.policyVersion,
      sender: { label: actor.subject },
    });
    const body = await res.text();
    return new Response(body, {
      status: res.status,
      headers: { 'content-type': res.headers.get('content-type') || 'application/json', 'cache-control': 'private, no-store' },
    });
  });

  app.put('/notebook-mounts/:mountId/archive', bodyLimit({ maxSize: NOTEBOOK_BODY_MAX_BYTES + 4096 }), async c => {
    const actor = getActor(c.req.raw);
    if (!actor) return c.notFound();
    const resolved = resolveMount(actor, c.req.param('mountId'));
    if (!resolved) return c.notFound();
    const textBody = await c.req.text();
    if (Buffer.byteLength(textBody, 'utf8') > NOTEBOOK_BODY_MAX_BYTES + 4096) return c.body(null, 413);
    const parsed = (() => { try { return JSON.parse(textBody) as unknown; } catch { return null; } })();
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return c.json({ error: 'Invalid notebook archive payload' }, 400);
    const payload = parsed as Record<string, unknown>;
    if (typeof payload.text !== 'string' || typeof payload.expectedRevision !== 'number' || typeof payload.policyVersion !== 'number') {
      return c.json({ error: 'Invalid notebook archive payload' }, 400);
    }
    await check(c.req);
    c.req.raw.signal.throwIfAborted();
    const signal = AbortSignal.any([c.req.raw.signal, AbortSignal.timeout(8000)]);
    const res = await dispatch(resolved.target, `/notebooks/${resolved.first.grantId}/save-archive`, signal, {
      expectedRevision: payload.expectedRevision,
      text: payload.text,
      policyVersion: payload.policyVersion,
      sender: { label: actor.subject },
    });
    const body = await res.text();
    return new Response(body, {
      status: res.status,
      headers: { 'content-type': res.headers.get('content-type') || 'application/json', 'cache-control': 'private, no-store' },
    });
  });

  app.get('/notebook-mounts/:mountId/agent', async c => {
    const actor = getActor(c.req.raw);
    if (!actor) return c.notFound();
    const mountId = c.req.param('mountId');
    const signal = AbortSignal.any([c.req.raw.signal, AbortSignal.timeout(5000)]);
    const result = await proxyFederatedNotebookAgentRead(
      { mounts: notebookMounts, dispatch },
      actor,
      `${FEDERATED_NOTEBOOK_RESOURCE_PREFIX}${mountId}`,
      new URL(c.req.url).searchParams,
      signal,
    );
    return c.json(result.body, result.status);
  });

  app.put('/notebook-mounts/:mountId/agent', bodyLimit({ maxSize: NOTEBOOK_BODY_MAX_BYTES + 4096 }), async c => {
    const actor = getActor(c.req.raw);
    if (!actor) return c.notFound();
    const mountId = c.req.param('mountId');
    const textBody = await c.req.text();
    if (Buffer.byteLength(textBody, 'utf8') > NOTEBOOK_BODY_MAX_BYTES + 4096) return c.body(null, 413);
    const parsed = (() => { try { return JSON.parse(textBody) as unknown; } catch { return null; } })();
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return c.json({ error: 'Invalid notebook payload' }, 400);
    const payload = parsed as Record<string, unknown>;
    if (typeof payload.text !== 'string' || typeof payload.expectedRevision !== 'number' || typeof payload.policyVersion !== 'number') {
      return c.json({ error: 'Invalid notebook payload' }, 400);
    }
    await check(c.req);
    c.req.raw.signal.throwIfAborted();
    const signal = AbortSignal.any([c.req.raw.signal, AbortSignal.timeout(8000)]);
    const result = await proxyFederatedNotebookAgentWrite(
      { mounts: notebookMounts, dispatch },
      actor,
      `${FEDERATED_NOTEBOOK_RESOURCE_PREFIX}${mountId}`,
      { text: payload.text, expectedRevision: payload.expectedRevision, policyVersion: payload.policyVersion },
      signal,
    );
    return c.json(result.body, result.status);
  });

  app.delete('/notebook-mounts/:mountId', async c => {
    const actor = getActor(c.req.raw);
    if (!actor) return c.notFound();
    const mountId = c.req.param('mountId');
    if (!/^[a-f0-9-]{36}$/.test(mountId)) return c.body(null, 400);
    await check(c.req);
    return c.json({ detached: notebookMounts.leave(actor, mountId) });
  });
}
