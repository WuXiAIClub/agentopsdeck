import test from 'node:test';
import assert from 'node:assert/strict';
import { selectFallbackModel } from './model-metadata-p2.js';

test('selectFallbackModel prefers active preferred model and skips deprecated entries (MDL-04..12)', () => {
  const models = [
    { id: 'old-model', provider: 'openai', deprecated: true },
    { id: 'gpt-5', provider: 'openai' },
  ];
  assert.equal(selectFallbackModel(models, 'old-model')?.id, 'gpt-5');
  assert.equal(selectFallbackModel(models, 'gpt-5')?.id, 'gpt-5');
});
