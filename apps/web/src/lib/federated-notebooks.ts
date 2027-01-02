import {
  mergeNotebookText3Way,
  type FederatedNotebookGrant,
  type FederatedNotebookInvitation,
  type FederatedNotebookMount,
  type FederatedNotebookSnapshot,
  type NotebookMergeResult,
  type NotebookShareKind,
  type NotebookShareScope,
} from '@agentopsdeck/shared';
import { registerCacheCleaner } from './cache-cleaners.js';
import { getWorkspaceSyncScope } from './workspace-sync-preference.js';

export const FEDERATED_NOTEBOOK_CACHE_KEY = 'agentopsdeck.federated-notebook-cache.v1';
export const FEDERATED_NOTEBOOK_CACHE_MAX_ENTRIES = 32;
export const FEDERATED_NOTEBOOK_CACHE_MAX_BYTES = 2 * 1024 * 1024;
const DRAFT_PREFIX = 'agentopsdeck.federated-notebook-draft:';
const BASE = '/api/hub/v1/federation';

export type StorageLike = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

export type CachedFederatedNotebook = {
  scope: string;
  mountId: string;
  cachedAt: number;
  bytes: number;
  snapshot: FederatedNotebookSnapshot;
};

export type FederatedNotebookDraft = {
  baseText: string;
  text: string;
  revision: number;
  policyVersion: number;
  updatedAt: number;
};

export type FederatedNotebookStreamEvent =
  | { type: 'status'; etag: string; scope: NotebookShareScope; policyVersion: number }
  | { type: 'update'; etag: string; snapshot: FederatedNotebookSnapshot }
  | { type: 'scope'; scope: NotebookShareScope; includeArchive: boolean; policyVersion: number }
  | { type: 'revoked'; grantId?: string }
  | { type: 'ping'; ts?: number };

export type FederatedNotebookSaveOutcome =
  | { status: 'saved'; snapshot: FederatedNotebookSnapshot; autoMerged: boolean }
  | { status: 'conflict'; current: FederatedNotebookSnapshot; merge: NotebookMergeResult }
  | { status: 'forbidden' | 'revoked' | 'error' };

function defaultLocalStorage(): StorageLike | undefined {
  try {
    return typeof localStorage !== 'undefined' ? localStorage : undefined;
  } catch {
    return undefined;
  }
}

function defaultSessionStorage(): StorageLike | undefined {
  try {
    return typeof sessionStorage !== 'undefined' ? sessionStorage : undefined;
  } catch {
    return undefined;
  }
}

function byteLength(text: string): number {
  if (typeof TextEncoder !== 'undefined') return new TextEncoder().encode(text).length;
  return text.length * 2;
}

function cacheEntryId(scope: string, mountId: string): string {
  return JSON.stringify([scope, mountId]);
}

function readCacheMap(storage: StorageLike | undefined): Record<string, CachedFederatedNotebook> {
  if (!storage) return {};
  try {
    const raw = storage.getItem(FEDERATED_NOTEBOOK_CACHE_KEY);
    if (!raw) return {};
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    return parsed as Record<string, CachedFederatedNotebook>;
  } catch {
    return {};
  }
}

function writeCacheMap(storage: StorageLike | undefined, map: Record<string, CachedFederatedNotebook>): void {
  if (!storage) return;
  try {
    if (Object.keys(map).length === 0) storage.removeItem(FEDERATED_NOTEBOOK_CACHE_KEY);
    else storage.setItem(FEDERATED_NOTEBOOK_CACHE_KEY, JSON.stringify(map));
  } catch {
    /* Quota errors never break live editing. */
  }
}

