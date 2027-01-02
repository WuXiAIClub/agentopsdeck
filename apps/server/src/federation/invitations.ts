import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { bindingKey, identifier, principalKey, type Binding, type Principal } from './foundation.js';
import type { ReadTarget } from './read-authority.js';
import type { ResharePolicy, ReshareScope } from './reshare-policy.js';

export type Recipient = { binding: Binding; actor: Principal };

// One store per publishing Hub. Owner-only offer/retire; accept receives the
// authenticated peer context, not identity fields from the invitation body.
export class Invitations {
  constructor(private readonly db: DatabaseSync, private readonly now: () => number = Date.now) {
    db.exec(`CREATE TABLE IF NOT EXISTS federation_invitations (
      id TEXT PRIMARY KEY, binding TEXT NOT NULL, actor TEXT NOT NULL, alias TEXT NOT NULL,
      until_ms INTEGER NOT NULL, state TEXT NOT NULL CHECK(state IN ('pending','accepted','retired'))
    )`);
    const migrations = [
      'ALTER TABLE federation_invitations ADD COLUMN allow_reshare INTEGER NOT NULL DEFAULT 0',
      'ALTER TABLE federation_invitations ADD COLUMN max_hops INTEGER NOT NULL DEFAULT 0',
      'ALTER TABLE federation_invitations ADD COLUMN origin_hub_id TEXT',
      'ALTER TABLE federation_invitations ADD COLUMN origin_node_id TEXT',
      'ALTER TABLE federation_invitations ADD COLUMN origin_grant_id TEXT',
      'ALTER TABLE federation_invitations ADD COLUMN hop_chain_json TEXT',
      'ALTER TABLE federation_invitations ADD COLUMN max_scope TEXT',
      'ALTER TABLE federation_invitations ADD COLUMN upstream_expires INTEGER',
    ];
    for (const sql of migrations) {
      try { db.exec(sql); } catch { /* already migrated */ }
    }
  }

  offer(to: Recipient, alias: string, until: number, reshare?: Partial<ResharePolicy>) {
    if (!Number.isSafeInteger(until) || until <= this.now()) throw new Error('Invalid invitation deadline');
    const id = randomUUID();
    const allowReshare = reshare?.allowReshare === true && (reshare.maxHops ?? 0) >= 1 ? 1 : 0;
    const maxHops = allowReshare ? Math.max(0, Math.min(2, Math.trunc(reshare?.maxHops ?? 1))) : 0;
    const scope: ReshareScope = reshare?.maxScope === 'collaborate' ? 'collaborate' : 'read_only';
    const hopChain = reshare?.hopChain ? JSON.stringify(reshare.hopChain) : null;
    this.db.prepare(`INSERT INTO federation_invitations
      (id, binding, actor, alias, until_ms, state, allow_reshare, max_hops, origin_hub_id, origin_node_id, origin_grant_id, hop_chain_json, max_scope, upstream_expires)
      VALUES(?,?,?,?,?,'pending',?,?,?,?,?,?,?,?)`)
      .run(
        id,
        bindingKey(to.binding),
        principalKey(to.actor),
        identifier(alias),
        until,
        allowReshare,
        maxHops,
        reshare?.originHubId ?? null,
        reshare?.originNodeId ?? null,
        reshare?.originGrantId ?? null,
        hopChain,
        scope,
        reshare?.upstreamExpires ?? null,
      );
    return id;
  }

  resharePolicyFor(id: string, peer: Recipient): ResharePolicy | undefined {
    const row = this.db.prepare(`SELECT allow_reshare, max_hops, origin_hub_id, origin_node_id, origin_grant_id,
      hop_chain_json, max_scope, upstream_expires, until_ms
      FROM federation_invitations WHERE id=? AND binding=? AND actor=? AND state!='retired' AND until_ms>?`)
      .get(id, bindingKey(peer.binding), principalKey(peer.actor), this.now());
    if (!row) return undefined;
    let hopChain: string[] = [];
    if (typeof row.hop_chain_json === 'string' && row.hop_chain_json) {
      try {
        const parsed = JSON.parse(row.hop_chain_json) as unknown;
        if (Array.isArray(parsed)) hopChain = parsed.filter((v): v is string => typeof v === 'string');
      } catch { /* fail closed */ }
    }
    const until = Number(row.until_ms);
    return {
      allowReshare: Number(row.allow_reshare) === 1,
      maxHops: Number(row.max_hops ?? 0),
      originHubId: typeof row.origin_hub_id === 'string' && row.origin_hub_id ? row.origin_hub_id : peer.binding.hubId,
      originNodeId: typeof row.origin_node_id === 'string' && row.origin_node_id ? row.origin_node_id : peer.binding.nodeId,
      originGrantId: typeof row.origin_grant_id === 'string' && row.origin_grant_id ? row.origin_grant_id : id,
      hopChain,
      maxScope: row.max_scope === 'collaborate' ? 'collaborate' : 'read_only',
      upstreamExpires: typeof row.upstream_expires === 'number' ? Math.min(row.upstream_expires, until) : until,
    };
  }

  attachCreated(id: string, peer: Recipient, alias: string, expires: number) {
    if (expires <= this.now()) return false;
    this.db.prepare(`INSERT OR IGNORE INTO federation_invitations
      (id, binding, actor, alias, until_ms, state) VALUES(?,?,?,?,?,'pending')`)
      .run(id, bindingKey(peer.binding), principalKey(peer.actor), identifier(alias), expires);
    return !!this.db.prepare(`SELECT 1 FROM federation_invitations WHERE id=? AND binding=? AND actor=?
      AND alias=? AND until_ms=? AND state!='retired'`)
      .get(id, bindingKey(peer.binding), principalKey(peer.actor), alias, expires);
  }

  accept(id: string, peer: Recipient): ReadTarget | undefined {
    const row = this.db.prepare(`UPDATE federation_invitations SET state='accepted'
      WHERE id=? AND binding=? AND actor=? AND state!='retired' AND until_ms>?
      RETURNING alias`).get(id, bindingKey(peer.binding), principalKey(peer.actor), this.now());
    if (!row || typeof row.alias !== 'string') return;
    return { binding: { ...peer.binding }, actor: { ...peer.actor }, grantId: id,
      resource: { kind: 'session', nodeId: peer.binding.nodeId, alias: row.alias } };
  }

  reconcile(entries: readonly { id: string; peer: Recipient; alias: string; expires: number }[]) {
    const ids = new Set<string>();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      for (const { id, peer, alias, expires } of entries) {
        if (!/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(id) || ids.has(id)
          || !Number.isSafeInteger(expires) || expires <= 0) throw Error('Invalid connector invitation');
        ids.add(id);
        if (expires <= this.now()) { this.retire(id); continue; }
        if (!this.attachCreated(id, peer, identifier(alias), expires))
          throw Error('Connector invitation changed or retired');
      }
      for (const row of this.db.prepare("SELECT id FROM federation_invitations WHERE state!='retired'").all())
        if (!ids.has(String(row.id))) this.retire(String(row.id));
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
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
