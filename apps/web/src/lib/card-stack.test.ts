import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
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

  const wide = computeCardStackGrid({ width: 960, height: 720, itemCount: 4, viewMode: 'auto', density: 'comfortable' });
  assert.equal(wide.mode, 'wall');
  assert.equal(wide.cols, 2);
  assert.equal(wide.rows, 2);
  assert.equal(wide.capacity, 4);

  const compactWall = computeCardStackGrid({ width: 1080, height: 640, itemCount: 6, viewMode: 'auto', density: 'compact' });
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

function readWebComponentCss(fileName: string): string {
  const here = dirname(fileURLToPath(import.meta.url));
  const candidates = [
    resolve(here, "../components", fileName),
    resolve(process.cwd(), "src/components", fileName),
    resolve(process.cwd(), "apps/web/src/components", fileName),
  ];
  const target = candidates.find(candidate => existsSync(candidate));
  assert.ok(target, `CSS file not found: ${fileName}`);
  return readFileSync(target, "utf8");
}

test('file browser and card stack tiles declare container queries for compact photo-wall adaptation', () => {
  const filesCss = readWebComponentCss("workspace-files.css");
  const stackCss = readWebComponentCss("workspace-card-stack.css");

  assert.match(filesCss, /\.workspace-file-browser\s*\{[^}]*container-type\s*:\s*size[^}]*container-name\s*:\s*filebrowser/);

  // Ensure @container filebrowser overrides cascade AFTER base .workspace-files-drives-bar rules
  const drivesBaseIdx = filesCss.indexOf("/* Windows \"This PC\" Multi-Connector Disk Drives Bar */");
  const compact620Idx = filesCss.indexOf("@container filebrowser (max-width: 620px)");
  const compact460Idx = filesCss.indexOf("@container filebrowser ((max-width: 460px) or (max-height: 320px))");
  const compact380Idx = filesCss.indexOf("@container filebrowser ((max-width: 380px) or (max-height: 250px))");
  assert.ok(drivesBaseIdx > 0, "Drives bar base rules should exist");
  assert.ok(compact620Idx > drivesBaseIdx, "@container filebrowser (max-width: 620px) must cascade after base drives bar rules");
  assert.ok(compact460Idx > compact620Idx, "@container filebrowser (460px/320px) must cascade after 620px rules");
  assert.ok(compact380Idx > compact460Idx, "@container filebrowser (380px/250px) must cascade after 460px/320px rules");

  // Keep toolbar controls accessible (single-line scrollable) instead of display:none in compact mode
  const compact460Block = filesCss.slice(compact460Idx, compact380Idx);
  assert.match(compact460Block, /\.workspace-files-location\s*\{[^}]*flex-wrap\s*:\s*nowrap[^}]*overflow-x\s*:\s*auto/);
  assert.match(compact460Block, /\.workspace-files-win-tools\s*\{[^}]*flex-wrap\s*:\s*nowrap/);
  assert.doesNotMatch(compact460Block, /\.workspace-files-win-tools[^}]*display\s*:\s*none/);

  assert.match(filesCss, /\.card-stack-tile-body > \.workspace-file-browser \.workspace-files-split-body/);
  assert.match(stackCss, /\.card-stack-tile\s*\{[^}]*container-type\s*:\s*size[^}]*container-name\s*:\s*stacktile/);
  assert.match(stackCss, /@container stacktile \(max-width: 400px\)/);
});
