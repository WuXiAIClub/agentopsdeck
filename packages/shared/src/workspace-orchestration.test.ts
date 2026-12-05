import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_ORCHESTRATION_POLICY,
  ORCHESTRATION_LIMITS,
  normalizeOrchestrationPolicy,
  summarizeOrchestrationGroup,
  validOrchestrationGroupInput,
  validOrchestrationGroupPatch,
  validOrchestrationId,
  validOrchestrationMemberInput,
  validOrchestrationTaskInput,
  validOrchestrationTaskUpdate,
} from './workspace-orchestration.js';

test('orchestration default policy uses auto dispatch and immediate report', () => {
  assert.equal(DEFAULT_ORCHESTRATION_POLICY.dispatchMode, 'auto');
  assert.equal(DEFAULT_ORCHESTRATION_POLICY.reportMode, 'immediate');
  assert.equal(DEFAULT_ORCHESTRATION_POLICY.maxHops, 4);
  assert.equal(DEFAULT_ORCHESTRATION_POLICY.maxConcurrentDispatches, 4);
  assert.equal(DEFAULT_ORCHESTRATION_POLICY.autoInjectRoleContext, true);
});

test('normalizeOrchestrationPolicy clamps bounds and preserves defaults', () => {
  const normalized = normalizeOrchestrationPolicy({
    dispatchMode: 'manual',
    maxHops: 99,
    maxConcurrentDispatches: 0,
    autoInjectRoleContext: false,
  });
  assert.deepEqual(normalized, {
    dispatchMode: 'manual',
    reportMode: 'immediate',
    maxHops: ORCHESTRATION_LIMITS.maxAllowedHops,
    maxConcurrentDispatches: 1,
    autoInjectRoleContext: false,
  });
});

test('validOrchestrationGroupInput validates members and rejects duplicates', () => {
  assert.equal(validOrchestrationGroupInput({
    name: 'Project Hub',
    layoutId: 'layout-main',
    policy: { dispatchMode: 'auto', reportMode: 'immediate', maxHops: 5 },
    members: [
      { sessionId: 'conn-a:mod', role: 'moderator', displayLabel: 'Lead', capabilities: ['plan', 'review'] },
      { sessionId: 'conn-b:worker-1', role: 'worker', specialty: 'backend' },
    ],
  }), true);
  assert.equal(validOrchestrationGroupInput({
    name: 'Duplicate',
    members: [
      { sessionId: 'conn-a:mod', role: 'moderator' },
      { sessionId: 'conn-a:mod', role: 'worker' },
    ],
  }), false);
  assert.equal(validOrchestrationGroupInput({ name: '   ' }), false);
  assert.equal(validOrchestrationGroupInput({ name: 'Bad', extra: true }), false);
});

test('validOrchestrationGroupPatch, member, task, and id validators enforce schema', () => {
  assert.equal(validOrchestrationId('11111111-2222-4333-8444-555555555555'), true);
  assert.equal(validOrchestrationId('not-a-uuid'), false);
  assert.equal(validOrchestrationGroupPatch({ name: 'Renamed', state: 'paused', revision: 2 }), true);
  assert.equal(validOrchestrationGroupPatch({ revision: 0 }), false);
  assert.equal(validOrchestrationMemberInput({ sessionId: 's1', role: 'reviewer', enabled: false }), true);
  assert.equal(validOrchestrationMemberInput({ sessionId: 's1', role: 'boss' }), false);
  assert.equal(validOrchestrationTaskInput({
    fromSessionId: 's1',
    toSessionId: 's2',
    title: 'Implement API',
    prompt: 'Build the REST routes and tests.',
    priority: 'high',
  }), true);
  assert.equal(validOrchestrationTaskInput({
    fromSessionId: 's1',
    toSessionId: 's1',
    title: 'Self loop',
    prompt: 'Cannot send to self',
  }), false);
  assert.equal(validOrchestrationTaskUpdate({ status: 'completed', resultSummary: 'Done' }), true);
  assert.equal(validOrchestrationTaskUpdate({ status: 'unknown' }), false);
});

test('summarizeOrchestrationGroup counts members and active moderators', () => {
  const summary = summarizeOrchestrationGroup({
    id: '11111111-2222-4333-8444-555555555555',
    name: 'Squad',
    state: 'running',
    policy: DEFAULT_ORCHESTRATION_POLICY,
    members: [
      { sessionId: 'm1', role: 'moderator', enabled: true, joinedAt: 1, updatedAt: 1 },
      { sessionId: 'm2', role: 'moderator', enabled: false, joinedAt: 1, updatedAt: 1 },
      { sessionId: 'w1', role: 'worker', enabled: true, joinedAt: 1, updatedAt: 1 },
    ],
    revision: 1,
    createdAt: 1,
    updatedAt: 2,
  }, 3);
  assert.equal(summary.memberCount, 3);
  assert.deepEqual(summary.moderatorSessionIds, ['m1']);
  assert.equal(summary.activeTaskCount, 3);
});
