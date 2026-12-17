import type { DatabaseSync } from 'node:sqlite';
import { negotiate, type federationOptions } from './foundation.js';
import { MountStore } from './mount-store.js';
import { ReadAuthority, type ReadTarget } from './read-authority.js';

type Options = ReturnType<typeof federationOptions>;

// The caller owns the isolated SQLite handles. Do not even open storage for unsupported peers.
export function openExport(options: Options, peer: unknown, open: () => DatabaseSync,
  nodeId: string, clock?: () => number) {
  if (!negotiate(options, 'export', peer)) return;
  return new ReadAuthority(open(), nodeId, clock);
}

export function openImport(options: Options, peer: unknown, open: () => DatabaseSync, hubId: string) {
  if (!negotiate(options, 'import', peer)) return;
  return new MountStore(open(), hubId);
}

// Synchronous owner-side boundary for a single delivery. Never trust a prior Hub mount
// or retain the result across asynchronous work. The transport must authenticate t independently.
export function acceptsRevision(owner: ReadAuthority, t: ReadTarget, revision: number) {
  return Number.isSafeInteger(revision) && revision > 0 && owner.current(t)?.revision === revision;
}
