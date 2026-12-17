import assert from 'node:assert/strict';
import test from 'node:test';
import { normalizePrompt } from '@agentopsdeck/shared';

test('normalizePrompt normalizes includes-cache, excludes-cache, and provider-defined accounting', () => {
  assert.deepEqual(
    normalizePrompt('includes-cache', { inputTokens: 100, cacheReadTokens: 80, cacheWriteTokens: null }),
    { promptTotal: 100, promptUncached: 20 },
  );
  assert.deepEqual(
    normalizePrompt('excludes-cache', { inputTokens: 10, cacheReadTokens: 80, cacheWriteTokens: 5 }),
    { promptTotal: 95, promptUncached: 15 },
  );
  assert.deepEqual(
    normalizePrompt('provider-defined', { inputTokens: 50, cacheReadTokens: 10, cacheWriteTokens: 0 }),
    { promptTotal: null, promptUncached: null },
  );
});
