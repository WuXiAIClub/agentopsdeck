import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { bindingKey, identifier, principalKey, type Binding, type Mount, type Principal, type ResourceRef } from './foundation.js';
import type { ResharePolicy } from './reshare-policy.js';

// Dedicated receiving-Hub index. Callers own the database lifecycle and verify grants separately.
export class MountStore {
  constructor(private readonly db: DatabaseSync, private readonly hubId: string) {
    identifier(hubId);
    db.exec(`
      CREATE TABLE IF NOT EXISTS federation_mounts (
        hub TEXT NOT NULL, actor TEXT NOT NULL, node TEXT NOT NULL, alias TEXT NOT NULL,
        id TEXT PRIMARY KEY, UNIQUE(hub, actor, node, alias)
      );
      CREATE TABLE IF NOT EXISTS federation_sources (
        binding TEXT NOT NULL, actor TEXT NOT NULL, grant_id TEXT NOT NULL,
        mount_id TEXT NOT NULL REFERENCES federation_mounts(id),
        PRIMARY KEY(binding, actor, grant_id)
      );
      CREATE TABLE IF NOT EXISTS federation_hidden (
        mount_id TEXT PRIMARY KEY REFERENCES federation_mounts(id) ON DELETE CASCADE
      );
      CREATE INDEX IF NOT EXISTS federation_by_mount ON federation_sources(mount_id);
      CREATE TABLE IF NOT EXISTS federation_retired_sources (
        binding TEXT NOT NULL, actor TEXT NOT NULL, grant_id TEXT NOT NULL,
        PRIMARY KEY(binding, actor, grant_id)
      );
      CREATE TRIGGER IF NOT EXISTS federation_retire_source AFTER INSERT ON federation_retired_sources
      BEGIN
        DELETE FROM federation_sources WHERE binding=NEW.binding AND actor=NEW.actor AND grant_id=NEW.grant_id;
      END;
      CREATE TABLE IF NOT EXISTS federation_mount_provenance (
        mount_id TEXT PRIMARY KEY REFERENCES federation_mounts(id) ON DELETE CASCADE,
        origin_hub_id TEXT NOT NULL,
        origin_node_id TEXT NOT NULL,
        origin_grant_id TEXT NOT NULL,
        hop_chain_json TEXT NOT NULL,
        allow_reshare INTEGER NOT NULL DEFAULT 0,
        max_hops INTEGER NOT NULL DEFAULT 0,
        max_scope TEXT NOT NULL DEFAULT 'read_only',
        upstream_expires INTEGER NOT NULL
      );
    `);
  }

