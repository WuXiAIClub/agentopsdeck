import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { bindingKey, identifier, principalKey, shareDeadline } from './foundation.js';
import type { Recipient } from './invitations.js';

// Only the Connector supplies profiles. A peer can redeem a single-use offer,
// never select a native session, directory, account, runtime or arbitrary options.
export type CreationProfile = {
  id: string;
  generation: string;
  read?: import('./read-http.js').ConversationReader;
  create: (command: { commandId: string; actorId: string; source: string }) => Promise<{ commandId: string; alias: string }>;
};

export class CreationOffers {
  private readonly profiles = new Map<string, CreationProfile>();

  constructor(private readonly db: DatabaseSync, private readonly node: string,
    profiles: readonly CreationProfile[], private readonly live: (peer: Recipient) => boolean,
    private readonly clock = Date.now) {
    for (const profile of profiles) {
      if (this.profiles.has(identifier(profile.id))) throw Error('Duplicate creation profile');
      identifier(profile.generation);
      this.profiles.set(profile.id, { ...profile });
    }
    db.exec(`CREATE TABLE IF NOT EXISTS federation_creation (
      id TEXT PRIMARY KEY, audience TEXT NOT NULL, profile TEXT NOT NULL, generation TEXT NOT NULL,
      issued INTEGER NOT NULL, expires INTEGER NOT NULL, revoked INTEGER NOT NULL DEFAULT 0,
      request TEXT, command TEXT UNIQUE, alias TEXT UNIQUE, UNIQUE(audience,request)
    )`);
  }

  disconnect(peer: Recipient) {
    this.db.prepare('UPDATE federation_creation SET revoked=1 WHERE audience=? AND revoked=0').run(this.audience(peer));
  }

  private audience(peer: Recipient) {
    if (peer.binding.nodeId !== this.node || !this.live(peer)) throw Error('Unavailable recipient');
    return JSON.stringify([bindingKey(peer.binding), principalKey(peer.actor)]);
  }

