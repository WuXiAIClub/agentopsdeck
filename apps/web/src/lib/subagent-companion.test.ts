import assert from 'node:assert/strict';
import test from 'node:test';
import type { ChatMessage, SessionSummary } from '@agentopsdeck/shared';
import { decodeGhcpMessageScope, resolveSessionSubagentCompanion } from './subagent-companion.js';
import { codexSubagents, hasActiveOrAttentionSubagents } from './codex-subagents.js';

function ghcpId(
  sessionKey: string,
  agentId: string | null,
  parentToolCallId: string | null,
  role: string,
  identity: string,
): string {
  return `ghcp-message:${Buffer.from(JSON.stringify([sessionKey, agentId, parentToolCallId, role, identity])).toString('base64url')}`;
}

test('resolveSessionSubagentCompanion resolves live Codex wave and retains rich child steps after completion', () => {
  const session: SessionSummary = {
    sessionKey: 'mac-codex-214:codex:thread-1',
    agentId: 'codex',
    title: 'Parent Codex',
    status: 'running',
    runtime: {
      turnId: 'turn-live',
      phase: 'running',
      sync: 'current',
      connection: 'connected',
      lastEventAt: 2000,
    },
  };

  const messages: ChatMessage[] = [
    {
      id: 'm1',
      sessionKey: session.sessionKey,
      turnId: 'turn-live',
      role: 'tool',
      toolPhase: 'call',
      toolCallId: 'spawn-1',
      text: 'Spawned sub-agent',
      createdAt: 1000,
      status: 'sending',
      codexSubagent: {
        source: 'live',
        action: 'spawnAgent',
        observedAt: 1000,
        task: 'Verify connector IPC schema',
        agents: [
          {
            id: 'child-uuid-1',
            path: '/root/verifier',
            status: 'running',
            currentStep: '$ rg connector apps/server',
            latestText: 'Checking connector-sdk-history-domain.ts…',
            steps: [
              {
                id: 's1',
                kind: 'tool',
                title: '$ rg connector apps/server',
                detail: 'apps/server/src/connector/connector-sdk-history-domain.ts',
                status: 'running',
                updatedAt: 1500,
              },
            ],
          },
        ],
      },
    },
  ];

  const liveState = resolveSessionSubagentCompanion(session, messages, false);
  assert.ok(liveState);
  assert.equal(liveState.runtimeKind, 'codex');
  assert.equal(liveState.hasLiveDispatch, true);
  assert.equal(liveState.waveId, 'codex:turn-live');
  assert.equal(liveState.children.length, 1);
  assert.equal(liveState.children[0]?.label, 'verifier');
  assert.equal(liveState.children[0]?.currentStep, '$ rg connector apps/server');
  assert.equal(liveState.children[0]?.steps.length, 1);

  // After turn finishes (idle, no active turnId), companion keeps last completed wave visible with hasLiveDispatch = false
  const idleSession: SessionSummary = {
    ...session,
    status: 'idle',
    runtime: {
      phase: 'completed',
      sync: 'current',
      connection: 'connected',
      lastEventAt: 3000,
    },
  };
  const { currentStep: _omitted, ...firstAgentRest } = messages[0]!.codexSubagent!.agents[0]!;
  const completedMessages: ChatMessage[] = [
    {
      ...messages[0]!,
      status: 'sent',
      toolPhase: 'result',
      codexSubagent: {
        ...messages[0]!.codexSubagent!,
        agents: [
          {
            ...firstAgentRest,
            status: 'completed',
          },
        ],
      },
    },
  ];
  const completedState = resolveSessionSubagentCompanion(idleSession, completedMessages, false);
  assert.ok(completedState);
  assert.equal(completedState.hasLiveDispatch, false);
  assert.equal(completedState.children[0]?.status, 'completed');
  assert.equal(completedState.children[0]?.task, 'Verify connector IPC schema');
});

