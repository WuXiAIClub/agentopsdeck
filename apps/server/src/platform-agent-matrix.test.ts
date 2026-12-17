import test from 'node:test';
import assert from 'node:assert/strict';
import { getAgentPlatformCapabilities } from './platform-agent-matrix.js';

test('getAgentPlatformCapabilities returns accurate matrix (PLT-08..15)', () => {
  assert.equal(getAgentPlatformCapabilities('codex', 'linux').sandbox, true);
  assert.equal(getAgentPlatformCapabilities('claude', 'win32').sandbox, false);
  assert.equal(getAgentPlatformCapabilities('hermes', 'darwin').nativeResume, false);
});
