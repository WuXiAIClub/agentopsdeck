import {
  NOTEBOOK_ARCHIVE_MAX_CHARS,
  NOTEBOOK_BODY_MAX_BYTES,
  NOTEBOOK_MAX_CHARS,
  computeNotebookEtag,
  type FederatedNotebookSnapshot,
  type NotebookShareScope,
} from '@agentopsdeck/shared';
import type { FederationAuditLog } from './audit.js';
import type { Recipient } from './invitations.js';
import type { FederationNotebookStore, ResolvedNotebookGrant } from './notebooks.js';
import type { HubProxyRequest, HubProxyResponse } from './peer-service.js';

export type NotebookChangeListener = (event: {
  kind: 'update' | 'scope' | 'revoked';
  grantId?: string | undefined;
  alias?: string | undefined;
  targetKind?: 'hub' | 'session' | undefined;
  targetId?: string | undefined;
}) => void;

export class NotebookChangeBus {
  private readonly listeners = new Set<NotebookChangeListener>();
  subscribe(listener: NotebookChangeListener): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }
  emit(event: {
    kind: 'update' | 'scope' | 'revoked';
    grantId?: string | undefined;
    alias?: string | undefined;
    targetKind?: 'hub' | 'session' | undefined;
    targetId?: string | undefined;
  }) {
    for (const listener of this.listeners) {
      try { listener(event); } catch { /* Listener errors never break publishers. */ }
    }
  }
}

export type NotebookPeerHandlers = {
  pending(peer: Recipient): Array<{
    id: string;
    alias: string;
    kind: 'hub' | 'session';
    scope: NotebookShareScope;
    includeArchive: boolean;
    policyVersion: number;
    expires: number;
    title?: string | undefined;
  }>;
  accept(peer: Recipient, id: string): {
    id: string;
    alias: string;
    kind: 'hub' | 'session';
    scope: NotebookShareScope;
    includeArchive: boolean;
    policyVersion: number;
    expires: number;
    title?: string | undefined;
  } | undefined;
  meta(peer: Recipient, grantId: string): {
    id: string;
    alias: string;
    kind: 'hub' | 'session';
    scope: NotebookShareScope;
    includeArchive: boolean;
    policyVersion: number;
    expires: number;
    title?: string | undefined;
  } | undefined;
  snapshot(peer: Recipient, grantId: string, since: string | undefined, signal: AbortSignal): Promise<
    | { status: 304; etag: string }
    | { status: 200; snapshot: FederatedNotebookSnapshot }
    | { status: 403 | 404 | 502 }
  >;
  archive(peer: Recipient, grantId: string, signal: AbortSignal): Promise<
    | { status: 200; resourceId: string; text: string; revision: number; updatedAt: number }
    | { status: 403 | 404 | 502 }
  >;
  search(peer: Recipient, grantId: string, query: string, signal: AbortSignal): Promise<
    | { status: 200; matches: Array<{ section: 'hot' | 'archive'; line: number; snippet: string }> }
    | { status: 403 | 404 | 502 }
  >;
  save(
    peer: Recipient,
    grantId: string,
    input: { expectedRevision: number; text: string; policyVersion: number; senderLabel?: string | undefined },
    signal: AbortSignal,
  ): Promise<
    | { status: 200; snapshot: FederatedNotebookSnapshot }
    | { status: 409; conflict: true; current: FederatedNotebookSnapshot }
    | { status: 400 | 403 | 404 | 413 | 502 }
  >;
  saveArchive(
    peer: Recipient,
    grantId: string,
    input: { expectedRevision: number; text: string; policyVersion: number; senderLabel?: string | undefined },
    signal: AbortSignal,
  ): Promise<
    | { status: 200; resourceId: string; text: string; revision: number; updatedAt: number }
    | { status: 409; conflict: true; current: { resourceId: string; text: string; revision: number; updatedAt: number } }
    | { status: 400 | 403 | 404 | 413 | 502 }
  >;
  stream(peer: Recipient, grantId: string, since: string | undefined, signal: AbortSignal): Promise<Response | undefined>;
};

function notebookApiPath(grant: ResolvedNotebookGrant, archive = false): string {
  if (grant.kind === 'session') {
    const base = `/api/hub/v1/sessions/${encodeURIComponent(grant.targetId)}/notebook`;
    return archive ? `${base}/archive` : base;
  }
  const base = `/api/hub/v1/notebooks/${encodeURIComponent(grant.targetId)}`;
  return archive ? `${base}/archive` : base;
}

