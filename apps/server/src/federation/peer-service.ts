import { createHash } from 'node:crypto';
import { peerServer, createPeerRouteRegistry, type PeerIdentity, type PeerRoute, type PeerRouteRegistry } from './peer-transport.js';
import { publisherHttp } from './invitation-http.js';
import { readHttp, type ConversationReader } from './read-http.js';
import { MAX_LEASE_MS, type ReadAuthority } from './read-authority.js';
import type { Recipient } from './invitations.js';
import type { Invitations } from './invitations.js';
import type { Submissions } from './submissions.js';
import { TurnAuthorizationError } from '../commands/turn-queue.js';
import type { NotebookPeerHandlers } from './notebook-handlers.js';

export type SessionMetaResolver = (peer: Recipient, alias: string, grantId?: string) => {
  title?: string;
  runtime?: string;
  collaborationAvailable?: boolean;
} | undefined;

export function renewShares(peer: Recipient, owner: ReadAuthority, invites: Invitations,
  approvedUntil: (id: string) => number | undefined, now = Date.now()) {
  for (const row of invites.active(peer)) {
    if (row.state !== 'accepted') continue;
    const target = owner.resolve(peer.binding, peer.actor, row.id);
    if (!target || target.resource.alias !== row.alias) continue;
    const lease = owner.current(target);
    const expires = Math.min(approvedUntil(row.id) ?? 0, row.expires);
    if (!expires || !lease || expires <= now || expires < lease.deadline) {
      owner.revoke(peer.binding, row.id);
      continue;
    }
    if (lease.deadline - now <= MAX_LEASE_MS / 2 && lease.deadline < expires) {
      owner.apply(target, lease.revision, Math.min(now + MAX_LEASE_MS, expires), expires);
    }
  }
}

export type SessionRichHandlers = {
  snapshot?(peer: Recipient, target: import('./read-authority.js').ReadTarget, signal: AbortSignal, since?: string): Promise<{
    revision: number;
    etag?: string;
    unchanged?: boolean;
    session?: unknown;
    messages?: unknown[];
    running: boolean;
    activeRunId?: string;
    capabilities: { attachments: boolean; compact: boolean; interrupt: boolean };
    participation?: {
      grant: string;
      version: number;
      budget?: { payer: string; remaining: number; turnsPerDay: number };
    } | null;
  } | undefined>;
  stream?(peer: Recipient, target: import('./read-authority.js').ReadTarget, signal: AbortSignal, since: string | undefined, allowed: () => boolean): Promise<Response | undefined> | Response | undefined;
  media?(peer: Recipient, target: import('./read-authority.js').ReadTarget, messageId: string, resourceId: string, signal: AbortSignal): Promise<{
    contentType: string;
    bytes: Uint8Array;
  } | undefined>;
  detail?(peer: Recipient, target: import('./read-authority.js').ReadTarget, messageId: string, signal: AbortSignal): Promise<{
    message: unknown;
    updatedAt: number;
  } | undefined>;
  command?(peer: Recipient, target: import('./read-authority.js').ReadTarget, input: {
    commandId: string;
    action: 'send' | 'stop' | 'compact';
    text?: string;
    media?: unknown[];
    expectedRunId?: string;
    senderLabel?: string;
  }): Promise<{ ok: true; commandId: string; status?: string }>;
  onSubmitAudit?(peer: Recipient, target: import('./read-authority.js').ReadTarget, input: {
    commandId: string;
    text: string;
    senderLabel?: string;
    status: number;
  }): void;
  models?(peer: Recipient, target: import('./read-authority.js').ReadTarget, signal: AbortSignal): Promise<{
    supported: boolean;
    runtime: string;
    supportsThinking: boolean;
    models: Array<{ id: string; label: string }>;
    currentModel: string | null;
    modelOverride: string | null;
    currentThinking: string | null;
  } | undefined>;
  settings?(peer: Recipient, target: import('./read-authority.js').ReadTarget, input: {
    commandId: string;
    payload: Record<string, unknown>;
    senderLabel?: string;
    signal: AbortSignal;
  }): Promise<{ status: number; contentType: string; body: Uint8Array }>;
  resource?(peer: Recipient, target: import('./read-authority.js').ReadTarget, input: {
    method: 'GET' | 'PUT' | 'POST';
    kind: string;
    query?: string;
    subId?: string;
    body?: Uint8Array;
    contentType?: string;
    senderLabel?: string;
    signal: AbortSignal;
  }): Promise<{ status: number; contentType: string; body: Uint8Array }>;
};