function pruneCacheMap(map: Record<string, CachedFederatedNotebook>): Record<string, CachedFederatedNotebook> {
  const entries = Object.entries(map)
    .filter(([, value]) => value && typeof value.cachedAt === 'number' && value.snapshot && typeof value.bytes === 'number')
    .sort((a, b) => b[1].cachedAt - a[1].cachedAt);
  const kept: Record<string, CachedFederatedNotebook> = {};
  let totalBytes = 0;
  let count = 0;
  for (const [key, entry] of entries) {
    if (count >= FEDERATED_NOTEBOOK_CACHE_MAX_ENTRIES) break;
    if (entry.bytes > FEDERATED_NOTEBOOK_CACHE_MAX_BYTES) continue;
    if (totalBytes + entry.bytes > FEDERATED_NOTEBOOK_CACHE_MAX_BYTES) break;
    kept[key] = entry;
    totalBytes += entry.bytes;
    count += 1;
  }
  return kept;
}

export function readCachedFederatedNotebook(
  scope: string,
  mountId: string,
  storage: StorageLike | undefined = defaultLocalStorage(),
): CachedFederatedNotebook | undefined {
  if (!scope) return undefined;
  const map = readCacheMap(storage);
  const entry = map[cacheEntryId(scope, mountId)];
  return entry ? { ...entry, snapshot: { ...entry.snapshot } } : undefined;
}

export function writeCachedFederatedNotebook(
  scope: string,
  mountId: string,
  snapshot: FederatedNotebookSnapshot,
  storage: StorageLike | undefined = defaultLocalStorage(),
  now = Date.now(),
): void {
  if (!storage || !scope) return;
  const serialized = JSON.stringify(snapshot);
  const bytes = byteLength(serialized);
  if (bytes > FEDERATED_NOTEBOOK_CACHE_MAX_BYTES) return;
  const map = readCacheMap(storage);
  map[cacheEntryId(scope, mountId)] = {
    scope,
    mountId,
    cachedAt: now,
    bytes,
    snapshot: { ...snapshot, mountId },
  };
  writeCacheMap(storage, pruneCacheMap(map));
}

export function removeCachedFederatedNotebook(
  scope: string,
  mountId: string,
  storage: StorageLike | undefined = defaultLocalStorage(),
): void {
  const map = readCacheMap(storage);
  const key = cacheEntryId(scope, mountId);
  if (key in map) {
    delete map[key];
    writeCacheMap(storage, map);
  }
}

export function clearCachedFederatedNotebooks(
  scope?: string,
  storage: StorageLike | undefined = defaultLocalStorage(),
): void {
  if (!storage) return;
  if (!scope) {
    try { storage.removeItem(FEDERATED_NOTEBOOK_CACHE_KEY); } catch { /* ignore */ }
    return;
  }
  const map = readCacheMap(storage);
  let changed = false;
  for (const [key, entry] of Object.entries(map)) {
    if (entry?.scope === scope) {
      delete map[key];
      changed = true;
    }
  }
  if (changed) writeCacheMap(storage, map);
}

function draftKey(scope: string, mountId: string): string {
  return `${DRAFT_PREFIX}${JSON.stringify([scope, mountId])}`;
}

export function readFederatedNotebookDraft(
  scope: string,
  mountId: string,
  storage: StorageLike | undefined = defaultSessionStorage(),
): FederatedNotebookDraft | undefined {
  if (!storage || !scope) return undefined;
  try {
    const raw = storage.getItem(draftKey(scope, mountId));
    if (!raw) return undefined;
    const parsed = JSON.parse(raw) as Partial<FederatedNotebookDraft>;
    if (
      typeof parsed.baseText === 'string'
      && typeof parsed.text === 'string'
      && typeof parsed.revision === 'number'
      && typeof parsed.policyVersion === 'number'
    ) {
      return {
        baseText: parsed.baseText,
        text: parsed.text,
        revision: parsed.revision,
        policyVersion: parsed.policyVersion,
        updatedAt: typeof parsed.updatedAt === 'number' ? parsed.updatedAt : Date.now(),
      };
    }
  } catch { /* ignore */ }
  return undefined;
}

