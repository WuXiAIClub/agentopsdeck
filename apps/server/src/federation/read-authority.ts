import type { DatabaseSync } from 'node:sqlite';
import { isNodeId } from '../connector/node-identity.js';
import { bindingKey, identifier, principalKey, type Binding, type Principal, type ResourceRef } from './foundation.js';

export type ReadTarget = Readonly<{
  binding: Binding; actor: Principal; resource: ResourceRef; grantId: string;
}>;
export const MAX_LEASE_MS = 300_000;

// Connector owner commands only. A receiving Hub gets a read decision, never this writer.
// Binding and grant IDs are single-use. Retirement wins even over an in-flight first issue.
export class ReadAuthority {
  constructor(private readonly db: DatabaseSync, private readonly nodeId: string,
    private readonly clock: () => number = Date.now) {
    if (!isNodeId(nodeId)) throw new Error('Invalid connector node');
    db.exec(`
      CREATE TABLE IF NOT EXISTS federation_bindings (
        id TEXT PRIMARY KEY, retired INTEGER NOT NULL CHECK(retired IN (0,1))
      );
      CREATE TABLE IF NOT EXISTS federation_read_grants (
        binding TEXT NOT NULL, grant_id TEXT NOT NULL, actor TEXT NOT NULL, alias TEXT NOT NULL,
        revision INTEGER NOT NULL, issued INTEGER NOT NULL, deadline INTEGER NOT NULL, expires INTEGER NOT NULL,
        PRIMARY KEY(binding, grant_id)
      );
      CREATE TABLE IF NOT EXISTS federation_revocations (
        binding TEXT NOT NULL, grant_id TEXT NOT NULL, PRIMARY KEY(binding, grant_id)
      );
    `);
  }

  private key(binding: Binding) {
    if (binding.nodeId !== this.nodeId) throw new Error('Wrong connector');
    return bindingKey(binding);
  }

  bind(binding: Binding) {
    const key = this.key(binding);
    this.db.prepare('INSERT INTO federation_bindings VALUES (?,0) ON CONFLICT DO NOTHING').run(key);
    return !!this.db.prepare('SELECT 1 FROM federation_bindings WHERE id=? AND retired=0').get(key);
  }

  retire(binding: Binding) {
    return this.db.prepare(`INSERT INTO federation_bindings VALUES (?,1)
      ON CONFLICT(id) DO UPDATE SET retired=1 WHERE retired=0`).run(this.key(binding)).changes === 1;
  }

  revoke(binding: Binding, grantId: string) {
    return this.db.prepare('INSERT INTO federation_revocations VALUES (?,?) ON CONFLICT DO NOTHING')
      .run(this.key(binding), identifier(grantId)).changes === 1;
  }

  private target(t: ReadTarget) {
    if (t.resource.nodeId !== this.nodeId || t.resource.kind !== 'session') throw new Error('Wrong resource');
    return [this.key(t.binding), identifier(t.grantId), principalKey(t.actor), identifier(t.resource.alias)] as const;
  }

  private now(binding: string, grant: string) {
    const now = this.clock();
    if (!Number.isSafeInteger(now) || now < 0) throw new Error('Invalid clock');
    // Persist observed expiry on the owner connection, including unsuccessful renewals.
    const expired = this.db.prepare(`SELECT 1 FROM federation_read_grants
      WHERE binding=? AND grant_id=? AND deadline<=?`).get(binding, grant, now);
    if (expired) this.db.prepare(`INSERT OR IGNORE INTO federation_revocations
      SELECT binding,grant_id FROM federation_read_grants WHERE binding=? AND grant_id=? AND deadline<=?`)
      .run(binding, grant, now);
    return now;
  }

  // Absolute lease deadlines make duplicate requests incapable of extending a lease.
  // Revision zero creates; renewals cannot change audience, object or business deadline.
  apply(t: ReadTarget, expected: number, deadline: number, expires: number) {
    const [binding, grant, actor, alias] = this.target(t);
    const now = this.now(binding, grant);
    if (!Number.isSafeInteger(expected) || expected < 0 || expected >= Number.MAX_SAFE_INTEGER
      || !Number.isSafeInteger(deadline) || !Number.isSafeInteger(expires)
      || deadline <= now || deadline > expires || deadline - now > MAX_LEASE_MS) return false;
    return this.db.prepare(`INSERT INTO federation_read_grants
      SELECT :binding,:grant,:actor,:alias,:expected+1,:now,:deadline,:expires
      WHERE EXISTS (SELECT 1 FROM federation_bindings WHERE id=:binding AND retired=0)
        AND NOT EXISTS (SELECT 1 FROM federation_revocations WHERE binding=:binding AND grant_id=:grant)
        AND (:expected=0 OR EXISTS (SELECT 1 FROM federation_read_grants WHERE binding=:binding AND grant_id=:grant))
      ON CONFLICT(binding,grant_id) DO UPDATE SET revision=excluded.revision,
        issued=excluded.issued,deadline=excluded.deadline
      WHERE revision=:expected AND actor=:actor AND alias=:alias AND expires=:expires
        AND issued<=:now AND deadline>:now AND deadline<:deadline`)
      .run({ binding, grant, actor, alias, expected, now, deadline, expires }).changes === 1;
  }

  // Recheck on each delivery; a previous revision is not an authorization cache.
  resolve(binding: Binding, actor: Principal, grantId: string): ReadTarget | undefined {
    const row = this.db.prepare('SELECT alias FROM federation_read_grants WHERE binding=? AND actor=? AND grant_id=?')
      .get(this.key(binding), principalKey(actor), identifier(grantId));
    if (!row || typeof row.alias !== 'string') return;
    const target: ReadTarget = { binding, actor, grantId, resource: { nodeId: this.nodeId, kind: 'session', alias: row.alias } };
    return this.current(target) ? target : undefined;
  }

  current(t: ReadTarget) {
    const target = this.target(t);
    const now = this.now(target[0], target[1]);
    const row = this.db.prepare(`SELECT g.revision,g.deadline FROM federation_read_grants g
      JOIN federation_bindings b ON b.id=g.binding AND b.retired=0
      WHERE g.binding=? AND g.grant_id=? AND g.actor=? AND g.alias=?
        AND g.issued<=? AND g.deadline>? AND g.expires>?
        AND NOT EXISTS (SELECT 1 FROM federation_revocations r WHERE r.binding=g.binding AND r.grant_id=g.grant_id)`)
      .get(...target, now, now, now) as { revision: number; deadline: number } | undefined;
    return row && { revision: row.revision, deadline: row.deadline };
  }
}
