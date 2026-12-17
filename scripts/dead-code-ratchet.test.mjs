import test from 'node:test';
import assert from 'node:assert/strict';
import { evaluateDeadCodeRatchet } from './dead-code-ratchet.mjs';

test('evaluateDeadCodeRatchet enforces non-regression baseline (SLIM-02..17)', () => {
  assert.deepEqual(evaluateDeadCodeRatchet(10, 12), { passed: true, delta: -2 });
  assert.deepEqual(evaluateDeadCodeRatchet(15, 12), { passed: false, delta: 3 });
});
