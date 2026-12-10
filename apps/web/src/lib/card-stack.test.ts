import assert from 'node:assert/strict';
import test from 'node:test';
import type { SessionSummary } from '@agentopsdeck/shared';
import {
  computeCardStackGrid,
  normalizeCardStackConfig,
  rankCardStackItems,
  selectVisibleCardStackItems,
  type CardStackItem,
} from './card-stack.js';

function mockSession(key: string, opts: { active?: boolean; updatedAt?: number } = {}): SessionSummary {
  return {
    sessionKey: key,
    agentId: 'codex',
    title: key,
    lastActiveAt: opts.updatedAt ?? 1000,
    hasActiveRun: Boolean(opts.active),
    runtime: opts.active ? { phase: 'running', lastEventAt: opts.updatedAt ?? 1000 } : undefined,
  } as SessionSummary;
}

test('computeCardStackGrid switches from single stack to dynamic photo wall when space allows', () => {
  const small = computeCardStackGrid({ width: 320, height: 260, itemCount: 4, viewMode: 'auto', density: 'comfortable' });
  assert.equal(small.mode, 'stack');
  assert.equal(small.capacity, 1);

  const wide = computeCardStackGrid({ width: 900, height: 640, itemCount: 4, viewMode: 'auto', density: 'comfortable' });
  assert.equal(wide.mode, 'wall');
  assert.equal(wide.cols, 2);
  assert.equal(wide.rows, 2);
  assert.equal(wide.capacity, 4);

  const compactWall = computeCardStackGrid({ width: 960, height: 700, itemCount: 6, viewMode: 'auto', density: 'compact' });
  assert.equal(compactWall.mode, 'wall');
  assert.equal(compactWall.cols, 3);
  assert.equal(compactWall.rows, 2);
  assert.equal(compactWall.capacity, 6);

  const forcedStack = computeCardStackGrid({ width: 1200, height: 800, itemCount: 5, viewMode: 'stack', density: 'compact' });
  assert.equal(forcedStack.mode, 'stack');
  assert.equal(forcedStack.capacity, 1);
});

test('rankCardStackItems prioritizes pinned, then active, then most recently updated', () => {
  const items: CardStackItem[] = [
    { id: 'a', kind: 'session', sessionKey: 's1', addedAt: 100 },
    { id: 'b', kind: 'session', sessionKey: 's2', addedAt: 100 },
    { id: 'c', kind: 'session', sessionKey: 's3', addedAt: 100, pinned: true },
    { id: 'd', kind: 'docker', addedAt: 500 },
  ];
  const map = new Map<string, SessionSummary>([
    ['s1', mockSession('s1', { updatedAt: 2000 })],
    ['s2', mockSession('s2', { active: true, updatedAt: 1500 })],
    ['s3', mockSession('s3', { updatedAt: 500 })],
  ]);
  const ranked = rankCardStackItems(items, map);
  assert.deepEqual(ranked.map(r => r.item.id), ['c', 'b', 'a', 'd']);
});

test('selectVisibleCardStackItems keeps pinned cards and rotates remaining slots by pageOffset', () => {
  const items: CardStackItem[] = [
    { id: 'p1', kind: 'session', sessionKey: 's1', addedAt: 10, pinned: true },
    { id: 'u1', kind: 'session', sessionKey: 's2', addedAt: 10 },
    { id: 'u2', kind: 'session', sessionKey: 's3', addedAt: 10 },
    { id: 'u3', kind: 'session', sessionKey: 's4', addedAt: 10 },
  ];
  const map = new Map<string, SessionSummary>([
    ['s1', mockSession('s1', { updatedAt: 100 })],
    ['s2', mockSession('s2', { updatedAt: 400 })],
    ['s3', mockSession('s3', { updatedAt: 300 })],
    ['s4', mockSession('s4', { updatedAt: 200 })],
  ]);
  const ranked = rankCardStackItems(items, map);

  const page0 = selectVisibleCardStackItems({ ranked, capacity: 2, pageOffset: 0 });
  assert.deepEqual(page0.map(r => r.item.id), ['p1', 'u1']);

  const page1 = selectVisibleCardStackItems({ ranked, capacity: 2, pageOffset: 1 });
  assert.deepEqual(page1.map(r => r.item.id), ['p1', 'u2']);

  const page2 = selectVisibleCardStackItems({ ranked, capacity: 2, pageOffset: 2 });
  assert.deepEqual(page2.map(r => r.item.id), ['p1', 'u3']);
});

test('normalizeCardStackConfig deduplicates sessions and clamps interval', () => {
  const cfg = normalizeCardStackConfig({
    autoRotate: false,
    intervalSec: 1,
    viewMode: 'wall',
    density: 'compact',
    items: [
      { id: '1', kind: 'session', sessionKey: 'k1', addedAt: 100 },
      { id: '2', kind: 'session', sessionKey: 'k1', addedAt: 200 },
      { id: '3', kind: 'docker', addedAt: 300 },
    ],
  });
  assert.equal(cfg.autoRotate, false);
  assert.equal(cfg.intervalSec, 10);
  assert.equal(cfg.viewMode, 'wall');
  assert.equal(cfg.density, 'compact');
  assert.deepEqual(cfg.items.map(i => i.id), ['1', '3']);
});
