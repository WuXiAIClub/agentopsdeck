import { createHash, randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { TurnAuthorizationError, type TurnQueue } from '../commands/turn-queue.js';
import { bindingKey, identifier, principalKey } from './foundation.js';

export type IsolatedWorker = {
  generation: string;
  budget?: { payer: string; turnsPerDay: number };
  accept(message: { commandId: string; messageId: string; actorId: string; text: string }): Promise<string>;
};
import type { Participation } from './participation.js';
import type { ReadTarget } from './read-authority.js';

type Route = { runtime: string; sessionKey: string; budget?: IsolatedWorker['budget'] };
type Receipt = { commandId: string; messageId: string; sequence: string; acceptedAt: number };

// Connector-local only. The owner resolves the route; peer input is text and a request ID.
// A receipt proves admission, never successful execution.
export class Submissions {
  constructor(private readonly db: DatabaseSync, private readonly queue: TurnQueue,
    private readonly policy: Participation, private readonly resolve: (target: ReadTarget) => Route | undefined) {
    db.exec(`CREATE TABLE IF NOT EXISTS federation_submissions (
      source TEXT NOT NULL, actor TEXT NOT NULL, request TEXT NOT NULL,
      grant_id TEXT NOT NULL, version INTEGER NOT NULL, alias TEXT NOT NULL,
      digest TEXT NOT NULL, command TEXT UNIQUE NOT NULL, message TEXT UNIQUE NOT NULL,
      position INTEGER UNIQUE NOT NULL, accepted INTEGER NOT NULL,
      PRIMARY KEY(source,actor,request)
    );
    CREATE TABLE IF NOT EXISTS federation_blocked_receipts (
      command TEXT PRIMARY KEY, blocked_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS federation_worker_receipts (
      command TEXT PRIMARY KEY, confirmed INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS federation_turn_budget (
      command TEXT PRIMARY KEY, payer TEXT NOT NULL, utc_day INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS federation_turn_budget_day ON federation_turn_budget(payer,utc_day)`);
  }

  budget(target: ReadTarget) {
    const budget = this.resolve(target)?.budget;
    if (!budget) return;
    const day = Math.floor(Date.now() / 86400000);
    const used = Number(this.db.prepare('SELECT COUNT(*) AS n FROM federation_turn_budget WHERE payer=? AND utc_day=?')
      .get(budget.payer, day)?.n);
    return { ...budget, remaining: Math.max(0, budget.turnsPerDay - used), day };
  }

  /**
   * Atomically reserves one daily turn budget slot for a rich `/command` send.
   * Uses a scoped key derived from the peer binding + commandId so retries with
   * the same requestId remain idempotent without double-charging.
   */
  chargeCommandBudget(target: ReadTarget, commandId: string): 'ok' | 'limit' | 'duplicate' {
    const budget = this.resolve(target)?.budget;
    if (!budget) return 'ok';
    const budgetKey = `cmd:${bindingKey(target.binding)}:${identifier(commandId)}`;
    const day = Math.floor(Date.now() / 86400000);
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const existing = this.db.prepare('SELECT 1 FROM federation_turn_budget WHERE command=?').get(budgetKey);
      if (existing) {
        this.db.exec('COMMIT');
        return 'duplicate';
      }
      const used = Number(this.db.prepare('SELECT COUNT(*) AS n FROM federation_turn_budget WHERE payer=? AND utc_day=?')
        .get(budget.payer, day)?.n ?? 0);
      if (used >= budget.turnsPerDay) {
        this.db.exec('COMMIT');
        return 'limit';
      }
      this.db.prepare('INSERT INTO federation_turn_budget VALUES(?,?,?)').run(budgetKey, budget.payer, day);
      this.db.exec('COMMIT');
      return 'ok';
    } catch (error) {
      if (this.db.isTransaction) this.db.exec('ROLLBACK');
      throw error;
    }
  }

  receipt(target: ReadTarget, request: string) {
    const row = this.db.prepare(`SELECT s.command,s.message,s.version,q.state,w.confirmed,b.blocked_at
      FROM federation_submissions s LEFT JOIN connector_turns q ON q.id=s.command AND q.sequence=s.position
      LEFT JOIN federation_blocked_receipts b ON b.command=s.command
      LEFT JOIN federation_worker_receipts w ON w.command=s.command
      WHERE s.source=? AND s.actor=? AND s.request=? AND s.grant_id=? AND s.alias=?`)
      .get(bindingKey(target.binding), principalKey(target.actor), identifier(request), target.grantId, target.resource.alias);
    if (!row || !this.policy.permits(target, Number(row.version))) return;
    return { commandId: row.command, messageId: row.message,
      state: row.confirmed != null ? 'accepted' : row.blocked_at != null ? 'blocked' : row.state ?? 'outcome_unknown' };
  }

  permission(target: ReadTarget) {
    const state = this.policy.status(target);
    return state.enabled && this.resolve(target) ? state.version : undefined;
  }

  // Called only by the Connector owning the worker. Never fall back to a personal adapter.
  async dispatchHead(route: Route, worker: IsolatedWorker) {
    const { runtime, sessionKey } = route;
    const [head] = this.queue.list<{ actorId: string; messageId: string; text: string }>(runtime, sessionKey, 1);
    if (!head || head.state !== 'queued' || this.db.isTransaction) return 'idle';
    const row = this.db.prepare(`SELECT s.*,q.participation FROM federation_submissions s
      JOIN connector_turns q ON q.id=s.command AND q.sequence=s.position
      WHERE q.runtime=? AND q.session_key=? AND q.id=? AND q.participation IS NOT NULL`)
      .get(runtime, sessionKey, head.id);
    if (!row) return 'idle';
    const { target, version } = JSON.parse(String(row.participation)) as { target: ReadTarget; version: number };
    const current = this.resolve(target);
    const { actorId, messageId, text } = head.payload;
    const digest = createHash('sha256').update(JSON.stringify([
      target.grantId, version, target.resource.alias, runtime, sessionKey, text,
    ])).digest('hex');
    if (row.actor !== actorId || row.actor !== principalKey(target.actor) || row.source !== bindingKey(target.binding)
      || row.message !== messageId || row.digest !== digest) {
      this.db.prepare("UPDATE connector_turns SET state='blocked', revision=revision+1 WHERE runtime=? AND id=? AND state='queued'")
        .run(runtime, head.id);
      return 'blocked';
    }
    if (current?.runtime !== runtime || current.sessionKey !== sessionKey
      || !this.policy.matches(target, version, worker.generation)) {
      // A revoked, never-dispatched intent has a terminal receipt. Keep its admission
      // identity and budget charge without fencing other participants behind it.
      this.db.exec('BEGIN IMMEDIATE');
      try {
        const removed = this.db.prepare(`DELETE FROM connector_turns WHERE runtime=? AND session_key=?
          AND id=? AND sequence=? AND state='queued' AND participation=?`)
          .run(runtime, sessionKey, head.id, row.position!, row.participation!);
        if (removed.changes !== 1) throw Error('Turn changed before denial');
        this.db.prepare('INSERT INTO federation_blocked_receipts VALUES(?,?)').run(head.id, Date.now());
        this.db.exec('COMMIT');
      } catch (error) {
        if (this.db.isTransaction) this.db.exec('ROLLBACK');
        throw error;
      }
      return 'blocked';
    }
    if (!this.queue.start(runtime, sessionKey, head.id)) return 'idle';
    try {
      const ack = await worker.accept({ commandId: head.id, messageId, actorId, text });
      if (ack === head.id) {
        this.db.exec('BEGIN IMMEDIATE');
        try {
          this.queue.settleClaimedBatchInTransaction(this.db, runtime, sessionKey, [head.id], 'accepted');
          this.db.prepare('INSERT INTO federation_worker_receipts VALUES(?,?)').run(head.id, Date.now());
          this.db.exec('COMMIT');
          return 'accepted';
        } catch (error) {
          if (this.db.isTransaction) this.db.exec('ROLLBACK');
          throw error;
        }
      }
    } catch { /* The worker may already have accepted the command. */ }
    this.queue.uncertain(runtime, head.id);
    return 'unknown';
  }

  async send(input: ReadTarget, version: number, request: string, text: string,
    approved: () => boolean | undefined = () => true): Promise<Receipt> {
    const target = structuredClone(input);
    identifier(request);
    if (typeof text !== 'string' || !text.trim() || Buffer.byteLength(text) > 65536) throw new Error('Invalid message');
    const source = bindingKey(target.binding);
    const actor = principalKey(target.actor);
    const route = this.resolve(target);
    if (!route) throw new TurnAuthorizationError();
    const { runtime, sessionKey } = route;
    const digest = createHash('sha256').update(JSON.stringify([
      target.grantId, version, target.resource.alias, runtime, sessionKey, text,
    ])).digest('hex');
    const check = () => {
      const current = this.resolve(target);
      if (!approved() || !this.policy.permits(target, version) || current?.runtime !== runtime || current.sessionKey !== sessionKey)
        throw new TurnAuthorizationError();
    };
    const lookup = () => {
      check();
      const row = this.db.prepare(`SELECT digest,command AS commandId,message AS messageId,
        CAST(position AS TEXT) AS sequence,accepted AS acceptedAt FROM federation_submissions
        WHERE source=? AND actor=? AND request=?`).get(source, actor, request) as (Receipt & { digest: string }) | undefined;
      if (!row) return;
      if (row.digest !== digest) throw new Error('Request ID conflict');
      const { commandId, messageId, sequence, acceptedAt } = row;
      return { commandId, messageId, sequence, acceptedAt };
    };
    const prior = lookup();
    if (prior) return prior;
    const id = randomUUID(), messageId = randomUUID(), createdAt = Date.now();
    const authorize = this.policy.admission(target, version, runtime, sessionKey);
    try {
      await this.queue.enqueueAsync(runtime, { id, sessionKey, createdAt,
        payload: { actorId: actor, messageId, text } }, (db, turn) => {
        if (db !== this.db) throw new TurnAuthorizationError();
        check();
        authorize(db, turn);
        const budget = this.budget(target);
        if (budget) {
          if (budget.remaining <= 0) throw new Error('Daily turn limit');
          db.prepare('INSERT INTO federation_turn_budget VALUES(?,?,?)').run(id, budget.payer, budget.day);
        }
        const result = db.prepare(`INSERT INTO federation_submissions
          SELECT ?,?,?,?,?,?,?,?,?,sequence,? FROM connector_turns WHERE runtime=? AND id=?`)
          .run(source, actor, request, target.grantId, version, target.resource.alias,
            digest, id, messageId, createdAt, runtime, id);
        if (result.changes !== 1) throw new Error('Missing admission');
      }, check);
    } catch (error) {
      // A concurrent winner may have committed while space admission was pending.
      const winner = lookup();
      if (winner) return winner;
      throw error;
    }
    const receipt = lookup();
    if (!receipt) throw new Error('Admission outcome unknown');
    return receipt;
  }
}