  recordProvenance(mountId: string, policy: ResharePolicy): void {
    this.db.prepare(`INSERT OR REPLACE INTO federation_mount_provenance
      (mount_id, origin_hub_id, origin_node_id, origin_grant_id, hop_chain_json, allow_reshare, max_hops, max_scope, upstream_expires)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(
        identifier(mountId),
        identifier(policy.originHubId),
        identifier(policy.originNodeId),
        identifier(policy.originGrantId),
        JSON.stringify(policy.hopChain),
        policy.allowReshare ? 1 : 0,
        Math.max(0, Math.min(2, Math.trunc(policy.maxHops))),
        policy.maxScope === 'collaborate' ? 'collaborate' : 'read_only',
        policy.upstreamExpires,
      );
  }

  provenance(mountId: string): ResharePolicy | undefined {
    const row = this.db.prepare('SELECT * FROM federation_mount_provenance WHERE mount_id=?').get(identifier(mountId));
    if (!row) return undefined;
    let hopChain: string[] = [];
    try {
      const parsed = JSON.parse(String(row.hop_chain_json)) as unknown;
      if (Array.isArray(parsed)) hopChain = parsed.filter((v): v is string => typeof v === 'string');
    } catch { return undefined; }
    return {
      originHubId: String(row.origin_hub_id),
      originNodeId: String(row.origin_node_id),
      originGrantId: String(row.origin_grant_id),
      hopChain,
      allowReshare: Number(row.allow_reshare) === 1,
      maxHops: Number(row.max_hops),
      maxScope: row.max_scope === 'collaborate' ? 'collaborate' : 'read_only',
      upstreamExpires: Number(row.upstream_expires),
    };
  }

  private scope(actor: Principal, binding: Binding, grant: string) {
    if (binding.hubId !== this.hubId) throw new Error('Wrong receiving Hub');
    return [bindingKey(binding), principalKey(actor), identifier(grant)] as const;
  }

  attach(actor: Principal, binding: Binding, grant: string, resource: ResourceRef): string {
    const source = this.scope(actor, binding, grant);
    if (resource.nodeId !== binding.nodeId || resource.kind !== 'session') throw new Error('Wrong resource');
    const key = [this.hubId, source[1], resource.nodeId, identifier(resource.alias)];
    this.db.exec('SAVEPOINT federation_attach');
    try {
      if (this.db.prepare('SELECT 1 FROM federation_retired_sources WHERE binding=? AND actor=? AND grant_id=?')
        .get(...source)) throw new Error('Retired grant');
      this.db.prepare('INSERT INTO federation_mounts VALUES(?,?,?,?,?) ON CONFLICT(hub,actor,node,alias) DO NOTHING')
        .run(...key, randomUUID());
      const row = this.db.prepare('SELECT id FROM federation_mounts WHERE hub=? AND actor=? AND node=? AND alias=?')
        .get(...key) as { id: string };
      this.db.prepare('INSERT INTO federation_sources VALUES(?,?,?,?) ON CONFLICT DO NOTHING').run(...source, row.id);
      if (!this.db.prepare('SELECT 1 FROM federation_sources WHERE binding=? AND actor=? AND grant_id=? AND mount_id=?')
        .get(...source, row.id)) throw new Error('Conflicting grant target');
      this.db.exec('RELEASE federation_attach');
      return row.id;
    } catch (error) {
      this.db.exec('ROLLBACK TO federation_attach; RELEASE federation_attach');
      throw error;
    }
  }

  mountedGrant(actor: Principal, binding: Binding, grant: string) {
    const row = this.db.prepare('SELECT mount_id FROM federation_sources WHERE binding=? AND actor=? AND grant_id=?')
      .get(...this.scope(actor, binding, grant));
    return typeof row?.mount_id === 'string' ? row.mount_id : null;
  }

  leave(actor: Principal, id: string) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const sources = this.sources(actor, id);
      for (const source of sources) this.detach(actor, source.binding, source.grantId);
      this.db.exec('COMMIT');
      return sources.length;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  detach(actor: Principal, binding: Binding, grant: string) {
    return this.db.prepare('INSERT INTO federation_retired_sources VALUES(?,?,?) ON CONFLICT DO NOTHING')
      .run(...this.scope(actor, binding, grant)).changes === 1;
  }

  // Page local candidates only; the caller must confirm an active grant before display.
  visibility(actor: Principal, id: string, hidden: boolean) {
    if (!this.resolve(actor, id)) return false;
    this.db.prepare(hidden ? 'INSERT OR IGNORE INTO federation_hidden VALUES (?)'
      : 'DELETE FROM federation_hidden WHERE mount_id=?').run(id);
    return true;
  }

  candidates(actor: Principal, after = '', hidden = false) {
    return this.db.prepare(`SELECT m.id,m.node,m.alias,s.binding,s.grant_id FROM federation_mounts m
      JOIN federation_sources s ON s.mount_id=m.id AND s.actor=m.actor
      WHERE m.hub=? AND m.actor=? AND m.id IN (
        SELECT p.id FROM federation_mounts p WHERE p.hub=? AND p.actor=? AND p.id>?
          AND EXISTS (SELECT 1 FROM federation_hidden h WHERE h.mount_id=p.id)=?
          AND EXISTS (SELECT 1 FROM federation_sources x WHERE x.mount_id=p.id)
        ORDER BY p.id LIMIT 50
      ) ORDER BY m.id`).all(this.hubId, principalKey(actor), this.hubId, principalKey(actor), after, Number(hidden))
      .map(row => {
        const [nodeId, hubId, bindingId] = JSON.parse(String(row.binding));
        const binding = { nodeId, hubId, bindingId };
        if (bindingKey(binding) !== row.binding || nodeId !== row.node || hubId !== this.hubId)
          throw new Error('Invalid mount source');
        return { mountId: String(row.id), target: { actor, binding, grantId: String(row.grant_id),
          resource: { nodeId, alias: String(row.alias), kind: 'session' as const } } };
      });
  }

  // Preserve dormant IDs for saved layouts, but never resolve a mount without a source.
  sources(actor: Principal, mountId: string) {
    const mount = this.resolve(actor, mountId);
    if (!mount) return [];
    return this.db.prepare('SELECT binding,grant_id FROM federation_sources WHERE mount_id=? AND actor=? ORDER BY binding,grant_id')
      .all(mountId, principalKey(actor)).map(row => {
        const [nodeId, hubId, bindingId] = JSON.parse(String(row.binding));
        const binding = { nodeId, hubId, bindingId };
        if (bindingKey(binding) !== row.binding || nodeId !== mount.resource.nodeId || hubId !== this.hubId)
          throw new Error('Invalid mount source');
        return { actor, binding, grantId: identifier(String(row.grant_id)), resource: mount.resource };
      });
  }

  // Lookup upstream sources for a local mount ID independent of the downstream peer's actor.
  sourcesByMountId(mountId: string) {
    const mount = this.db.prepare(`SELECT actor, node, alias FROM federation_mounts m WHERE hub=? AND id=?
      AND EXISTS (SELECT 1 FROM federation_sources s WHERE s.mount_id=m.id)`)
      .get(this.hubId, identifier(mountId)) as { actor: string; node: string; alias: string } | undefined;
    if (!mount) return [];
    const [issuer, subject] = JSON.parse(mount.actor) as [string, string];
    const actor: Principal = { issuer, subject };
    if (principalKey(actor) !== mount.actor) throw new Error('Invalid mount actor');
    const resource: ResourceRef = { nodeId: mount.node, kind: 'session', alias: mount.alias };
    return this.db.prepare('SELECT binding,grant_id FROM federation_sources WHERE mount_id=? AND actor=? ORDER BY binding,grant_id')
      .all(mountId, mount.actor).map(row => {
        const [nodeId, hubId, bindingId] = JSON.parse(String(row.binding));
        const binding = { nodeId, hubId, bindingId };
        if (bindingKey(binding) !== row.binding || nodeId !== resource.nodeId || hubId !== this.hubId)
          throw new Error('Invalid mount source');
        return { actor, binding, grantId: identifier(String(row.grant_id)), resource };
      });
  }

  resolve(actor: Principal, mountId: string): Mount | undefined {
    const row = this.db.prepare(`SELECT node, alias FROM federation_mounts m WHERE hub=? AND actor=? AND id=?
      AND EXISTS (SELECT 1 FROM federation_sources s WHERE s.mount_id=m.id)`)
      .get(this.hubId, principalKey(actor), identifier(mountId)) as { node: string; alias: string } | undefined;
    return row && { mountId, resource: { nodeId: row.node, kind: 'session', alias: row.alias } };
  }
}
