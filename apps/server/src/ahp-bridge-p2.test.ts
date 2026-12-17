import test from 'node:test';
import assert from 'node:assert/strict';
import { intersectAhpCapabilities } from './ahp-bridge-p2.js';

test('intersectAhpCapabilities computes mutual AHP feature set (AHP-05..11)', () => {
  const res = intersectAhpCapabilities(
    { streaming: true, toolApproval: true, workspaceDiff: true, mcpBridge: false },
    { streaming: true, toolApproval: false, workspaceDiff: true, mcpBridge: true },
  );
  assert.deepEqual(res, { streaming: true, toolApproval: false, workspaceDiff: true, mcpBridge: false });
});