export type HubProxyRequest = {
  method: string;
  path: string;
  contentType?: string;
  ifNoneMatch?: string;
  historyDelta?: string;
  notebookFormat?: 'styled-markdown-v2';
  body?: Uint8Array;
  senderLabel?: string;
  signal: AbortSignal;
};

export const SAFE_PROXY_RESPONSE_HEADERS = [
  'content-disposition',
  'content-length',
  'etag',
  'x-agentopsdeck-history-meta',
  'x-agentopsdeck-history-delta',
  'x-agentopsdeck-artifact-approval',
  'x-agentopsdeck-source-approval',
  'x-agentopsdeck-source-error',
] as const;

export type HubProxyResponse = {
  status: number;
  contentType: string;
  body: Uint8Array;
  headers?: Record<string, string>;
};

export function createPublicationHandler(peers: readonly PeerRoute[] | PeerRouteRegistry, owner: ReadAuthority,
  invites: Invitations, approvedUntil: (id: string) => number | undefined, reader: ConversationReader,
  layouts?: (peer: Recipient) => unknown, submissions?: Submissions, creation?: import('./creation.js').CreationOffers,
  requestAccess?: (peer: Recipient, grant: string) => boolean, connected: (peer: Recipient) => boolean = () => true,
  extras?: {
    sessionMeta?: SessionMetaResolver;
    onAccepted?: (peer: Recipient, grantId: string) => void;
    richHandlers?: SessionRichHandlers;
    hubProxy?: (peer: Recipient, input: HubProxyRequest) => Promise<HubProxyResponse>;
    notebookHandlers?: NotebookPeerHandlers;
    directCreation?: {
      capabilities(peer: Recipient): import('@agentopsdeck/shared').FederationCreationCapabilities;
      create(peer: Recipient, input: Record<string, unknown>): Promise<Response>;
    };
  }) {
  const registry = Array.isArray(peers) ? createPeerRouteRegistry(peers) : peers as PeerRouteRegistry;
  const handle = (peer: Recipient, req: Request): Promise<Response> | Response => {
    if (!connected(peer)) return new Response(null, { status: 404 });
    const pathname = new URL(req.url).pathname;
    const parts = pathname.split('/');
    if (pathname === '/hub-proxy' && req.method === 'POST') {
      if (!extras?.hubProxy) return new Response(null, { status: 404 });
      return req.json().catch(() => null).then(async data => {
        if (!data || typeof data !== 'object'
          || typeof data.method !== 'string' || !/^(GET|HEAD|POST|PUT|PATCH|DELETE)$/.test(data.method)
          || typeof data.path !== 'string' || !data.path.startsWith('/api/')) {
          return new Response(null, { status: 400 });
        }
        let body: Uint8Array | undefined;
        if (typeof data.bodyBase64 === 'string' && data.bodyBase64.length > 0) {
          if (data.bodyBase64.length > Math.ceil((8 * 1024 * 1024) / 3) * 4 || data.bodyBase64.length % 4 !== 0 || /[^A-Za-z0-9+/=]/.test(data.bodyBase64)) {
            return new Response(null, { status: 400 });
          }
          const decoded = Buffer.from(data.bodyBase64, 'base64');
          if (decoded.byteLength > 8 * 1024 * 1024) return new Response(null, { status: 413 });
          body = new Uint8Array(decoded);
        }
        const senderLabel = data.sender && typeof data.sender === 'object' && typeof data.sender.label === 'string'
          ? data.sender.label
          : undefined;
        const ifNoneMatch = typeof data.ifNoneMatch === 'string' && data.ifNoneMatch.length > 0 && data.ifNoneMatch.length <= 256 && !/[\r\n\0]/.test(data.ifNoneMatch)
          ? data.ifNoneMatch
          : undefined;
        const historyDelta = data.historyDelta === '1' ? '1' : undefined;
        const result = await extras.hubProxy!(peer, {
          method: data.method,
          path: data.path,
          ...(typeof data.contentType === 'string' && data.contentType ? { contentType: data.contentType } : {}),
          ...(ifNoneMatch ? { ifNoneMatch } : {}),
          ...(historyDelta ? { historyDelta } : {}),
          ...(body ? { body } : {}),
          ...(senderLabel ? { senderLabel } : {}),
          signal: req.signal,
        });
        const resHeaders: Record<string, string> = { 'content-type': result.contentType || 'application/octet-stream' };
        if (result.headers) {
          for (const key of SAFE_PROXY_RESPONSE_HEADERS) {
            const val = result.headers[key];
            const maxLen = key === 'x-agentopsdeck-history-meta' ? 4096 : 1024;
            if (typeof val !== 'string' || val.length === 0 || val.length > maxLen || /[\r\n\0]/.test(val)) continue;
            if (key === 'content-length' && (result.status === 304 || (data.method !== 'HEAD' && Number(val) !== result.body.byteLength))) continue;
            resHeaders[key] = val;
          }
        }
        return new Response(result.status === 204 || result.status === 304 || data.method === 'HEAD' ? null : new Uint8Array(result.body), {
          status: result.status,
          headers: resHeaders,
        });
      });
    }
    if (pathname === '/notebook-invitations/pending' && req.method === 'GET') {
      if (!extras?.notebookHandlers) return Response.json({ invitations: [] });
      return Response.json({ invitations: extras.notebookHandlers.pending(peer) });
    }
    if (parts[1] === 'notebook-invitations' && parts[3] === 'accept' && req.method === 'POST') {
      if (!extras?.notebookHandlers || !/^[a-f0-9-]{36}$/.test(parts[2] ?? '')) return new Response(null, { status: 404 });
      const accepted = extras.notebookHandlers.accept(peer, parts[2]!);
      return accepted ? Response.json(accepted, { status: 200 }) : new Response(null, { status: 404 });
    }
    if (parts[1] === 'notebooks' && /^[a-f0-9-]{36}$/.test(parts[2] ?? '')) {
      if (!extras?.notebookHandlers) return new Response(null, { status: 404 });
      const nb = extras.notebookHandlers;
      const grantId = parts[2]!;
      const op = parts[3] ?? '';
      const url = new URL(req.url);
      if (op === 'meta' && req.method === 'GET') {
        const meta = nb.meta(peer, grantId);
        return meta ? Response.json(meta) : new Response(null, { status: 404 });
      }
      if (op === 'snapshot' && req.method === 'GET') {
        const since = url.searchParams.get('since') ?? undefined;
        return nb.snapshot(peer, grantId, since, req.signal).then(res => {
          if (res.status === 304) return new Response(null, { status: 304, headers: { etag: res.etag } });
          if (res.status === 200) return Response.json(res.snapshot, { headers: { etag: res.snapshot.etag } });
          return new Response(null, { status: res.status });
        });
      }
      if (op === 'stream' && req.method === 'GET') {
        const since = url.searchParams.get('since') ?? undefined;
        return nb.stream(peer, grantId, since, req.signal).then(res => res ?? new Response(null, { status: 404 }));
      }
      if (op === 'archive' && req.method === 'GET') {
        return nb.archive(peer, grantId, req.signal).then(res =>
          res.status === 200 ? Response.json(res) : new Response(null, { status: res.status }),
        );
      }
      if (op === 'search' && req.method === 'GET') {
        const q = url.searchParams.get('q') ?? '';
        return nb.search(peer, grantId, q, req.signal).then(res =>
          res.status === 200 ? Response.json({ matches: res.matches }) : new Response(null, { status: res.status }),
        );
      }
      if ((op === 'save' || op === 'save-archive') && req.method === 'POST') {
        return req.json().catch(() => null).then(async data => {
          if (!data || typeof data !== 'object') return new Response(null, { status: 400 });
          const d = data as Record<string, unknown>;
          const input = {
            expectedRevision: typeof d.expectedRevision === 'number' ? d.expectedRevision : -1,
            text: typeof d.text === 'string' ? d.text : '',
            policyVersion: typeof d.policyVersion === 'number' ? d.policyVersion : 0,
            ...(d.sender && typeof d.sender === 'object' && typeof (d.sender as Record<string, unknown>).label === 'string'
              ? { senderLabel: (d.sender as Record<string, unknown>).label as string }
              : {}),
          };
          const res = op === 'save'
            ? await nb.save(peer, grantId, input, req.signal)
            : await nb.saveArchive(peer, grantId, input, req.signal);
          if (res.status === 200) return Response.json(res);
          if (res.status === 409) return Response.json(res, { status: 409 });
          return new Response(null, { status: res.status });
        });
      }
      return new Response(null, { status: 404 });
    }
    if (pathname === '/invitations/pending' && req.method === 'GET') {
      const pendingShares = invites.active(peer)
        .filter(row => row.state === 'pending' && (approvedUntil(row.id) ?? 0) > Date.now())
        .map(row => {
          const meta = extras?.sessionMeta?.(peer, row.alias, row.id);
          return {
            id: row.id,
            alias: row.alias,
            expires: row.expires,
            ...(meta?.title ? { title: meta.title } : {}),
            ...(meta?.runtime ? { runtime: meta.runtime } : {}),
            ...(meta?.collaborationAvailable ? { collaborationAvailable: true } : {}),
          };
        });
      const pendingCreations = creation ? creation.pendingFor(peer) : [];
      return Response.json({ invitations: pendingShares, creationOffers: pendingCreations });
    }
    if (parts[1] === 'creation' && parts[2] === 'capabilities' && req.method === 'GET') {
      if (!extras?.directCreation) return Response.json({ enabled: false });
      return Response.json(extras.directCreation.capabilities(peer));
    }
    if (parts[1] === 'creation' && parts[2] === 'direct' && req.method === 'POST') {
      if (!extras?.directCreation) return Response.json({ error: 'Direct session creation is disabled' }, { status: 403 });
      return req.json().catch(() => null).then(body => {
        if (!body || typeof body !== 'object' || Array.isArray(body)) {
          return Response.json({ error: 'Invalid creation payload' }, { status: 400 });
        }
        return extras.directCreation!.create(peer, body as Record<string, unknown>);
      });
    }
    if (parts[1] === 'creation') {
      if (!creation) return new Response(null, { status: 404 });
      const id = parts[2]!;
      return creation.redeem(peer, id, parts[3]!).then(result => {
        if (!result || !connected(peer)) return new Response(null, { status: 404 });
        if (result.state !== 'created') return Response.json({ state: 'unknown' });
        const access = creation.access(peer, id);
        if (!access || !invites.attachCreated(id, peer, access.alias, access.expires))
          return new Response(null, { status: 404 });
        return Response.json({ state: 'created', grant: id });
      });
    }
    if (layouts && pathname === '/layouts') return Response.json(layouts(peer));
    const submit = pathname.endsWith('/submit');
    const isCommand = pathname.endsWith('/command');
    const isSettings = pathname.endsWith('/settings');
    const isResourceWrite = pathname.endsWith('/resource-write');
    if (req.method === 'POST' && !submit && !isCommand && !isSettings && !isResourceWrite && parts[3] !== 'request-access') {
      return Promise.resolve(publisherHttp(invites, owner, async () => peer, approvedUntil).fetch(req)).then(response => {
        if (response.status === 200 && parts[1] === 'invitations' && parts[3] === 'accept' && parts[2]) {
          try { extras?.onAccepted?.(peer, parts[2]); } catch { /* Optional auto-participation never fails acceptance. */ }
        }
        return response;
      });
    }
    const grant = parts[2]!;
    const target = owner.resolve(peer.binding, peer.actor, grant);
    const allowed = () => target && Math.min(invites.deadline(grant, peer), approvedUntil(grant) ?? 0) > Date.now();
    if (!allowed()) return new Response(null, { status: 404 });
    if (parts[3] === 'meta' && target) {
      const meta = extras?.sessionMeta?.(peer, target.resource.alias, grant);
      const version = submissions?.permission(target);
      return Response.json({
        alias: target.resource.alias,
        ...(meta?.title ? { title: meta.title } : {}),
        ...(meta?.runtime ? { runtime: meta.runtime } : {}),
        collaborationEnabled: !!(version && version > 0),
        collaborationAvailable: !!(meta?.collaborationAvailable || version),
      });
    }
    if (parts[3] === 'request-access')
      return new Response(null, { status: req.method === 'POST' && requestAccess?.(peer, grant) ? 204 : 404 });
    if (target && parts[3] === 'receipts') {
      const receipt = submissions?.receipt(target, parts[4]!);
      return receipt ? Response.json(receipt) : new Response(null, { status: 404 });
    }
    if (target && pathname.endsWith('/participation')) {
      const version = submissions?.permission(target);
      return version ? Response.json({ version, budget: submissions?.budget(target) }) : new Response(null, { status: 404 });
    }
    if (parts[3] === 'snapshot' && target) {
      if (!extras?.richHandlers?.snapshot) return new Response(null, { status: 404 });
      const rawSince = new URL(req.url).searchParams.get('since') ?? undefined;
      const since = rawSince && /^[a-f0-9]{16,64}$/.test(rawSince) ? rawSince : undefined;
      return extras.richHandlers.snapshot(peer, target, req.signal, since).then(snap => {
        if (!allowed() || !snap) return new Response(null, { status: 404 });
        return Response.json(snap);
      });
    }
    if (parts[3] === 'stream' && req.method === 'GET' && target) {
      if (!extras?.richHandlers?.stream) return new Response(null, { status: 404 });
      const rawSince = new URL(req.url).searchParams.get('since') ?? undefined;
      const since = rawSince && /^[a-f0-9]{16,64}$/.test(rawSince) ? rawSince : undefined;
      return Promise.resolve(extras.richHandlers.stream(peer, target, req.signal, since, () => !!allowed())).then(res => {
        if (!allowed() || !res) return new Response(null, { status: 404 });
        return res;
      });
    }
    if (parts[3] === 'detail' && parts[4] && target) {
      if (!extras?.richHandlers?.detail) return new Response(null, { status: 404 });
      let messageId: string;
      try { messageId = decodeURIComponent(parts[4]); } catch { return new Response(null, { status: 400 }); }
      return extras.richHandlers.detail(peer, target, messageId, req.signal).then(detail => {
        if (!allowed() || !detail) return new Response(null, { status: 404 });
        return Response.json(detail);
      });
    }
    if (parts[3] === 'media' && parts[4] && parts[5] && target) {
      if (!extras?.richHandlers?.media) return new Response(null, { status: 404 });
      let messageId: string;
      try { messageId = decodeURIComponent(parts[4]); } catch { return new Response(null, { status: 400 }); }
      const resourceId = parts[5];
      if (!/^[a-f0-9]{64}$/.test(resourceId)) return new Response(null, { status: 400 });
      const rawEtag = new URL(req.url).searchParams.get('etag') ?? undefined;
      const reqEtag = rawEtag && /^[a-f0-9]{16,64}$/.test(rawEtag) ? rawEtag : undefined;
      return extras.richHandlers.media(peer, target, messageId, resourceId, req.signal).then(asset => {
        if (!allowed() || !asset) return new Response(null, { status: 404 });
        const etagHex = createHash('sha256').update(asset.bytes).digest('hex').slice(0, 32);
        const etag = `"${etagHex}"`;
        if (reqEtag && reqEtag === etagHex) {
          return new Response(null, { status: 304, headers: { etag } });
        }
        return new Response(new Uint8Array(asset.bytes), { status: 200, headers: { 'content-type': asset.contentType, etag } });
      });
    }
    if (parts[3] === 'models' && req.method === 'GET' && target) {
      if (!extras?.richHandlers?.models) return new Response(null, { status: 404 });
      return extras.richHandlers.models(peer, target, req.signal).then(result => {
        if (!allowed() || !result) return new Response(null, { status: 404 });
        return Response.json(result);
      });
    }
    if (isSettings && req.method === 'POST' && target) {
      if (!submissions || !extras?.richHandlers?.settings) return new Response(null, { status: 404 });
      return req.json().catch(() => null).then(async data => {
        if (!data || typeof data !== 'object'
          || typeof data.requestId !== 'string' || !/^[a-zA-Z0-9_.:-]{1,256}$/.test(data.requestId)
          || !Number.isSafeInteger(data.version) || data.version < 1
          || !data.payload || typeof data.payload !== 'object' || Array.isArray(data.payload)) {
          return new Response(null, { status: 400 });
        }
        const version = submissions.permission(target);
        if (!version || version !== data.version || !allowed()) return new Response(null, { status: 404 });
        const senderLabel = data.sender && typeof data.sender === 'object' && typeof data.sender.label === 'string'
          ? data.sender.label
          : undefined;
        const result = await extras.richHandlers!.settings!(peer, target, {
          commandId: data.requestId,
          payload: data.payload as Record<string, unknown>,
          ...(senderLabel ? { senderLabel } : {}),
          signal: req.signal,
        });
        return new Response(new Uint8Array(result.body), {
          status: result.status,
          headers: { 'content-type': result.contentType || 'application/json' },
        });
      });
    }
    if (isResourceWrite && req.method === 'POST' && target) {
      if (!submissions || !extras?.richHandlers?.resource) return new Response(null, { status: 404 });
      return req.json().catch(() => null).then(async data => {
        if (!data || typeof data !== 'object'
          || !Number.isSafeInteger(data.version) || data.version < 1
          || typeof data.kind !== 'string'
          || (data.method !== 'PUT' && data.method !== 'POST')) {
          return new Response(null, { status: 400 });
        }
        const validGuidance = data.kind === 'guidance' && data.method === 'PUT';
        const validAnswer = data.kind === 'interactions' && data.method === 'POST' && typeof data.subId === 'string' && data.subId.length > 0 && data.subId.length <= 256;
        if (!validGuidance && !validAnswer) return new Response(null, { status: 403 });
        const version = submissions.permission(target);
        if (!version || version !== data.version || !allowed()) return new Response(null, { status: 404 });
        const senderLabel = data.sender && typeof data.sender === 'object' && typeof data.sender.label === 'string'
          ? data.sender.label
          : undefined;
        const result = await extras.richHandlers!.resource!(peer, target, {
          method: data.method,
          kind: data.kind,
          ...(validAnswer ? { subId: data.subId } : {}),
          body: new Uint8Array(Buffer.from(JSON.stringify(data.payload ?? {}), 'utf8')),
          contentType: 'application/json',
          ...(senderLabel ? { senderLabel } : {}),
          signal: req.signal,
        });
        return new Response(new Uint8Array(result.body), {
          status: result.status,
          headers: { 'content-type': result.contentType || 'application/json' },
        });
      });
    }
    if (parts[3] === 'resource' && parts[4] && target) {
      if (!extras?.richHandlers?.resource) return new Response(null, { status: 404 });
      const kind = parts[4];
      const allowedReads = new Set(['token-usage', 'files', 'skills', 'goal', 'guidance', 'interactions', 'automation']);
      if (req.method === 'GET' && allowedReads.has(kind)) {
        const q = new URL(req.url).search;
        return extras.richHandlers.resource(peer, target, {
          method: 'GET',
          kind,
          ...(q ? { query: q } : {}),
          signal: req.signal,
        }).then(result => {
          if (!allowed()) return new Response(null, { status: 404 });
          return new Response(new Uint8Array(result.body), {
            status: result.status,
            headers: { 'content-type': result.contentType || 'application/json' },
          });
        });
      }
      return new Response(null, { status: 403 });
    }
    if (isCommand) {
      if (!submissions || !target || !extras?.richHandlers?.command) return new Response(null, { status: 404 });
      return req.json().catch(() => null).then(async data => {
        if (!data || typeof data !== 'object'
          || typeof data.requestId !== 'string' || !/^[a-zA-Z0-9_.:-]{1,256}$/.test(data.requestId)
          || !Number.isSafeInteger(data.version) || data.version < 1
          || (data.action !== 'send' && data.action !== 'stop' && data.action !== 'compact'))
          return new Response(null, { status: 400 });
        const version = submissions.permission(target);
        if (!version || version !== data.version || !allowed()) return new Response(null, { status: 404 });
        if (data.action === 'send') {
          const charged = submissions.chargeCommandBudget(target, data.requestId);
          if (charged === 'limit') return new Response(null, { status: 429 });
        }
        try {
          const senderLabel = data.sender && typeof data.sender === 'object' && typeof data.sender.label === 'string'
            ? data.sender.label
            : undefined;
          const result = await extras.richHandlers!.command!(peer, target, {
            commandId: data.requestId,
            action: data.action,
            ...(typeof data.text === 'string' ? { text: data.text } : {}),
            ...(Array.isArray(data.media) ? { media: data.media } : {}),
            ...(typeof data.expectedRunId === 'string' && data.expectedRunId ? { expectedRunId: data.expectedRunId } : {}),
            ...(senderLabel ? { senderLabel } : {}),
          });
          return Response.json(result, { status: 202 });
        } catch (error) {
          const status = (error as { status?: number })?.status;
          if (status === 400 || status === 403 || status === 404 || status === 409 || status === 429) {
            return new Response(null, { status });
          }
          if (error instanceof TurnAuthorizationError) return new Response(null, { status: 404 });
          throw error;
        }
      });
    }
    if (submit) {
      if (!submissions || !target) return new Response(null, { status: 404 });
      return req.json().catch(() => null).then(async data => {
        const senderLabel = data && typeof data === 'object' && data.sender && typeof data.sender === 'object' && typeof data.sender.label === 'string'
          ? data.sender.label
          : undefined;
        const keys = data && typeof data === 'object' ? Object.keys(data).filter(k => k !== 'sender').sort().join(',') : '';
        if (!data || keys !== 'requestId,text,version'
          || typeof data.requestId !== 'string' || !/^[a-zA-Z0-9_.:-]{1,256}$/.test(data.requestId)
          || !Number.isSafeInteger(data.version) || data.version < 1
          || typeof data.text !== 'string' || !data.text.trim() || Buffer.byteLength(data.text) > 65536)
          return new Response(null, { status: 400 });
        try {
          const receipt = await submissions.send(target, data.version, data.requestId, data.text, allowed);
          try {
            extras?.richHandlers?.onSubmitAudit?.(peer, target, {
              commandId: receipt.commandId,
              text: data.text,
              ...(senderLabel ? { senderLabel } : {}),
              status: 202,
            });
          } catch { /* Audit logging never fails accepted submission. */ }
          return Response.json(receipt, { status: 202 });
        } catch (error) {
          if (error instanceof TurnAuthorizationError) return new Response(null, { status: 404 });
          if (error instanceof Error && error.message === 'Daily turn limit') return new Response(null, { status: 429 });
          if (error instanceof Error && error.message === 'Request ID conflict') return new Response(null, { status: 409 });
          throw error;
        }
      });
    }
    const created = target?.resource.alias === 'created-' + grant ? creation?.access(peer, grant) : undefined;
    if (!created && target?.resource.alias === 'created-' + grant) return new Response(null, { status: 404 });
    const read: ConversationReader = created ? (t, ...args) => created.read({
      ...t, resource: { ...t.resource, alias: created.native },
    }, ...args) : reader;
    return Promise.resolve(readHttp(owner, async () => target, read).fetch(req))
      .then(response => allowed() ? response : new Response(null, { status: 404 }));
  };
  return { handle, registry };
}

