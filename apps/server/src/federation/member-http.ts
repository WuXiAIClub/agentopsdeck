import { Hono } from 'hono';
import { HubMemberRequestError, type AsyncHubMemberRequests } from '../hub/async-member-request.js';
import { ALLOWED_SHARE_HOURS, bindingKey, identifier, principalKey, type Principal } from './foundation.js';
import type { FederationCreationPolicy } from '@agentopsdeck/shared';
import type { MountStore } from './mount-store.js';
import { mountedHttp } from './mounted-http.js';
import { receiverHttp } from './invitation-http.js';
import { sanitizeLayoutName, shape } from './layouts.js';
import { bodyLimit } from 'hono/body-limit';
import { mediaResourceId } from '../messages/media-resource.js';
import type { Recipient } from './invitations.js';
import type { FederationNotebookMountStore } from './notebooks.js';
import { registerNotebookMemberRoutes, type NotebookManagement } from './notebook-member-http.js';

export type ImportPeer = {
  recipient: Recipient;
  dispatch: ReturnType<typeof import('./peer-transport.js').peerDispatch>;
  origin?: string;
  transport?: 'mtls' | 'https-signed';
  dynamic?: boolean;
  label?: string;
};

export type ImportManagement = {
  canAddImport(): boolean;
  clientCertificatePem(): string | undefined;
  addImport(input: {
    bindingId: string;
    nodeId: string;
    subject: string;
    origin: string;
    certificatePem?: string;
    transport?: 'mtls' | 'https-signed';
    label?: string;
  }): { binding: string; nodeId: string; origin: string; transport?: 'mtls' | 'https-signed'; label?: string };
  removeImport(bindingId: string, subject: string): boolean;
};

export type Management = {
  disconnect?(hub: string, snapshot: string[]): boolean;
  withdraw?(hub: string, subject: string | null, ids: string[]): boolean;
  contact?(owner: string, binding: string, hub: string, subject: string, group: string): boolean;
  profiles?(): string[];
  creationInventory?(before: number): ReturnType<import('./creation.js').CreationOffers['inventory']>;
  createOffers?(bindings: string[], profile: string, hours: number): string[] | undefined;
  revokeCreation?(id: string): boolean;
  participation?(binding: string, id: string, change?: { expected: number; enabled: boolean }):
    { version: number; enabled: boolean; available: boolean } | 'conflict' | undefined;
  layoutStatus(): { binding: string; label?: string; sessions: string[]; layouts: { id: string; revision: number; name?: string }[] }[];
  publish(binding: string, id: string, revision: number, input: unknown, name?: string): { id: string; revision: number; name?: string } | undefined;
  shareDeck?(binding: string, input: {
    id?: string;
    revision?: number;
    name?: string;
    hours: number;
    allowParticipation?: boolean;
    content: unknown;
  }): {
    id: string;
    revision: number;
    name?: string;
    grantedCount: number;
    reusedCount: number;
    grants: Array<{ id: string; alias: string; sessionKey: string; state: 'pending' | 'accepted' }>;
  } | undefined;
  list(owner: string): { binding: string; hub: string; subject: string; aliases: string[]; group?: string;
    dynamic?: boolean; label?: string; allowFullProxy?: boolean; creationPolicy?: FederationCreationPolicy;
    shares: { id: string; alias: string; expires: number; state: string; requested?: boolean;
      title?: string; runtime?: string; autoParticipate?: boolean }[] }[];
  localSessions?(): Array<{ sessionKey: string; title: string; runtime: string; updatedAt?: number }>;
  previewShare?(binding: string, sessionKeys: string[], hours: number, allowParticipation?: boolean): {
    binding: string; hub: string; subject: string; hours: number; includesHistory: boolean;
    excludes: readonly string[];
    items: Array<
      | { sessionKey: string; shareable: false; reason: string }
      | { sessionKey: string; shareable: true; title: string; runtime: string; alias?: string;
          existingAccepted: boolean; existingPending: boolean; collaborationAvailable: boolean;
          scope: 'read_only' | 'collaborate' }
    >;
  } | undefined;
  offerSession?(binding: string, sessionKey: string, hours: number,
    options?: { alias?: string; allowParticipation?: boolean; reshare?: { allowReshare?: boolean; maxHops?: number } }): { id: string; alias: string } | undefined;
  offerMountReshare?(ownerActor: Principal, binding: string, mountId: string, hours: number,
    options?: { alias?: string; allowParticipation?: boolean; allowReshare?: boolean; maxHops?: number }):
    { id: string; alias: string; hopChain: string[]; maxHops: number; expires: number } | undefined;
  offer(binding: string, alias: string, hours: number): string | undefined;
  revoke(binding: string, id: string): boolean;
  addRecipientPairing?(input: {
    bindingId: string; hubId: string; subject: string; certificatePem: string; label?: string; allowFullProxy?: boolean;
  }): { binding: string; hub: string; subject: string; label?: string; allowFullProxy?: boolean };
  setRecipientFullProxy?(binding: string, allowFullProxy: boolean): boolean;
  setRecipientCreationPolicy?(binding: string, policy: FederationCreationPolicy | null): boolean;
  removeRecipientPairing?(binding: string): boolean;
  pairingBundle?(): { nodeId: string; origin: string; relayOrigin?: string; certificatePem: string };
  audit?(options: { limit?: number; sessionKey?: string }): import('./audit.js').FederationAuditEntry[];
};