  offer(recipients: readonly Recipient[], profileId: string, expires: number) {
    const profile = this.profiles.get(profileId);
    const now = this.clock();
    if (!profile || !Number.isSafeInteger(expires) || expires <= now || expires - now > 86400000
      || !recipients.length || recipients.length > 32) throw Error('Invalid creation offer');
    const audience = recipients.map(peer => this.audience(peer));
    if (new Set(audience).size !== audience.length) throw Error('Duplicate recipient');
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const insert = this.db.prepare(`INSERT INTO federation_creation(id,audience,profile,generation,issued,expires)
        VALUES(?,?,?,?,?,?)`);
      const ids = audience.map(key => {
        const id = randomUUID();
        insert.run(id, key, profile.id, profile.generation, now, expires);
        return id;
      });
      this.db.exec('COMMIT');
      return ids;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  // Owner-only inventory. Availability and delivery are independent: revoking
  // an already claimed offer cannot cancel an external creation.
  inventory(before = 0) {
    if (!Number.isSafeInteger(before) || before < 0) throw Error('Invalid creation cursor');
    const rows = this.db.prepare(`SELECT rowid AS position,id,audience,profile,generation,issued,expires,revoked,
      CASE WHEN alias IS NOT NULL THEN 'created' WHEN command IS NOT NULL THEN 'unknown'
        ELSE 'unused' END AS outcome FROM federation_creation
      WHERE rowid < ? ORDER BY rowid DESC LIMIT 51`).all(before || Number.MAX_SAFE_INTEGER) as {
      position: number; id: string; audience: string; profile: string; generation: string;
      issued: number; expires: number; revoked: number; outcome: 'created' | 'unknown' | 'unused';
    }[];
    const now = this.clock();
    const offers = rows.slice(0, 50).map(row => {
      const [binding, actor] = JSON.parse(row.audience);
      const [nodeId, hubId, bindingId] = JSON.parse(binding);
      const [issuer, subject] = JSON.parse(actor);
      const peer = { binding: { nodeId, hubId, bindingId }, actor: { issuer, subject } };
      const status = row.revoked ? 'revoked' : row.expires <= now ? 'expired'
        : row.issued > now || nodeId !== this.node || !this.live(peer)
          || this.profiles.get(row.profile)?.generation !== row.generation ? 'unavailable' : 'active';
      return { id: row.id, binding: bindingId as string, hub: issuer as string, subject: subject as string,
        profile: row.profile, issued: row.issued, expires: row.expires, status, outcome: row.outcome };
    });
    return { offers, next: rows.length > 50 ? rows[49]!.position : null };
  }

  // New conversations use an opaque resource derived from the offer. Never
  // resolve the worker's private alias through the personal projection.
  access(peer: Recipient, id: string) {
    const row = this.db.prepare(`SELECT profile,generation,alias,expires FROM federation_creation
      WHERE id=? AND audience=? AND alias IS NOT NULL AND revoked=0 AND issued<=? AND expires>?`)
      .get(id, this.audience(peer), this.clock(), this.clock());
    if (!row) return;
    const profile = this.profiles.get(String(row.profile));
    if (!profile?.read || profile.generation !== row.generation) return;
    return { alias: 'created-' + id, native: String(row.alias), profile: profile.id,
      expires: Number(row.expires), read: profile.read };
  }

  revoke(id: string) {
    return this.db.prepare('UPDATE federation_creation SET revoked=1 WHERE id=? AND revoked=0')
      .run(identifier(id)).changes === 1;
  }

  pendingFor(peer: Recipient) {
    const now = this.clock();
    const audience = this.audience(peer);
    return this.db.prepare(`SELECT id, profile, generation, issued, expires FROM federation_creation
      WHERE audience=? AND revoked=0 AND request IS NULL AND alias IS NULL AND issued<=? AND expires>?
      ORDER BY expires, id LIMIT 50`)
      .all(audience, now, now)
      .filter(row => this.profiles.get(String(row.profile))?.generation === row.generation)
      .map(row => ({
        id: String(row.id),
        profile: String(row.profile),
        issued: Number(row.issued),
        expires: Number(row.expires),
      }));
  }

  quotaUsage(peer: Recipient, now = this.clock()): { todayCount: number; activeCount: number } {
    const audience = this.audience(peer);
    const utcDayStart = Math.floor(now / 86_400_000) * 86_400_000;
    const todayRow = this.db.prepare(
      'SELECT COUNT(*) AS n FROM federation_creation WHERE audience=? AND issued>=?',
    ).get(audience, utcDayStart);
    const activeRow = this.db.prepare(
      'SELECT COUNT(*) AS n FROM federation_creation WHERE audience=? AND revoked=0 AND expires>? AND (alias IS NOT NULL OR command IS NOT NULL)',
    ).get(audience, now);
    return {
      todayCount: Number(todayRow?.n ?? 0),
      activeCount: Number(activeRow?.n ?? 0),
    };
  }

  profileIds(): string[] {
    return [...this.profiles.keys()];
  }

  async redeemDirect(
    input: Recipient,
    profileId: string,
    request: string,
    limits: { maxSessionsPerDay: number; maxActiveSessions: number; defaultShareHours: number },
  ): Promise<
    | { state: 'created'; id: string; alias: string; expires: number; reused?: boolean }
    | { state: 'unknown'; id: string }
    | { state: 'quota_exceeded' }
    | undefined
  > {
    if (this.db.isTransaction) throw Error('Creation requires durable claim');
    const peer = structuredClone(input);
    if (!this.live(peer)) return;
    const audience = this.audience(peer);
    identifier(request);
    const profile = this.profiles.get(identifier(profileId));
    if (!profile) return;

    const now = this.clock();
    const utcDayStart = Math.floor(now / 86_400_000) * 86_400_000;
    const id = randomUUID();
    const commandId = randomUUID();
    const expires = shareDeadline(limits.defaultShareHours, now);

    this.db.exec('BEGIN IMMEDIATE');
    try {
      const existing = this.db.prepare(
        'SELECT id, alias, expires, revoked FROM federation_creation WHERE audience=? AND request=?',
      ).get(audience, request);
      if (existing) {
        this.db.exec('COMMIT');
        if (existing.revoked) return;
        return typeof existing.alias === 'string'
          ? { state: 'created', id: String(existing.id), alias: existing.alias, expires: Number(existing.expires), reused: true }
          : { state: 'unknown', id: String(existing.id) };
      }
      const todayCount = Number(this.db.prepare(
        'SELECT COUNT(*) AS n FROM federation_creation WHERE audience=? AND issued>=?',
      ).get(audience, utcDayStart)?.n ?? 0);
      const activeCount = Number(this.db.prepare(
        'SELECT COUNT(*) AS n FROM federation_creation WHERE audience=? AND revoked=0 AND expires>? AND (alias IS NOT NULL OR command IS NOT NULL)',
      ).get(audience, now)?.n ?? 0);
      if (todayCount >= limits.maxSessionsPerDay || activeCount >= limits.maxActiveSessions) {
        this.db.exec('COMMIT');
        return { state: 'quota_exceeded' };
      }
      this.db.prepare(`INSERT INTO federation_creation
        (id, audience, profile, generation, issued, expires, revoked, request, command)
        VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?)`)
        .run(id, audience, profile.id, profile.generation, now, expires, request, commandId);
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }

    try {
      const result = await profile.create({
        commandId,
        actorId: principalKey(peer.actor),
        source: bindingKey(peer.binding),
      });
      if (result.commandId !== commandId) return { state: 'unknown', id };
      const alias = identifier(result.alias);
      this.db.prepare('UPDATE federation_creation SET alias=? WHERE command=?').run(alias, commandId);
      if (this.live(peer)) return { state: 'created', id, alias, expires };
      return { state: 'unknown', id };
    } catch {
      // Never repeat an external creation after losing an acknowledgement.
      return { state: 'unknown', id };
    }
  }

  async redeem(input: Recipient, id: string, request: string) {
    if (this.db.isTransaction) throw Error('Creation requires durable claim');
    const peer = structuredClone(input);
    const audience = this.audience(peer);
    identifier(request);
    const lookup = () => {
      const now = this.clock();
      const row = this.db.prepare(`SELECT * FROM federation_creation WHERE id=? AND audience=?
        AND revoked=0 AND issued<=? AND expires>?`).get(identifier(id), audience, now, now);
      const profile = row && this.profiles.get(String(row.profile));
      if (!row || !profile || profile.generation !== row.generation || !this.live(peer)) return;
      return { row, profile };
    };
    const offer = lookup();
    if (!offer) return;
    const { row, profile } = offer;
    if (row.request !== null) {
      if (row.request !== request) return;
      return typeof row.alias === 'string' ? { state: 'created', alias: row.alias } : { state: 'unknown' };
    }
    const commandId = randomUUID();
    const now = this.clock();
    if (this.db.prepare(`UPDATE OR IGNORE federation_creation SET request=?,command=?
      WHERE id=? AND audience=? AND request IS NULL AND revoked=0 AND issued<=? AND expires>?`)
      .run(request, commandId, id, audience, now, now).changes !== 1) return;
    try {
      const result = await profile.create({ commandId, actorId: principalKey(peer.actor), source: bindingKey(peer.binding) });
      if (result.commandId !== commandId) return { state: 'unknown' };
      const alias = identifier(result.alias);
      this.db.prepare('UPDATE federation_creation SET alias=? WHERE command=?').run(alias, commandId);
      if (lookup()) return { state: 'created', alias };
    } catch {
      // Never repeat an external creation after losing an acknowledgement.
      return { state: 'unknown' };
    }
  }
}