function parseJsonDoc(res: HubProxyResponse): { resourceId: string; text: string; revision: number; updatedAt: number; title?: string } | null {
  try {
    const raw = JSON.parse(Buffer.from(res.body).toString('utf8')) as Record<string, unknown>;
    if (typeof raw?.text !== 'string' || typeof raw?.revision !== 'number') return null;
    return {
      resourceId: typeof raw.resourceId === 'string' ? raw.resourceId : 'default',
      text: raw.text,
      revision: raw.revision,
      updatedAt: typeof raw.updatedAt === 'number' ? raw.updatedAt : Date.now(),
      ...(typeof raw.title === 'string' && raw.title ? { title: raw.title } : {}),
    };
  } catch {
    return null;
  }
}

export function createNotebookPeerHandlers(deps: {
  store: FederationNotebookStore;
  hubProxy: (input: HubProxyRequest) => Promise<HubProxyResponse>;
  audit: FederationAuditLog;
  changeBus: NotebookChangeBus;
  labelForBinding?: (bindingId: string) => string | undefined;
}): NotebookPeerHandlers {
  const { store, hubProxy, audit, changeBus, labelForBinding } = deps;

  const toMeta = (row: {
    id: string; alias: string; kind: 'hub' | 'session'; scope: NotebookShareScope;
    includeArchive: boolean; policyVersion: number; expires: number; title?: string | undefined;
  }) => ({
    id: row.id,
    alias: row.alias,
    kind: row.kind,
    scope: row.scope,
    includeArchive: row.includeArchive,
    policyVersion: row.policyVersion,
    expires: row.expires,
    ...(row.title ? { title: row.title } : {}),
  });

  const readSnapshot = async (grant: ResolvedNotebookGrant, signal: AbortSignal): Promise<FederatedNotebookSnapshot | null> => {
    const hotRes = await hubProxy({ method: 'GET', path: notebookApiPath(grant, false), signal });
    if (hotRes.status !== 200) return null;
    const hot = parseJsonDoc(hotRes);
    if (!hot) return null;
    let cold: { text: string; revision: number } | undefined;
    if (grant.includeArchive) {
      const coldRes = await hubProxy({ method: 'GET', path: notebookApiPath(grant, true), signal });
      if (coldRes.status === 200) {
        const parsed = parseJsonDoc(coldRes);
        if (parsed) cold = { text: parsed.text, revision: parsed.revision };
      }
    }
    const title = grant.title ?? hot.title;
    const etag = computeNotebookEtag({
      hotRevision: hot.revision,
      coldRevision: cold?.revision ?? 0,
      scope: grant.scope,
      policyVersion: grant.policyVersion,
      title,
    });
    return {
      resourceId: hot.resourceId,
      ...(title ? { title } : {}),
      text: hot.text,
      revision: hot.revision,
      updatedAt: hot.updatedAt,
      ...(cold ? { archiveText: cold.text, archiveRevision: cold.revision } : {}),
      scope: grant.scope,
      includeArchive: grant.includeArchive,
      policyVersion: grant.policyVersion,
      etag,
    };
  };

  return {
    pending(peer) {
      return store.pending(peer).map(toMeta);
    },
    accept(peer, id) {
      const accepted = store.accept(id, peer);
      if (!accepted) return undefined;
      const hubLabel = labelForBinding?.(peer.binding.bindingId);
      audit.record({
        event: 'notebook_grant',
        bindingId: peer.binding.bindingId,
        hubId: peer.actor.issuer,
        ...(hubLabel ? { hubLabel } : {}),
        actorSubject: peer.actor.subject,
        grantId: accepted.id,
        action: `accept:${accepted.scope}`,
        textChars: 0,
        mediaCount: 0,
        status: 200,
      });
      return toMeta(accepted);
    },
    meta(peer, grantId) {
      const grant = store.resolve(peer, grantId);
      return grant ? toMeta(grant) : undefined;
    },
    async snapshot(peer, grantId, since, signal) {
      const grant = store.resolve(peer, grantId);
      if (!grant) return { status: 404 };
      const snap = await readSnapshot(grant, signal);
      if (!snap) return { status: 502 };
      if (since && snap.etag === since) return { status: 304, etag: snap.etag };
      return { status: 200, snapshot: snap };
    },
    async archive(peer, grantId, signal) {
      const grant = store.resolve(peer, grantId);
      if (!grant) return { status: 404 };
      if (!grant.includeArchive) return { status: 403 };
      const res = await hubProxy({ method: 'GET', path: notebookApiPath(grant, true), signal });
      if (res.status !== 200) return { status: res.status === 404 ? 404 : 502 };
      const doc = parseJsonDoc(res);
      if (!doc) return { status: 502 };
      return { status: 200, ...doc };
    },
    async search(peer, grantId, query, signal) {
      const grant = store.resolve(peer, grantId);
      if (!grant) return { status: 404 };
      const needle = query.trim().toLowerCase();
      if (!needle) return { status: 200, matches: [] };
      const snap = await readSnapshot(grant, signal);
      if (!snap) return { status: 502 };
      const matches: Array<{ section: 'hot' | 'archive'; line: number; snippet: string }> = [];
      const scan = (section: 'hot' | 'archive', text: string) => {
        const lines = text.split('\n');
        for (let i = 0; i < lines.length && matches.length < 50; i++) {
          if (lines[i]!.toLowerCase().includes(needle)) {
            matches.push({ section, line: i + 1, snippet: lines[i]!.slice(0, 200) });
          }
        }
      };
      scan('hot', snap.text);
      if (grant.includeArchive && snap.archiveText) scan('archive', snap.archiveText);
      return { status: 200, matches };
    },
    async save(peer, grantId, input, signal) {
      const grant = store.resolve(peer, grantId);
      if (!grant) return { status: 404 };
      if (grant.scope !== 'edit') return { status: 403 };
      if (typeof input.text !== 'string' || !Number.isSafeInteger(input.expectedRevision) || input.expectedRevision < 0) {
        return { status: 400 };
      }
      if (input.text.length > NOTEBOOK_MAX_CHARS || Buffer.byteLength(input.text, 'utf8') > NOTEBOOK_BODY_MAX_BYTES) {
        return { status: 413 };
      }
      if (input.policyVersion !== grant.policyVersion) {
        const current = await readSnapshot(grant, signal);
        return current ? { status: 409, conflict: true, current } : { status: 403 };
      }
      const current = await readSnapshot(grant, signal);
      if (!current) return { status: 502 };
      if (current.revision !== input.expectedRevision) {
        return { status: 409, conflict: true, current };
      }
      const bodyBytes = Buffer.from(JSON.stringify({
        resourceId: current.resourceId,
        text: input.text,
        revision: input.expectedRevision,
      }), 'utf8');
      const res = await hubProxy({
        method: 'PUT',
        path: notebookApiPath(grant, false),
        contentType: 'application/json',
        notebookFormat: 'styled-markdown-v2',
        body: new Uint8Array(bodyBytes),
        ...(input.senderLabel ? { senderLabel: input.senderLabel } : {}),
        signal,
      });
      if (res.status === 409) {
        const latest = await readSnapshot(grant, signal);
        return latest ? { status: 409, conflict: true, current: latest } : { status: 502 };
      }
      if (res.status !== 200) return { status: 502 };
      const updated = await readSnapshot(grant, signal);
      if (!updated) return { status: 502 };
      const hubLabel = labelForBinding?.(peer.binding.bindingId);
      audit.record({
        event: 'notebook_write',
        bindingId: peer.binding.bindingId,
        hubId: peer.actor.issuer,
        ...(hubLabel ? { hubLabel } : {}),
        actorSubject: peer.actor.subject,
        ...(input.senderLabel ? { senderLabel: input.senderLabel } : {}),
        grantId: grant.id,
        action: `save:${grant.alias}`,
        textChars: input.text.length,
        mediaCount: 0,
        status: 200,
      });
      changeBus.emit({ kind: 'update', alias: grant.alias });
      return { status: 200, snapshot: updated };
    },
    async saveArchive(peer, grantId, input, signal) {
      const grant = store.resolve(peer, grantId);
      if (!grant) return { status: 404 };
      if (grant.scope !== 'edit' || !grant.includeArchive) return { status: 403 };
      if (typeof input.text !== 'string' || !Number.isSafeInteger(input.expectedRevision) || input.expectedRevision < 0) {
        return { status: 400 };
      }
      if (input.text.length > NOTEBOOK_ARCHIVE_MAX_CHARS || Buffer.byteLength(input.text, 'utf8') > NOTEBOOK_BODY_MAX_BYTES) {
        return { status: 413 };
      }
      const getRes = await hubProxy({ method: 'GET', path: notebookApiPath(grant, true), signal });
      if (getRes.status !== 200) return { status: 502 };
      const current = parseJsonDoc(getRes);
      if (!current) return { status: 502 };
      if (input.policyVersion !== grant.policyVersion || current.revision !== input.expectedRevision) {
        return { status: 409, conflict: true, current };
      }
      const putRes = await hubProxy({
        method: 'PUT',
        path: notebookApiPath(grant, true),
        contentType: 'application/json',
        notebookFormat: 'styled-markdown-v2',
        body: new Uint8Array(Buffer.from(JSON.stringify({
          resourceId: current.resourceId,
          text: input.text,
          revision: input.expectedRevision,
        }), 'utf8')),
        ...(input.senderLabel ? { senderLabel: input.senderLabel } : {}),
        signal,
      });
      if (putRes.status === 409) {
        const retry = await hubProxy({ method: 'GET', path: notebookApiPath(grant, true), signal });
        const latest = retry.status === 200 ? parseJsonDoc(retry) : null;
        return latest ? { status: 409, conflict: true, current: latest } : { status: 502 };
      }
      if (putRes.status !== 200) return { status: 502 };
      const updated = parseJsonDoc(putRes);
      if (!updated) return { status: 502 };
      const hubLabel = labelForBinding?.(peer.binding.bindingId);
      audit.record({
        event: 'notebook_write',
        bindingId: peer.binding.bindingId,
        hubId: peer.actor.issuer,
        ...(hubLabel ? { hubLabel } : {}),
        actorSubject: peer.actor.subject,
        ...(input.senderLabel ? { senderLabel: input.senderLabel } : {}),
        grantId: grant.id,
        action: `save-archive:${grant.alias}`,
        textChars: input.text.length,
        mediaCount: 0,
        status: 200,
      });
      changeBus.emit({ kind: 'update', alias: grant.alias });
      return { status: 200, ...updated };
    },
    async stream(peer, grantId, since, signal) {
      const grant = store.resolve(peer, grantId);
      if (!grant) return undefined;
      const initial = await readSnapshot(grant, signal);
      if (!initial) return undefined;
      const encoder = new TextEncoder();
      let unsubscribe: (() => void) | undefined;
      let heartbeat: ReturnType<typeof setInterval> | undefined;
      let closed = false;
      const cleanup = () => {
        if (heartbeat !== undefined) {
          clearInterval(heartbeat);
          heartbeat = undefined;
        }
        unsubscribe?.();
        unsubscribe = undefined;
      };
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          const send = (event: string, data: unknown) => {
            if (closed) return;
            try {
              controller.enqueue(encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`));
            } catch {
              closed = true;
              cleanup();
            }
          };
          const close = () => {
            if (closed) return;
            closed = true;
            cleanup();
            try { controller.close(); } catch { /* already closed */ }
          };
          if (!since || since !== initial.etag) {
            send('update', { etag: initial.etag, snapshot: initial });
          } else {
            send('status', { etag: initial.etag, scope: initial.scope, policyVersion: initial.policyVersion });
          }
          heartbeat = setInterval(() => {
            if (closed || signal.aborted) { close(); return; }
            const live = store.resolve(peer, grantId);
            if (!live) {
              send('revoked', { grantId });
              close();
              return;
            }
            send('ping', { ts: Date.now() });
          }, 25_000);
          heartbeat.unref?.();
          unsubscribe = changeBus.subscribe(evt => {
            if (closed) return;
            if (evt.kind === 'revoked' && evt.grantId === grantId) {
              send('revoked', { grantId });
              close();
              return;
            }
            const matchesTarget = evt.targetKind === grant.kind && evt.targetId === grant.targetId;
            if (evt.alias !== grant.alias && evt.grantId !== grantId && !matchesTarget) return;
            const live = store.resolve(peer, grantId);
            if (!live) {
              send('revoked', { grantId });
              close();
              return;
            }
            if (evt.kind === 'scope') {
              send('scope', { scope: live.scope, includeArchive: live.includeArchive, policyVersion: live.policyVersion });
              return;
            }
            void readSnapshot(live, signal).then(next => {
              if (!next || closed) return;
              send('update', { etag: next.etag, snapshot: next });
            }).catch(() => undefined);
          });
          signal.addEventListener('abort', () => {
            close();
          }, { once: true });
        },
        cancel() {
          closed = true;
          cleanup();
        },
      });
      return new Response(body, {
        status: 200,
        headers: {
          'content-type': 'text/event-stream; charset=utf-8',
          'cache-control': 'no-cache, no-transform',
          connection: 'keep-alive',
        },
      });
    },
  };
}
