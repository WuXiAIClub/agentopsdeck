export type NotebookShareScope = 'read' | 'edit';
export type NotebookShareKind = 'hub' | 'session';

export type FederatedNotebookGrant = {
  id: string;
  binding: string;
  hub: string;
  subject: string;
  alias: string;
  kind: NotebookShareKind;
  targetId: string;
  scope: NotebookShareScope;
  includeArchive: boolean;
  policyVersion: number;
  expires: number;
  state: 'pending' | 'accepted' | 'retired';
  title?: string | undefined;
};

export type FederatedNotebookInvitation = {
  id: string;
  binding: string;
  publisher: string;
  publisherLabel?: string | undefined;
  alias: string;
  kind: NotebookShareKind;
  scope: NotebookShareScope;
  includeArchive: boolean;
  policyVersion: number;
  expires: number;
  title?: string | undefined;
};

export type FederatedNotebookMount = {
  mountId: string;
  publisher: string;
  publisherLabel?: string | undefined;
  alias: string;
  kind: NotebookShareKind;
  scope: NotebookShareScope;
  includeArchive: boolean;
  policyVersion: number;
  expires: number;
  title?: string | undefined;
  etag?: string | undefined;
};

export type FederatedNotebookSnapshot = {
  mountId?: string | undefined;
  resourceId: string;
  title?: string | undefined;
  text: string;
  revision: number;
  updatedAt: number;
  archiveText?: string | undefined;
  archiveRevision?: number | undefined;
  scope: NotebookShareScope;
  includeArchive: boolean;
  policyVersion: number;
  etag: string;
};

export type NotebookMergeConflictHunk = {
  index: number;
  base: string;
  local: string;
  remote: string;
};

export type NotebookMergeResult = {
  merged: string;
  conflict: boolean;
  conflicts: NotebookMergeConflictHunk[];
};

/**
 * Deterministic, runtime-independent ETag hash (FNV-1a 64-bit x2 mixed -> 24 hex chars)
 * safe for both Node and browser environments without importing node:crypto.
 */
export function computeNotebookEtag(parts: {
  hotRevision: number;
  coldRevision: number;
  scope: NotebookShareScope;
  policyVersion: number;
  title?: string | undefined;
}): string {
  const payload = JSON.stringify([
    parts.hotRevision,
    parts.coldRevision,
    parts.scope,
    parts.policyVersion,
    parts.title ?? '',
  ]);
  let h1 = 0xcbf29ce484222325n;
  let h2 = 0x84222325cbf29ce4n;
  const mask = 0xffffffffffffffffn;
  for (let i = 0; i < payload.length; i++) {
    const ch = BigInt(payload.charCodeAt(i));
    h1 = ((h1 ^ ch) * 0x100000001b3n) & mask;
    h2 = ((h2 ^ (ch + BigInt(i))) * 0x100000001b3n) & mask;
  }
  return `${h1.toString(16).padStart(16, '0')}${h2.toString(16).padStart(16, '0').slice(0, 8)}`;
}

function splitParagraphs(text: string): string[] {
  const normalized = text.replace(/\r\n/g, '\n');
  if (!normalized) return [];
  return normalized.split(/\n{2,}/);
}

/**
 * Pure deterministic paragraph-level 3-way merge.
 * Non-overlapping edits to separate paragraphs merge automatically with
 * `conflict: false`; divergent edits to the same paragraph emit explicit
 * conflict hunks for side-by-side resolution.
 */