export function writeFederatedNotebookDraft(
  scope: string,
  mountId: string,
  draft: FederatedNotebookDraft,
  storage: StorageLike | undefined = defaultSessionStorage(),
): void {
  if (!storage || !scope) return;
  try { storage.setItem(draftKey(scope, mountId), JSON.stringify(draft)); } catch { /* ignore */ }
}

export function removeFederatedNotebookDraft(
  scope: string,
  mountId: string,
  storage: StorageLike | undefined = defaultSessionStorage(),
): void {
  if (!storage) return;
  try { storage.removeItem(draftKey(scope, mountId)); } catch { /* ignore */ }
}

export function purgeFederatedNotebookState(
  scope: string,
  mountId: string,
  local: StorageLike | undefined = defaultLocalStorage(),
  session: StorageLike | undefined = defaultSessionStorage(),
): void {
  removeCachedFederatedNotebook(scope, mountId, local);
  removeFederatedNotebookDraft(scope, mountId, session);
}

registerCacheCleaner(() => clearCachedFederatedNotebooks());

export type PutNotebookFn = (input: {
  expectedRevision: number;
  text: string;
  policyVersion: number;
}) => Promise<{ status: number; snapshot?: FederatedNotebookSnapshot; current?: FederatedNotebookSnapshot; conflict?: boolean }>;

/**
 * Save a federated notebook edit with optimistic CAS.
 * On a 409 conflict, attempts a single deterministic 3-way merge when `baseText`
 * is known, edits do not overlap, and the peer still grants `edit` scope.
 */
export async function saveFederatedNotebookWithMerge(
  params: {
    baseText: string;
    localText: string;
    expectedRevision: number;
    policyVersion: number;
  },
  put: PutNotebookFn,
): Promise<FederatedNotebookSaveOutcome> {
  const first = await put({
    expectedRevision: params.expectedRevision,
    text: params.localText,
    policyVersion: params.policyVersion,
  });
  if (first.status === 200 && first.snapshot) {
    return { status: 'saved', snapshot: first.snapshot, autoMerged: false };
  }
  if (first.status === 404) return { status: 'revoked' };
  if (first.status === 403) return { status: 'forbidden' };
  if (first.status !== 409 || !first.current) return { status: 'error' };

  const current = first.current;
  const merge = mergeNotebookText3Way(params.baseText, params.localText, current.text);
  if (merge.conflict || current.scope !== 'edit') {
    return { status: 'conflict', current, merge };
  }

  const retry = await put({
    expectedRevision: current.revision,
    text: merge.merged,
    policyVersion: current.policyVersion,
  });
  if (retry.status === 200 && retry.snapshot) {
    return { status: 'saved', snapshot: retry.snapshot, autoMerged: true };
  }
  if (retry.status === 404) return { status: 'revoked' };
  if (retry.status === 403) return { status: 'forbidden' };
  if (retry.status === 409 && retry.current) {
    return {
      status: 'conflict',
      current: retry.current,
      merge: mergeNotebookText3Way(params.baseText, params.localText, retry.current.text),
    };
  }
  return { status: 'error' };
}

