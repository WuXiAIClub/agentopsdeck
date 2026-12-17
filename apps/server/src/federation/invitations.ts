import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { bindingKey, identifier, principalKey, type Binding, type Principal } from './foundation.js';
import type { ReadTarget } from './read-authority.js';

export type Recipient = { binding: Binding; actor: Principal };

// One store per publishing Hub. Owner-only offer/retire; accept receives the
// authenticated peer context, not identity fields from the invitation body.
export class Invitations {
  constructor(private readonly db: DatabaseSync, private readonly now: () => number = Date.now) {
    db.exec(`CREATE TABLE IF NOT EXISTS federation_invitations (
      id TEXT PRIMARY KEY, binding TEXT NOT NULL, actor TEXT NOT NULL, alias TEXT NOT NULL,
      until_ms INTEGER NOT NULL, state TEXT NOT NULL CHECK(state IN ('pending','accepted','retired'))
    )`);
  }

  offer(to: Recipient, alias: string, until: number) {
    if (!Number.isSafeInteger(until) || until <= this.now()) throw new Error('Invalid invitation deadline');
    const id = randomUUID();
    this.db.prepare("INSERT INTO federation_invitations VALUES(?,?,?,?,?,'pending')")
      .run(id, bindingKey(to.binding), principalKey(to.actor), identifier(alias), until);
    return id;
  }

  accept(id: string, peer: Recipient): ReadTarget | undefined {
    const row = this.db.prepare(`UPDATE federation_invitations SET state='accepted'
      WHERE id=? AND binding=? AND actor=? AND state!='retired' AND until_ms>?
      RETURNING alias`).get(id, bindingKey(peer.binding), principalKey(peer.actor), this.now());
    if (!row || typeof row.alias !== 'string') return;
    return { binding: { ...peer.binding }, actor: { ...peer.actor }, grantId: id,
      resource: { kind: 'session', nodeId: peer.binding.nodeId, alias: row.alias } };
  }

  deadline(id: string, peer: Recipient) {
    const row = this.db.prepare(`SELECT until_ms FROM federation_invitations
      WHERE id=? AND binding=? AND actor=? AND state!='retired' AND until_ms>?`)
      .get(id, bindingKey(peer.binding), principalKey(peer.actor), this.now());
    return typeof row?.until_ms === 'number' ? row.until_ms : 0;
  }

  active(peer: Recipient) {
    return this.db.prepare(`SELECT id,alias,until_ms AS expires,state FROM federation_invitations
      WHERE binding=? AND actor=? AND state!='retired' AND until_ms>? ORDER BY until_ms,id`)
      .all(bindingKey(peer.binding), principalKey(peer.actor), this.now()) as
      { id: string; alias: string; expires: number; state: 'pending' | 'accepted' }[];
  }

  retire(id: string) {
    return this.db.prepare("UPDATE federation_invitations SET state='retired' WHERE id=? AND state!='retired'")
      .run(id).changes === 1;
  }
}
