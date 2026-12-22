import assert from 'node:assert/strict';
import test from 'node:test';
import {
  clearCardVersionSnapshots,
  clearCardVersionSnapshotCache,
  computeCardVersionDiff,
  computeCardVersionDiffSummary,
  formatCardSnapshotPreview,
  listCardVersionSnapshots,
  MAX_CARD_VERSION_SNAPSHOTS,
  recordCardVersionSnapshot,
  type CardVersionSnapshot,
} from './card-version-history.js';
import { runCacheCleaners } from './cache-cleaners.js';

// Polyfill in-memory localStorage for Node test environment (also replaces Node 25+ WebStorage Proxy)
const memStore = new Map<string, string>();
let storageUnavailable = false;
const stubLocalStorage = {
  getItem: (k: string) => {
    if (storageUnavailable) throw new Error('storage unavailable');
    return memStore.get(k) ?? null;
  },
  setItem: (k: string, v: string) => {
    if (storageUnavailable) throw new Error('storage unavailable');
    memStore.set(k, v);
  },
  removeItem: (k: string) => {
    if (storageUnavailable) throw new Error('storage unavailable');
    memStore.delete(k);
  },
};
Object.defineProperty(globalThis, 'localStorage', {
  value: stubLocalStorage,
  configurable: true,
  writable: true,
});

test('recordCardVersionSnapshot deduplicates identical content and bounds history to MAX_CARD_VERSION_SNAPSHOTS', () => {
  clearCardVersionSnapshots('scope-a', 'notebook', 'nb-1');
  const first = recordCardVersionSnapshot({
    scope: 'scope-a',
    kind: 'notebook',
    resourceId: 'nb-1',
    payload: '# Sprint Notes\n- Item 1',
    summary: 'Sprint Notes',
    revision: 1,
    timestamp: 1000,
  });
  assert.equal(first.length, 1);

  const duplicate = recordCardVersionSnapshot({
    scope: 'scope-a',
    kind: 'notebook',
    resourceId: 'nb-1',
    payload: '# Sprint Notes\n- Item 1',
    summary: 'Sprint Notes',
    revision: 1,
    timestamp: 2000,
  });
  assert.equal(duplicate.length, 1);

  for (let i = 2; i <= 25; i++) {
    recordCardVersionSnapshot({
      scope: 'scope-a',
      kind: 'notebook',
      resourceId: 'nb-1',
      payload: `# Sprint Notes v${i}`,
      summary: `v${i}`,
      revision: i,
      timestamp: i * 1000,
    });
  }
  const all = listCardVersionSnapshots('scope-a', 'notebook', 'nb-1');
  assert.equal(all.length, MAX_CARD_VERSION_SNAPSHOTS);
  assert.equal(all[0]?.payload, '# Sprint Notes v25');
});

test('computeCardVersionDiff and formatCardSnapshotPreview produce human-readable diffs', () => {
  const oldPayload = JSON.stringify({
    title: 'Release',
    tasks: [{ status: 'todo', title: 'Write unit tests' }],
  });
  const newPayload = JSON.stringify({
    title: 'Release',
    tasks: [{ status: 'done', title: 'Write unit tests' }],
  });
  const oldPreview = formatCardSnapshotPreview(oldPayload, 'taskboard');
  const newPreview = formatCardSnapshotPreview(newPayload, 'taskboard');
  assert.ok(oldPreview.includes('[TODO]'));
  assert.ok(newPreview.includes('[DONE]'));

  const diff = computeCardVersionDiff(oldPayload, newPayload, 'taskboard');
  assert.ok(diff.some((line) => line.type === 'remove' && line.text.includes('[TODO]')));
  assert.ok(diff.some((line) => line.type === 'add' && line.text.includes('[DONE]')));
});

test('computeCardVersionDiffSummary and force manual snapshots track line counters and source tags', () => {
  clearCardVersionSnapshots('scope-b', 'notebook', 'nb-2');
  const first: CardVersionSnapshot[] = recordCardVersionSnapshot({
    scope: 'scope-b',
    kind: 'notebook',
    resourceId: 'nb-2',
    payload: 'Line 1\nLine 2',
    summary: 'Initial note',
    source: 'initial',
  });
  assert.equal(first[0]?.source, 'initial');

  const forcedManual = recordCardVersionSnapshot({
    scope: 'scope-b',
    kind: 'notebook',
    resourceId: 'nb-2',
    payload: 'Line 1\nLine 2',
    summary: 'Milestone save',
    label: 'Milestone v1',
    source: 'manual',
    force: true,
  });
  assert.equal(forcedManual.length, 2);
  assert.equal(forcedManual[0]?.source, 'manual');
  assert.equal(forcedManual[0]?.label, 'Milestone v1');

  const summary = computeCardVersionDiffSummary('Line 1\nLine 2', 'Line 1\nLine 3', 'notebook');
  assert.equal(summary.unchangedCount, 1);
  assert.equal(summary.addedCount, 1);
  assert.equal(summary.removedCount, 1);
});

test('card-version-history bounds memory cache with LRU eviction and clears on cache reset', () => {
  clearCardVersionSnapshotCache();
  for (let i = 0; i < 80; i++) {
    recordCardVersionSnapshot({
      scope: 'scope-lru',
      kind: 'notebook',
      resourceId: `nb-${i}`,
      payload: `content-${i}`,
      summary: `summary-${i}`,
      timestamp: 1000 + i,
    });
  }
  // Clear backing storage so reads reflect only the in-memory cache (LRU cap = 64).
  memStore.clear();
  storageUnavailable = true;
  try {
    assert.equal(listCardVersionSnapshots('scope-lru', 'notebook', 'nb-0').length, 0);
    assert.equal(listCardVersionSnapshots('scope-lru', 'notebook', 'nb-79').length, 1);

    runCacheCleaners();
    assert.equal(listCardVersionSnapshots('scope-lru', 'notebook', 'nb-79').length, 0);
  } finally {
    storageUnavailable = false;
  }
});
