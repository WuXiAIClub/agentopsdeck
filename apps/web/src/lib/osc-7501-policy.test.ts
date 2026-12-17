import test from 'node:test';
import assert from 'node:assert/strict';
import { OscStatusDeduplicator } from './osc-7501-policy.js';

test('OscStatusDeduplicator suppresses duplicate status frames (OSC-03..07)', () => {
  const dedup = new OscStatusDeduplicator();
  assert.equal(dedup.shouldEmit('working:50'), true);
  assert.equal(dedup.shouldEmit('working:50'), false);
  assert.equal(dedup.shouldEmit('done'), true);
});
