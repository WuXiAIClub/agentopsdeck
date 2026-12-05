import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  AsyncWorkspaceOrchestrationStore,
  OrchestrationError,
  WorkspaceOrchestrationStore,
} from './workspace-orchestration.js';

function createStore() {
  const db = new DatabaseSync(':memory:');
  let clock = 1_700_000_000_000;
  const store = new WorkspaceOrchestrationStore(db, () => (clock += 10));
  return { db, store };
}

test('WorkspaceOrchestrationStore manages groups, members, isolation, and revision checks', () => {
  const { store } = createStore();
  const created = store.createGroup('user-a', {
    name: 'Multi-Repo Squad',
    layoutId: 'layout-1',
    members: [
      { sessionId: 'conn1:mod', role: 'moderator', displayLabel: 'Tech Lead' },
      { sessionId: 'conn2:worker-be', role: 'worker', specialty: 'backend', capabilities: ['api', 'db'] },
    ],
  });
  assert.equal(created.state, 'idle');
  assert.equal(created.policy.dispatchMode, 'auto');
  assert.equal(created.policy.reportMode, 'immediate');
  assert.equal(created.members.length, 2);
  assert.equal(created.revision, 1);

  assert.equal(store.listGroups('user-a').length, 1);
  assert.equal(store.listGroups('user-b').length, 0);
  assert.throws(() => store.getGroup('user-b', created.id), (err: unknown) => err instanceof OrchestrationError && err.status === 404);

  const updated = store.updateGroup('user-a', created.id, {
    name: 'Core Squad',
    policy: { maxHops: 6, reportMode: 'batch' },
    revision: 1,
  });
  assert.equal(updated.name, 'Core Squad');
  assert.equal(updated.policy.maxHops, 6);
  assert.equal(updated.policy.reportMode, 'batch');
  assert.equal(updated.revision, 2);

  assert.throws(
    () => store.updateGroup('user-a', created.id, { name: 'Stale', revision: 1 }),
    (err: unknown) => err instanceof OrchestrationError && err.status === 409,
  );

  const withReviewer = store.upsertMember('user-a', created.id, {
    sessionId: 'conn3:rev',
    role: 'reviewer',
    specialty: 'security',
  });
  assert.equal(withReviewer.members.length, 3);
  assert.equal(store.listGroupsForSession('user-a', 'conn3:rev').length, 1);

  const afterRemove = store.removeMember('user-a', created.id, 'conn3:rev');
  assert.equal(afterRemove.members.length, 2);
});

test('WorkspaceOrchestrationStore enforces hop limits, concurrency limits, observer guard, and stop cancellation', () => {
  const { store } = createStore();
  const group = store.createGroup('user-a', {
    name: 'Guarded Squad',
    policy: { maxHops: 2, maxConcurrentDispatches: 2 },
    members: [
      { sessionId: 's-mod', role: 'moderator' },
      { sessionId: 's-w1', role: 'worker' },
      { sessionId: 's-w2', role: 'worker' },
      { sessionId: 's-obs', role: 'observer' },
    ],
  });

  assert.throws(
    () => store.createTask('user-a', group.id, {
      fromSessionId: 's-mod',
      toSessionId: 's-obs',
      title: 'Observer task',
      prompt: 'Should be blocked',
    }),
    (err: unknown) => err instanceof OrchestrationError && err.code === 'orchestration_observer_readonly',
  );

  const t1 = store.createTask('user-a', group.id, {
    fromSessionId: 's-mod',
    toSessionId: 's-w1',
    title: 'Task 1',
    prompt: 'Build module A',
  });
  assert.equal(t1.hop, 1);

  const t2 = store.createTask('user-a', group.id, {
    fromSessionId: 's-w1',
    toSessionId: 's-w2',
    parentTaskId: t1.id,
    title: 'Task 2',
    prompt: 'Verify module A',
  });
  assert.equal(t2.hop, 2);

  assert.throws(
    () => store.createTask('user-a', group.id, {
      fromSessionId: 's-mod',
      toSessionId: 's-w2',
      title: 'Task 3 over concurrency',
      prompt: 'Too many concurrent tasks',
    }),
    (err: unknown) => err instanceof OrchestrationError && err.code === 'orchestration_concurrency_limit',
  );

  store.updateTask('user-a', group.id, t1.id, { status: 'completed', resultSummary: 'Module A ready' });
  const reported = store.markTaskReported('user-a', group.id, t1.id);
  assert.ok(reported.reportedAt);

  assert.throws(
    () => store.createTask('user-a', group.id, {
      fromSessionId: 's-w2',
      toSessionId: 's-w1',
      parentTaskId: t2.id,
      title: 'Hop 3 blocked',
      prompt: 'Exceeds maxHops=2',
    }),
    (err: unknown) => err instanceof OrchestrationError && err.code === 'orchestration_max_hops_exceeded',
  );

  const stopped = store.setGroupState('user-a', group.id, 'stop');
  assert.equal(stopped.group.state, 'stopped');
  assert.deepEqual(stopped.cancelledTaskIds, [t2.id]);
  assert.equal(store.getTask('user-a', group.id, t2.id).status, 'cancelled');

  assert.throws(
    () => store.createTask('user-a', group.id, {
      fromSessionId: 's-mod',
      toSessionId: 's-w1',
      title: 'Blocked while stopped',
      prompt: 'Should fail',
    }),
    (err: unknown) => err instanceof OrchestrationError && err.code === 'orchestration_stopped',
  );

  const events = store.listEvents('user-a', group.id, 50);
  assert.ok(events.some(event => event.kind === 'guard_blocked'));
  assert.ok(events.some(event => event.kind === 'report_delivered'));
  assert.ok(events.some(event => event.kind === 'state_changed'));
});

test('AsyncWorkspaceOrchestrationStore persists groups, tasks, and events atomically without SQLite', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'aod-orch-store-'));
  const snapshotFile = join(dir, 'hub-orchestration.json');
  let clock = 1_700_000_000_000;
  const storeA = new AsyncWorkspaceOrchestrationStore(snapshotFile, () => (clock += 10));
  const group = storeA.createGroup('user-a', {
    name: 'Async Squad',
    members: [
      { sessionId: 'c1:mod', role: 'moderator' },
      { sessionId: 'c2:w1', role: 'worker' },
    ],
  });
  const task = storeA.createTask('user-a', group.id, {
    fromSessionId: 'c1:mod',
    toSessionId: 'c2:w1',
    title: 'Cross-connector build',
    prompt: 'Run build and report',
  });
  storeA.updateTask('user-a', group.id, task.id, { status: 'completed', resultSummary: 'Build ok' });
  await storeA.flush();

  const storeB = new AsyncWorkspaceOrchestrationStore(snapshotFile, () => (clock += 10));
  const reloadedGroup = storeB.getGroup('user-a', group.id);
  assert.equal(reloadedGroup.name, 'Async Squad');
  assert.equal(reloadedGroup.members.length, 2);
  const reloadedTasks = storeB.listTasks('user-a', group.id);
  assert.equal(reloadedTasks.length, 1);
  assert.equal(reloadedTasks[0]?.status, 'completed');
  assert.equal(reloadedTasks[0]?.resultSummary, 'Build ok');
  assert.ok(storeB.listEvents('user-a', group.id).length >= 2);
  await storeB.flush();
});