export function publicationServer(identity: PeerIdentity, peers: readonly PeerRoute[] | PeerRouteRegistry, owner: ReadAuthority,
  invites: Invitations, approvedUntil: (id: string) => number | undefined, reader: ConversationReader,
  layouts?: (peer: Recipient) => unknown, submissions?: Submissions, creation?: import('./creation.js').CreationOffers,
  requestAccess?: (peer: Recipient, grant: string) => boolean, connected: (peer: Recipient) => boolean = () => true,
  extras?: {
    sessionMeta?: SessionMetaResolver;
    onAccepted?: (peer: Recipient, grantId: string) => void;
    richHandlers?: SessionRichHandlers;
    hubProxy?: (peer: Recipient, input: HubProxyRequest) => Promise<HubProxyResponse>;
    notebookHandlers?: NotebookPeerHandlers;
    directCreation?: {
      capabilities(peer: Recipient): import('@agentopsdeck/shared').FederationCreationCapabilities;
      create(peer: Recipient, input: Record<string, unknown>): Promise<Response>;
    };
  }) {
  const { handle, registry } = createPublicationHandler(
    peers, owner, invites, approvedUntil, reader, layouts, submissions, creation, requestAccess, connected, extras,
  );
  const server = peerServer(identity, registry, handle);
  server.on('listening', () => {
    const tick = () => {
      for (const recipient of registry.list()) {
        try { renewShares(recipient, owner, invites, approvedUntil); }
        catch { /* A failed renewal leaves the existing deadline in force. */ }
      }
    };
    tick();
    const timer = setInterval(tick, MAX_LEASE_MS / 5).unref();
    server.once('close', () => clearInterval(timer));
  });
  return server;
}
