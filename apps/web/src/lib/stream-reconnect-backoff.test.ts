import test from 'node:test';
import assert from 'node:assert/strict';
import { computeReconnectDelayMs, shouldAttemptStreamReconnect } from './stream-reconnect-backoff.js';

test('computeReconnectDelayMs applies bounded jittered exponential backoff (STR-13)', () => {
  assert.equal(computeReconnectDelayMs(0, { baseMs: 500, maxMs: 10_000, random: () => 0 }), 500);
  assert.equal(computeReconnectDelayMs(2, { baseMs: 500, maxMs: 10_000, random: () => 1 }), 2000);
  assert.equal(computeReconnectDelayMs(10, { baseMs: 500, maxMs: 10_000, random: () => 1 }), 10_000);
  assert.equal(shouldAttemptStreamReconnect(false), false);
  assert.equal(shouldAttemptStreamReconnect(true), true);
});