export function mergeNotebookText3Way(
  base: string,
  local: string,
  remote: string,
): NotebookMergeResult {
  const bNorm = base.replace(/\r\n/g, '\n');
  const lNorm = local.replace(/\r\n/g, '\n');
  const rNorm = remote.replace(/\r\n/g, '\n');

  if (lNorm === rNorm) return { merged: lNorm, conflict: false, conflicts: [] };
  if (lNorm === bNorm) return { merged: rNorm, conflict: false, conflicts: [] };
  if (rNorm === bNorm) return { merged: lNorm, conflict: false, conflicts: [] };

  const baseBlocks = splitParagraphs(bNorm);
  const localBlocks = splitParagraphs(lNorm);
  const remoteBlocks = splitParagraphs(rNorm);

  // Align common prefix and suffix blocks first so inserts/deletes in distinct
  // regions merge cleanly without shifting block indices.
  let prefix = 0;
  const minLen = Math.min(baseBlocks.length, localBlocks.length, remoteBlocks.length);
  while (
    prefix < minLen
    && baseBlocks[prefix] === localBlocks[prefix]
    && baseBlocks[prefix] === remoteBlocks[prefix]
  ) {
    prefix++;
  }

  let bEnd = baseBlocks.length;
  let lEnd = localBlocks.length;
  let rEnd = remoteBlocks.length;
  while (
    bEnd > prefix
    && lEnd > prefix
    && rEnd > prefix
    && baseBlocks[bEnd - 1] === localBlocks[lEnd - 1]
    && baseBlocks[bEnd - 1] === remoteBlocks[rEnd - 1]
  ) {
    bEnd--;
    lEnd--;
    rEnd--;
  }

  const baseMid = baseBlocks.slice(prefix, bEnd);
  const localMid = localBlocks.slice(prefix, lEnd);
  const remoteMid = remoteBlocks.slice(prefix, rEnd);

  const localChangedAll = localMid.join('\n\n') !== baseMid.join('\n\n');
  const remoteChangedAll = remoteMid.join('\n\n') !== baseMid.join('\n\n');

  if (!localChangedAll) {
    const merged = [...baseBlocks.slice(0, prefix), ...remoteMid, ...baseBlocks.slice(bEnd)].join('\n\n');
    return { merged, conflict: false, conflicts: [] };
  }
  if (!remoteChangedAll) {
    const merged = [...baseBlocks.slice(0, prefix), ...localMid, ...baseBlocks.slice(bEnd)].join('\n\n');
    return { merged, conflict: false, conflicts: [] };
  }

  // If the middle segments share the same block count, merge block-by-block so
  // edits to separate paragraphs inside the middle region auto-merge cleanly.
  const maxMid = Math.max(baseMid.length, localMid.length, remoteMid.length);
  const conflicts: NotebookMergeConflictHunk[] = [];
  const mergedMid: string[] = [];

  if (localMid.length === baseMid.length && remoteMid.length === baseMid.length) {
    for (let i = 0; i < maxMid; i++) {
      const b = baseMid[i] ?? '';
      const l = localMid[i] ?? '';
      const r = remoteMid[i] ?? '';
      if (l === r) mergedMid.push(l);
      else if (l === b) mergedMid.push(r);
      else if (r === b) mergedMid.push(l);
      else {
        conflicts.push({ index: prefix + i, base: b, local: l, remote: r });
        mergedMid.push(l);
      }
    }
    const merged = [...baseBlocks.slice(0, prefix), ...mergedMid, ...baseBlocks.slice(bEnd)].join('\n\n');
    return { merged, conflict: conflicts.length > 0, conflicts };
  }

  // Structural mismatch (e.g., different paragraph counts modified on both sides)
  // — check if one side only prepended or appended relative to base.
  const baseStr = baseMid.join('\n\n');
  const localStr = localMid.join('\n\n');
  const remoteStr = remoteMid.join('\n\n');
  if (localStr.startsWith(baseStr) && remoteStr.endsWith(baseStr)) {
    const localSuffix = localStr.slice(baseStr.length);
    const remotePrefix = remoteStr.slice(0, remoteStr.length - baseStr.length);
    const merged = [...baseBlocks.slice(0, prefix), `${remotePrefix}${baseStr}${localSuffix}`, ...baseBlocks.slice(bEnd)]
      .filter(Boolean)
      .join('\n\n');
    return { merged, conflict: false, conflicts: [] };
  }
  if (remoteStr.startsWith(baseStr) && localStr.endsWith(baseStr)) {
    const remoteSuffix = remoteStr.slice(baseStr.length);
    const localPrefix = localStr.slice(0, localStr.length - baseStr.length);
    const merged = [...baseBlocks.slice(0, prefix), `${localPrefix}${baseStr}${remoteSuffix}`, ...baseBlocks.slice(bEnd)]
      .filter(Boolean)
      .join('\n\n');
    return { merged, conflict: false, conflicts: [] };
  }

  conflicts.push({
    index: prefix,
    base: baseStr,
    local: localStr,
    remote: remoteStr,
  });
  return { merged: lNorm, conflict: true, conflicts };
}
