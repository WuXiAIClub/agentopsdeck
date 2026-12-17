import test from 'node:test';
import assert from 'node:assert/strict';
import { OrchestrationSlotPool } from './orchestration-p2.js';

test('OrchestrationSlotPool enforces concurrency caps (ORC-09..19)', () => {
  const pool = new OrchestrationSlotPool(2);
  assert.equal(pool.acquire('t1'), true);
  assert.equal(pool.acquire('t2'), true);
  assert.equal(pool.acquire('t3'), false);
  pool.release('t1');
  assert.equal(pool.acquire('t3'), true);
  assert.equal(pool.available, 0);
});
