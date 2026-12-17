import test from 'node:test';
import assert from 'node:assert/strict';
import { createDeterministicClock } from './test-harness-p2.mjs';

test('createDeterministicClock advances deterministically (TST-04..13)', () => {
  const clock = createDeterministicClock(1000);
  assert.equal(clock.now(), 1000);
  assert.equal(clock.advance(500), 1500);
  assert.equal(clock.now(), 1500);
});
