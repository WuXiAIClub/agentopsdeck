import assert from 'node:assert/strict';
import test from 'node:test';
import type { SessionSummary, WorkspacePreferences } from '@agentopsdeck/shared';
import {
  buildHubSessionGroups,
  filterAndSortHubSessions,
  hubGroupOverrideKey,
  resolveHubContextTarget,
} from './session-hub-list.js';

function session(id: string, overrides: Partial<SessionSummary> = {}): SessionSummary {
  return {
    sessionKey: id,
    title: id,
    status: 'idle',
    lastActiveAt: 1000,
    ...overrides,
  };
}

test('filterAndSortHubSessions respects hidden/archived options, filters, and pin/running sort order', () => {
  const list = [
    session('idle-old', { lastActiveAt: 100 }),
    session('running-one', { status: 'running', lastActiveAt: 50 }),
    session('pinned-one', { pinned: true, lastActiveAt: 10 }),
    session('hidden-one', { hidden: true, lastActiveAt: 999 }),
    session('archived-one', { archived: true, lastActiveAt: 999 }),
  ];

  assert.deepEqual(
    filterAndSortHubSessions(list, '', 'all').map(s => s.sessionKey),
    ['pinned-one', 'running-one', 'idle-old'],
  );
  assert.deepEqual(
    filterAndSortHubSessions(list, '', 'all', { includeHidden: true }).map(s => s.sessionKey),
    ['pinned-one', 'running-one', 'hidden-one', 'idle-old'],
  );
  assert.deepEqual(
    filterAndSortHubSessions(list, '', 'all', { includeArchived: true }).map(s => s.sessionKey),
    ['pinned-one', 'running-one', 'archived-one', 'idle-old'],
  );
  assert.deepEqual(
    filterAndSortHubSessions(list, '', 'pinned').map(s => s.sessionKey),
    ['pinned-one'],
  );
});

test('filterAndSortHubSessions filters by connectionId and matches connector labels in search', () => {
  const list = [
    session('local-s', { lastActiveAt: 100 }),
    session('mac-s', { lastActiveAt: 200, envConnectionId: 'mac-codex-214', envConnectionLabel: 'Mac' } as Partial<SessionSummary>),
    session('lab-s', { lastActiveAt: 300, envConnectionId: 'lab-58', envConnectionLabel: 'Lab 58' } as Partial<SessionSummary>),
  ];

  assert.deepEqual(
    filterAndSortHubSessions(list, '', 'all', { connectionId: 'mac-codex-214' }).map(s => s.sessionKey),
    ['mac-s'],
  );
  assert.deepEqual(
    filterAndSortHubSessions(list, '', 'all', { connectionId: 'local' }).map(s => s.sessionKey),
    ['local-s'],
  );
  assert.deepEqual(
    filterAndSortHubSessions(list, 'lab-58', 'all').map(s => s.sessionKey),
    ['lab-s'],
  );
});

