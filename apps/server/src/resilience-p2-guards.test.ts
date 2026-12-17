import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildQuotaResumeKey,
  FrameEpochGuard,
  ResettableRetryGate,
  shouldAbandonUnboundRun,
} from './resilience-p2-guards.js';

test('resilience P2 guards (RES-05/06/09/10/12)', () => {
  const gate = new ResettableRetryGate(100);
  assert.equal(gate.canAttempt(0), true);
  gate.recordFailure(0);
  assert.equal(gate.canAttempt(50), false);
  assert.equal(gate.canAttempt(100), true);
  gate.recordSuccess();
  assert.equal(gate.canAttempt(100), true);

  const guard = new FrameEpochGuard();
  const e0 = guard.currentEpoch();
  guard.onProcessExit();
  assert.equal(guard.isCurrent(e0), false);
  assert.equal(shouldAbandonUnboundRun(true), false);
  assert.equal(buildQuotaResumeKey('s1', 10_500), 'aod:quota-resume:s1:10');
});
