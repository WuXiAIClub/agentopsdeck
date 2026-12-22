import type { DatabaseSync } from 'node:sqlite';
import { TurnAuthorizationError, type TurnQueueCommit } from '../commands/turn-queue.js';
import { bindingKey, identifier, principalKey } from './foundation.js';
import { ReadAuthority, type ReadTarget } from './read-authority.js';

// Owner-only policy. The isolation generation must come from the Connector,
// never from a peer. Read lease renewals do not change this policy version.
export class Participation {
  private readonly reads: ReadAuthority;

  constructor(private readonly db: DatabaseSync, nodeId: string,
    private readonly isolation: (target: ReadTarget) => string | undefined,
    clock = Date.now) {
    this.reads = new ReadAuthority(db, nodeId, clock);
    db.exec(`CREATE TABLE IF NOT EXISTS federation_participation (
      audience TEXT PRIMARY KEY, version INTEGER NOT NULL, environment TEXT
    )`);
  }

  private audience(t: ReadTarget) {
    return JSON.stringify([bindingKey(t.binding), principalKey(t.actor), identifier(t.grantId),
      t.resource.nodeId, t.resource.kind, identifier(t.resource.alias)]);
  }

  matches(t: ReadTarget, version: number, generation: string) {
    return !!generation && this.isolation(t) === generation && this.permits(t, version);
  }

  status(t: ReadTarget) {
    const row = this.db.prepare('SELECT version FROM federation_participation WHERE audience=?').get(this.audience(t));
    const version = Number(row?.version ?? 0);
    return { version, enabled: this.permits(t, version), available: !!this.reads.current(t) && !!this.isolation(t) };
  }

  set(t: ReadTarget, expected: number, enabled: boolean) {
    if (!Number.isSafeInteger(expected) || expected < 0 || expected >= Number.MAX_SAFE_INTEGER
      || typeof enabled !== 'boolean') return false;
    const environment = enabled ? this.isolation(t) : undefined;
    if (enabled && (!environment || !this.reads.current(t))) return false;
    const key = this.audience(t);
    const value = environment ? identifier(environment) : null;
    if (!expected) return this.db.prepare(`INSERT OR IGNORE INTO federation_participation
      VALUES (?,1,?)`).run(key, value).changes === 1;
    return this.db.prepare(`UPDATE federation_participation SET version=version+1,environment=?
      WHERE audience=? AND version=?`).run(value, key, expected).changes === 1;
  }

  admission(t: ReadTarget, version: number, runtime: string, sessionKey: string): TurnQueueCommit {
    const target = structuredClone(t);
    return (db, turn) => {
      if (db !== this.db || !db.isTransaction || !turn || turn.mirror
        || turn.runtime !== runtime || turn.sessionKey !== sessionKey
        || turn.actorId !== principalKey(target.actor) || !this.permits(target, version)) {
        throw new TurnAuthorizationError();
      }
      const proof = JSON.stringify({ target, version, runtime, sessionKey });
      if (db.prepare(`UPDATE connector_turns SET participation=? WHERE runtime=? AND id=?
        AND session_key=? AND state='queued' AND participation IS NULL`)
        .run(proof, runtime, turn.id, sessionKey).changes !== 1) throw new TurnAuthorizationError();
    };
  }

  readonly verifyDispatch = (db: DatabaseSync, proof: string, runtime: string, sessionKey: string) => {
    if (db !== this.db || !db.isTransaction) return false;
    try {
      const saved = JSON.parse(proof);
      return saved.runtime === runtime && saved.sessionKey === sessionKey && this.permits(saved.target, saved.version);
    } catch {
      return false;
    }
  };

  // Recheck the original target and version immediately before dispatch.
  permits(t: ReadTarget, version: number) {
    if (!Number.isSafeInteger(version) || version < 1 || !this.reads.current(t)) return false;
    const environment = this.isolation(t);
    return !!environment && !!this.db.prepare(`SELECT 1 FROM federation_participation
      WHERE audience=? AND version=? AND environment=?`).get(this.audience(t), version, identifier(environment));
  }
}
