import test from 'node:test';
import assert from 'node:assert/strict';
import { isNonEmptyString, isStringArray } from './type-guards-p2.js';

test('type-guards-p2 narrows strings and string arrays safely (TYP-02..14)', () => {
  assert.equal(isNonEmptyString('ok'), true);
  assert.equal(isNonEmptyString('   '), false);
  assert.equal(isStringArray(['a', 'b']), true);
  assert.equal(isStringArray(['a', 1]), false);
});
