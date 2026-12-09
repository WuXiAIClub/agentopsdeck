import test from 'node:test';
import assert from 'node:assert/strict';
import type {
  OrchestrationGroup,
  OrchestrationGroupSummary,
  OrchestrationTask,
  SessionSummary,
} from '@agentopsdeck/shared';
import {
  computeOrchestrationDashboardMetrics,
  computeOrchestrationStageBudget,
  resolveBoundOrchestrationGroupId,
  selectOrchestrationStageWorkers,
} from './orchestration-stage.js';

function makeSession(
  sessionKey: string,
  overrides: Partial<SessionSummary> = {},
): SessionSummary {
  return {
    sessionKey,
    title: sessionKey,
    status: 'idle',
    source: 'local-codex',
    lastActiveAt: 1000,
    ...overrides,
  } as SessionSummary;
}

function makeGroup(memberSpecs: Array<{ id: string; role: 'moderator' | 'worker' | 'reviewer' | 'observer'; enabled?: boolean }>): OrchestrationGroup {
  return {
    id: 'grp-1',
    name: 'Project Alpha',
    state: 'running',
    policy: {
      dispatchMode: 'auto',
      reportMode: 'immediate',
      maxHops: 4,
      maxConcurrentDispatches: 4,
      autoInjectRoleContext: true,
    },
    members: memberSpecs.map((spec, idx) => ({
      sessionId: spec.id,
      role: spec.role,
      enabled: spec.enabled ?? true,
      joinedAt: 100 + idx,
      updatedAt: 100 + idx,
    })),
    revision: 1,
    createdAt: 100,
    updatedAt: 200,
  };
}

function makeTask(id: string, toSessionId: string, status: OrchestrationTask['status'], updatedAt: number, hop = 1): OrchestrationTask {
  return {
    id,
    groupId: 'grp-1',
    fromSessionId: 'mod-1',
    toSessionId,
    title: `Task ${id}`,
    prompt: 'Do work',
    status,
    hop,
    priority: 'normal',
    createdAt: updatedAt - 10,
    updatedAt,
  };
}

test('computeOrchestrationStageBudget scales active and recent-inactive slots by card width', () => {
  assert.deepEqual(computeOrchestrationStageBudget(520), {
    maxActive: 1,
    maxRecentInactive: 1,
    maxTotal: 2,
    columns: 1,
    layoutMode: 'compact',
  });
  assert.deepEqual(computeOrchestrationStageBudget(820), {
    maxActive: 1,
    maxRecentInactive: 1,
    maxTotal: 2,
    columns: 2,
    layoutMode: 'split',
  });
  assert.deepEqual(computeOrchestrationStageBudget(1200), {
    maxActive: 2,
    maxRecentInactive: 1,
    maxTotal: 3,
    columns: 3,
    layoutMode: 'wide',
  });
  assert.deepEqual(computeOrchestrationStageBudget(1680), {
    maxActive: 2,
    maxRecentInactive: 2,
    maxTotal: 4,
    columns: 4,
    layoutMode: 'ultrawide',
  });
});