test('buildHubSessionGroups groups sessions into Pinned, custom groups, and Ungrouped while respecting flat mode', () => {
  const list = [
    session('s-pinned', { pinned: true, lastActiveAt: 100 }),
    session('s-work-b', { lastActiveAt: 200 }),
    session('s-work-a', { lastActiveAt: 300 }),
    session('s-free', { lastActiveAt: 400 }),
  ];
  const prefs: WorkspacePreferences = {
    revision: 1,
    groups: [
      { id: 'g-work', name: 'Work', collapsed: false },
      { id: 'g-empty', name: 'Empty', collapsed: true },
    ],
    sessions: {
      's-work-b': { groupId: 'g-work', order: 0 },
      's-work-a': { groupId: 'g-work', order: 1 },
    },
  };

  const grouped = buildHubSessionGroups(list, prefs, {
    flat: false,
    filter: 'all',
    searching: false,
    labels: { pinned: 'Pinned sessions', ungrouped: 'Ungrouped' },
  });
  assert.deepEqual(
    grouped.map(g => ({ id: g.id, kind: g.kind, collapsed: g.collapsed, keys: g.sessions.map(s => s.sessionKey) })),
    [
      { id: '__pinned__', kind: 'pinned', collapsed: false, keys: ['s-pinned'] },
      { id: 'group:g-work', kind: 'custom', collapsed: false, keys: ['s-work-b', 's-work-a'] },
      { id: 'group:g-empty', kind: 'custom', collapsed: true, keys: [] },
      { id: '__ungrouped__', kind: 'ungrouped', collapsed: false, keys: ['s-free'] },
    ],
  );

  // Empty custom groups hide while searching
  const searchingGroups = buildHubSessionGroups(list, prefs, {
    flat: false,
    filter: 'all',
    searching: true,
    labels: { pinned: 'Pinned sessions', ungrouped: 'Ungrouped' },
  });
  assert.equal(searchingGroups.some(g => g.groupId === 'g-empty'), false);

  // Flat view disables grouping
  assert.deepEqual(
    buildHubSessionGroups(list, prefs, {
      flat: true,
      labels: { pinned: 'Pinned sessions', ungrouped: 'Ungrouped' },
    }),
    [],
  );

  // Local collapse overrides immediately expand/collapse both custom and ungrouped groups
  assert.equal(hubGroupOverrideKey('custom', 'g-empty'), 'group:g-empty');
  assert.equal(hubGroupOverrideKey('custom'), undefined);
  assert.equal(hubGroupOverrideKey('ungrouped'), '__ungrouped__');
  const overridden = buildHubSessionGroups(list, prefs, {
    flat: false,
    filter: 'all',
    searching: false,
    collapsedOverrides: { 'group:g-empty': false, 'group:g-work': true, __ungrouped__: true },
    labels: { pinned: 'Pinned sessions', ungrouped: 'Ungrouped' },
  });
  assert.deepEqual(
    overridden.map(g => ({ id: g.id, collapsed: g.collapsed })),
    [
      { id: '__pinned__', collapsed: false },
      { id: 'group:g-work', collapsed: true },
      { id: 'group:g-empty', collapsed: false },
      { id: '__ungrouped__', collapsed: true },
    ],
  );
});

test('resolveHubContextTarget distinguishes session items, group headers, and blank sidebar space', () => {
  const mockEl = (map: Record<string, Record<string, string>>) => ({
    closest(selector: string) {
      const attrs = map[selector];
      if (!attrs) return null;
      return { getAttribute: (name: string) => attrs[name] ?? null };
    },
  });

  assert.deepEqual(
    resolveHubContextTarget(mockEl({ '[data-hub-session-key]': { 'data-hub-session-key': 'local:abc' } })),
    { kind: 'session', sessionKey: 'local:abc' },
  );
  assert.deepEqual(
    resolveHubContextTarget(mockEl({
      '[data-hub-group-id]': { 'data-hub-group-id': 'g-1', 'data-hub-group-kind': 'custom' },
    })),
    { kind: 'group', groupId: 'g-1', groupKind: 'custom' },
  );
  assert.deepEqual(
    resolveHubContextTarget(mockEl({})),
    { kind: 'blank' },
  );
  assert.deepEqual(resolveHubContextTarget(null), { kind: 'blank' });
});

test('filterAndSortHubSessions hides ephemeral subagents by default and supports projectId filtering', () => {
  const list = [
    session('std-a', { sessionKind: 'standard', projectId: 'proj-1', lastActiveAt: 100 }),
    session('eph-a', { sessionKind: 'ephemeral_subagent', projectId: 'proj-1', lastActiveAt: 200 }),
    session('pro-a', { sessionKind: 'promoted_subagent', projectId: 'proj-1', lastActiveAt: 300 }),
    session('std-b', { sessionKind: 'standard', projectId: 'proj-2', lastActiveAt: 400 }),
  ];

  assert.deepEqual(
    filterAndSortHubSessions(list, '', 'all').map(s => s.sessionKey),
    ['std-b', 'pro-a', 'std-a'],
  );
  assert.deepEqual(
    filterAndSortHubSessions(list, '', 'all', { includeEphemeralSubagents: true }).map(s => s.sessionKey),
    ['std-b', 'pro-a', 'eph-a', 'std-a'],
  );
  assert.deepEqual(
    filterAndSortHubSessions(list, '', 'all', { projectId: 'proj-1' }).map(s => s.sessionKey),
    ['pro-a', 'std-a'],
  );
  assert.deepEqual(
    filterAndSortHubSessions(list, '', 'all', { projectId: 'proj-1', includeEphemeralSubagents: true }).map(s => s.sessionKey),
    ['pro-a', 'eph-a', 'std-a'],
  );
});
