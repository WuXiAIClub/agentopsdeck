import test from 'node:test';
import assert from 'node:assert/strict';
import { isAgentHeartbeatStale, normalizeAgentTokenUsage } from './agent-connection-p2.js';

test('agent-connection-p2 normalizes token usage and detects stale heartbeats (AGT-03..18)', () => {
  assert.deepEqual(normalizeAgentTokenUsage({ inputTokens: 120.9, outputTokens: -5 }), {
    inputTokens: 120,
    outputTokens: 0,
    cachedInputTokens: 0,
  });
  assert.equal(isAgentHeartbeatStale(0, 35_000, 30_000), true);
  assert.equal(isAgentHeartbeatStale(10_000, 35_000, 30_000), false);
});
