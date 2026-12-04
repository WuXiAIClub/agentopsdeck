import assert from 'node:assert/strict';
import test from 'node:test';
import { projectAntigravityUpdate } from './message-projection.js';
import { AntigravitySubagentTracker, antigravitySubagentObservation, extractConversationIdFromOutput } from './subagent-projection.js';
import { normalizeAntigravityTurnUsage } from './sdk-runtime.js';

test('extractConversationIdFromOutput reads JSON and key-value conversation IDs', () => {
  assert.equal(
    extractConversationIdFromOutput('Created subagent:\n{"conversationId":"conv-abc-123","logAbsoluteUri":"/tmp/a"}'),
    'conv-abc-123',
  );
  assert.equal(
    extractConversationIdFromOutput('conversation_id: conv-xyz-789'),
    'conv-xyz-789',
  );
  assert.equal(extractConversationIdFromOutput('plain text without id'), undefined);
});

test('AntigravitySubagentTracker correlates invoke_subagent, send_message, and manage_subagents lifecycle', () => {
  const tracker = new AntigravitySubagentTracker();

  const callUpdate = projectAntigravityUpdate({
    sessionUpdate: 'tool_call',
    toolCallId: 'call-invoke-1',
    title: 'Run invoke_subagent',
    status: 'in_progress',
    kind: 'other',
    rawInput: {
      Role: 'Codebase Researcher',
      TypeName: 'research',
      Prompt: 'Inspect Antigravity token accounting across server and web.',
    },
  });
  assert.ok(callUpdate && callUpdate.sessionUpdate === 'tool_call');

  const obs1 = tracker.observeCall('call-invoke-1', callUpdate.title, 'spawn_agent', callUpdate, 1_000);
  assert.ok(obs1);
  assert.equal(obs1.action, 'spawnAgent');
  assert.equal(obs1.task, 'Inspect Antigravity token accounting across server and web.');
  assert.equal(obs1.agents[0]?.path, 'Codebase Researcher (research)');
  assert.equal(obs1.agents[0]?.status, 'running');
  assert.equal(obs1.agents[0]?.steps?.length, 1);

  const resultUpdate = projectAntigravityUpdate({
    sessionUpdate: 'tool_call_update',
    toolCallId: 'call-invoke-1',
    title: 'Run invoke_subagent',
    status: 'completed',
    rawOutput: { conversationId: 'conv-child-42', status: 'started' },
  });
  assert.ok(resultUpdate && resultUpdate.sessionUpdate === 'tool_call_update');

  const obs2 = tracker.observeResult('call-invoke-1', resultUpdate.title, 'spawn_agent', resultUpdate, 2_000);
  assert.ok(obs2);
  assert.equal(obs2.agents[0]?.id, 'conv-child-42');
  assert.equal(obs2.agents[0]?.status, 'completed');
  assert.equal(obs2.agents[0]?.steps?.[0]?.status, 'done');

  const sendUpdate = projectAntigravityUpdate({
    sessionUpdate: 'tool_call',
    toolCallId: 'call-msg-1',
    title: 'send_message',
    status: 'in_progress',
    rawInput: { Recipient: 'conv-child-42', Message: 'Also verify cache hit rate calculation.' },
  });
  assert.ok(sendUpdate && sendUpdate.sessionUpdate === 'tool_call');
  const obs3 = tracker.observeCall('call-msg-1', sendUpdate.title, 'send_message', sendUpdate, 3_000);
  assert.ok(obs3);
  assert.equal(obs3.action, 'sendInput');
  assert.equal(obs3.agents[0]?.id, 'conv-child-42');
  assert.equal(obs3.agents[0]?.path, 'Codebase Researcher (research)');
  assert.equal(obs3.agents[0]?.message, 'Also verify cache hit rate calculation.');
  assert.equal(obs3.agents[0]?.steps?.length, 2);

  const killUpdate = projectAntigravityUpdate({
    sessionUpdate: 'tool_call_update',
    toolCallId: 'call-kill-1',
    title: 'Run manage_subagents',
    status: 'completed',
    rawInput: { Action: 'kill', ConversationIds: ['conv-child-42'] },
    rawOutput: { output: 'Killed 1 subagent' },
  });
  assert.ok(killUpdate && killUpdate.sessionUpdate === 'tool_call_update');
  const obs4 = tracker.observeResult('call-kill-1', killUpdate.title, 'manage_subagents', killUpdate, 4_000);
  assert.ok(obs4);
  assert.equal(obs4.action, 'closeAgent');
  assert.equal(obs4.agents[0]?.id, 'conv-child-42');
  assert.equal(obs4.agents[0]?.status, 'shutdown');
});

test('antigravitySubagentObservation backwards-compatible helper supports inputParams and flexible titles', () => {
  const obs = antigravitySubagentObservation('invoke_subagent', 'tc-9', 'running', 5_000, undefined, {
    Role: 'UI Reviewer',
    Prompt: 'Audit i18n keys',
  });
  assert.ok(obs);
  assert.equal(obs.action, 'spawnAgent');
  assert.equal(obs.task, 'Audit i18n keys');
  assert.equal(obs.agents[0]?.path, 'UI Reviewer');
});

test('normalizeAntigravityTurnUsage folds separate thoughtTokens and normalizes includes-cache inputTokens', () => {
  // Separate thought tokens confirmed by totalTokens
  const withThoughts = normalizeAntigravityTurnUsage({
    inputTokens: 12_000,
    outputTokens: 800,
    cachedReadTokens: 9_000,
    thoughtTokens: 1_200,
    totalTokens: 14_000,
  });
  assert.deepEqual(withThoughts, {
    scope: 'last-turn',
    inputTokens: 12_000,
    outputTokens: 2_000,
    cacheReadTokens: 9_000,
  });

  // When cachedReadTokens exceeds uncached inputTokens, fold to includes-cache total
  const separateCache = normalizeAntigravityTurnUsage({
    inputTokens: 1_000,
    outputTokens: 500,
    cachedReadTokens: 8_000,
    cachedWriteTokens: 400,
  });
  assert.deepEqual(separateCache, {
    scope: 'last-turn',
    inputTokens: 9_000,
    outputTokens: 500,
    cacheReadTokens: 8_000,
    cacheWriteTokens: 400,
  });

  // When outputTokens already includes thoughtTokens (total === input + output), do not double count
  const alreadyIncluded = normalizeAntigravityTurnUsage({
    inputTokens: 10_000,
    outputTokens: 2_000,
    thoughtTokens: 1_200,
    totalTokens: 12_000,
  });
  assert.deepEqual(alreadyIncluded, {
    scope: 'last-turn',
    inputTokens: 10_000,
    outputTokens: 2_000,
  });
});

test('AntigravitySubagentTracker bounds callParams and toolCallToAgentId maps', () => {
  const tracker = new AntigravitySubagentTracker();
  for (let i = 0; i < 300; i++) {
    tracker.observeCall(
      `call-${i}`,
      'invoke_subagent',
      'spawn_agent',
      { sessionUpdate: 'tool_call', toolCallId: `call-${i}`, inputParams: { Role: `worker-${i}`, Prompt: `task-${i}` } },
      1000 + i,
    );
  }
  const internal = tracker as unknown as {
    callParams: Map<string, unknown>;
    toolCallToAgentId: Map<string, string>;
  };
  assert.ok(internal.callParams.size <= 256);
  assert.equal(internal.callParams.has('call-0'), false);
  assert.equal(internal.callParams.has('call-299'), true);
  assert.ok(internal.toolCallToAgentId.size <= 256);
});