// A separate subrouter: the caller owns the member request lifecycle and the
// optional federation database. No fallback to a default or administrator user.
export function memberHttp(issuer: string, requests: Pick<AsyncHubMemberRequests, 'begin'>,
  mounts: MountStore, dispatch: Parameters<typeof mountedHttp>[2], peers: readonly ImportPeer[] = [],
  management?: Management, localNode?: string, importManagement?: ImportManagement,
  notebookExtras?: { mounts: FederationNotebookMountStore; management?: NotebookManagement | undefined }) {
  identifier(issuer);
  const app = new Hono();
  const actors = new WeakMap<Request, Principal>();
  // Body limits can replace the raw Request after authentication.
  const checks = new WeakMap<object, () => Promise<unknown>>();
  const admins = new WeakSet<Request>();
  const scopedAdmins = new WeakSet<object>();
  const scoped = new WeakMap<object, Principal>();
  app.use('*', async (c, next) => {
    const request = c.req.raw;
    c.header('Cache-Control', 'private, no-store');
    try {
      const authority = await requests.begin(request);
      const hint = request.headers.get('x-agentopsdeck-recovery-scope');
      if (hint !== null && hint !== authority.recoveryScope) return c.body(null, 409);
      actors.set(request, { issuer, subject: identifier(authority.principal.userId) });
      scoped.set(c.req, actors.get(request)!);
      checks.set(c.req, authority.check);
      if (authority.principal.admin) {
        admins.add(request);
        scopedAdmins.add(c.req);
      }
      await next();
      await authority.check();
    } catch (error) {
      const status = error instanceof HubMemberRequestError ? error.status : 503;
      c.res = new Response(null, { status, headers: { 'Cache-Control': 'private, no-store' } });
    } finally {
      actors.delete(request);
      checks.delete(c.req);
      scoped.delete(c.req);
      admins.delete(request);
      scopedAdmins.delete(c.req);
    }
  });
  app.get('/sharing', c => {
    const admin = admins.has(c.req.raw);
    const actor = actors.get(c.req.raw)!;
    const imports = peers
      .filter(p => principalKey(p.recipient.actor) === principalKey(actor))
      .map(p => ({
        binding: p.recipient.binding.bindingId,
        nodeId: p.recipient.binding.nodeId,
        ...(p.origin ? { origin: p.origin } : {}),
        ...(p.transport ? { transport: p.transport } : {}),
        ...(p.label ? { label: p.label } : {}),
        ...(p.dynamic ? { dynamic: true } : {}),
      }));
    return c.json({
      hub: issuer,
      subject: actor.subject,
      node: admin ? localNode : undefined,
      canAddImport: admin && (importManagement?.canAddImport() ?? false),
      canAddRecipient: admin && !!management?.addRecipientPairing,
      imports,
      recipients: admin && management ? management.list(JSON.stringify([issuer, actor.subject])) : [],
    });
  });
  app.get('/pairing/bundle', c => {
    const actor = actors.get(c.req.raw)!;
    const admin = admins.has(c.req.raw);
    const pub = admin ? management?.pairingBundle?.() : undefined;
    const clientCert = admin ? importManagement?.clientCertificatePem() : undefined;
    return c.json({
      hubId: issuer,
      subject: actor.subject,
      ...(pub ? { publisher: pub } : {}),
      ...(clientCert ? { clientCertificatePem: clientCert } : {}),
    });
  });
  app.post('/pairing/imports', bodyLimit({ maxSize: 65536 }), async c => {
    if (!scopedAdmins.has(c.req) && !admins.has(c.req.raw)) return c.body(null, 403);
    if (!importManagement?.canAddImport()) return c.notFound();
    if (!c.req.header('x-agentopsdeck-recovery-scope')) return c.body(null, 409);
    const actor = scoped.get(c.req)!;
    const data = await c.req.json().catch(() => null);
    const transport = data?.transport === 'https-signed' ? 'https-signed' : 'mtls';
    if (!data || typeof data.bindingId !== 'string' || typeof data.nodeId !== 'string'
      || typeof data.origin !== 'string'
      || (transport === 'mtls' && typeof data.certificatePem !== 'string')
      || (data.certificatePem !== undefined && typeof data.certificatePem !== 'string')) return c.body(null, 400);
    await checks.get(c.req)!();
    c.req.raw.signal.throwIfAborted();
    try {
      const added = importManagement.addImport({
        bindingId: data.bindingId,
        nodeId: data.nodeId,
        subject: actor.subject,
        origin: data.origin,
        transport,
        ...(typeof data.certificatePem === 'string' ? { certificatePem: data.certificatePem } : {}),
        ...(typeof data.label === 'string' ? { label: data.label } : {}),
      });
      return c.json(added, 201);
    } catch (error) {
      return c.json({ error: error instanceof Error ? error.message : 'Invalid pairing' }, 400);
    }
  });
  app.delete('/pairing/imports/:binding', async c => {
    if (!scopedAdmins.has(c.req) && !admins.has(c.req.raw)) return c.body(null, 403);
    if (!importManagement) return c.notFound();
    if (!c.req.header('x-agentopsdeck-recovery-scope')) return c.body(null, 409);
    const actor = scoped.get(c.req)!;
    await checks.get(c.req)!();
    c.req.raw.signal.throwIfAborted();
    return importManagement.removeImport(c.req.param('binding'), actor.subject)
      ? c.json({ removed: true }) : c.notFound();
  });
  app.get('/inbox', async c => {
    const actor = actors.get(c.req.raw)!;
    const signal = AbortSignal.any([c.req.raw.signal, AbortSignal.timeout(4000)]);
    const sources = peers.filter(p => principalKey(p.recipient.actor) === principalKey(actor));
    const results = await Promise.all(sources.map(async ({ recipient, dispatch: sendPeer, label }) => {
      const binding = recipient.binding.bindingId;
      try {
        const res = await sendPeer(recipient, '/invitations/pending', signal);
        if (res.status !== 200 || res.redirected) throw Error();
        const data = await res.json() as {
          invitations?: Array<{ id: string; alias: string; expires: number; title?: string; runtime?: string; collaborationAvailable?: boolean }>;
          creationOffers?: Array<{ id: string; profile: string; issued: number; expires: number }>;
        };
        const invitations = Array.isArray(data?.invitations) ? data.invitations
          .filter(row => typeof row?.id === 'string' && /^[a-f0-9-]{36}$/.test(row.id)
            && typeof row.alias === 'string' && Number.isSafeInteger(row.expires))
          .slice(0, 50)
          .map(row => ({
            binding,
            ...(label ? { publisherLabel: label } : {}),
            id: row.id,
            alias: row.alias,
            expires: row.expires,
            ...(typeof row.title === 'string' ? { title: row.title.slice(0, 200) } : {}),
            ...(typeof row.runtime === 'string' ? { runtime: row.runtime.slice(0, 64) } : {}),
            ...(row.collaborationAvailable === true ? { collaborationAvailable: true } : {}),
          })) : [];
        const creationOffers = Array.isArray(data?.creationOffers) ? data.creationOffers
          .filter(row => typeof row?.id === 'string' && /^[a-f0-9-]{36}$/.test(row.id)
            && typeof row.profile === 'string' && Number.isSafeInteger(row.expires))
          .slice(0, 50)
          .map(row => ({
            binding,
            ...(label ? { publisherLabel: label } : {}),
            id: row.id,
            profile: row.profile,
            expires: row.expires,
          })) : [];
        return { binding, online: true, invitations, creationOffers };
      } catch {
        return { binding, online: false, invitations: [], creationOffers: [] };
      }
    }));
    return c.json({
      invitations: results.flatMap(r => r.invitations),
      creationOffers: results.flatMap(r => r.creationOffers),
      offlineBindings: results.filter(r => !r.online).map(r => r.binding),
    });
  });
  app.use('/sharing/*', async (c, next) => {
    if (!management || !admins.has(c.req.raw)) return c.notFound();
    if (!c.req.header('x-agentopsdeck-recovery-scope')) return c.body(null, 409);
    await checks.get(c.req)!();
    c.req.raw.signal.throwIfAborted();
    await next();
  });
  app.post('/sharing/disconnect', bodyLimit({ maxSize: 65536 }), async c => {
    const data = await c.req.json().catch(() => null);
    if (typeof data?.hub !== 'string' || !Array.isArray(data.snapshot)
      || !data.snapshot.every((value: unknown) => typeof value === 'string')) return c.body(null, 400);
    await checks.get(c.req)!();
    c.req.raw.signal.throwIfAborted();
    return management!.disconnect?.(data.hub, data.snapshot) ? c.json({ disconnected: true }) : c.body(null, 409);
  });
  app.post('/sharing/withdraw', bodyLimit({ maxSize: 65536 }), async c => {
    const data = await c.req.json().catch(() => null);
    if (typeof data?.hub !== 'string' || !(data.subject === null || typeof data.subject === 'string')
      || !Array.isArray(data.ids) || !data.ids.length || data.ids.length > 1000
      || !data.ids.every((id: unknown) => typeof id === 'string' && /^[a-f0-9-]{36}$/.test(id)))
      return c.body(null, 400);
    await checks.get(c.req)!();
    c.req.raw.signal.throwIfAborted();
    return management!.withdraw?.(data.hub, data.subject, data.ids) ? c.json({ count: data.ids.length }) : c.body(null, 409);
  });
  app.post('/sharing/contact/:binding', bodyLimit({ maxSize: 4096 }), async c => {
    const data = await c.req.json().catch(() => null);
    if (typeof data?.group !== 'string' || data.group.length > 64 || /[\p{Cc}\p{Cf}]/u.test(data.group))
      return c.body(null, 400);
    await checks.get(c.req)!();
    c.req.raw.signal.throwIfAborted();
    const owner = JSON.stringify([issuer, scoped.get(c.req)!.subject]);
    return management!.contact?.(owner, c.req.param('binding'), data.hub, data.subject, data.group.trim())
      ? c.json({ saved: true }) : c.notFound();
  });
  app.get('/sharing/creation/profiles', c => c.json({ profiles: management!.profiles?.() ?? [] }));
  app.get('/sharing/creation/offers', c => {
    const cursor = c.req.query('before') ?? '0';
    if (!/^(0|[1-9]\d*)$/.test(cursor) || !Number.isSafeInteger(Number(cursor))) return c.body(null, 400);
    return c.json(management!.creationInventory?.(Number(cursor)) ?? { offers: [], next: null });
  });
  app.post('/sharing/creation/offers', bodyLimit({ maxSize: 8192 }), async c => {
    const input = await c.req.json().catch(() => null);
    if (!input || Object.keys(input).sort().join(',') !== 'bindings,hours,profile'
      || !Array.isArray(input.bindings) || !input.bindings.length || input.bindings.length > 32
      || !input.bindings.every((item: unknown) => typeof item === 'string')
      || new Set(input.bindings).size !== input.bindings.length
      || typeof input.profile !== 'string' || ![1, 24].includes(input.hours)) return c.body(null, 400);
    await checks.get(c.req)!();
    c.req.raw.signal.throwIfAborted();
    const offers = management!.createOffers?.(input.bindings, input.profile, input.hours);
    return offers ? c.json({ offers }) : c.notFound();
  });
  app.post('/sharing/creation/retire/:id', c => {
    const id = c.req.param('id');
    return /^[a-f0-9-]{36}$/.test(id) && management!.revokeCreation?.(id) ? c.json({ revoked: true }) : c.notFound();
  });
  app.post('/publishers/:binding/creation/:id/:request', async c => {
    if (!c.req.header('x-agentopsdeck-recovery-scope')) return c.body(null, 409);
    const { binding, id, request } = c.req.param();
    if (![id, request].every(item => /^[a-f0-9-]{36}$/.test(item))) return c.body(null, 400);
    const actor = scoped.get(c.req)!;
    const peer = peers.find(p => p.recipient.binding.bindingId === binding
      && principalKey(p.recipient.actor) === principalKey(actor));
    if (!peer) return c.notFound();
    await checks.get(c.req)!();
    c.req.raw.signal.throwIfAborted();
    const reply = await peer.dispatch(peer.recipient, '/creation/' + id + '/' + request, c.req.raw.signal);
    if (reply.status !== 200) return c.body(null, reply.status === 404 ? 404 : 503);
    const result = await reply.json() as { state: string; grant?: string };
    if (result.state === 'unknown') return c.json({ state: 'unknown' });
    if (result.state !== 'created' || result.grant !== id) return c.body(null, 503);
    const check = checks.get(c.req)!;
    await check();
    const mounted = await receiverHttp(mounts, async () => peer.recipient, peer.dispatch, Date.now, check)
      .request('/invitations/' + id + '/accept', { method: 'POST', signal: c.req.raw.signal });
    if (!mounted.ok) return c.body(null, mounted.status === 404 ? 404 : 503);
    const { mountId } = await mounted.json() as { mountId: string };
    return c.json({ state: 'created', mountId });
  });
  app.get('/layouts', async c => {
    const actor = actors.get(c.req.raw)!;
    const signal = AbortSignal.any([c.req.raw.signal, AbortSignal.timeout(5000)]);
    const sources = peers.filter(p => principalKey(p.recipient.actor) === principalKey(actor));
    const incoming = await Promise.all(sources.map(async ({ recipient, dispatch, label }) => {
      const binding = recipient.binding.bindingId;
      try {
        const result = await dispatch(recipient, '/layouts', signal);
        if (result.status !== 200 || result.redirected) throw Error();
        const rows: unknown = await result.json();
        if (!Array.isArray(rows) || rows.length > 32) throw Error();
        return {
          binding,
          ...(label ? { label } : {}),
          layouts: rows.map(row => {
            if (!row || typeof row.id !== 'string' || !/^[a-f0-9-]{36}$/.test(row.id)
              || !Number.isSafeInteger(row.revision) || row.revision < 1) throw Error();
            const name = sanitizeLayoutName(row.name);
            const pendingInvitations = Array.isArray(row.pendingInvitations)
              ? row.pendingInvitations
                  .filter((id: unknown): id is string => typeof id === 'string' && /^[a-f0-9-]{36}$/.test(id))
                  .slice(0, 16)
              : [];
            return {
              id: row.id,
              revision: row.revision,
              ...(name ? { name } : {}),
              ...(pendingInvitations.length ? { pendingInvitations } : {}),
              content: shape(row.content, grant => mounts.mountedGrant(actor, recipient.binding, grant)),
            };
          }),
        };
      } catch { return { binding, ...(label ? { label } : {}), layouts: [], offline: true }; }
    }));
    return c.json({ incoming, outgoing: admins.has(c.req.raw) && management ? management.layoutStatus() : [] });
  });
  app.post('/sharing/:binding/layouts/:id/:revision', bodyLimit({ maxSize: 65536 }), async c => {
    const { binding, id, revision } = c.req.param();
    if (!/^(new|[a-f0-9-]{36})$/.test(id) || !/^\d{1,9}$/.test(revision)) return c.body(null, 400);
    const input = await c.req.json().catch(() => undefined);
    if (!input || !Object.hasOwn(input, 'content')) return c.body(null, 400);
    const name = typeof input.name === 'string' ? input.name : undefined;
    await checks.get(c.req)!();
    c.req.raw.signal.throwIfAborted();
    try {
      const saved = management!.publish(binding, id, Number(revision), input.content, name);
      return saved ? c.json(saved) : c.body(null, 409);
    } catch { return c.body(null, 400); }
  });
  app.post('/sharing/:binding/share-deck', bodyLimit({ maxSize: 65536 }), async c => {
    if (!management!.shareDeck) return c.notFound();
    const binding = c.req.param('binding');
    const data = await c.req.json().catch(() => null);
    if (!data || typeof data !== 'object' || Array.isArray(data) || !Object.hasOwn(data, 'content')) return c.body(null, 400);
    const hours = data.hours === undefined ? 0 : data.hours;
    if (typeof hours !== 'number' || !ALLOWED_SHARE_HOURS.has(hours)) return c.body(null, 400);
    const id = data.id === undefined ? 'new' : data.id;
    const revision = data.revision === undefined ? 0 : data.revision;
    if (typeof id !== 'string' || !/^(new|[a-f0-9-]{36})$/.test(id)
      || typeof revision !== 'number' || !Number.isSafeInteger(revision) || revision < 0) return c.body(null, 400);
    if (data.name !== undefined && (typeof data.name !== 'string' || data.name.trim().length > 80 || /[\p{Cc}\p{Cf}]/u.test(data.name)))
      return c.body(null, 400);
    await checks.get(c.req)!();
    c.req.raw.signal.throwIfAborted();
    try {
      const result = management!.shareDeck(binding, {
        id,
        revision,
        ...(typeof data.name === 'string' && data.name.trim() ? { name: data.name.trim() } : {}),
        hours,
        allowParticipation: data.allowParticipation === true,
        content: data.content,
      });
      return result ? c.json(result, id === 'new' ? 201 : 200) : c.body(null, 409);
    } catch { return c.body(null, 400); }
  });
  app.get('/sharing/sessions', c => {
    return c.json({ sessions: management!.localSessions?.() ?? [] });
  });
  app.post('/sharing/preview', bodyLimit({ maxSize: 32768 }), async c => {
    const data = await c.req.json().catch(() => null);
    if (!data || typeof data.binding !== 'string' || !Array.isArray(data.sessionKeys)
      || !data.sessionKeys.length || data.sessionKeys.length > 32
      || !data.sessionKeys.every((k: unknown) => typeof k === 'string')
      || typeof data.hours !== 'number' || !ALLOWED_SHARE_HOURS.has(data.hours)) return c.body(null, 400);
    await checks.get(c.req)!();
    c.req.raw.signal.throwIfAborted();
    const preview = management!.previewShare?.(
      data.binding,
      data.sessionKeys,
      data.hours,
      data.allowParticipation === true,
    );
    return preview ? c.json(preview) : c.notFound();
  });
  app.post('/sharing/:binding/offer-session', bodyLimit({ maxSize: 8192 }), async c => {
    const binding = c.req.param('binding');
    const data = await c.req.json().catch(() => null);
    if (!data || typeof data.sessionKey !== 'string' || typeof data.hours !== 'number' || !ALLOWED_SHARE_HOURS.has(data.hours)) return c.body(null, 400);
    await checks.get(c.req)!();
    c.req.raw.signal.throwIfAborted();
    const reshareInput = data.reshare && typeof data.reshare === 'object' && !Array.isArray(data.reshare)
      ? data.reshare as { allowReshare?: unknown; maxHops?: unknown }
      : undefined;
    const offered = management!.offerSession?.(binding, data.sessionKey, data.hours, {
      ...(typeof data.alias === 'string' && data.alias.trim() ? { alias: data.alias.trim() } : {}),
      allowParticipation: data.allowParticipation === true,
      ...(reshareInput?.allowReshare === true
        ? {
            reshare: {
              allowReshare: true,
              ...(typeof reshareInput.maxHops === 'number' && Number.isSafeInteger(reshareInput.maxHops)
                ? { maxHops: reshareInput.maxHops }
                : {}),
            },
          }
        : {}),
    });
    return offered ? c.json(offered, 201) : c.notFound();
  });
  app.post('/sharing/:binding/reshare', bodyLimit({ maxSize: 8192 }), async c => {
    if (!management!.offerMountReshare) return c.notFound();
    const binding = c.req.param('binding');
    const actor = scoped.get(c.req)!;
    const data = await c.req.json().catch(() => null);
    if (!data || typeof data.mountId !== 'string' || !/^[a-f0-9-]{36}$/.test(data.mountId)
      || typeof data.hours !== 'number' || !ALLOWED_SHARE_HOURS.has(data.hours)) return c.body(null, 400);
    await checks.get(c.req)!();
    c.req.raw.signal.throwIfAborted();
    const offered = management!.offerMountReshare(actor, binding, data.mountId, data.hours, {
      ...(typeof data.alias === 'string' && data.alias.trim() ? { alias: data.alias.trim() } : {}),
      allowParticipation: data.allowParticipation === true,
      allowReshare: data.allowReshare === true,
      ...(typeof data.maxHops === 'number' && Number.isSafeInteger(data.maxHops) ? { maxHops: data.maxHops } : {}),
    });
    return offered ? c.json(offered, 201) : c.json({ error: 'Reshare denied or mount unavailable' }, 403);
  });
  app.post('/sharing/pairing/recipients', bodyLimit({ maxSize: 65536 }), async c => {
    if (!management!.addRecipientPairing) return c.notFound();
    const data = await c.req.json().catch(() => null);
    if (!data || typeof data.bindingId !== 'string' || typeof data.hubId !== 'string'
      || typeof data.subject !== 'string' || typeof data.certificatePem !== 'string') return c.body(null, 400);
    await checks.get(c.req)!();
    c.req.raw.signal.throwIfAborted();
    try {
      const added = management!.addRecipientPairing({
        bindingId: data.bindingId,
        hubId: data.hubId,
        subject: data.subject,
        certificatePem: data.certificatePem,
        allowFullProxy: data.allowFullProxy === true,
        ...(typeof data.label === 'string' ? { label: data.label } : {}),
      });
      return c.json(added, 201);
    } catch (error) {
      return c.json({ error: error instanceof Error ? error.message : 'Invalid recipient pairing' }, 400);
    }
  });
  app.patch('/sharing/pairing/recipients/:binding/proxy', bodyLimit({ maxSize: 4096 }), async c => {
    if (!management!.setRecipientFullProxy) return c.notFound();
    const data = await c.req.json().catch(() => null);
    if (!data || typeof data.allowFullProxy !== 'boolean') return c.body(null, 400);
    await checks.get(c.req)!();
    c.req.raw.signal.throwIfAborted();
    const binding = c.req.param('binding');
    return management!.setRecipientFullProxy(binding, data.allowFullProxy)
      ? c.json({ binding, allowFullProxy: data.allowFullProxy })
      : c.notFound();
  });
  app.patch('/sharing/pairing/recipients/:binding/creation-policy', bodyLimit({ maxSize: 8192 }), async c => {
    if (!management!.setRecipientCreationPolicy) return c.notFound();
    const data = await c.req.json().catch(() => null) as { policy?: FederationCreationPolicy | null } | null;
    if (!data || (data.policy !== null && (typeof data.policy !== 'object' || Array.isArray(data.policy)))) {
      return c.json({ error: 'Invalid creation policy payload' }, 400);
    }
    await checks.get(c.req)!();
    c.req.raw.signal.throwIfAborted();
    const binding = c.req.param('binding');
    return management!.setRecipientCreationPolicy(binding, data.policy ?? null)
      ? c.json({ binding, creationPolicy: data.policy ?? null })
      : c.notFound();
  });
  app.get('/publishers/:binding/creation/capabilities', async c => {
    const actor = actors.get(c.req.raw)!;
    const binding = c.req.param('binding');
    const peer = peers.find(p => p.recipient.binding.bindingId === binding && principalKey(p.recipient.actor) === principalKey(actor));
    if (!peer) return c.notFound();
    const reply = await peer.dispatch(peer.recipient, '/creation/capabilities', c.req.raw.signal);
    if (!reply.ok) return c.json({ enabled: false });
    const data = await reply.json().catch(() => ({ enabled: false }));
    return c.json(data);
  });
  app.post('/publishers/:binding/creation/direct', bodyLimit({ maxSize: 8192 }), async c => {
    const actor = actors.get(c.req.raw)!;
    const binding = c.req.param('binding');
    const body = await c.req.json().catch(() => null) as Record<string, unknown> | null;
    if (!body || typeof body !== 'object' || Array.isArray(body)) return c.json({ error: 'Invalid payload' }, 400);
    const peer = peers.find(p => p.recipient.binding.bindingId === binding && principalKey(p.recipient.actor) === principalKey(actor));
    if (!peer) return c.notFound();
    await checks.get(c.req)!();
    const reply = await peer.dispatch(peer.recipient, '/creation/direct', c.req.raw.signal, body);
    const data = await reply.json().catch(() => ({})) as Record<string, unknown>;
    if (!reply.ok) return c.json(data, reply.status as 400 | 403 | 404 | 409 | 429 | 502);
    if (data.state === 'created' && typeof data.grant === 'string' && typeof data.alias === 'string') {
      const mountId = mounts.attach(actor, peer.recipient.binding, data.grant, {
        nodeId: peer.recipient.binding.nodeId,
        kind: 'session',
        alias: identifier(data.alias),
      });
      return c.json({ ...data, mountId }, 201);
    }
    return c.json(data, reply.status as 200 | 202);
  });
  app.delete('/sharing/pairing/recipients/:binding', async c => {
    if (!management!.removeRecipientPairing) return c.notFound();
    await checks.get(c.req)!();
    c.req.raw.signal.throwIfAborted();
    return management!.removeRecipientPairing(c.req.param('binding')) ? c.json({ removed: true }) : c.notFound();
  });
  app.post('/sharing/:binding/offer/:alias/:hours', c => {
    const { binding, alias, hours } = c.req.param();
    if (!['0', '1', '24', '168', '720'].includes(hours)) return c.body(null, 400);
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
  app.post('/mounts/:mount/request-access', async c => {
    if (!c.req.header('x-agentopsdeck-recovery-scope')) return c.body(null, 409);
    const actor = scoped.get(c.req)!;
    const mount = c.req.param('mount');
    if (!/^[a-f0-9-]{36}$/.test(mount)) return c.body(null, 400);
    const signal = AbortSignal.any([c.req.raw.signal, AbortSignal.timeout(4000)]);
    let hadError = false;
    for (const target of mounts.sources(actor, mount)) {
      const peer = peers.find(p => bindingKey(p.recipient.binding) === bindingKey(target.binding)
        && principalKey(p.recipient.actor) === principalKey(actor));
      if (!peer) continue;
      await checks.get(c.req)!();
      signal.throwIfAborted();
      try {
        const reply = await peer.dispatch(peer.recipient, '/sessions/' + target.grantId + '/request-access', signal);
        await reply.body?.cancel();
        if (reply.status === 204) return c.json({ requested: true });
        if (reply.status !== 404) hadError = true;
      } catch {
        hadError = true;
      }
    }
    return hadError ? c.body(null, 503) : c.notFound();
  });
  app.get('/mounts/:mount/meta', async c => {
    const actor = actors.get(c.req.raw)!;
    const mount = c.req.param('mount');
    if (!/^[a-f0-9-]{36}$/.test(mount)) return c.body(null, 400);
    const signal = AbortSignal.any([c.req.raw.signal, AbortSignal.timeout(8000)]);
    let hadTransient = false;
    for (const target of mounts.sources(actor, mount)) {
      const peer = peers.find(p => bindingKey(p.recipient.binding) === bindingKey(target.binding)
        && principalKey(p.recipient.actor) === principalKey(actor));
      if (!peer) continue;
      try {
        const reply = await peer.dispatch(peer.recipient, '/sessions/' + target.grantId + '/meta', signal);
        if (reply.status !== 200) {
          if (reply.status >= 500 || reply.status === 408 || reply.status === 429) hadTransient = true;
          await reply.body?.cancel();
          continue;
        }
        const data = await reply.json() as Record<string, unknown>;
        return c.json({
          publisher: target.binding.bindingId,
          ...(peer.label ? { publisherLabel: peer.label } : {}),
          alias: target.resource.alias,
          ...(typeof data.title === 'string' ? { title: data.title.slice(0, 200) } : {}),
          ...(typeof data.runtime === 'string' ? { runtime: data.runtime.slice(0, 64) } : {}),
          collaborationEnabled: data.collaborationEnabled === true,
          collaborationAvailable: data.collaborationAvailable === true,
        });
      } catch { hadTransient = true; }
    }
    return hadTransient ? c.body(null, 503) : c.notFound();
  });
  app.get('/mounts/:mount/participation', async c => {
    const actor = actors.get(c.req.raw)!;
    const mount = c.req.param('mount');
    const sources = mounts.sources(actor, mount);
    const signal = AbortSignal.any([c.req.raw.signal, AbortSignal.timeout(8000)]);
    let hadTransient = false;
    for (const target of sources) {
      const peer = peers.find(p => bindingKey(p.recipient.binding) === bindingKey(target.binding)
        && principalKey(p.recipient.actor) === principalKey(actor));
      if (!peer) continue;
      try {
        const reply = await peer.dispatch(peer.recipient, '/sessions/' + target.grantId + '/participation', signal);
        if (reply.status !== 200) {
          if (reply.status >= 500 || reply.status === 408 || reply.status === 429) hadTransient = true;
          await reply.body?.cancel();
          continue;
        }
        const { version, budget } = await reply.json() as { version: number;
          budget?: { payer: string; remaining: number; turnsPerDay: number } };
        if (budget !== undefined && (!budget || typeof budget.payer !== 'string'
          || !/^[a-zA-Z0-9_-][a-zA-Z0-9_.:-]{0,127}$/.test(budget.payer)
          || !Number.isSafeInteger(budget.remaining) || !Number.isSafeInteger(budget.turnsPerDay)
          || budget.remaining < 0 || budget.turnsPerDay < 1 || budget.remaining > budget.turnsPerDay)) continue;
        if (Number.isSafeInteger(version) && version > 0)
          return c.json({ source: target.binding.bindingId, grant: target.grantId, version,
            ...(budget ? { budget: { payer: budget.payer, remaining: budget.remaining, turnsPerDay: budget.turnsPerDay } } : {}) });
      } catch { hadTransient = true; }
    }
    return hadTransient ? c.body(null, 503) : c.json({ version: 0 });
  });
  app.get('/mounts/:mount/receipts/:binding/:grant/:request', async c => {
    const actor = scoped.get(c.req)!;
    const { mount, binding, grant, request } = c.req.param();
    if (![grant, request].every(id => /^[a-f0-9-]{36}$/.test(id))) return c.body(null, 400);
    const target = mounts.sources(actor, mount).find(s => s.binding.bindingId === binding && s.grantId === grant);
    if (!target) return c.notFound();
    const peer = peers.find(p => bindingKey(p.recipient.binding) === bindingKey(target.binding)
      && principalKey(p.recipient.actor) === principalKey(actor));
    if (!peer) return c.notFound();
    const response = await peer.dispatch(peer.recipient, '/sessions/' + grant + '/receipts/' + request, c.req.raw.signal);
    if (response.status !== 200) return c.body(null, response.status === 404 ? 404 : 503);
    const { state } = await response.json() as { state: string };
    if (!['queued', 'dispatching', 'accepted', 'blocked', 'outcome_unknown'].includes(state)) return c.body(null, 503);
    return c.json({ state });
  });
  app.get('/audit', c => {
    if (!scopedAdmins.has(c.req) && !admins.has(c.req.raw)) return c.body(null, 403);
    const rawLimit = Number(c.req.query('limit') ?? '50');
    const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(200, Math.trunc(rawLimit))) : 50;
    const sessionKey = c.req.query('sessionKey') || undefined;
    return c.json({ entries: management?.audit?.({ limit, ...(sessionKey ? { sessionKey } : {}) }) ?? [] });
  });
  const safePeerResponseHeaders = (rawType: string | null | undefined, cacheControl: string): Record<string, string> => {
    const normalized = (rawType || 'application/octet-stream').split(';', 1)[0]!.trim().toLowerCase();
    const safeInline = new Set([
      'image/png', 'image/jpeg', 'image/webp', 'image/gif',
      'application/json', 'text/plain', 'text/markdown', 'text/csv',
      'application/pdf', 'video/mp4', 'video/webm',
      'audio/mpeg', 'audio/wav', 'audio/ogg', 'audio/webm',
    ]);
    if (safeInline.has(normalized)) {
      return {
        'content-type': rawType || normalized,
        ...(normalized === 'application/pdf' ? { 'content-security-policy': 'sandbox' } : {}),
        'x-content-type-options': 'nosniff',
        'cache-control': cacheControl,
      };
    }
    return {
      'content-type': 'application/octet-stream',
      'content-disposition': 'attachment',
      'content-security-policy': 'sandbox',
      'x-content-type-options': 'nosniff',
      'cache-control': cacheControl,
    };
  };
  app.all('/proxy/:binding/*', bodyLimit({ maxSize: Math.floor(5.5 * 1024 * 1024) }), async c => {
    const method = c.req.method.toUpperCase();
    if (!['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE'].includes(method)) return c.body(null, 405);
    const binding = c.req.param('binding');
    if (!/^[a-zA-Z0-9_-][a-zA-Z0-9_.:-]{0,255}$/.test(binding)) return c.body(null, 400);
    const actor = scoped.get(c.req) ?? actors.get(c.req.raw);
    if (!actor) return c.body(null, 401);
    if (!scopedAdmins.has(c.req) && !admins.has(c.req.raw)) return c.body(null, 403);
    if (method !== 'GET' && method !== 'HEAD') {
      if (!c.req.header('x-agentopsdeck-recovery-scope')) return c.body(null, 409);
      await checks.get(c.req)?.();
      c.req.raw.signal.throwIfAborted();
    }
    const peer = peers.find(p => p.recipient.binding.bindingId === binding
      && principalKey(p.recipient.actor) === principalKey(actor));
    if (!peer) return c.notFound();
    const url = new URL(c.req.url);
    const rawTail = url.pathname.replace(/^\/proxy\/[^/]+/, '');
    const targetPath = (rawTail.startsWith('/') ? rawTail : '/' + rawTail) + url.search;
    if (!targetPath.startsWith('/api/')) return c.body(null, 403);
    const contentType = c.req.header('content-type');
    const rawIfNoneMatch = c.req.header('if-none-match');
    const ifNoneMatch = rawIfNoneMatch && rawIfNoneMatch.length <= 256 && !/[\r\n\0]/.test(rawIfNoneMatch) ? rawIfNoneMatch : undefined;
    const historyDelta = c.req.header('x-agentopsdeck-history-delta') === '1' ? '1' : undefined;
    let bodyBase64: string | undefined;
    if (method !== 'GET' && method !== 'HEAD') {
      const buf = new Uint8Array(await c.req.arrayBuffer());
      if (buf.byteLength > 0) bodyBase64 = Buffer.from(buf).toString('base64');
    }
    const reply = await peer.dispatch(peer.recipient, '/hub-proxy', AbortSignal.any([c.req.raw.signal, AbortSignal.timeout(60000)]), {
      method,
      path: targetPath,
      sender: { label: actor.subject },
      ...(contentType ? { contentType } : {}),
      ...(ifNoneMatch ? { ifNoneMatch } : {}),
      ...(historyDelta ? { historyDelta } : {}),
      ...(bodyBase64 ? { bodyBase64 } : {}),
    });
    const resBytes = reply.status === 204 || reply.status === 304 || method === 'HEAD' ? null : new Uint8Array(await reply.arrayBuffer());
    const outHeaders = safePeerResponseHeaders(reply.headers.get('content-type'), 'private, no-store');
    const disposition = reply.headers.get('content-disposition');
    if (disposition && disposition.length <= 512 && !/[\r\n\0]/.test(disposition)) {
      if (outHeaders['content-disposition'] === 'attachment' && /^attachment\b/i.test(disposition)) {
        outHeaders['content-disposition'] = disposition;
      } else if (!outHeaders['content-disposition'] && /^(attachment|inline)\b/i.test(disposition)) {
        outHeaders['content-disposition'] = disposition;
      }
    }
    if (resBytes !== null) {
      outHeaders['content-length'] = String(resBytes.byteLength);
    } else if (method === 'HEAD') {
      const contentLength = reply.headers.get('content-length');
      if (contentLength && /^\d+$/.test(contentLength)) outHeaders['content-length'] = contentLength;
    }
    for (const h of ['etag', 'x-agentopsdeck-history-meta', 'x-agentopsdeck-history-delta', 'x-agentopsdeck-artifact-approval', 'x-agentopsdeck-source-approval', 'x-agentopsdeck-source-error']) {
      const val = reply.headers.get(h);
      const maxLen = h === 'x-agentopsdeck-history-meta' ? 4096 : 256;
      if (val && val.length <= maxLen && !/[\r\n\0]/.test(val)) outHeaders[h] = val;
    }
    return new Response(resBytes, {
      status: reply.status,
      headers: outHeaders,
    });
  });
  const rewriteSnapshotMessages = (mount: string, messages: Array<Record<string, unknown>>) =>
    messages.map(msg => {
      const msgId = typeof msg.id === 'string' ? msg.id : '';
      const mediaList = Array.isArray(msg.media) ? msg.media : undefined;
      const nextMedia = mediaList && msgId
        ? mediaList.map(item => {
            if (!item || typeof item !== 'object') return item;
            const rec = item as Record<string, unknown>;
            if (typeof rec.url === 'string' && rec.url.startsWith('/api/')) {
              return {
                ...rec,
                url: `/api/hub/v1/federation/mounts/${mount}/media/${encodeURIComponent(msgId)}/${mediaResourceId(rec.url)}`,
              };
            }
            return item;
          })
        : mediaList;
      return {
        ...msg,
        sessionKey: `federated:${mount}`,
        ...(nextMedia !== undefined ? { media: nextMedia } : {}),
      };
    });
  const normalizeParticipation = (bindingId: string, raw: unknown) => {
    if (raw === undefined) return undefined;
    if (raw === null) return null;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
    const rec = raw as { grant?: unknown; version?: unknown; budget?: { payer?: unknown; remaining?: unknown; turnsPerDay?: unknown } };
    if (typeof rec.grant !== 'string' || !/^[a-f0-9-]{36}$/.test(rec.grant)
      || typeof rec.version !== 'number' || !Number.isSafeInteger(rec.version) || rec.version < 1) {
      return undefined;
    }
    let budget: { payer: string; remaining: number; turnsPerDay: number } | undefined;
    if (rec.budget !== undefined) {
      const b = rec.budget;
      if (!b || typeof b.payer !== 'string'
        || !/^[a-zA-Z0-9_-][a-zA-Z0-9_.:-]{0,127}$/.test(b.payer)
        || typeof b.remaining !== 'number' || !Number.isSafeInteger(b.remaining)
        || typeof b.turnsPerDay !== 'number' || !Number.isSafeInteger(b.turnsPerDay)
        || b.remaining < 0 || b.turnsPerDay < 1 || b.remaining > b.turnsPerDay) {
        return undefined;
      }
      budget = { payer: b.payer, remaining: b.remaining, turnsPerDay: b.turnsPerDay };
    }
    return {
      source: bindingId,
      grant: rec.grant,
      version: rec.version,
      ...(budget ? { budget } : {}),
    };
  };
  app.get('/mounts/:mount/snapshot', async c => {
    const actor = actors.get(c.req.raw)!;
    const mount = c.req.param('mount');
    if (!/^[a-f0-9-]{36}$/.test(mount)) return c.body(null, 400);
    const rawSince = c.req.query('since');
    const sinceQuery = rawSince && /^[a-f0-9]{16,64}$/.test(rawSince) ? `?since=${rawSince}` : '';
    const signal = AbortSignal.any([c.req.raw.signal, AbortSignal.timeout(12000)]);
    let hadTransient = false;
    for (const target of mounts.sources(actor, mount)) {
      const peer = peers.find(p => bindingKey(p.recipient.binding) === bindingKey(target.binding)
        && principalKey(p.recipient.actor) === principalKey(actor));
      if (!peer) continue;
      try {
        const reply = await peer.dispatch(peer.recipient, `/sessions/${target.grantId}/snapshot${sinceQuery}`, signal);
        if (reply.status !== 200) {
          if (reply.status >= 500 || reply.status === 408 || reply.status === 429) hadTransient = true;
          await reply.body?.cancel();
          continue;
        }
        const data = await reply.json() as {
          revision?: number;
          etag?: string;
          unchanged?: boolean;
          session?: Record<string, unknown>;
          messages?: Array<Record<string, unknown>>;
          running?: boolean;
          activeRunId?: string;
          capabilities?: { attachments: boolean; compact: boolean; interrupt: boolean };
          participation?: unknown;
        };
        const participation = normalizeParticipation(target.binding.bindingId, data.participation);
        if (data.unchanged === true) {
          return c.json({
            revision: data.revision ?? 0,
            ...(typeof data.etag === 'string' ? { etag: data.etag } : {}),
            unchanged: true,
            running: data.running === true,
            ...(typeof data.activeRunId === 'string' ? { activeRunId: data.activeRunId } : {}),
            capabilities: data.capabilities ?? { attachments: false, compact: false, interrupt: true },
            ...(participation !== undefined ? { participation } : {}),
          });
        }
        const rewritten = rewriteSnapshotMessages(mount, data.messages ?? []);
        return c.json({
          revision: data.revision ?? 0,
          ...(typeof data.etag === 'string' ? { etag: data.etag } : {}),
          session: data.session ?? null,
          messages: rewritten,
          running: data.running === true,
          ...(typeof data.activeRunId === 'string' ? { activeRunId: data.activeRunId } : {}),
          capabilities: data.capabilities ?? { attachments: false, compact: false, interrupt: true },
          ...(participation !== undefined ? { participation } : {}),
        });
      } catch { hadTransient = true; }
    }
    return hadTransient ? c.body(null, 503) : c.notFound();
  });
  app.get('/mounts/:mount/stream', async c => {
    const actor = actors.get(c.req.raw)!;
    const check = checks.get(c.req);
    const mount = c.req.param('mount');
    if (!/^[a-f0-9-]{36}$/.test(mount)) return c.body(null, 400);
    const rawSince = c.req.query('since');
    const sinceQuery = rawSince && /^[a-f0-9]{16,64}$/.test(rawSince) ? `?since=${rawSince}` : '';
    let hadTransient = false;
    for (const target of mounts.sources(actor, mount)) {
      const peer = peers.find(p => bindingKey(p.recipient.binding) === bindingKey(target.binding)
        && principalKey(p.recipient.actor) === principalKey(actor));
      if (!peer) continue;
      try {
        const reply = await peer.dispatch(peer.recipient, `/sessions/${target.grantId}/stream${sinceQuery}`, c.req.raw.signal);
        if (reply.status !== 200 || !reply.body) {
          if (reply.status >= 500 || reply.status === 408 || reply.status === 429) hadTransient = true;
          await reply.body?.cancel();
          continue;
        }
        const ct = reply.headers.get('content-type') ?? '';
        if (!ct.toLowerCase().startsWith('text/event-stream')) {
          await reply.body.cancel();
          continue;
        }
        const upstream = reply.body.getReader();
        const decoder = new TextDecoder();
        const encoder = new TextEncoder();
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            let buffer = '';
            let stopped = false;
            const finish = () => {
              if (!stopped) {
                stopped = true;
                upstream.cancel().catch(() => undefined);
                try { controller.close(); } catch { /* already closed */ }
              }
            };
            const send = (frame: string) => {
              if (stopped) return false;
              try { controller.enqueue(encoder.encode(frame)); return true; } catch { finish(); return false; }
            };
            const onAbort = () => finish();
            c.req.raw.signal.addEventListener('abort', onAbort, { once: true });
            void (async () => {
              try {
                while (!stopped && !c.req.raw.signal.aborted) {
                  const { done, value } = await upstream.read();
                  if (done) break;
                  buffer += decoder.decode(value, { stream: true });
                  let idx: number;
                  while ((idx = buffer.indexOf('\n\n')) !== -1) {
                    const block = buffer.slice(0, idx);
                    buffer = buffer.slice(idx + 2);
                    if (!block) continue;
                    try { await check?.(); } catch {
                      send('event: revoked\ndata: {}\n\n');
                      finish();
                      return;
                    }
                    if (block.startsWith(':')) {
                      if (!send(block + '\n\n')) return;
                      continue;
                    }
                    let eventName = 'message';
                    const dataLines: string[] = [];
                    for (const line of block.split('\n')) {
                      if (line.startsWith('event:')) eventName = line.slice(6).trim();
                      else if (line.startsWith('data:')) dataLines.push(line.slice(5).trimStart());
                    }
                    if ((eventName === 'delta' || eventName === 'status') && dataLines.length > 0) {
                      try {
                        const parsed = JSON.parse(dataLines.join('\n')) as Record<string, unknown>;
                        if (eventName === 'delta' && Array.isArray(parsed.upsert)) {
                          parsed.upsert = rewriteSnapshotMessages(mount, parsed.upsert as Array<Record<string, unknown>>);
                        }
                        if (parsed.participation !== undefined) {
                          const normalized = normalizeParticipation(target.binding.bindingId, parsed.participation);
                          if (normalized !== undefined) parsed.participation = normalized;
                          else delete parsed.participation;
                        }
                        if (!send(`event: ${eventName}\ndata: ${JSON.stringify(parsed)}\n\n`)) return;
                        continue;
                      } catch {
                        if (!send('event: reset\ndata: {}\n\n')) return;
                        finish();
                        return;
                      }
                    }
                    if (!send(block + '\n\n')) return;
                    if (eventName === 'revoked' || eventName === 'reset') {
                      finish();
                      return;
                    }
                  }
                }
              } catch {
                /* Upstream closed or aborted; client reconnects. */
              } finally {
                c.req.raw.signal.removeEventListener('abort', onAbort);
                finish();
              }
            })();
          },
          cancel() {
            upstream.cancel().catch(() => undefined);
          },
        });
        return new Response(stream, {
          status: 200,
          headers: {
            'content-type': 'text/event-stream; charset=utf-8',
            'cache-control': 'private, no-store, no-transform',
            'x-accel-buffering': 'no',
          },
        });
      } catch { hadTransient = true; }
    }
    return hadTransient ? c.body(null, 503) : c.notFound();
  });
  app.get('/mounts/:mount/detail/:messageId', async c => {
    const actor = actors.get(c.req.raw)!;
    const { mount, messageId } = c.req.param();
    if (!/^[a-f0-9-]{36}$/.test(mount) || !messageId) return c.body(null, 400);
    const signal = AbortSignal.any([c.req.raw.signal, AbortSignal.timeout(8000)]);
    for (const target of mounts.sources(actor, mount)) {
      const peer = peers.find(p => bindingKey(p.recipient.binding) === bindingKey(target.binding)
        && principalKey(p.recipient.actor) === principalKey(actor));
      if (!peer) continue;
      try {
        const reply = await peer.dispatch(peer.recipient, `/sessions/${target.grantId}/detail/${encodeURIComponent(messageId)}`, signal);
        if (reply.status !== 200) { await reply.body?.cancel(); continue; }
        const data = await reply.json() as { message?: Record<string, unknown>; updatedAt?: number };
        if (data.message && typeof data.message === 'object') {
          data.message.sessionKey = `federated:${mount}`;
        }
        return c.json(data);
      } catch { /* Try next source if available. */ }
    }
    return c.notFound();
  });
  app.get('/mounts/:mount/media/:messageId/:resourceId', async c => {
    const actor = actors.get(c.req.raw)!;
    const { mount, messageId, resourceId } = c.req.param();
    if (!/^[a-f0-9-]{36}$/.test(mount) || !messageId || !/^[a-f0-9]{64}$/.test(resourceId)) return c.body(null, 400);
    const ifNoneMatch = c.req.header('if-none-match')?.trim();
    const etagMatch = ifNoneMatch ? /^"?([a-f0-9]{16,64})"?$/.exec(ifNoneMatch) : null;
    const etagQuery = etagMatch?.[1] ? `?etag=${etagMatch[1]}` : '';
    const signal = AbortSignal.any([c.req.raw.signal, AbortSignal.timeout(10000)]);
    for (const target of mounts.sources(actor, mount)) {
      const peer = peers.find(p => bindingKey(p.recipient.binding) === bindingKey(target.binding)
        && principalKey(p.recipient.actor) === principalKey(actor));
      if (!peer) continue;
      try {
        const reply = await peer.dispatch(peer.recipient, `/sessions/${target.grantId}/media/${encodeURIComponent(messageId)}/${resourceId}${etagQuery}`, signal);
        const etag = reply.headers.get('etag');
        if (reply.status === 304) {
          await reply.body?.cancel();
          return new Response(null, {
            status: 304,
            headers: {
              ...(etag ? { etag } : {}),
              'cache-control': 'private, max-age=300, must-revalidate',
            },
          });
        }
        if (reply.status !== 200) { await reply.body?.cancel(); continue; }
        const bytes = new Uint8Array(await reply.arrayBuffer());
        return new Response(bytes, {
          status: 200,
          headers: {
            ...safePeerResponseHeaders(reply.headers.get('content-type'), 'private, max-age=300, must-revalidate'),
            ...(etag ? { etag } : {}),
          },
        });
      } catch { /* Try next source if available. */ }
    }
    return c.notFound();
  });
  app.get('/mounts/:mount/models', async c => {
    const actor = actors.get(c.req.raw)!;
    const mount = c.req.param('mount');
    if (!/^[a-f0-9-]{36}$/.test(mount)) return c.body(null, 400);
    const signal = AbortSignal.any([c.req.raw.signal, AbortSignal.timeout(10000)]);
    for (const target of mounts.sources(actor, mount)) {
      const peer = peers.find(p => bindingKey(p.recipient.binding) === bindingKey(target.binding)
        && principalKey(p.recipient.actor) === principalKey(actor));
      if (!peer) continue;
      try {
        const reply = await peer.dispatch(peer.recipient, `/sessions/${target.grantId}/models`, signal);
        if (reply.status !== 200) { await reply.body?.cancel(); continue; }
        return c.json(await reply.json());
      } catch { /* Try next source. */ }
    }
    return c.notFound();
  });
  app.patch('/mounts/:mount/settings', bodyLimit({ maxSize: 64 * 1024 }), async c => {
    if (!c.req.header('x-agentopsdeck-recovery-scope')) return c.body(null, 409);
    const actor = scoped.get(c.req)!;
    const data = await c.req.json().catch(() => null) as Record<string, unknown> | null;
    if (!data
      || typeof data.source !== 'string'
      || typeof data.grant !== 'string'
      || typeof data.requestId !== 'string' || !/^[a-f0-9-]{36}$/.test(data.requestId)
      || !Number.isSafeInteger(data.version) || (data.version as number) < 1
      || !data.payload || typeof data.payload !== 'object' || Array.isArray(data.payload)) {
      return c.body(null, 400);
    }
    await checks.get(c.req)!();
    c.req.raw.signal.throwIfAborted();
    const target = mounts.sources(actor, c.req.param('mount')).find(s =>
      s.binding.bindingId === data.source && s.grantId === data.grant);
    if (!target) return c.notFound();
    const peer = peers.find(p => bindingKey(p.recipient.binding) === bindingKey(target.binding)
      && principalKey(p.recipient.actor) === principalKey(actor));
    if (!peer) return c.notFound();
    const reply = await peer.dispatch(peer.recipient, `/sessions/${target.grantId}/settings`, AbortSignal.any([c.req.raw.signal, AbortSignal.timeout(15000)]), {
      requestId: data.requestId,
      version: data.version,
      payload: data.payload,
      sender: { label: actor.subject },
    });
    const bytes = new Uint8Array(await reply.arrayBuffer());
    return new Response(bytes, {
      status: reply.status,
      headers: safePeerResponseHeaders(reply.headers.get('content-type') || 'application/json', 'private, no-store'),
    });
  });
  app.get('/mounts/:mount/resource/:kind', async c => {
    const actor = actors.get(c.req.raw)!;
    const { mount, kind } = c.req.param();
    const allowedReads = new Set(['token-usage', 'files', 'skills', 'goal', 'guidance', 'interactions', 'automation']);
    if (!/^[a-f0-9-]{36}$/.test(mount) || !allowedReads.has(kind)) return c.body(null, 400);
    const search = new URL(c.req.url).search;
    const safeSearch = search && /^\?[a-zA-Z0-9_=&.%-]{0,512}$/.test(search) ? search : '';
    const signal = AbortSignal.any([c.req.raw.signal, AbortSignal.timeout(10000)]);
    for (const target of mounts.sources(actor, mount)) {
      const peer = peers.find(p => bindingKey(p.recipient.binding) === bindingKey(target.binding)
        && principalKey(p.recipient.actor) === principalKey(actor));
      if (!peer) continue;
      try {
        const reply = await peer.dispatch(peer.recipient, `/sessions/${target.grantId}/resource/${kind}${safeSearch}`, signal);
        const bytes = new Uint8Array(await reply.arrayBuffer());
        if (reply.status === 404) continue;
        return new Response(bytes, {
          status: reply.status,
          headers: safePeerResponseHeaders(reply.headers.get('content-type') || 'application/json', 'private, no-store'),
        });
      } catch { /* Try next source. */ }
    }
    return c.notFound();
  });
  app.post('/mounts/:mount/resource-write', bodyLimit({ maxSize: 128 * 1024 }), async c => {
    if (!c.req.header('x-agentopsdeck-recovery-scope')) return c.body(null, 409);
    const actor = scoped.get(c.req)!;
    const data = await c.req.json().catch(() => null) as Record<string, unknown> | null;
    if (!data
      || typeof data.source !== 'string'
      || typeof data.grant !== 'string'
      || !Number.isSafeInteger(data.version) || (data.version as number) < 1
      || typeof data.kind !== 'string'
      || (data.method !== 'PUT' && data.method !== 'POST')) {
      return c.body(null, 400);
    }
    await checks.get(c.req)!();
    c.req.raw.signal.throwIfAborted();
    const target = mounts.sources(actor, c.req.param('mount')).find(s =>
      s.binding.bindingId === data.source && s.grantId === data.grant);
    if (!target) return c.notFound();
    const peer = peers.find(p => bindingKey(p.recipient.binding) === bindingKey(target.binding)
      && principalKey(p.recipient.actor) === principalKey(actor));
    if (!peer) return c.notFound();
    const reply = await peer.dispatch(peer.recipient, `/sessions/${target.grantId}/resource-write`, AbortSignal.any([c.req.raw.signal, AbortSignal.timeout(15000)]), {
      version: data.version,
      kind: data.kind,
      method: data.method,
      ...(typeof data.subId === 'string' ? { subId: data.subId } : {}),
      payload: data.payload ?? {},
      sender: { label: actor.subject },
    });
    const bytes = new Uint8Array(await reply.arrayBuffer());
    return new Response(bytes, {
      status: reply.status,
      headers: safePeerResponseHeaders(reply.headers.get('content-type') || 'application/json', 'private, no-store'),
    });
  });
  app.post('/mounts/:mount/command', bodyLimit({ maxSize: 8 * 1024 * 1024 }), async c => {
    if (!c.req.header('x-agentopsdeck-recovery-scope')) return c.body(null, 409);
    const actor = scoped.get(c.req)!;
    const data = await c.req.json().catch(() => null) as Record<string, unknown> | null;
    if (!data
      || typeof data.source !== 'string'
      || typeof data.grant !== 'string'
      || typeof data.requestId !== 'string' || !/^[a-f0-9-]{36}$/.test(data.requestId)
      || !Number.isSafeInteger(data.version) || (data.version as number) < 1
      || (data.action !== 'send' && data.action !== 'stop' && data.action !== 'compact')) {
      return c.body(null, 400);
    }
    await checks.get(c.req)!();
    c.req.raw.signal.throwIfAborted();
    const target = mounts.sources(actor, c.req.param('mount')).find(s =>
      s.binding.bindingId === data.source && s.grantId === data.grant);
    if (!target) return c.notFound();
    const peer = peers.find(p => bindingKey(p.recipient.binding) === bindingKey(target.binding)
      && principalKey(p.recipient.actor) === principalKey(actor));
    if (!peer) return c.notFound();
    const reply = await peer.dispatch(peer.recipient, '/sessions/' + target.grantId + '/command', c.req.raw.signal, {
      requestId: data.requestId,
      version: data.version,
      action: data.action,
      sender: { label: actor.subject },
      ...(typeof data.text === 'string' ? { text: data.text } : {}),
      ...(Array.isArray(data.media) ? { media: data.media } : {}),
      ...(typeof data.expectedRunId === 'string' && data.expectedRunId ? { expectedRunId: data.expectedRunId } : {}),
    });
    if (reply.status === 429) return c.body(null, 429);
    if (reply.status === 400 || reply.status === 403 || reply.status === 404 || reply.status === 409) {
      return c.body(null, reply.status);
    }
    if (reply.status !== 202 && reply.status !== 200) return c.body(null, 503);
    const body = await reply.json().catch(() => ({ ok: true }));
    return c.json(body, 202);
  });
  app.post('/mounts/:mount/submit', bodyLimit({ maxSize: 400000 }), async c => {
    if (!c.req.header('x-agentopsdeck-recovery-scope')) return c.body(null, 409);
    const actor = scoped.get(c.req)!;
    const data = await c.req.json().catch(() => null);
    if (!data || Object.keys(data).sort().join(',') !== 'grant,requestId,source,text,version'
      || typeof data.text !== 'string' || !data.text.trim() || Buffer.byteLength(data.text) > 65536
      || typeof data.requestId !== 'string' || !/^[a-f0-9-]{36}$/.test(data.requestId)
      || !Number.isSafeInteger(data.version) || data.version < 1) return c.body(null, 400);
    await checks.get(c.req)!();
    c.req.raw.signal.throwIfAborted();
    const target = mounts.sources(actor, c.req.param('mount')).find(s =>
      s.binding.bindingId === data.source && s.grantId === data.grant);
    if (!target) return c.notFound();
    const peer = peers.find(p => bindingKey(p.recipient.binding) === bindingKey(target.binding)
      && principalKey(p.recipient.actor) === principalKey(actor));
    if (!peer) return c.notFound();
    const reply = await peer.dispatch(peer.recipient, '/sessions/' + target.grantId + '/submit', c.req.raw.signal,
      { requestId: data.requestId, version: data.version, text: data.text, sender: { label: actor.subject } });
    if (reply.status === 429) return c.body(null, 429);
    if (reply.status !== 202) return c.body(null, reply.status === 409 ? 409 : reply.status === 404 ? 404 : 503);
    const { commandId, messageId } = await reply.json() as { commandId: string; messageId: string };
    if (![commandId, messageId].every(id => typeof id === 'string' && /^[a-f0-9-]{36}$/.test(id))) return c.body(null, 503);
    return c.json({ commandId, messageId }, 202);
  });
  app.post('/mounts/:mount/visibility/:mode', async c => {
    if (!c.req.header('x-agentopsdeck-recovery-scope')) return c.body(null, 409);
    const { mount, mode } = c.req.param();
    if (!/^[a-f0-9-]{36}$/.test(mount) || !['hide', 'show'].includes(mode)) return c.body(null, 400);
    await checks.get(c.req)!();
    c.req.raw.signal.throwIfAborted();
    return mounts.visibility(scoped.get(c.req)!, mount, mode === 'hide')
      ? c.json({ hidden: mode === 'hide' }) : c.notFound();
  });
  app.post('/mounts/:mount/leave', async c => {
    if (!c.req.header('x-agentopsdeck-recovery-scope')) return c.body(null, 409);
    const mount = c.req.param('mount');
    if (!/^[a-f0-9-]{36}$/.test(mount)) return c.body(null, 400);
    await checks.get(c.req)!();
    c.req.raw.signal.throwIfAborted();
    return c.json({ detached: mounts.leave(scoped.get(c.req)!, mount) });
  });
  app.get('/mounts', async c => {
    const actor = actors.get(c.req.raw);
    if (!actor) return c.notFound();
    const after = c.req.query('after') ?? '';
    if (after && !/^[0-9a-f-]{36}$/.test(after)) return c.body(null, 400);
    const rows = mounts.candidates(actor, after, c.req.query('hidden') === '1');
    const signal = AbortSignal.any([c.req.raw.signal, AbortSignal.timeout(4000)]);
    const approved = new Map<number, { title?: string; runtime?: string; collaborationEnabled?: boolean }>();
    let next = 0;
    async function worker() {
      while (!signal.aborted && next < rows.length) {
        const index = next++;
        const { target } = rows[index]!;
        const grant = identifier(target.grantId);
        try {
          if (peers.length) {
            const metaRes = await dispatch(target, '/sessions/' + grant + '/meta', signal);
            if (!signal.aborted && !metaRes.redirected && metaRes.status === 200) {
              const data = await metaRes.json().catch(() => null) as Record<string, unknown> | null;
              approved.set(index, {
                ...(typeof data?.title === 'string' && data.title ? { title: data.title.slice(0, 200) } : {}),
                ...(typeof data?.runtime === 'string' && data.runtime ? { runtime: data.runtime.slice(0, 64) } : {}),
                ...(data?.collaborationEnabled === true ? { collaborationEnabled: true } : {}),
              });
              continue;
            }
            await metaRes.body?.cancel();
          }
          const response = await dispatch(target, '/sessions/' + grant + '/access', signal);
          await response.body?.cancel();
          if (!signal.aborted && !response.redirected && response.status === 204) approved.set(index, {});
        } catch { /* A failed source cannot contribute access to this page. */ }
      }
    }
    await Promise.all(Array.from({ length: Math.min(4, rows.length) }, worker));
    const visible = new Map<string, {
      mountId: string; readOnly: true; alias?: string; publisher?: string;
      publisherLabel?: string; title?: string; runtime?: string; collaborationEnabled?: boolean;
    }>();
    rows.forEach(({ mountId, target }, index) => {
      const meta = approved.get(index);
      if (meta && !visible.has(mountId) && mounts.sources(actor, mountId).some(s =>
        s.grantId === target.grantId && bindingKey(s.binding) === bindingKey(target.binding))) {
        const peer = peers.length ? peers.find(p => bindingKey(p.recipient.binding) === bindingKey(target.binding)
          && principalKey(p.recipient.actor) === principalKey(actor)) : undefined;
        visible.set(mountId, {
          mountId,
          readOnly: true,
          ...(peers.length ? {
            alias: target.resource.alias,
            publisher: target.binding.bindingId,
            ...(peer?.label ? { publisherLabel: peer.label } : {}),
            ...(meta.title ? { title: meta.title } : {}),
            ...(meta.runtime ? { runtime: meta.runtime } : {}),
            ...(meta.collaborationEnabled ? { collaborationEnabled: true } : {}),
          } : {}),
        });
      }
    });
    return c.json({ sessions: [...visible.values()], cursor: rows.at(-1)?.mountId });
  });
  if (notebookExtras) {
    registerNotebookMemberRoutes(app, {
      getActor: req => actors.get(req),
      check: req => checks.get(req)!(),
      notebookMounts: notebookExtras.mounts,
      dispatch: dispatch as Parameters<typeof registerNotebookMemberRoutes>[1]['dispatch'],
      peers,
      management: notebookExtras.management,
    });
  }
  app.route('/', mountedHttp(mounts, async request => actors.get(request), dispatch));
  return app;
}
