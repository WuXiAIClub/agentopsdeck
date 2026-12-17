import test from 'node:test';
import assert from 'node:assert/strict';
import { isPreviewVersionAheadOfStable } from './ci-p2-helpers.mjs';

test('ci-p2-helpers ensures preview semver is ahead of latest stable (CI-08..15)', () => {
  assert.equal(isPreviewVersionAheadOfStable('1.0.7-rc.1', '1.0.6'), true);
  assert.equal(isPreviewVersionAheadOfStable('1.0.6-rc.1', '1.0.6'), false);
});
