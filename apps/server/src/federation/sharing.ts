import type { Invitations, Recipient } from './invitations.js';
import type { MountStore } from './mount-store.js';
import type { Principal } from './foundation.js';
import { MAX_LEASE_MS, type ReadAuthority, type ReadTarget } from './read-authority.js';

// In-process adapter for isolated deployments. Never expose these owner objects to a peer.
export function receive(invites: Invitations, connector: ReadAuthority, mounts: MountStore,
  id: string, recipient: Recipient, now: number, expires: number) {
  const target = invites.accept(id, recipient);
  if (!target) return;
  if (!connector.current(target) && !connector.apply(target, 0, Math.min(now + MAX_LEASE_MS, expires), expires)) return;
  if (!connector.current(target)) return;
  const mountId = mounts.attach(target.actor, target.binding, id, target.resource);
  return { mountId, target };
}

export function withdraw(invites: Invitations, connector: ReadAuthority, mounts: MountStore, target: ReadTarget) {
  invites.retire(target.grantId);
  connector.revoke(target.binding, target.grantId);
  mounts.detach(target.actor, target.binding, target.grantId);
}

export function directory(mounts: MountStore, actor: Principal, lookup: (node: string) => ReadAuthority | undefined, after = '') {
  const visible = new Set<string>();
  const rows = mounts.candidates(actor, after);
  for (const { mountId, target } of rows) {
    if (!visible.has(mountId) && lookup(target.resource.nodeId)?.current(target)) visible.add(mountId);
  }
  return { sessions: [...visible].map(mountId => ({ mountId, readOnly: true })), cursor: rows.at(-1)?.mountId };
}
