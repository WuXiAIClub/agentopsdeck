import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { encodeHubSessionId } from './session-id.js';
import { WorkspaceOrchestrationStore } from './workspace-orchestration.js';
import { WorkspaceOrchestrationEngine } from './workspace-orchestration-engine.js';
import type { ConnectorClient, ConnectorClientResolver } from './connector-client.js';

type RecordedTransportCall = {
  connectionId: string;
  path: string;
  method: string;
  body: Record<string, unknown>;
};

function createMultiConnectorTransport() {
  const calls: RecordedTransportCall[] = [];
  let messageSeq = 0;
  const connectorClient = ((connectionId: string) => {
    const client = {
      jsonResponse: async (path: string, init?: RequestInit) => {
        const parsedBody = typeof init?.body === 'string'
          ? JSON.parse(init.body) as Record<string, unknown>
          : {};
        calls.push({
          connectionId,
          path,
          method: init?.method ?? 'GET',
          body: parsedBody,
        });
        messageSeq += 1;
        return { status: 200, body: { messageId: `e2e-msg-${messageSeq}` } };
      },
    };
    return client as unknown as ConnectorClient;
  }) as unknown as ConnectorClientResolver;
  return { calls, connectorClient };
}

test('e2e: cross-connector immediate orchestration via role injection and aod-dispatch/aod-report directives', async () => {
  const db = new DatabaseSync(':memory:');
  const store = new WorkspaceOrchestrationStore(db);
  const { calls, connectorClient } = createMultiConnectorTransport();
  const engine = new WorkspaceOrchestrationEngine(store, { connectorClient });

  const moderatorSession = encodeHubSessionId('conn-alpha', 'codex:lead-mod');
  const backendWorker = encodeHubSessionId('conn-beta', 'antigravity:worker-backend');
  const frontendWorker = encodeHubSessionId('conn-gamma', 'claude:worker-frontend');
  const observerSession = encodeHubSessionId('conn-alpha', 'codex:observer-audit');

  const group = store.createGroup('operator', {
    name: 'Release 1.1 Multi-Repo War Room',
    layoutId: 'layout-war-room',
    policy: { autoInjectRoleContext: false },
    members: [
      { sessionId: moderatorSession, role: 'moderator', displayLabel: 'Moderator-Codex' },
      { sessionId: backendWorker, role: 'worker', displayLabel: 'Worker-Backend', specialty: 'api' },
      { sessionId: frontendWorker, role: 'worker', displayLabel: 'Worker-Frontend', specialty: 'ui' },
      { sessionId: observerSession, role: 'observer', displayLabel: 'Observer-Audit' },
    ],
  });

  assert.equal(group.policy.dispatchMode, 'auto');
  assert.equal(group.policy.reportMode, 'immediate');
  assert.equal(group.policy.maxHops, 4);
  assert.equal(group.policy.maxConcurrentDispatches, 4);

  await engine.transitionGroupState('operator', group.id, 'start');

  const injected = await engine.injectRoleContext('operator', group.id);
  assert.equal(injected.failedSessionIds.length, 0);
  assert.equal(injected.injectedSessionIds.length, 4);
  assert.equal(calls.length, 4);
  assert.deepEqual(
    calls.map(entry => entry.connectionId).sort(),
    ['conn-alpha', 'conn-alpha', 'conn-beta', 'conn-gamma'],
  );

  const moderatorOutput = [
    'Splitting work across backend and frontend workers now.',
    '```aod-dispatch',
    JSON.stringify({
      to: 'Worker-Backend',
      title: 'Add health check endpoint',
      prompt: 'Implement GET /api/v2/health with unit tests.',
      priority: 'high',
    }),
    '```',
    '```aod-dispatch',
    JSON.stringify({
      to: 'Worker-Frontend',
      title: 'Render health badge',
      prompt: 'Add live status indicator wired to /api/v2/health.',
      priority: 'normal',
    }),
    '```',
  ].join('\n');

  const dispatchResult = await engine.processAgentMessage(
    'operator',
    group.id,
    moderatorSession,
    moderatorOutput,
  );
  assert.equal(dispatchResult.dispatchedTaskIds.length, 2);
  assert.equal(dispatchResult.skippedReasons.length, 0);
  assert.equal(calls.length, 6);
  assert.equal(calls[4]!.connectionId, 'conn-beta');
  assert.equal(calls[5]!.connectionId, 'conn-gamma');

  const [backendTaskId, frontendTaskId] = dispatchResult.dispatchedTaskIds;

  const backendReport = [
    'Done implementing health route.',
    '```aod-report',
    JSON.stringify({
      taskId: backendTaskId,
      status: 'completed',
      summary: 'GET /api/v2/health implemented and verified with 6 unit tests.',
    }),
    '```',
  ].join('\n');

  const reportOne = await engine.processAgentMessage(
    'operator',
    group.id,
    backendWorker,
    backendReport,
  );
  assert.deepEqual(reportOne.reportedTaskIds, [backendTaskId]);
  assert.equal(calls.length, 7);
  assert.equal(calls[6]!.connectionId, 'conn-alpha');
  assert.match(String(calls[6]!.body.message), /GET \/api\/v2\/health implemented/);

  const frontendReport = [
    'Frontend badge complete.',
    '```aod-report',
    JSON.stringify({
      taskId: frontendTaskId,
      status: 'completed',
      summary: 'Added health badge component and dark-mode styles.',
    }),
    '```',
  ].join('\n');

  const reportTwo = await engine.processAgentMessage(
    'operator',
    group.id,
    frontendWorker,
    frontendReport,
  );
  assert.deepEqual(reportTwo.reportedTaskIds, [frontendTaskId]);
  assert.equal(calls.length, 8);
  assert.equal(calls[7]!.connectionId, 'conn-alpha');
  assert.match(String(calls[7]!.body.message), /Added health badge component/);

  const tasks = store.listTasks('operator', group.id);
  assert.equal(tasks.length, 2);
  assert.ok(tasks.every(task => task.status === 'completed'));

  db.close();
});

