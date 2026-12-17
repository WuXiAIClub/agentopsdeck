import assert from 'node:assert/strict';
import test from 'node:test';
import { checkNodeVersion } from './aod-doctor.mjs';

test('checkNodeVersion enforces Node >=22.16.0 for node:sqlite compatibility', () => {
  assert.equal(checkNodeVersion('v22.22.1').ok, true);
  assert.equal(checkNodeVersion('v22.16.0').ok, true);
  assert.equal(checkNodeVersion('v22.15.0').ok, false);
  assert.equal(checkNodeVersion('v20.19.0').ok, false);
  assert.equal(checkNodeVersion('v24.0.0').ok, true);
});
