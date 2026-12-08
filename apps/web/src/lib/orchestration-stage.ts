import type {
  OrchestrationGroup,
  OrchestrationGroupSummary,
  OrchestrationMember,
  OrchestrationTask,
  SessionSummary,
} from '@agentopsdeck/shared';
import { hasQueueBlockingRun } from './live-session.js';

export type OrchestrationStageSlotBudget = {
  maxActive: number;
  maxRecentInactive: number;
  maxTotal: number;
  columns: number;
  layoutMode: 'compact' | 'split' | 'wide' | 'ultrawide';
};

export type OrchestrationStageWorkerEntry = {
  member: OrchestrationMember;
  session: SessionSummary;
  isActive: boolean;
  isPinned: boolean;
  slotBucket: 'pinned' | 'active' | 'recent-inactive';
  latestTask?: OrchestrationTask | undefined;
  activeTaskCount: number;
  lastActivityAt: number;
};

export type OrchestrationStageSelection = {
  budget: OrchestrationStageSlotBudget;
  moderatorSession?: SessionSummary | undefined;
  moderatorMembers: OrchestrationMember[];
  allWorkers: OrchestrationStageWorkerEntry[];
  activeWorkers: OrchestrationStageWorkerEntry[];
  inactiveWorkers: OrchestrationStageWorkerEntry[];
  selectedSlots: OrchestrationStageWorkerEntry[];
  hiddenActiveCount: number;
  hiddenInactiveCount: number;
};

export type OrchestrationDashboardMetrics = {
  totalWorkers: number;
  activeWorkers: number;
  inactiveWorkers: number;
  runningTasks: number;
  pendingTasks: number;
  completedTasks: number;
  failedTasks: number;
  maxObservedHop: number;
  connectorCount: number;
};

const ACTIVE_TASK_STATUSES = new Set<OrchestrationTask['status']>(['dispatched', 'running']);

export function computeOrchestrationStageBudget(width: number): OrchestrationStageSlotBudget {
  const safeWidth = Number.isFinite(width) && width > 0 ? width : 0;
  if (safeWidth >= 1440) {
    return { maxActive: 2, maxRecentInactive: 2, maxTotal: 4, columns: 4, layoutMode: 'ultrawide' };
  }
  if (safeWidth >= 1040) {
    return { maxActive: 2, maxRecentInactive: 1, maxTotal: 3, columns: 3, layoutMode: 'wide' };
  }
  if (safeWidth >= 680) {
    return { maxActive: 1, maxRecentInactive: 1, maxTotal: 2, columns: 2, layoutMode: 'split' };
  }
  return { maxActive: 1, maxRecentInactive: 1, maxTotal: 2, columns: 1, layoutMode: 'compact' };
}

export function resolveBoundOrchestrationGroupId({
  boundGroupId,
  boundModeratorSessionId,
  groups,
  focusedSessionKey,
  activeGroupId,
}: {
  boundGroupId?: string | undefined;
  boundModeratorSessionId?: string | undefined;
  groups: readonly OrchestrationGroupSummary[];
  focusedSessionKey?: string | undefined;
  activeGroupId?: string | null | undefined;
}): string | undefined {
  if (boundGroupId && groups.some(group => group.id === boundGroupId)) {
    return boundGroupId;
  }
  if (boundModeratorSessionId) {
    const byMod = groups.find(group => group.moderatorSessionIds.includes(boundModeratorSessionId));
    if (byMod) return byMod.id;
  }
  if (focusedSessionKey) {
    const byFocusedMod = groups.find(group => group.moderatorSessionIds.includes(focusedSessionKey));
    if (byFocusedMod) return byFocusedMod.id;
  }
  if (activeGroupId && groups.some(group => group.id === activeGroupId)) {
    return activeGroupId;
  }
  return groups.find(group => group.state === 'running')?.id ?? groups[0]?.id;
}

