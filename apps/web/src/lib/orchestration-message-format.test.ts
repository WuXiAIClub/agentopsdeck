import test from 'node:test';
import assert from 'node:assert/strict';
import { hasOrchestrationMarkup, parseOrchestrationMessage } from './orchestration-message-format.js';

test('parses single Worker Report envelope cleanly and strips boilerplate footer', () => {
  const sample = `[AgentOpsDeck Orchestration · Worker Report]
Group: 多项目协同编排演示 (0b0ba5e3-7c1e-4668-8032-831d95e1d0ab)

### Task: 分析 IP站点近期访客趋势 (26c2a948-5546-4bcc-a0ea-c6230da5a51a)
- Worker: IP站点 (worker)
- Status: completed
- Summary: 已完成 wuxiaiclub.com 只读访客趋势分析，近7日 49 PV / 34 会话。

Review the reported result(s) and decide the next step or dispatch follow-up tasks as needed.`;

  assert.equal(hasOrchestrationMarkup(sample), true);
  const parsed = parseOrchestrationMessage(sample);
  assert.equal(parsed.hasOrchestrationContent, true);
  assert.equal(parsed.envelope?.kind, 'worker-report');
  assert.equal(parsed.envelope?.groupName, '多项目协同编排演示');
  assert.equal(parsed.envelope?.groupId, '0b0ba5e3-7c1e-4668-8032-831d95e1d0ab');
  assert.equal(parsed.envelope?.isBatch, false);
  assert.equal(parsed.envelope?.reports?.length, 1);
  assert.equal(parsed.envelope?.reports?.[0]?.title, '分析 IP站点近期访客趋势');
  assert.equal(parsed.envelope?.reports?.[0]?.taskId, '26c2a948-5546-4bcc-a0ea-c6230da5a51a');
  assert.equal(parsed.envelope?.reports?.[0]?.worker, 'IP站点 (worker)');
  assert.equal(parsed.envelope?.reports?.[0]?.status, 'completed');
  assert.match(parsed.envelope?.reports?.[0]?.summary ?? '', /49 PV/);
  assert.equal(parsed.segments.length, 0);
});

test('parses assistant prose mixed with aod-dispatch directive blocks', () => {
  const sample = `我让原 Worker 补齐30日趋势与统计口径，不改追踪或部署。

\`\`\`aod-dispatch
{"to":"IP站点","title":"补齐访客趋势聚合证据与口径","prompt":"复用已完成分析，补充30日趋势。","priority":"normal"}
\`\`\``;

  assert.equal(hasOrchestrationMarkup(sample), true);
  const parsed = parseOrchestrationMessage(sample);
  assert.equal(parsed.hasOrchestrationContent, true);
  assert.equal(parsed.envelope, undefined);
  assert.equal(parsed.segments.length, 2);
  assert.equal(parsed.segments[0]?.type, 'markdown');
  assert.match(parsed.segments[0]?.text ?? '', /补齐30日趋势/);
  assert.equal(parsed.segments[1]?.type, 'directive');
  assert.equal(parsed.segments[1]?.directive?.kind, 'dispatch');
  if (parsed.segments[1]?.directive?.kind === 'dispatch') {
    assert.equal(parsed.segments[1].directive.to, 'IP站点');
    assert.equal(parsed.segments[1].directive.title, '补齐访客趋势聚合证据与口径');
    assert.equal(parsed.segments[1].directive.prompt, '复用已完成分析，补充30日趋势。');
    assert.equal(parsed.segments[1].directive.priority, 'normal');
  }
});

test('parses aod-report directive block inside worker reply', () => {
  const sample = `已完成核对。

\`\`\`aod-report
{"taskId":"task-123","status":"completed","summary":"所有站点健康检查通过"}
\`\`\``;

  const parsed = parseOrchestrationMessage(sample);
  assert.equal(parsed.hasOrchestrationContent, true);
  assert.equal(parsed.segments.length, 2);
  assert.equal(parsed.segments[1]?.type, 'directive');
  assert.equal(parsed.segments[1]?.directive?.kind, 'report');
  if (parsed.segments[1]?.directive?.kind === 'report') {
    assert.equal(parsed.segments[1].directive.taskId, 'task-123');
    assert.equal(parsed.segments[1].directive.status, 'completed');
    assert.equal(parsed.segments[1].directive.summary, '所有站点健康检查通过');
  }
});

