import type { SessionSummary, WorkspacePreferences } from '@agentopsdeck/shared';
import { hasQueueBlockingRun } from './live-session.js';

export type HubFilterTab = 'all' | 'running' | 'pinned';

export type HubFilterOptions = {
  includeHidden?: boolean | undefined;
  includeArchived?: boolean | undefined;
  includeEphemeralSubagents?: boolean | undefined;
  connectionId?: string | undefined;
  projectId?: string | undefined;
};

export type HubSessionGroupSection = {
  id: string;
  kind: 'pinned' | 'custom' | 'ungrouped';
  groupId?: string | undefined;
  name: string;
  collapsed: boolean;
  sessions: SessionSummary[];
};

export type HubContextTarget =
  | { kind: 'session'; sessionKey: string }
  | { kind: 'group'; groupId: string; groupKind: 'pinned' | 'custom' | 'ungrouped' }
  | { kind: 'blank' };

function isHubSessionRunning(session: SessionSummary): boolean {
  const phase = session.runtime?.phase;
  if (phase === 'starting' || phase === 'running' || phase === 'finalizing') return true;
  if (session.structuredStatus?.displayStatus === 'running') return true;
  if (session.status === 'running') return true;
  return hasQueueBlockingRun(session);
}

function matchesHubQuery(session: SessionSummary, rawQuery: string): boolean {
  const query = rawQuery.trim().toLowerCase();
  if (!query) return true;
  const address = session as SessionSummary & { envConnectionId?: string; envConnectionLabel?: string };
  const fields = [
    session.title,
    session.sessionKey,
    session.agentId,
    session.model,
    session.source,
    session.sessionRef?.runtimeId,
    address.envConnectionLabel,
    address.envConnectionId,
  ];
  return fields.some(field => typeof field === 'string' && field.toLowerCase().includes(query));
}

export function filterAndSortHubSessions(
  sessions: readonly SessionSummary[],
  query: string,
  filter: HubFilterTab,
  options: HubFilterOptions = {},
): SessionSummary[] {
  const includeHidden = options.includeHidden === true;
  const includeArchived = options.includeArchived === true;
  const includeEphemeralSubagents = options.includeEphemeralSubagents === true;
  const connectionId = options.connectionId?.trim() || '';
  const projectId = options.projectId?.trim() || '';
  const filtered = sessions.filter(session => {
    if (session.hidden && !includeHidden) return false;
    if (session.archived && !includeArchived) return false;
    if (session.sessionKind === 'ephemeral_subagent' && !includeEphemeralSubagents) return false;
    if (projectId && session.projectId !== projectId) return false;
    if (connectionId) {
      const sessionConnectionId = (session as SessionSummary & { envConnectionId?: string }).envConnectionId || 'local';
      if (sessionConnectionId !== connectionId) return false;
    }
    if (filter === 'pinned' && !session.pinned) return false;
    if (filter === 'running' && !isHubSessionRunning(session)) return false;
    return matchesHubQuery(session, query);
  });
  return filtered.sort((left, right) => {
    const pinDiff = Number(Boolean(right.pinned)) - Number(Boolean(left.pinned));
    if (pinDiff !== 0) return pinDiff;
    const leftRunning = isHubSessionRunning(left);
    const rightRunning = isHubSessionRunning(right);
    if (leftRunning !== rightRunning) return Number(rightRunning) - Number(leftRunning);
    return (right.lastActiveAt ?? 0) - (left.lastActiveAt ?? 0);
  });
}

function sortGroupSessions(
  rows: SessionSummary[],
  preferences: WorkspacePreferences,
): SessionSummary[] {
  return [...rows].sort((left, right) => {
    const leftOrder = preferences.sessions[left.sessionKey]?.order;
    const rightOrder = preferences.sessions[right.sessionKey]?.order;
    if (leftOrder !== undefined && rightOrder !== undefined && leftOrder !== rightOrder) {
      return leftOrder - rightOrder;
    }
    if (leftOrder !== undefined && rightOrder === undefined) return -1;
    if (leftOrder === undefined && rightOrder !== undefined) return 1;
    const leftRunning = isHubSessionRunning(left);
    const rightRunning = isHubSessionRunning(right);
    if (leftRunning !== rightRunning) return Number(rightRunning) - Number(leftRunning);
    return (right.lastActiveAt ?? 0) - (left.lastActiveAt ?? 0);
  });
}