test('e2e: batch report buffering and emergency stop across connectors', async () => {
  const db = new DatabaseSync(':memory:');
  const store = new WorkspaceOrchestrationStore(db);
  const { calls, connectorClient } = createMultiConnectorTransport();
  const engine = new WorkspaceOrchestrationEngine(store, { connectorClient });

  const moderatorSession = encodeHubSessionId('conn-alpha', 'codex:mod');
  const workerOne = encodeHubSessionId('conn-beta', 'antigravity:w1');
  const workerTwo = encodeHubSessionId('conn-gamma', 'openclaw:w2');

  const group = store.createGroup('operator', {
    name: 'Batch & Guardrail Group',
    policy: {
      dispatchMode: 'auto',
      reportMode: 'batch',
      maxConcurrentDispatches: 2,
      maxHops: 2,
      autoInjectRoleContext: false,
    },
    members: [
      { sessionId: moderatorSession, role: 'moderator', displayLabel: 'Mod' },
      { sessionId: workerOne, role: 'worker', displayLabel: 'W1' },
      { sessionId: workerTwo, role: 'worker', displayLabel: 'W2' },
    ],
  });
  await engine.transitionGroupState('operator', group.id, 'start');

  const batchDispatch = await engine.processAgentMessage(
    'operator',
    group.id,
    moderatorSession,
    [
      '```aod-dispatch',
      JSON.stringify({ to: 'W1', title: 'Task A', prompt: 'Run step A' }),
      '```',
      '```aod-dispatch',
      JSON.stringify({ to: 'W2', title: 'Task B', prompt: 'Run step B' }),
      '```',
      '```aod-dispatch',
      JSON.stringify({ to: 'W1', title: 'Task C', prompt: 'Should hit concurrency cap' }),
      '```',
    ].join('\n'),
  );

  assert.equal(batchDispatch.dispatchedTaskIds.length, 2);
  assert.equal(batchDispatch.skippedReasons.length, 1);
  assert.equal(calls.length, 2);

  const [taskAId, taskBId] = batchDispatch.dispatchedTaskIds;

  const firstBatchReport = await engine.processAgentMessage(
    'operator',
    group.id,
    workerOne,
    `\`\`\`aod-report\n${JSON.stringify({ taskId: taskAId, status: 'completed', summary: 'Step A done' })}\n\`\`\``,
  );
  assert.deepEqual(firstBatchReport.reportedTaskIds, []);
  assert.equal(calls.length, 2);

  const secondBatchReport = await engine.processAgentMessage(
    'operator',
    group.id,
    workerTwo,
    `\`\`\`aod-report\n${JSON.stringify({ taskId: taskBId, status: 'completed', summary: 'Step B done' })}\n\`\`\``,
  );
  assert.equal(secondBatchReport.reportedTaskIds.length, 2);
  assert.equal(calls.length, 3);
  assert.equal(calls[2]!.connectionId, 'conn-alpha');
  assert.match(String(calls[2]!.body.message), /Step A done/);
  assert.match(String(calls[2]!.body.message), /Step B done/);

  const nextTask = await engine.createAndMaybeDispatchTask('operator', group.id, {
    fromSessionId: moderatorSession,
    toSessionId: workerOne,
    title: 'Long running task',
    prompt: 'Execute long migration',
  });
  assert.equal(nextTask.delivered, true);

  const stopResult = await engine.transitionGroupState('operator', group.id, 'stop');
  assert.equal(stopResult.group.state, 'stopped');
  assert.ok(stopResult.interruptedSessionIds.includes(workerOne));

  const blockedAfterStop = await engine.processAgentMessage(
    'operator',
    group.id,
    moderatorSession,
    `\`\`\`aod-dispatch\n${JSON.stringify({ to: 'W2', title: 'Blocked task', prompt: 'Should not run' })}\n\`\`\``,
  );
  assert.equal(blockedAfterStop.dispatchedTaskIds.length, 0);
  assert.ok(blockedAfterStop.skippedReasons.includes('group_not_active'));

  db.close();
});
