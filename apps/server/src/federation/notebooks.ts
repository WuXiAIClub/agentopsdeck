import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { NotebookShareKind, NotebookShareScope } from '@agentopsdeck/shared';
import { bindingKey, identifier, principalKey, type Binding, type Principal } from './foundation.js';
import type { Recipient } from './invitations.js';

export type PublishedNotebookTarget = {
  binding: string;
  alias: string;
  kind: NotebookShareKind;
  targetId: string;
  ownerUserId: string;
  title?: string | undefined;
};

export type StoredNotebookGrant = {
  id: string;
  binding: string;
  actor: string;
  alias: string;
  kind: NotebookShareKind;
  targetId: string;
  ownerUserId: string;
  title?: string | undefined;
  scope: NotebookShareScope;
  includeArchive: boolean;
  policyVersion: number;
  expires: number;
  state: 'pending' | 'accepted' | 'retired';
};

export type ResolvedNotebookGrant = {
  id: string;
  binding: Binding;
  actor: Principal;
  alias: string;
  kind: NotebookShareKind;
  targetId: string;
  ownerUserId: string;
  title?: string | undefined;
  scope: NotebookShareScope;
  includeArchive: boolean;
  policyVersion: number;
  expires: number;
};

export type NotebookMountTarget = {
  mountId: string;
  binding: Binding;
  actor: Principal;
  grantId: string;
  alias: string;
};

function validTargetId(value: string): string {
  if (typeof value !== 'string' || !value.trim() || value.length > 1024 || /[\x00-\x1f\x7f]/.test(value)) {
    throw new Error('Invalid notebook target identifier');
  }
  if (value.includes('..')) throw new Error('Invalid notebook target identifier');
  return value.trim();
}

function validScope(value: unknown): value is NotebookShareScope {
  return value === 'read' || value === 'edit';
}

function validKind(value: unknown): value is NotebookShareKind {
  return value === 'hub' || value === 'session';
}

/**
 * Publisher-side SQLite store for federated shared notebooks.
 * Never stores local file-binding locks or machine credentials.
 */