test('resolveSessionSubagentCompanion decodes GHCP child scopes, steps, and root completion', () => {
  const key = 'ghcp:session-abc';
  const session: SessionSummary = {
    sessionKey: key,
    agentId: 'ghcp',
    title: 'Copilot Parent',
    status: 'running',
    runtime: {
      turnId: 'exec-1',
      phase: 'running',
      sync: 'current',
      connection: 'connected',
      lastEventAt: 2000,
    },
  };

  const rootToolCallId = ghcpId(key, null, null, 'tool-call', 'root-call-1');
  const childParentRef = ghcpId(key, 'researcher', null, 'tool-call', 'root-call-1');
  const childToolId = ghcpId(key, 'researcher', 'root-call-1', 'tool-call', 'c-tool-1');

  const decoded = decodeGhcpMessageScope(ghcpId(key, 'researcher', 'root-call-1', 'assistant', 'm-1'));
  assert.deepEqual(decoded, {
    sessionKey: key,
    agentId: 'researcher',
    parentToolCallId: 'root-call-1',
    role: 'assistant',
    identity: 'm-1',
  });

  const messages: ChatMessage[] = [
    {
      id: ghcpId(key, null, null, 'tool-start', 'root-call-1'),
      sessionKey: key,
      turnId: 'exec-1',
      role: 'tool',
      toolCallId: rootToolCallId,
      toolName: 'runSubagent',
      toolPhase: 'call',
      text: 'Audit workspace-layout dock tree',
      createdAt: 1000,
      status: 'sending',
    },
    {
      id: ghcpId(key, 'researcher', 'root-call-1', 'tool-start', 'c-tool-1'),
      sessionKey: key,
      turnId: 'exec-1',
      role: 'tool',
      toolCallId: childToolId,
      toolName: 'grep_search',
      toolPhase: 'call',
      parentToolUseId: childParentRef,
      text: 'grep_search',
      createdAt: 1100,
      status: 'sending',
    },
    {
      id: ghcpId(key, 'researcher', 'root-call-1', 'assistant', 'c-msg-1'),
      sessionKey: key,
      turnId: 'exec-1',
      role: 'assistant',
      parentToolUseId: childParentRef,
      text: 'Found dockFitsWorkspace in workspace-layout.ts.',
      createdAt: 1200,
      status: 'sent',
    },
  ];

  const running = resolveSessionSubagentCompanion(session, messages, false);
  assert.ok(running);
  assert.equal(running.runtimeKind, 'ghcp');
  assert.equal(running.hasLiveDispatch, true);
  assert.equal(running.children.length, 1);
  assert.equal(running.children[0]?.label, 'researcher');
  assert.equal(running.children[0]?.status, 'running');
  assert.equal(running.children[0]?.task, 'Audit workspace-layout dock tree');
  assert.equal(running.children[0]?.currentStep, 'grep_search');
  assert.equal(running.children[0]?.latestText, 'Found dockFitsWorkspace in workspace-layout.ts.');

  // Root tool completes -> child flips to completed
  const finishedMessages: ChatMessage[] = [
    ...messages,
    {
      id: ghcpId(key, null, null, 'tool-complete', 'root-call-1'),
      sessionKey: key,
      turnId: 'exec-1',
      role: 'tool',
      toolCallId: rootToolCallId,
      toolPhase: 'result',
      text: '',
      createdAt: 1400,
      status: 'sent',
    },
  ];
  const done = resolveSessionSubagentCompanion(session, finishedMessages, false);
  assert.ok(done);
  assert.equal(done.children[0]?.status, 'completed');
  assert.equal(done.hasLiveDispatch, false);
});

test('resolves Antigravity subagent observations with runtimeKind antigravity', () => {
  const session: SessionSummary = {
    sessionKey: 'antigravity:s1',
    source: 'antigravity',
    agentId: 'antigravity',
    title: 'Antigravity parent',
    status: 'running',
    hasActiveRun: true,
    runtime: {
      turnId: 'exec-agy-1',
      phase: 'running',
      connection: 'connected',
      sync: 'current',
      lastEventAt: 1000,
    },
  };
  const messages: ChatMessage[] = [
    {
      id: 'm-agy-sub-1',
      sessionKey: 'antigravity:s1',
      turnId: 'exec-agy-1',
      role: 'tool',
      toolCallId: 'tc-agy-1',
      toolPhase: 'call',
      text: 'spawn_agent',
      createdAt: 1000,
      status: 'sending',
      codexSubagent: {
        action: 'spawnAgent',
        source: 'live',
        observedAt: 1000,
        task: 'Investigate subagent projection',
        agents: [{
          id: 'conv-child-1',
          path: 'Researcher (research)',
          status: 'running',
          currentStep: 'Running Researcher',
        }],
      },
    },
  ];
  const state = resolveSessionSubagentCompanion(session, messages, false);
  assert.ok(state);
  assert.equal(state.runtimeKind, 'antigravity');
  assert.equal(state.waveId, 'antigravity:exec-agy-1');
  assert.equal(state.children[0]?.label, 'Researcher (research)');
  assert.equal(state.children[0]?.task, 'Investigate subagent projection');
});