test('selectOrchestrationStageWorkers selects 1-2 active and 1-2 recent inactive workers based on width', () => {
  const group = makeGroup([
    { id: 'mod-1', role: 'moderator' },
    { id: 'w-active-1', role: 'worker' },
    { id: 'w-active-2', role: 'worker' },
    { id: 'w-active-3', role: 'reviewer' },
    { id: 'w-idle-old', role: 'worker' },
    { id: 'w-idle-recent-1', role: 'worker' },
    { id: 'w-idle-recent-2', role: 'worker' },
  ]);

  const sessions = [
    makeSession('mod-1', { source: 'local-codex', status: 'idle', lastActiveAt: 9000 }),
    makeSession('w-active-1', { source: 'local-codex', status: 'running', lastActiveAt: 5000 }),
    makeSession('w-active-2', { source: 'mac-codex-214', status: 'idle', lastActiveAt: 4000 }),
    makeSession('w-active-3', { source: 'remote-58', status: 'running', lastActiveAt: 3000 }),
    makeSession('w-idle-old', { source: 'local-codex', status: 'idle', lastActiveAt: 1000 }),
    makeSession('w-idle-recent-1', { source: 'mac-codex-214', status: 'idle', lastActiveAt: 8500 }),
    makeSession('w-idle-recent-2', { source: 'remote-58', status: 'idle', lastActiveAt: 7200 }),
  ];

  // w-active-2 is marked active via a running orchestration task even though session status is idle.
  const tasks = [
    makeTask('t1', 'w-active-2', 'running', 6000, 1),
    makeTask('t2', 'w-idle-recent-1', 'completed', 8600, 2),
    makeTask('t3', 'w-idle-recent-2', 'completed', 7500, 1),
  ];

  // Medium width (820px): 1 active + 1 recent inactive
  const split = selectOrchestrationStageWorkers({ group, sessions, tasks, width: 820 });
  assert.equal(split.moderatorSession?.sessionKey, 'mod-1');
  assert.deepEqual(
    split.selectedSlots.map(s => s.session.sessionKey),
    ['w-active-2', 'w-idle-recent-1'],
  );
  assert.equal(split.hiddenActiveCount, 2);
  assert.equal(split.hiddenInactiveCount, 2);

  // Wide width (1200px): 2 active + 1 recent inactive
  const wide = selectOrchestrationStageWorkers({ group, sessions, tasks, width: 1200 });
  assert.deepEqual(
    wide.selectedSlots.map(s => s.session.sessionKey),
    ['w-active-2', 'w-active-1', 'w-idle-recent-1'],
  );

  // Ultrawide (1680px): 2 active + 2 recent inactive
  const ultrawide = selectOrchestrationStageWorkers({ group, sessions, tasks, width: 1680 });
  assert.deepEqual(
    ultrawide.selectedSlots.map(s => s.session.sessionKey),
    ['w-active-2', 'w-active-1', 'w-idle-recent-1', 'w-idle-recent-2'],
  );
  assert.equal(ultrawide.hiddenActiveCount, 1);
  assert.equal(ultrawide.hiddenInactiveCount, 1);

  const metrics = computeOrchestrationDashboardMetrics(ultrawide, tasks);
  assert.equal(metrics.totalWorkers, 6);
  assert.equal(metrics.activeWorkers, 3);
  assert.equal(metrics.inactiveWorkers, 3);
  assert.equal(metrics.runningTasks, 1);
  assert.equal(metrics.completedTasks, 2);
  assert.equal(metrics.maxObservedHop, 2);
  assert.equal(metrics.connectorCount, 3);
});

test('selectOrchestrationStageWorkers backfills unused active slots with recent inactive workers and respects pins', () => {
  const group = makeGroup([
    { id: 'mod-1', role: 'moderator' },
    { id: 'w-1', role: 'worker' },
    { id: 'w-2', role: 'worker' },
    { id: 'w-3', role: 'worker' },
  ]);
  const sessions = [
    makeSession('mod-1'),
    makeSession('w-1', { lastActiveAt: 1000 }),
    makeSession('w-2', { lastActiveAt: 5000 }),
    makeSession('w-3', { lastActiveAt: 3000 }),
  ];

  // No active workers at 1200px (budget 3): fills with top 3 most recently active inactive workers.
  const backfill = selectOrchestrationStageWorkers({ group, sessions, tasks: [], width: 1200 });
  assert.deepEqual(
    backfill.selectedSlots.map(s => s.session.sessionKey),
    ['w-2', 'w-3', 'w-1'],
  );

  // Pinning w-1 at 820px (budget 2) keeps w-1 first and fills second slot with most recent w-2.
  const pinned = selectOrchestrationStageWorkers({
    group,
    sessions,
    tasks: [],
    width: 820,
    pinnedSessionKeys: ['w-1'],
  });
  assert.deepEqual(
    pinned.selectedSlots.map(s => s.session.sessionKey),
    ['w-1', 'w-2'],
  );
  assert.equal(pinned.selectedSlots[0]?.slotBucket, 'pinned');
});

test('resolveBoundOrchestrationGroupId prefers explicit binding, then moderator session, then running group', () => {
  const groups: OrchestrationGroupSummary[] = [
    {
      id: 'g-idle',
      name: 'Idle Group',
      state: 'idle',
      policy: makeGroup([]).policy,
      revision: 1,
      createdAt: 1,
      updatedAt: 2,
      memberCount: 2,
      moderatorSessionIds: ['mod-a'],
      activeTaskCount: 0,
    },
    {
      id: 'g-run',
      name: 'Running Group',
      state: 'running',
      policy: makeGroup([]).policy,
      revision: 1,
      createdAt: 1,
      updatedAt: 2,
      memberCount: 3,
      moderatorSessionIds: ['mod-b'],
      activeTaskCount: 2,
    },
  ];

  assert.equal(resolveBoundOrchestrationGroupId({ boundGroupId: 'g-idle', groups }), 'g-idle');
  assert.equal(resolveBoundOrchestrationGroupId({ boundModeratorSessionId: 'mod-a', groups }), 'g-idle');
  assert.equal(resolveBoundOrchestrationGroupId({ focusedSessionKey: 'mod-a', groups }), 'g-idle');
  assert.equal(resolveBoundOrchestrationGroupId({ groups }), 'g-run');
});
