import test from 'node:test';
import assert from 'node:assert/strict';
import { findDuplicateEntries, isExcludedFromReleasePackage } from './p3-hygiene-checks.mjs';

test('p3-hygiene-checks detects duplicates and test/poc release exclusions', () => {
  assert.deepEqual(findDuplicateEntries(['a', 'b', 'a']), ['a']);
  assert.equal(isExcludedFromReleasePackage('apps/server/poc/communication/demo.ts'), true);
  assert.equal(isExcludedFromReleasePackage('apps/server/dist/index.test.js'), true);
  assert.equal(isExcludedFromReleasePackage('apps/server/dist/index.js'), false);
});
