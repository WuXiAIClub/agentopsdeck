import assert from 'node:assert/strict';
import test from 'node:test';
import type { ChatMessage, CodexSubagentObservation } from '@agentopsdeck/shared';
import { overlayA2ASubagentObservations } from './message-projection.js';

test('overlayA2ASubagentObservations attaches heterogeneous A2A observations to matching tool anchor messages without mutating inputs', () => {
  const observation: CodexSubagentObservation = {
    action: 'spawnAgent',
    source: 'live',
    observedAt: 1_700_000_000_000,
    agents: [{
      id: 'hub:conn_win:codex:child-1',
      runtime: 'codex',
      environmentLabel: 'Windows QA (win32)',
      childSessionKey: 'hub:conn_win:codex:child-1',
      attentionRequired: true,
      status: 'running',
      currentStep: 'Waiting for approval',
    }],
  };

  const messages: ChatMessage[] = [
    { id: 'u1', sessionKey: 'hub:local:antigravity:parent', role: 'user', text: 'Run Windows test', createdAt: 10 },
    { id: 't1', sessionKey: 'hub:local:antigravity:parent', role: 'tool', toolName: 'aod_delegate_task', toolCallId: 'call-win-1', toolPhase: 'call', text: '{}', createdAt: 20 },
    { id: 't2', sessionKey: 'hub:local:antigravity:parent', role: 'tool', toolName: 'read_file', toolCallId: 'call-other', toolPhase: 'result', text: 'ok', createdAt: 30 },
  ];

  const overlays = new Map<string, CodexSubagentObservation>([['call-win-1', observation]]);
  const projected = overlayA2ASubagentObservations(messages, overlays);

  // Original array & message remain unmutated
  assert.equal(messages[1]!.codexSubagent, undefined);
  assert.equal(projected[0], messages[0]);
  assert.equal(projected[2], messages[2]);
  assert.deepEqual(projected[1]!.codexSubagent, observation);
  assert.equal(projected[1]!.codexSubagent?.agents[0]?.runtime, 'codex');
  assert.equal(projected[1]!.codexSubagent?.agents[0]?.environmentLabel, 'Windows QA (win32)');
  assert.equal(projected[1]!.codexSubagent?.agents[0]?.attentionRequired, true);
});