export class FederationNotebookStore {
  constructor(private readonly db: DatabaseSync, private readonly now: () => number = Date.now) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS federation_published_notebooks (
        binding TEXT NOT NULL,
        alias TEXT NOT NULL,
        kind TEXT NOT NULL CHECK(kind IN ('hub','session')),
        target_id TEXT NOT NULL,
        owner_user_id TEXT NOT NULL,
        title TEXT,
        PRIMARY KEY(binding, alias)
      );
      CREATE TABLE IF NOT EXISTS federation_notebook_grants (
        id TEXT PRIMARY KEY,
        binding TEXT NOT NULL,
        actor TEXT NOT NULL,
        alias TEXT NOT NULL,
        scope TEXT NOT NULL CHECK(scope IN ('read','edit')),
        include_archive INTEGER NOT NULL CHECK(include_archive IN (0,1)),
        policy_version INTEGER NOT NULL DEFAULT 1,
        until_ms INTEGER NOT NULL,
        state TEXT NOT NULL CHECK(state IN ('pending','accepted','retired')),
        FOREIGN KEY(binding, alias) REFERENCES federation_published_notebooks(binding, alias)
      );
      CREATE INDEX IF NOT EXISTS federation_notebook_grants_peer ON federation_notebook_grants(binding, actor, state);
    `);
  }

  offer(
    to: Recipient,
    input: {
      kind: NotebookShareKind;
      targetId: string;
      ownerUserId: string;
      alias?: string | undefined;
      title?: string | undefined;
      scope?: NotebookShareScope | undefined;
      includeArchive?: boolean | undefined;
      until: number;
    },
  ): StoredNotebookGrant {
    if (!validKind(input.kind)) throw new Error('Invalid notebook share kind');
    const targetId = validTargetId(input.targetId);
    const ownerUserId = identifier(input.ownerUserId);
    const scope: NotebookShareScope = input.scope ?? 'read';
    if (!validScope(scope)) throw new Error('Invalid notebook share scope');
    if (!Number.isSafeInteger(input.until) || input.until <= this.now()) {
      throw new Error('Invalid notebook grant deadline');
    }
    const bKey = bindingKey(to.binding);
    const aKey = principalKey(to.actor);
    const alias = identifier(input.alias ?? `nb-${randomUUID()}`);
    const title = typeof input.title === 'string' && input.title.trim() ? input.title.trim().slice(0, 200) : null;
    const includeArchive = Boolean(input.includeArchive);

    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db.prepare(`INSERT INTO federation_published_notebooks (binding, alias, kind, target_id, owner_user_id, title)
        VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(binding, alias) DO UPDATE SET
          kind=excluded.kind, target_id=excluded.target_id, owner_user_id=excluded.owner_user_id,
          title=COALESCE(excluded.title, federation_published_notebooks.title)`)
        .run(bKey, alias, input.kind, targetId, ownerUserId, title);

      const id = randomUUID();
      this.db.prepare(`INSERT INTO federation_notebook_grants
        (id, binding, actor, alias, scope, include_archive, policy_version, until_ms, state)
        VALUES (?, ?, ?, ?, ?, ?, 1, ?, 'pending')`)
        .run(id, bKey, aKey, alias, scope, includeArchive ? 1 : 0, input.until);
      this.db.exec('COMMIT');

      return {
        id,
        binding: bKey,
        actor: aKey,
        alias,
        kind: input.kind,
        targetId,
        ownerUserId,
        ...(title ? { title } : {}),
        scope,
        includeArchive,
        policyVersion: 1,
        expires: input.until,
        state: 'pending',
      };
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  pending(peer: Recipient): StoredNotebookGrant[] {
    const rows = this.db.prepare(`SELECT g.id, g.binding, g.actor, g.alias, g.scope, g.include_archive,
        g.policy_version, g.until_ms, g.state, p.kind, p.target_id, p.owner_user_id, p.title
      FROM federation_notebook_grants g
      JOIN federation_published_notebooks p ON p.binding = g.binding AND p.alias = g.alias
      WHERE g.binding = ? AND g.actor = ? AND g.state = 'pending' AND g.until_ms > ?
      ORDER BY g.until_ms ASC, g.id ASC`)
      .all(bindingKey(peer.binding), principalKey(peer.actor), this.now()) as Array<Record<string, unknown>>;
    return rows.map(mapGrantRow);
  }

  accept(id: string, peer: Recipient): ResolvedNotebookGrant | undefined {
    const bKey = bindingKey(peer.binding);
    const aKey = principalKey(peer.actor);
    const updated = this.db.prepare(`UPDATE federation_notebook_grants SET state = 'accepted'
      WHERE id = ? AND binding = ? AND actor = ? AND state != 'retired' AND until_ms > ?`)
      .run(identifier(id), bKey, aKey, this.now());
    if (updated.changes !== 1) return undefined;
    return this.resolve(peer, id);
  }

  resolve(peer: Recipient, id: string): ResolvedNotebookGrant | undefined {
    const row = this.db.prepare(`SELECT g.id, g.binding, g.actor, g.alias, g.scope, g.include_archive,
        g.policy_version, g.until_ms, g.state, p.kind, p.target_id, p.owner_user_id, p.title
      FROM federation_notebook_grants g
      JOIN federation_published_notebooks p ON p.binding = g.binding AND p.alias = g.alias
      WHERE g.id = ? AND g.binding = ? AND g.actor = ? AND g.state = 'accepted' AND g.until_ms > ?`)
      .get(identifier(id), bindingKey(peer.binding), principalKey(peer.actor), this.now()) as Record<string, unknown> | undefined;
    if (!row) return undefined;
    const mapped = mapGrantRow(row);
    return {
      id: mapped.id,
      binding: { ...peer.binding },
      actor: { ...peer.actor },
      alias: mapped.alias,
      kind: mapped.kind,
      targetId: mapped.targetId,
      ownerUserId: mapped.ownerUserId,
      ...(mapped.title ? { title: mapped.title } : {}),
      scope: mapped.scope,
      includeArchive: mapped.includeArchive,
      policyVersion: mapped.policyVersion,
      expires: mapped.expires,
    };
  }

  setPolicy(
    binding: Binding,
    grantId: string,
    expectedPolicyVersion: number,
    next: { scope?: NotebookShareScope | undefined; includeArchive?: boolean | undefined },
  ): StoredNotebookGrant | 'conflict' | undefined {
    if (!Number.isSafeInteger(expectedPolicyVersion) || expectedPolicyVersion < 1) return undefined;
    const bKey = bindingKey(binding);
    const id = identifier(grantId);
    const existing = this.db.prepare(`SELECT g.id, g.binding, g.actor, g.alias, g.scope, g.include_archive,
        g.policy_version, g.until_ms, g.state, p.kind, p.target_id, p.owner_user_id, p.title
      FROM federation_notebook_grants g
      JOIN federation_published_notebooks p ON p.binding = g.binding AND p.alias = g.alias
      WHERE g.id = ? AND g.binding = ? AND g.state != 'retired'`)
      .get(id, bKey) as Record<string, unknown> | undefined;
    if (!existing) return undefined;
    const cur = mapGrantRow(existing);
    if (cur.policyVersion !== expectedPolicyVersion) return 'conflict';
    const nextScope = next.scope ?? cur.scope;
    if (!validScope(nextScope)) throw new Error('Invalid notebook share scope');
    const nextIncludeArchive = next.includeArchive ?? cur.includeArchive;
    const res = this.db.prepare(`UPDATE federation_notebook_grants
      SET scope = ?, include_archive = ?, policy_version = policy_version + 1
      WHERE id = ? AND binding = ? AND policy_version = ? AND state != 'retired'`)
      .run(nextScope, nextIncludeArchive ? 1 : 0, id, bKey, expectedPolicyVersion);
    if (res.changes !== 1) return 'conflict';
    return {
      ...cur,
      scope: nextScope,
      includeArchive: nextIncludeArchive,
      policyVersion: cur.policyVersion + 1,
    };
  }

  retire(binding: Binding, grantId: string): boolean {
    return this.db.prepare(`UPDATE federation_notebook_grants SET state = 'retired'
      WHERE id = ? AND binding = ? AND state != 'retired'`)
      .run(identifier(grantId), bindingKey(binding)).changes === 1;
  }

  listByBinding(binding: Binding): StoredNotebookGrant[] {
    const rows = this.db.prepare(`SELECT g.id, g.binding, g.actor, g.alias, g.scope, g.include_archive,
        g.policy_version, g.until_ms, g.state, p.kind, p.target_id, p.owner_user_id, p.title
      FROM federation_notebook_grants g
      JOIN federation_published_notebooks p ON p.binding = g.binding AND p.alias = g.alias
      WHERE g.binding = ? AND g.state != 'retired' AND g.until_ms > ?
      ORDER BY g.until_ms DESC, g.id ASC`)
      .all(bindingKey(binding), this.now()) as Array<Record<string, unknown>>;
    return rows.map(mapGrantRow);
  }
}

function mapGrantRow(row: Record<string, unknown>): StoredNotebookGrant {
  return {
    id: String(row.id),
    binding: String(row.binding),
    actor: String(row.actor),
    alias: String(row.alias),
    kind: row.kind === 'session' ? 'session' : 'hub',
    targetId: String(row.target_id),
    ownerUserId: String(row.owner_user_id),
    ...(typeof row.title === 'string' && row.title ? { title: row.title } : {}),
    scope: row.scope === 'edit' ? 'edit' : 'read',
    includeArchive: Number(row.include_archive) === 1,
    policyVersion: Number(row.policy_version),
    expires: Number(row.until_ms),
    state: row.state === 'accepted' ? 'accepted' : row.state === 'retired' ? 'retired' : 'pending',
  };
}

/**
 * Receiver-side SQLite index for mounted shared notebooks.
 */
export class FederationNotebookMountStore {
  constructor(private readonly db: DatabaseSync, private readonly hubId: string) {
    identifier(hubId);
    db.exec(`
      CREATE TABLE IF NOT EXISTS federation_notebook_mounts (
        hub TEXT NOT NULL, actor TEXT NOT NULL, node TEXT NOT NULL, alias TEXT NOT NULL,
        id TEXT PRIMARY KEY, UNIQUE(hub, actor, node, alias)
      );
      CREATE TABLE IF NOT EXISTS federation_notebook_sources (
        binding TEXT NOT NULL, actor TEXT NOT NULL, grant_id TEXT NOT NULL,
        mount_id TEXT NOT NULL REFERENCES federation_notebook_mounts(id),
        PRIMARY KEY(binding, actor, grant_id)
      );
      CREATE INDEX IF NOT EXISTS federation_notebook_by_mount ON federation_notebook_sources(mount_id);
      CREATE TABLE IF NOT EXISTS federation_notebook_retired_sources (
        binding TEXT NOT NULL, actor TEXT NOT NULL, grant_id TEXT NOT NULL,
        PRIMARY KEY(binding, actor, grant_id)
      );
      CREATE TRIGGER IF NOT EXISTS federation_notebook_retire_source AFTER INSERT ON federation_notebook_retired_sources
      BEGIN
        DELETE FROM federation_notebook_sources
        WHERE binding = NEW.binding AND actor = NEW.actor AND grant_id = NEW.grant_id;
      END;
    `);
  }

  private scope(actor: Principal, binding: Binding, grantId: string) {
    if (binding.hubId !== this.hubId) throw new Error('Wrong receiving Hub');
    return [bindingKey(binding), principalKey(actor), identifier(grantId)] as const;
  }

  attach(actor: Principal, binding: Binding, grantId: string, alias: string): string {
    const source = this.scope(actor, binding, grantId);
    const key = [this.hubId, source[1], binding.nodeId, identifier(alias)];
    this.db.exec('SAVEPOINT federation_nb_attach');
    try {
      if (this.db.prepare('SELECT 1 FROM federation_notebook_retired_sources WHERE binding=? AND actor=? AND grant_id=?')
        .get(...source)) throw new Error('Retired notebook grant');
      this.db.prepare('INSERT INTO federation_notebook_mounts VALUES(?,?,?,?,?) ON CONFLICT(hub,actor,node,alias) DO NOTHING')
        .run(...key, randomUUID());
      const row = this.db.prepare('SELECT id FROM federation_notebook_mounts WHERE hub=? AND actor=? AND node=? AND alias=?')
        .get(...key) as { id: string };
      this.db.prepare('INSERT INTO federation_notebook_sources VALUES(?,?,?,?) ON CONFLICT DO NOTHING')
        .run(...source, row.id);
      if (!this.db.prepare('SELECT 1 FROM federation_notebook_sources WHERE binding=? AND actor=? AND grant_id=? AND mount_id=?')
        .get(...source, row.id)) throw new Error('Conflicting notebook grant target');
      this.db.exec('RELEASE federation_nb_attach');
      return row.id;
    } catch (error) {
      this.db.exec('ROLLBACK TO federation_nb_attach; RELEASE federation_nb_attach');
      throw error;
    }
  }

  sources(actor: Principal, mountId: string): NotebookMountTarget[] {
    const row = this.db.prepare(`SELECT node, alias FROM federation_notebook_mounts WHERE hub=? AND actor=? AND id=?`)
      .get(this.hubId, principalKey(actor), identifier(mountId)) as { node: string; alias: string } | undefined;
    if (!row) return [];
    return this.db.prepare('SELECT binding, grant_id FROM federation_notebook_sources WHERE mount_id=? AND actor=? ORDER BY binding, grant_id')
      .all(mountId, principalKey(actor)).map(s => {
        const [nodeId, hubId, bindingId] = JSON.parse(String(s.binding));
        const binding: Binding = { nodeId, hubId, bindingId };
        if (bindingKey(binding) !== s.binding || nodeId !== row.node || hubId !== this.hubId) {
          throw new Error('Invalid notebook mount source');
        }
        return { mountId, binding, actor, grantId: identifier(String(s.grant_id)), alias: row.alias };
      });
  }

  candidates(actor: Principal): NotebookMountTarget[] {
    const rows = this.db.prepare(`SELECT m.id, m.node, m.alias, s.binding, s.grant_id
      FROM federation_notebook_mounts m
      JOIN federation_notebook_sources s ON s.mount_id = m.id AND s.actor = m.actor
      WHERE m.hub = ? AND m.actor = ?
      ORDER BY m.id ASC LIMIT 200`).all(this.hubId, principalKey(actor)) as Array<Record<string, unknown>>;
    return rows.map(r => {
      const [nodeId, hubId, bindingId] = JSON.parse(String(r.binding));
      const binding: Binding = { nodeId, hubId, bindingId };
      if (bindingKey(binding) !== r.binding || nodeId !== r.node || hubId !== this.hubId) {
        throw new Error('Invalid notebook mount source');
      }
      return {
        mountId: String(r.id),
        binding,
        actor,
        grantId: identifier(String(r.grant_id)),
        alias: String(r.alias),
      };
    });
  }

  leave(actor: Principal, mountId: string): number {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const list = this.sources(actor, mountId);
      for (const s of list) {
        this.db.prepare('INSERT INTO federation_notebook_retired_sources VALUES(?,?,?) ON CONFLICT DO NOTHING')
          .run(...this.scope(actor, s.binding, s.grantId));
      }
      this.db.exec('COMMIT');
      return list.length;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }
}
