import type { DatabaseSync } from 'node:sqlite';
import { TurnQueue } from '../commands/turn-queue.js';
import type { PublishedSessions } from './deck-reader.js';
import type { ReadTarget } from './read-authority.js';
import { Participation } from './participation.js';
import { Submissions, type IsolatedWorker } from './submissions.js';

// Only a trusted Connector can bind an isolated worker to an exact session.
// Neither the peer nor the public configuration chooses a runtime or worker.
export function isolatedExecution(nodeId: string, workerFor: (key: string) => IsolatedWorker | undefined,
  createdKey?: (target: ReadTarget) => string | undefined) {
  return (db: DatabaseSync, aliases: PublishedSessions, approved: (target: ReadTarget) => boolean) => {
    const runtime = 'isolated-collaboration';
    const keyOf = (target: ReadTarget) => {
      if (!approved(target)) return;
      if (target.resource.alias === 'created-' + target.grantId) return createdKey?.(target);
      return aliases.resolve(target.binding, target.resource.alias);
    };
    const policy = new Participation(db, nodeId, target => {
      const key = keyOf(target);
      return key ? workerFor(key)?.generation : undefined;
    });
    const queue = new TurnQueue(db, undefined, undefined, undefined, undefined, undefined, undefined,
      undefined, policy.verifyDispatch);
    const submissions = new Submissions(db, queue, policy, target => {
      const sessionKey = keyOf(target);
      const worker = sessionKey && workerFor(sessionKey);
      return sessionKey && worker ? { runtime, sessionKey, budget: worker.budget } : undefined;
    });
    let stopped = false, scheduled = false;
    const active = new Map<string, Promise<void>>();
    const ready = new Set<string>();
    function pump() {
      for (const sessionKey of ready) {
        if (stopped || active.size >= 8) return;
        if (active.has(sessionKey)) continue;
        ready.delete(sessionKey);
        const task = Promise.resolve().then(async () => {
          if (stopped) return;
          const worker = workerFor(sessionKey);
          if (!worker) return;
          const outcome = await submissions.dispatchHead({ runtime, sessionKey }, worker);
          if (outcome === 'accepted' || outcome === 'blocked') ready.add(sessionKey);
        }).catch(() => {
          // Never retry an uncertain dispatch on a timer.
        }).finally(() => {
          active.delete(sessionKey);
          pump();
        });
        active.set(sessionKey, task);
      }
    }
    function wake() {
      if (stopped || scheduled) return;
      scheduled = true;
      void Promise.resolve().then(() => {
        scheduled = false;
        if (stopped) return;
        let after = '';
        for (;;) {
          const keys = queue.sessionPage(runtime, after, 64);
          for (const key of keys) ready.add(key);
          if (keys.length < 64) break;
          after = keys[keys.length - 1]!;
        }
        pump();
      }).catch(() => { /* Retry discovery only on a subsequent admission. */ });
    }
    let unsubscribe: (() => void) | undefined;
    function start() {
      if (stopped || unsubscribe) return;
      queue.recoverInterrupted(runtime);
      unsubscribe = queue.onAdmission(kind => { if (kind === runtime) wake(); });
      wake();
    }
    async function close() {
      stopped = true;
      unsubscribe?.();
      ready.clear();
      await Promise.allSettled(active.values());
    }
    return { policy, submissions, start, close };
  };
}
