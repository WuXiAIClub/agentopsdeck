import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildRoleContextPreamble,
  parseOrchestrationDirectives,
  resolveOrchestrationTargetMember,
} from './orchestration-protocol.js';
import { DEFAULT_ORCHESTRATION_POLICY, type OrchestrationGroup } from './workspace-orchestration.js';

const sampleGroup: OrchestrationGroup = {
  id: 'grp-1',
  name: 'Multi-Agent Release',
  state: 'running',
  policy: DEFAULT_ORCHESTRATION_POLICY,
  members: [
    { sessionId: 'c1:mod', role: 'moderator', displayLabel: 'Architect', enabled: true, joinedAt: 1, updatedAt: 1 },
    { sessionId: 'c2:w1', role: 'worker', displayLabel: 'Frontend', specialty: 'react', enabled: true, joinedAt: 1, updatedAt: 1 },
    { sessionId: 'c3:w2', role: 'reviewer', displayLabel: 'QA', specialty: 'testing', enabled: true, joinedAt: 1, updatedAt: 1 },
  ],
  revision: 1,
  createdAt: 1,
  updatedAt: 1,
};

test('parseOrchestrationDirectives parses fenced JSON blocks and inline tags safely', () => {
  const text = [
    'Delegating work now:',
    '```aod-dispatch',
    '{"to": "Frontend", "title": "Build panel", "prompt": "Create drawer", "priority": "high"}',
    '```',
    '```aod-dispatch',
    '{invalid json should be skipped}',
    '```',
    'Also inline: [[aod:report taskId="t-99" status="done" summary="All checks passed"]]',
  ].join('\n');

  const parsed = parseOrchestrationDirectives(text);
  assert.equal(parsed.length, 2);
  assert.equal(parsed[0]!.kind, 'dispatch');
  if (parsed[0]!.kind === 'dispatch') {
    assert.equal(parsed[0]!.target, 'Frontend');
    assert.equal(parsed[0]!.priority, 'high');
  }
  assert.equal(parsed[1]!.kind, 'report');
  if (parsed[1]!.kind === 'report') {
    assert.equal(parsed[1]!.taskId, 't-99');
    assert.equal(parsed[1]!.status, 'completed');
  }
});

test('resolveOrchestrationTargetMember resolves by sessionId, label, or unique specialty', () => {
  assert.equal(resolveOrchestrationTargetMember(sampleGroup, 'c2:w1')?.displayLabel, 'Frontend');
  assert.equal(resolveOrchestrationTargetMember(sampleGroup, 'frontend')?.sessionId, 'c2:w1');
  assert.equal(resolveOrchestrationTargetMember(sampleGroup, 'testing')?.sessionId, 'c3:w2');
  assert.equal(resolveOrchestrationTargetMember(sampleGroup, 'missing'), undefined);
});

test('buildRoleContextPreamble tailors instructions by member role', () => {
  const modPreamble = buildRoleContextPreamble(sampleGroup, sampleGroup.members[0]!);
  assert.match(modPreamble, /Your Role: moderator/);
  assert.match(modPreamble, /```aod-dispatch/);
  assert.match(modPreamble, /do NOT use local `spawn_agent`/);
  assert.match(modPreamble, /Frontend/);

  const workerPreamble = buildRoleContextPreamble(sampleGroup, sampleGroup.members[1]!);
  assert.match(workerPreamble, /Your Role: worker/);
  assert.match(workerPreamble, /```aod-report/);
});

test('parseOrchestrationDirectives recovers aod-dispatch and aod-report with unescaped inner quotes', () => {
  const brokenDispatch = [
    '```aod-dispatch',
    '{"to": "AOD 代码开发", "title": "修复 tab 按钮", "prompt": "把 <div role="tab"> 改为 <button role="tab"> 并运行测试。", "priority": "high"}',
    '```',
  ].join('\n');
  const parsed = parseOrchestrationDirectives(brokenDispatch);
  assert.equal(parsed.length, 1);
  assert.equal(parsed[0]!.kind, 'dispatch');
  if (parsed[0]!.kind === 'dispatch') {
    assert.equal(parsed[0]!.target, 'AOD 代码开发');
    assert.equal(parsed[0]!.title, '修复 tab 按钮');
    assert.equal(parsed[0]!.priority, 'high');
    assert.ok(parsed[0]!.prompt.includes('<button role="tab">'));
  }

  const brokenReport = [
    '```aod-report',
    '{"taskId": "task-123", "status": "completed", "summary": "已修复 role="tab" 语义并通过单测"}',
    '```',
  ].join('\n');
  const parsedRep = parseOrchestrationDirectives(brokenReport);
  assert.equal(parsedRep.length, 1);
  assert.equal(parsedRep[0]!.kind, 'report');
  if (parsedRep[0]!.kind === 'report') {
    assert.equal(parsedRep[0]!.taskId, 'task-123');
    assert.equal(parsedRep[0]!.status, 'completed');
    assert.ok(parsedRep[0]!.summary.includes('role="tab"'));
  }
});