test('parses Task Dispatch and Role Context envelopes', () => {
  const dispatchEnvelope = `[AgentOpsDeck Orchestration · Task Dispatch]
Group: 多项目演示 (g-1)
Task ID: t-99
From: 主持人 (moderator)
Priority: high | Hop: 1/4
Title: 检查站点状态
Assigned Role: worker (ops)

Task Instructions:
请只读检查线上健康状态并回报。

When finished, emit a structured report block so the coordinator receives your outcome automatically:
\`\`\`aod-report
{"taskId": "t-99", "status": "completed", "summary": "<concise outcome>"}
\`\`\``;

  const parsedDispatch = parseOrchestrationMessage(dispatchEnvelope);
  assert.equal(parsedDispatch.envelope?.kind, 'task-dispatch');
  assert.equal(parsedDispatch.envelope?.title, '检查站点状态');
  assert.equal(parsedDispatch.envelope?.priority, 'high');
  assert.equal(parsedDispatch.envelope?.hop, '1/4');
  assert.equal(parsedDispatch.envelope?.instructions, '请只读检查线上健康状态并回报。');

  const roleEnvelope = `[AgentOpsDeck Orchestration · Role Context]
Group: 多项目演示 (g-1)
Your Role: moderator · 总控
Policy: dispatch=auto, report=immediate, maxHops=4, maxConcurrent=3

Active Peers:
- IP站点 (worker) — sessionId: s-1
- 桌游 (worker) — sessionId: s-2`;

  const parsedRole = parseOrchestrationMessage(roleEnvelope);
  assert.equal(parsedRole.envelope?.kind, 'role-context');
  assert.equal(parsedRole.envelope?.yourRole, 'moderator · 总控');
  assert.equal(parsedRole.envelope?.peers?.length, 2);
});

test('leaves normal markdown untouched', () => {
  const normal = 'Hello **world**\n\n```json\n{"a":1}\n```';
  assert.equal(hasOrchestrationMarkup(normal), false);
  const parsed = parseOrchestrationMessage(normal);
  assert.equal(parsed.hasOrchestrationContent, false);
  assert.equal(parsed.segments.length, 1);
  assert.equal(parsed.segments[0]?.text, normal);
});

test('handles case-insensitive, spaced, tilde, and 4-backtick orchestration fences and flexible envelope separators', () => {
  const spacedDispatch = `安排任务\n\n\`\`\` aod-dispatch\n{"to":"IP站点","title":"更新访客趋势","prompt":"查询并回报"}\n\`\`\``;
  assert.equal(hasOrchestrationMarkup(spacedDispatch), true);
  const parsedSpaced = parseOrchestrationMessage(spacedDispatch);
  assert.equal(parsedSpaced.hasOrchestrationContent, true);
  assert.equal(parsedSpaced.segments[1]?.directive?.kind, 'dispatch');

  const tildeReport = `完成\n\n~~~AOD-REPORT\n{"taskId":"t-1","status":"completed","summary":"done"}\n~~~`;
  assert.equal(hasOrchestrationMarkup(tildeReport), true);
  const parsedTilde = parseOrchestrationMessage(tildeReport);
  assert.equal(parsedTilde.hasOrchestrationContent, true);
  assert.equal(parsedTilde.segments[1]?.directive?.kind, 'report');

  const fourBackticks = `说明\n\n\`\`\`\`aod-dispatch\n{"to":"桌游","title":"检查状态","prompt":"只读检查"}\n\`\`\`\``;
  assert.equal(hasOrchestrationMarkup(fourBackticks), true);
  const parsedFour = parseOrchestrationMessage(fourBackticks);
  assert.equal(parsedFour.hasOrchestrationContent, true);
  assert.equal(parsedFour.segments[1]?.directive?.kind, 'dispatch');

  const dashHeader = `[AgentOpsDeck Orchestration - Worker Report]
Group: 多项目协同编排演示 (g-1)

### Task: 更新访客趋势 (t-2)
- Worker: IP站点 (worker)
- Status: completed
- Summary: 完成`;
  assert.equal(hasOrchestrationMarkup(dashHeader), true);
  const parsedDash = parseOrchestrationMessage(dashHeader);
  assert.equal(parsedDash.hasOrchestrationContent, true);
  assert.equal(parsedDash.envelope?.kind, 'worker-report');
  assert.equal(parsedDash.envelope?.reports?.[0]?.taskId, 't-2');
});
