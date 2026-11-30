import assert from 'node:assert/strict';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { TurnQueue } from './turn-queue.js';
import { TurnWorker } from './turn-worker.js';
import { PerformanceDiagnostics } from '../diagnostics/performance.js';

async function flush() { for (let index = 0; index < 300; index++) await Promise.resolve(); }

test('isolated foreground lanes serve later pages and new admissions while the original owner remains held', async context => {
  context.mock.timers.enable({ apis: ['setTimeout'] });
  const database = new DatabaseSync(':memory:');
  const queue = new TurnQueue(database);
  const seen: string[] = [];
  const active = new Set<string>();
  let maximum = 0, release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  for (const key of ['a', 'b', 'c', 'd']) queue.enqueue('test', { id: key, sessionKey: key, createdAt: 1, payload: {} });
  const worker = new TurnWorker({ queue, runtime: 'test', isolateRecovery: true, pageSize: 2, retryMs: 1000,
    additionalSessionPage: () => [], diagnostics: new PerformanceDiagnostics(() => {}),
    reconcile: async key => {
      assert.equal(active.has(key), false);
      active.add(key); maximum = Math.max(maximum, active.size); seen.push(key);
      try { if (key === 'a') await held; queue.complete('test', key); }
      finally { active.delete(key); }
    },
  });
  try {
    worker.start(); context.mock.timers.tick(0); await flush();
    context.mock.timers.tick(1000); await flush();
    assert.ok(seen.includes('d'), 'free lane can move beyond the retained original page');
    queue.enqueue('test', { id: 'e', sessionKey: 'e', createdAt: 2, payload: {} });
    context.mock.timers.tick(0); await flush();
    assert.ok(seen.includes('e'), 'new admission wakes the free lane without settling the retained one');
    assert.equal(active.has('a'), true);
    assert.equal(seen.filter(key => key === 'a').length, 1);
    assert.ok(maximum <= 2);
    assert.equal(worker.diagnostics().foregroundLanes, 2);
    assert.equal(worker.diagnostics().recoveryLanes, 1);
    assert.equal(worker.diagnostics().reconcilingSessions, 1);
    const pause = worker.pause();
    let drained = false; void pause.drained.then(() => { drained = true; });
    await flush(); assert.equal(drained, false); assert.equal(pause.resume(), false);
    release(); await pause.drained; assert.equal(drained, true); assert.equal(pause.resume(), true);
  } finally { release(); await worker.close(); database.close(); }
});

test('foreground and recovery lanes share per-session exclusion and shutdown drains all original owners', async context => {
  context.mock.timers.enable({ apis: ['setTimeout'] });
  const database = new DatabaseSync(':memory:');
  const queue = new TurnQueue(database);
  const active = new Set<string>(), seen: string[] = [];
  let release!: () => void, closed = false, maximum = 0;
  const held = new Promise<void>(resolve => { release = resolve; });
  for (const key of ['a', 'b']) queue.enqueue('test', { id: key, sessionKey: key, createdAt: 1, payload: {} });
  const worker = new TurnWorker({ queue, runtime: 'test', isolateRecovery: true,
    additionalSessionPage: (after, limit) => ['0-recovery', 'a', 'b'].filter(key => key > after).slice(0, limit),
    diagnostics: new PerformanceDiagnostics(() => {}), reconcile: async key => {
      assert.equal(active.has(key), false); active.add(key); seen.push(key);
      maximum = Math.max(maximum, active.size);
      try { await held; queue.complete('test', key); }
      finally { active.delete(key); }
    },
  });
  try {
    worker.start(); context.mock.timers.tick(0); await flush();
    assert.equal(new Set(seen).size, seen.length); assert.equal(maximum, 3);
    const closing = worker.close().then(() => { closed = true; });
    await flush(); assert.equal(closed, false);
    release(); await closing; assert.equal(active.size, 0); assert.equal(closed, true);
  } finally { release(); await worker.close(); database.close(); }
});
