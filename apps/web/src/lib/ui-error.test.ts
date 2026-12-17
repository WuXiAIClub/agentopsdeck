import assert from 'node:assert/strict';
import test from 'node:test';
import { describeUiError, UiError } from './ui-error.js';

test('UiError formats via translation function while preserving plain Error fallback', () => {
  const err = new UiError('Try again');
  assert.equal(describeUiError(err, k => `[${k}]`), '[Try again]');
  assert.equal(describeUiError(new Error('raw failure'), k => k), 'raw failure');
});