test('propagates heterogeneous runtime, environmentLabel, childSessionKey, and attentionRequired', () => {
  const session: SessionSummary = {
    sessionKey: 'codex:parent-a2a',
    agentId: 'codex',
    title: 'Parent A2A',
    status: 'running',
    runtime: {
      turnId: 'turn-a2a',
      phase: 'running',
      connection: 'connected',
      sync: 'current',
      lastEventAt: 2000,
    },
  };
  const messages: ChatMessage[] = [
    {
      id: 'm-a2a-1',
      sessionKey: session.sessionKey,
      turnId: 'turn-a2a',
      role: 'tool',
      toolCallId: 'tc-a2a-1',
      toolPhase: 'call',
      text: 'spawn_agent',
      createdAt: 1000,
      status: 'sending',
      codexSubagent: {
        action: 'spawnAgent',
        source: 'live',
        observedAt: 1000,
        task: 'Run cross-runtime check',
        agents: [
          {
            id: 'child-a2a-1',
            path: '/root/remote-worker',
            status: 'running',
            runtime: 'claude',
            environmentLabel: 'Lab 58',
            childSessionKey: 'claude:remote-1',
            attentionRequired: true,
          },
        ],
      },
    },
    {
      id: 'm-a2a-2',
      sessionKey: session.sessionKey,
      turnId: 'turn-a2a',
      role: 'tool',
      toolCallId: 'tc-a2a-2',
      toolPhase: 'result',
      text: 'update',
      createdAt: 1500,
      status: 'sent',
      codexSubagent: {
        action: 'wait',
        source: 'live',
        observedAt: 1500,
        agents: [
          {
            id: 'child-a2a-1',
            status: 'completed',
          },
        ],
      },
    },
  ];

  // Live state with only the first message preserves metadata and surfaces attentionRequired
  const liveCompanion = resolveSessionSubagentCompanion(session, [messages[0]!], false);
  assert.ok(liveCompanion);
  assert.equal(liveCompanion.hasLiveDispatch, true);
  assert.equal(liveCompanion.children[0]?.runtime, 'claude');
  assert.equal(liveCompanion.children[0]?.environmentLabel, 'Lab 58');
  assert.equal(liveCompanion.children[0]?.childSessionKey, 'claude:remote-1');
  assert.equal(liveCompanion.children[0]?.attentionRequired, true);

  const liveCodex = codexSubagents(session, [messages[0]!], false);
  assert.equal(liveCodex.children[0]?.runtime, 'claude');
  assert.equal(liveCodex.children[0]?.environmentLabel, 'Lab 58');
  assert.equal(liveCodex.children[0]?.childSessionKey, 'claude:remote-1');
  assert.equal(liveCodex.children[0]?.attentionRequired, true);
  assert.equal(
    hasActiveOrAttentionSubagents({ children: liveCodex.children, waiting: false, active: false }),
    true,
  );

  // Terminal update preserves runtime/env/key but clears attentionRequired
  const doneCompanion = resolveSessionSubagentCompanion(session, messages, false);
  assert.ok(doneCompanion);
  assert.equal(doneCompanion.children[0]?.runtime, 'claude');
  assert.equal(doneCompanion.children[0]?.environmentLabel, 'Lab 58');
  assert.equal(doneCompanion.children[0]?.childSessionKey, 'claude:remote-1');
  assert.equal(doneCompanion.children[0]?.attentionRequired, false);

  const doneCodex = codexSubagents(session, messages, false);
  assert.equal(doneCodex.children[0]?.runtime, 'claude');
  assert.equal(doneCodex.children[0]?.environmentLabel, 'Lab 58');
  assert.equal(doneCodex.children[0]?.childSessionKey, 'claude:remote-1');
  assert.equal(doneCodex.children[0]?.attentionRequired, false);
  assert.equal(
    hasActiveOrAttentionSubagents({ children: doneCodex.children, waiting: false, active: false }),
    false,
  );
});