function sessionActivityTimestamp(session: SessionSummary): number {
  const raw = session.lastActiveAt;
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
  if (typeof raw === 'string') {
    const parsed = Date.parse(raw);
    if (Number.isFinite(parsed)) return parsed;
  }
  return 0;
}

function isWorkerSessionActive(session: SessionSummary, activeTaskCount: number): boolean {
  if (activeTaskCount > 0) return true;
  if (hasQueueBlockingRun(session)) return true;
  const phase = session.runtime?.phase;
  if (phase === 'starting' || phase === 'running' || phase === 'finalizing') return true;
  const structured = session.structuredStatus?.displayStatus;
  if (structured === 'running' || structured === 'waiting') return true;
  return session.status === 'running' || session.status === 'waiting';
}

export function selectOrchestrationStageWorkers({
  group,
  sessions,
  tasks,
  width,
  pinnedSessionKeys = [],
}: {
  group: OrchestrationGroup | null;
  sessions: readonly SessionSummary[];
  tasks: readonly OrchestrationTask[];
  width: number;
  pinnedSessionKeys?: readonly string[];
}): OrchestrationStageSelection {
  const budget = computeOrchestrationStageBudget(width);
  if (!group) {
    return {
      budget,
      moderatorMembers: [],
      allWorkers: [],
      activeWorkers: [],
      inactiveWorkers: [],
      selectedSlots: [],
      hiddenActiveCount: 0,
      hiddenInactiveCount: 0,
    };
  }

  const sessionMap = new Map<string, SessionSummary>();
  for (const session of sessions) {
    sessionMap.set(session.sessionKey, session);
  }

  const enabledMembers = group.members.filter(member => member.enabled);
  const moderatorMembers = enabledMembers.filter(member => member.role === 'moderator');
  const moderatorSession = moderatorMembers
    .map(member => sessionMap.get(member.sessionId))
    .find((item): item is SessionSummary => Boolean(item));

  const latestTaskBySession = new Map<string, OrchestrationTask>();
  const activeTaskCountBySession = new Map<string, number>();

  for (const task of tasks) {
    const existing = latestTaskBySession.get(task.toSessionId);
    if (!existing || task.updatedAt > existing.updatedAt) {
      latestTaskBySession.set(task.toSessionId, task);
    }
    if (ACTIVE_TASK_STATUSES.has(task.status)) {
      activeTaskCountBySession.set(task.toSessionId, (activeTaskCountBySession.get(task.toSessionId) ?? 0) + 1);
    }
  }

  const pinnedSet = new Set(pinnedSessionKeys);
  const allWorkers: OrchestrationStageWorkerEntry[] = [];

  for (const member of enabledMembers) {
    if (member.role === 'moderator') continue;
    const session = sessionMap.get(member.sessionId);
    if (!session) continue;
    const latestTask = latestTaskBySession.get(member.sessionId);
    const activeTaskCount = activeTaskCountBySession.get(member.sessionId) ?? 0;
    const isActive = isWorkerSessionActive(session, activeTaskCount);
    const lastActivityAt = Math.max(
      latestTask?.updatedAt ?? 0,
      latestTask?.completedAt ?? 0,
      sessionActivityTimestamp(session),
      member.updatedAt ?? 0,
    );
    allWorkers.push({
      member,
      session,
      isActive,
      isPinned: pinnedSet.has(session.sessionKey),
      slotBucket: pinnedSet.has(session.sessionKey) ? 'pinned' : isActive ? 'active' : 'recent-inactive',
      latestTask,
      activeTaskCount,
      lastActivityAt,
    });
  }

  const sortByRecent = (left: OrchestrationStageWorkerEntry, right: OrchestrationStageWorkerEntry) => {
    if (right.activeTaskCount !== left.activeTaskCount) return right.activeTaskCount - left.activeTaskCount;
    if (right.lastActivityAt !== left.lastActivityAt) return right.lastActivityAt - left.lastActivityAt;
    return left.session.sessionKey.localeCompare(right.session.sessionKey);
  };

  const activeWorkers = allWorkers.filter(entry => entry.isActive).sort(sortByRecent);
  const inactiveWorkers = allWorkers.filter(entry => !entry.isActive).sort(sortByRecent);

  const selected: OrchestrationStageWorkerEntry[] = [];
  const selectedKeys = new Set<string>();
  const pushEntry = (entry: OrchestrationStageWorkerEntry) => {
    if (selected.length >= budget.maxTotal) return false;
    if (selectedKeys.has(entry.session.sessionKey)) return false;
    selectedKeys.add(entry.session.sessionKey);
    selected.push(entry);
    return true;
  };

  // 1. User-pinned workers take priority (preserving pinned order).
  for (const pinnedKey of pinnedSessionKeys) {
    const match = allWorkers.find(entry => entry.session.sessionKey === pinnedKey);
    if (match) pushEntry(match);
  }

  // 2. Fill active worker quota (1-2 active workers depending on width).
  let activePicked = selected.filter(entry => entry.isActive).length;
  for (const entry of activeWorkers) {
    if (activePicked >= budget.maxActive) break;
    if (pushEntry(entry)) activePicked += 1;
  }

  // 3. Fill recent inactive worker quota (1-2 recently active inactive workers depending on width).
  let inactivePicked = selected.filter(entry => !entry.isActive).length;
  for (const entry of inactiveWorkers) {
    if (inactivePicked >= budget.maxRecentInactive) break;
    if (pushEntry(entry)) inactivePicked += 1;
  }

  // 4. Backfill any remaining width capacity: prefer extra active workers first, then more recent inactive.
  if (selected.length < budget.maxTotal) {
    for (const entry of activeWorkers) {
      if (selected.length >= budget.maxTotal) break;
      pushEntry(entry);
    }
  }
  if (selected.length < budget.maxTotal) {
    for (const entry of inactiveWorkers) {
      if (selected.length >= budget.maxTotal) break;
      pushEntry(entry);
    }
  }

  const hiddenActiveCount = activeWorkers.filter(entry => !selectedKeys.has(entry.session.sessionKey)).length;
  const hiddenInactiveCount = inactiveWorkers.filter(entry => !selectedKeys.has(entry.session.sessionKey)).length;

  return {
    budget,
    moderatorSession,
    moderatorMembers,
    allWorkers,
    activeWorkers,
    inactiveWorkers,
    selectedSlots: selected,
    hiddenActiveCount,
    hiddenInactiveCount,
  };
}

export function computeOrchestrationDashboardMetrics(
  selection: OrchestrationStageSelection,
  tasks: readonly OrchestrationTask[],
): OrchestrationDashboardMetrics {
  let runningTasks = 0;
  let pendingTasks = 0;
  let completedTasks = 0;
  let failedTasks = 0;
  let maxObservedHop = 0;

  for (const task of tasks) {
    if (task.hop > maxObservedHop) maxObservedHop = task.hop;
    if (task.status === 'running' || task.status === 'dispatched') runningTasks += 1;
    else if (task.status === 'pending') pendingTasks += 1;
    else if (task.status === 'completed') completedTasks += 1;
    else if (task.status === 'failed') failedTasks += 1;
  }

  const connectors = new Set<string>();
  if (selection.moderatorSession?.source) connectors.add(selection.moderatorSession.source);
  for (const worker of selection.allWorkers) {
    if (worker.session.source) connectors.add(worker.session.source);
  }

  return {
    totalWorkers: selection.allWorkers.length,
    activeWorkers: selection.activeWorkers.length,
    inactiveWorkers: selection.inactiveWorkers.length,
    runningTasks,
    pendingTasks,
    completedTasks,
    failedTasks,
    maxObservedHop,
    connectorCount: connectors.size,
  };
}
