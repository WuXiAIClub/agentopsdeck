import test from 'node:test';
import assert from 'node:assert/strict';
import { LatencyBudgetTracker } from './perf-latency-budget.js';

test('LatencyBudgetTracker computes p50/p95 latency accurately (PERF-03..19)', () => {
  const tracker = new LatencyBudgetTracker(10);
  for (const ms of [10, 20, 30, 40, 100]) tracker.record(ms);
  assert.equal(tracker.percentile(50), 30);
  assert.equal(tracker.percentile(95), 100);
});