export function parseFederatedNotebookSseChunk(buffer: string): {
  events: FederatedNotebookStreamEvent[];
  rest: string;
} {
  const events: FederatedNotebookStreamEvent[] = [];
  const normalized = buffer.replace(/\r\n/g, '\n');
  let cursor = 0;
  for (;;) {
    const boundary = normalized.indexOf('\n\n', cursor);
    if (boundary === -1) break;
    const rawBlock = normalized.slice(cursor, boundary);
    cursor = boundary + 2;
    let eventName = 'message';
    const dataLines: string[] = [];
    for (const line of rawBlock.split('\n')) {
      if (line.startsWith('event:')) eventName = line.slice(6).trim();
      else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim());
    }
    if (!dataLines.length) continue;
    try {
      const payload = JSON.parse(dataLines.join('\n')) as Record<string, unknown>;
      if (eventName === 'update' && payload.snapshot && typeof payload.etag === 'string') {
        events.push({ type: 'update', etag: payload.etag, snapshot: payload.snapshot as FederatedNotebookSnapshot });
      } else if (eventName === 'status' && typeof payload.etag === 'string') {
        events.push({
          type: 'status',
          etag: payload.etag,
          scope: payload.scope === 'edit' ? 'edit' : 'read',
          policyVersion: typeof payload.policyVersion === 'number' ? payload.policyVersion : 1,
        });
      } else if (eventName === 'scope') {
        events.push({
          type: 'scope',
          scope: payload.scope === 'edit' ? 'edit' : 'read',
          includeArchive: Boolean(payload.includeArchive),
          policyVersion: typeof payload.policyVersion === 'number' ? payload.policyVersion : 1,
        });
      } else if (eventName === 'revoked') {
        events.push({
          type: 'revoked',
          ...(typeof payload.grantId === 'string' ? { grantId: payload.grantId } : {}),
        });
      } else if (eventName === 'ping') {
        events.push({ type: 'ping', ...(typeof payload.ts === 'number' ? { ts: payload.ts } : {}) });
      }
    } catch {
      /* Ignore malformed SSE frames. */
    }
  }
  return { events, rest: normalized.slice(cursor) };
}

function recoveryHeaders(extra?: HeadersInit): Record<string, string> {
  const scope = getWorkspaceSyncScope();
  const out: Record<string, string> = {};
  if (extra) {
    new Headers(extra).forEach((value, key) => { out[key] = value; });
  }
  if (scope && !out['x-agentopsdeck-recovery-scope']) {
    out['x-agentopsdeck-recovery-scope'] = scope;
  }
  return out;
}

async function fetchJson<T>(url: string, init?: RequestInit): Promise<T> {
  const headers = recoveryHeaders(init?.headers);
  if (init?.body && !headers['content-type']) headers['content-type'] = 'application/json';
  const res = await fetch(url, {
    credentials: 'include',
    cache: 'no-store',
    ...init,
    headers,
  });
  if (!res.ok) throw Object.assign(new Error(`HTTP ${res.status}`), { status: res.status });
  return res.json() as Promise<T>;
}