export function hubGroupOverrideKey(groupKind: 'custom' | 'ungrouped', groupId?: string): string | undefined {
  if (groupKind === 'ungrouped') return '__ungrouped__';
  return groupId ? `group:${groupId}` : undefined;
}

export function buildHubSessionGroups(
  sessions: readonly SessionSummary[],
  preferences: WorkspacePreferences,
  options: {
    flat?: boolean | undefined;
    filter?: HubFilterTab | undefined;
    searching?: boolean | undefined;
    collapsedOverrides?: Readonly<Record<string, boolean>> | undefined;
    labels: { pinned: string; ungrouped: string };
  },
): HubSessionGroupSection[] {
  if (options.flat || preferences.groups.length === 0) {
    return [];
  }
  const sections: HubSessionGroupSection[] = [];
  const validGroupIds = new Set(preferences.groups.map(group => group.id));
  const pinnedRows = options.filter === 'pinned' ? [] : sessions.filter(session => Boolean(session.pinned));
  if (pinnedRows.length > 0) {
    sections.push({
      id: '__pinned__',
      kind: 'pinned',
      name: options.labels.pinned,
      collapsed: false,
      sessions: sortGroupSessions(pinnedRows, preferences),
    });
  }
  const nonPinned = options.filter === 'pinned' ? [...sessions] : sessions.filter(session => !session.pinned);
  for (const group of preferences.groups) {
    const groupRows = nonPinned.filter(session => preferences.sessions[session.sessionKey]?.groupId === group.id);
    if (groupRows.length === 0 && (options.searching || options.filter === 'running' || options.filter === 'pinned')) {
      continue;
    }
    const id = `group:${group.id}`;
    sections.push({
      id,
      kind: 'custom',
      groupId: group.id,
      name: group.name,
      collapsed: options.collapsedOverrides && id in options.collapsedOverrides
        ? Boolean(options.collapsedOverrides[id])
        : Boolean(group.collapsed),
      sessions: sortGroupSessions(groupRows, preferences),
    });
  }
  const ungroupedRows = nonPinned.filter(session => {
    const gid = preferences.sessions[session.sessionKey]?.groupId;
    return !gid || !validGroupIds.has(gid);
  });
  if (ungroupedRows.length > 0 || (!options.searching && options.filter !== 'running' && options.filter !== 'pinned')) {
    const id = '__ungrouped__';
    sections.push({
      id,
      kind: 'ungrouped',
      name: options.labels.ungrouped,
      collapsed: options.collapsedOverrides && id in options.collapsedOverrides
        ? Boolean(options.collapsedOverrides[id])
        : Boolean(preferences.ungroupedCollapsed),
      sessions: sortGroupSessions(ungroupedRows, preferences),
    });
  }
  return sections;
}

export function resolveHubContextTarget(element: {
  closest?: (selector: string) => { getAttribute(name: string): string | null } | null;
} | null | undefined): HubContextTarget {
  if (!element || typeof element.closest !== 'function') return { kind: 'blank' };
  const sessionEl = element.closest('[data-hub-session-key]');
  const sessionKey = sessionEl?.getAttribute('data-hub-session-key');
  if (sessionKey) return { kind: 'session', sessionKey };
  const groupEl = element.closest('[data-hub-group-id]');
  const groupId = groupEl?.getAttribute('data-hub-group-id');
  const groupKind = groupEl?.getAttribute('data-hub-group-kind');
  if (groupId && (groupKind === 'pinned' || groupKind === 'custom' || groupKind === 'ungrouped')) {
    return { kind: 'group', groupId, groupKind };
  }
  return { kind: 'blank' };
}
