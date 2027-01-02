import type { FederatedNotebookSnapshot } from '@agentopsdeck/shared';
import type { Principal } from './foundation.js';
import type { FederationNotebookMountStore } from './notebooks.js';
import type { ReadTarget } from './read-authority.js';

export const FEDERATED_NOTEBOOK_RESOURCE_PREFIX = 'federated-notebook:';
const UUID_RE = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;

export function parseFederatedNotebookResourceId(resourceId: string): string | undefined {
  if (!resourceId.startsWith(FEDERATED_NOTEBOOK_RESOURCE_PREFIX)) return undefined;
  const mountId = resourceId.slice(FEDERATED_NOTEBOOK_RESOURCE_PREFIX.length);
  return UUID_RE.test(mountId) ? mountId : undefined;
}

export type FederatedNotebookAgentDeps = {
  mounts: FederationNotebookMountStore;
  dispatch: (target: ReadTarget, path: string, signal: AbortSignal, submission?: Record<string, unknown>) => Promise<Response>;
};

function resolveTarget(deps: FederatedNotebookAgentDeps, actor: Principal, mountId: string) {
  const first = deps.mounts.sources(actor, mountId)[0];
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
}

/**
 * Proxies `aod_note_*` machine capability reads/searches to a mounted
 * cross-Hub notebook while preserving `includeArchive`, `revision` CAS, and
 * instant revocation semantics.
 */
export async function proxyFederatedNotebookAgentRead(
  deps: FederatedNotebookAgentDeps,
  actor: Principal,
  resourceId: string,
  params: URLSearchParams,
  signal: AbortSignal,
): Promise<{ status: 200 | 400 | 403 | 404 | 409 | 502; body: Record<string, unknown> }> {
  const mountId = parseFederatedNotebookResourceId(resourceId);
  if (!mountId) return { status: 400, body: { error: 'Invalid federated notebook resource' } };
  const resolved = resolveTarget(deps, actor, mountId);
  if (!resolved) return { status: 404, body: { error: 'not found' } };

  const area = params.get('area') ?? 'hot';
  if (!['hot', 'cold', 'both'].includes(area)) return { status: 400, body: { error: 'Invalid area' } };

  if (params.has('q')) {
    const query = params.get('q') ?? '';
    if (!query.trim() || query.length > 200) return { status: 400, body: { error: 'Invalid search' } };
    const res = await deps.dispatch(
      resolved.target,
      `/notebooks/${resolved.first.grantId}/search?q=${encodeURIComponent(query)}`,
      signal,
    );
    if (res.status === 404 || res.status === 403) return { status: res.status, body: { error: 'forbidden' } };
    if (!res.ok) return { status: 502, body: { error: 'upstream_unavailable' } };
    const data = await res.json().catch(() => null) as { matches?: Array<{ section: 'hot' | 'archive'; line: number; snippet: string }> } | null;
    const filtered = (data?.matches ?? []).filter(m =>
      area === 'both' ? true : area === 'cold' ? m.section === 'archive' : m.section === 'hot',
    );
    return { status: 200, body: { resourceId, results: filtered } };
  }

  if (area === 'both') return { status: 400, body: { error: 'Select one area for a slice' } };
  const start = Number(params.get('start') ?? 0);
  const limit = Number(params.get('limit') ?? 2000);
  if (!Number.isSafeInteger(start) || start < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 4000) {
    return { status: 400, body: { error: 'Invalid range' } };
  }

  const snapRes = await deps.dispatch(resolved.target, `/notebooks/${resolved.first.grantId}/snapshot`, signal);
  if (snapRes.status === 404 || snapRes.status === 403) return { status: snapRes.status, body: { error: 'not found' } };
  if (!snapRes.ok) return { status: 502, body: { error: 'upstream_unavailable' } };
  const snap = await snapRes.json().catch(() => null) as FederatedNotebookSnapshot | null;
  if (!snap) return { status: 502, body: { error: 'upstream_unavailable' } };

  if (area === 'cold' && !snap.includeArchive) return { status: 403, body: { error: 'Archive access not granted' } };
  const fullText = area === 'cold' ? (snap.archiveText ?? '') : snap.text;
  const revision = area === 'cold' ? (snap.archiveRevision ?? 0) : snap.revision;

  if (params.has('revision')) {
    const reqRev = params.get('revision') ?? '';
    if (!/^(0|[1-9][0-9]*)$/.test(reqRev) || Number(reqRev) !== revision) {
      return { status: 409, body: { error: 'revision_changed' } };
    }
  }
  if (start > fullText.length) return { status: 400, body: { error: 'Invalid range' } };
  const slice = fullText.slice(start, start + limit);
  return {
    status: 200,
    body: {
      resourceId,
      area,
      revision,
      start,
      end: start + slice.length,
      total: fullText.length,
      text: slice,
      scope: snap.scope,
    },
  };
}

export async function proxyFederatedNotebookAgentWrite(
  deps: FederatedNotebookAgentDeps,
  actor: Principal,
  resourceId: string,
  input: { text: string; expectedRevision: number; policyVersion: number },
  signal: AbortSignal,
): Promise<{ status: 200 | 403 | 404 | 409 | 502; body: Record<string, unknown> }> {
  const mountId = parseFederatedNotebookResourceId(resourceId);
  if (!mountId) return { status: 403, body: { error: 'Invalid resource' } };
  const resolved = resolveTarget(deps, actor, mountId);
  if (!resolved) return { status: 404, body: { error: 'not found' } };
  const res = await deps.dispatch(
    resolved.target,
    `/notebooks/${resolved.first.grantId}/save`,
    signal,
    { text: input.text, expectedRevision: input.expectedRevision, policyVersion: input.policyVersion },
  );
  const body = await res.json().catch(() => ({})) as Record<string, unknown>;
  if (res.status === 200 || res.status === 403 || res.status === 404 || res.status === 409) {
    return { status: res.status as 200 | 403 | 404 | 409, body };
  }
  return { status: 502, body: { error: 'upstream_unavailable' } };
}