export const federatedNotebooksApi = {
  listGrants: (signal?: AbortSignal) =>
    fetchJson<{ grants: FederatedNotebookGrant[] }>(`${BASE}/sharing/notebooks`, { ...(signal ? { signal } : {}) }),
  offerNotebook: (input: {
    binding: string;
    kind: NotebookShareKind;
    targetId: string;
    title?: string;
    scope: NotebookShareScope;
    includeArchive: boolean;
    hours: number;
  }) => fetchJson<{ grant: FederatedNotebookGrant }>(`${BASE}/sharing/notebooks/offer`, {
    method: 'POST',
    body: JSON.stringify(input),
  }),
  setPolicy: (
    binding: string,
    grantId: string,
    input: { expectedPolicyVersion: number; scope?: NotebookShareScope; includeArchive?: boolean },
  ) => fetchJson<{ grant: FederatedNotebookGrant }>(
    `${BASE}/sharing/notebooks/${encodeURIComponent(binding)}/${encodeURIComponent(grantId)}`,
    { method: 'PATCH', body: JSON.stringify(input) },
  ),
  revokeGrant: (binding: string, grantId: string) =>
    fetchJson<{ revoked: boolean }>(
      `${BASE}/sharing/notebooks/${encodeURIComponent(binding)}/${encodeURIComponent(grantId)}`,
      { method: 'DELETE' },
    ),
  listInvitations: (signal?: AbortSignal) =>
    fetchJson<{ invitations: FederatedNotebookInvitation[] }>(`${BASE}/notebook-mounts/invitations`, { ...(signal ? { signal } : {}) }),
  acceptInvitation: (publisher: string, id: string) =>
    fetchJson<{ mountId: string; alias: string }>(`${BASE}/notebook-mounts/accept`, {
      method: 'POST',
      body: JSON.stringify({ publisher, id }),
    }),
  listMounts: (signal?: AbortSignal) =>
    fetchJson<{ notebooks: FederatedNotebookMount[] }>(`${BASE}/notebook-mounts`, { ...(signal ? { signal } : {}) }),
  snapshot: async (mountId: string, since?: string, signal?: AbortSignal): Promise<
    | { status: 304 }
    | { status: 200; snapshot: FederatedNotebookSnapshot }
    | { status: 403 | 404 | 502 }
  > => {
    const query = since ? `?since=${encodeURIComponent(since)}` : '';
    const res = await fetch(`${BASE}/notebook-mounts/${encodeURIComponent(mountId)}/snapshot${query}`, {
      credentials: 'include',
      cache: 'no-store',
      headers: recoveryHeaders(),
      ...(signal ? { signal } : {}),
    });
    if (res.status === 304) return { status: 304 };
    if (res.status === 403 || res.status === 404) return { status: res.status };
    if (!res.ok) return { status: 502 };
    const snapshot = await res.json() as FederatedNotebookSnapshot;
    return { status: 200, snapshot };
  },
  archive: async (mountId: string, signal?: AbortSignal) =>
    fetchJson<{ resourceId: string; text: string; revision: number; updatedAt: number }>(
      `${BASE}/notebook-mounts/${encodeURIComponent(mountId)}/archive`,
      { ...(signal ? { signal } : {}) },
    ),
  search: async (mountId: string, q: string, signal?: AbortSignal) =>
    fetchJson<{ matches: Array<{ section: 'hot' | 'archive'; line: number; snippet: string }> }>(
      `${BASE}/notebook-mounts/${encodeURIComponent(mountId)}/search?q=${encodeURIComponent(q)}`,
      { ...(signal ? { signal } : {}) },
    ),
  putSnapshot: async (
    mountId: string,
    input: { expectedRevision: number; text: string; policyVersion: number },
  ): Promise<{ status: number; snapshot?: FederatedNotebookSnapshot; current?: FederatedNotebookSnapshot; conflict?: boolean }> => {
    const res = await fetch(`${BASE}/notebook-mounts/${encodeURIComponent(mountId)}`, {
      method: 'PUT',
      credentials: 'include',
      cache: 'no-store',
      headers: recoveryHeaders({ 'content-type': 'application/json' }),
      body: JSON.stringify(input),
    });
    const body = await res.json().catch(() => null) as Record<string, unknown> | null;
    if (res.status === 200 && body) {
      const snapshot = (body.snapshot ?? body) as FederatedNotebookSnapshot;
      return { status: 200, snapshot };
    }
    if (res.status === 409 && body?.current) {
      return { status: 409, conflict: true, current: body.current as FederatedNotebookSnapshot };
    }
    return { status: res.status };
  },
  stream: async (
    mountId: string,
    since: string | undefined,
    onEvent: (event: FederatedNotebookStreamEvent) => void,
    signal: AbortSignal,
  ): Promise<'ended' | 'revoked' | 'error'> => {
    const query = since ? `?since=${encodeURIComponent(since)}` : '';
    let res: Response;
    try {
      res = await fetch(`${BASE}/notebook-mounts/${encodeURIComponent(mountId)}/stream${query}`, {
        credentials: 'include',
        cache: 'no-store',
        headers: recoveryHeaders({ accept: 'text/event-stream' }),
        signal,
      });
    } catch {
      return signal.aborted ? 'ended' : 'error';
    }
    if (res.status === 404 || res.status === 403) return 'revoked';
    if (!res.ok || !res.body) return 'error';
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const parsed = parseFederatedNotebookSseChunk(buffer);
        buffer = parsed.rest;
        for (const evt of parsed.events) {
          onEvent(evt);
          if (evt.type === 'revoked') return 'revoked';
        }
      }
      return 'ended';
    } catch {
      return signal.aborted ? 'ended' : 'error';
    } finally {
      reader.releaseLock();
    }
  },
};
