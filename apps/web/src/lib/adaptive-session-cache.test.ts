import test from 'node:test';
import assert from 'node:assert/strict';
import {
  classifyScreenCapacityTier,
  clearProtectedOpenSessionKeys,
  computeAdaptiveSessionCacheProfile,
  getProtectedOpenSessionKeys,
  setProtectedOpenSessionKeys,
} from './adaptive-session-cache.js';
import { createRequestGovernor } from './request-governor.js';
import { enforceCacheStorageBudget } from './cache-storage-budget.js';
import { createNavigationHistory } from './navigation-history.js';

function makeHealthyGovernor(boosted = false) {
  let now = 10_000;
  const gov = createRequestGovernor({
    now: () => now,
    initialPolicy: 'auto',
    deviceProfile: () => ({ cores: 8, memoryGb: 16, saveData: false, effectiveType: '4g', capable: true, constrained: false }),
  });
  if (boosted) {
    gov.record({ status: 200, elapsedMs: 90, serverTiming: 'app;dur=35, connectorWait;dur=40' });
    gov.record({ status: 200, elapsedMs: 110, serverTiming: 'app;dur=45, connectorWait;dur=50' });
  }
  return gov;
}

test('adaptive profile scales cache, preload, and read concurrency up on large and ultrawide screens when Hub is healthy', () => {
  const standardGov = makeHealthyGovernor(false);
  const boostedGov = makeHealthyGovernor(true);

  const standard = computeAdaptiveSessionCacheProfile({
    screen: { viewportWidth: 1366, viewportHeight: 768, screenWidth: 1440, screenHeight: 900, devicePixelRatio: 1 },
    governor: standardGov.snapshot(),
    openPaneCount: 2,
  });
  assert.equal(standard.tier, 'standard');
  assert.equal(standard.hubHealthy, true);
  assert.equal(standard.maxCachedSessions, 40);
  assert.equal(standard.maxHotPreload, 2);
  assert.equal(standard.historyReadConcurrency, 2);

  const large = computeAdaptiveSessionCacheProfile({
    screen: { viewportWidth: 1920, viewportHeight: 1080, screenWidth: 2560, screenHeight: 1440, devicePixelRatio: 1 },
    governor: boostedGov.snapshot(),
    openPaneCount: 6,
  });
  assert.equal(large.tier, 'large');
  assert.equal(large.hubHealthy, true);
  assert.equal(large.hubBoosted, true);
  assert.equal(large.maxCachedSessions, 64);
  assert.equal(large.maxTotalCacheBytes, 5 * 1024 * 1024);
  assert.ok(large.maxHotPreload >= 8);
  assert.ok(large.maxUnreadPreload >= 6);
  assert.ok(large.historyReadConcurrency >= 5);
  assert.equal(large.navigationHistoryCapacity, 32);

  const ultrawide = computeAdaptiveSessionCacheProfile({
    screen: { viewportWidth: 3440, viewportHeight: 1440, screenWidth: 3840, screenHeight: 2160, devicePixelRatio: 2 },
    governor: boostedGov.snapshot(),
    openPaneCount: 10,
  });
  assert.equal(ultrawide.tier, 'ultrawide');
  assert.equal(ultrawide.maxCachedSessions, 96);
  assert.equal(ultrawide.maxTotalCacheBytes, 6 * 1024 * 1024);
  assert.equal(ultrawide.maxHotPreload, 12);
  assert.equal(ultrawide.maxUnreadPreload, 8);
  assert.equal(ultrawide.historyReadConcurrency, 6);
  assert.equal(ultrawide.navigationHistoryCapacity, 48);
  assert.equal(ultrawide.navigationHistoryTtlMs, 90_000);
  // Fair per-entry cap prevents 2-3 huge sessions from evicting all 10 open panes.
  assert.ok(ultrawide.maxEntryBytes <= Math.floor((ultrawide.maxTotalCacheBytes * 0.85) / 10));
  assert.ok(ultrawide.maxEntryBytes >= 256 * 1024);
});

test('adaptive profile backs off immediately when Hub is throttled, conserving, or slow', () => {
  const gov = makeHealthyGovernor(true);
  gov.record({ status: 503, elapsedMs: 1800, serverTiming: 'app;dur=900, connectorWait;dur=1500' });

  const degraded = computeAdaptiveSessionCacheProfile({
    screen: { viewportWidth: 3440, viewportHeight: 1440, screenWidth: 3840, screenHeight: 2160, devicePixelRatio: 1 },
    governor: gov.snapshot(),
    openPaneCount: 10,
  });
  assert.equal(degraded.tier, 'ultrawide');
  assert.equal(degraded.hubHealthy, false);
  assert.equal(degraded.maxHotPreload, 0);
  assert.equal(degraded.maxUnreadPreload, 0);
  assert.equal(degraded.historyReadConcurrency, 1);
  assert.equal(degraded.maxTotalCacheBytes, 4 * 1024 * 1024);
});

test('protected open-pane keys survive localStorage eviction ahead of newer non-open sessions', () => {
  const data = new Map<string, string>();
  const store = {
    get length() { return data.size; },
    key(index: number) { return [...data.keys()][index] ?? null; },
    getItem(key: string) { return data.get(key) ?? null; },
    setItem(key: string, value: string) { data.set(key, value); },
    removeItem(key: string) { data.delete(key); },
    clear() { data.clear(); },
  } satisfies Storage;

  const payload = 'x'.repeat(200);
  // Two older open panes and two newer background sessions.
  store.setItem('agentopsdeck.cache.v2.scope.ns.messages.open1', JSON.stringify({ cachedAt: 10, payload }));
  store.setItem('agentopsdeck.cache.v2.scope.ns.messages.open2', JSON.stringify({ cachedAt: 20, payload }));
  store.setItem('agentopsdeck.cache.v2.scope.ns.messages.bg1', JSON.stringify({ cachedAt: 30, payload }));
  store.setItem('agentopsdeck.cache.v2.scope.ns.messages.bg2', JSON.stringify({ cachedAt: 40, payload }));

  enforceCacheStorageBudget(store, {
    rootPrefix: 'agentopsdeck.cache.',
    maxSessions: 2,
    maxBytes: 1024 * 1024,
    protectedKeys: new Set([
      'agentopsdeck.cache.v2.scope.ns.messages.open1',
      'agentopsdeck.cache.v2.scope.ns.messages.open2',
    ]),
  });

  assert.ok(store.getItem('agentopsdeck.cache.v2.scope.ns.messages.open1'));
  assert.ok(store.getItem('agentopsdeck.cache.v2.scope.ns.messages.open2'));
  assert.equal(store.getItem('agentopsdeck.cache.v2.scope.ns.messages.bg1'), null);
  assert.equal(store.getItem('agentopsdeck.cache.v2.scope.ns.messages.bg2'), null);
});

test('dynamic navigation history honors adaptive capacity and TTL callbacks', () => {
  let now = 1_000;
  let capacity = 4;
  let ttlMs = 60_000;
  const history = createNavigationHistory<string>(() => now, () => ({ maxBytes: 4096, capacity, ttlMs }));
  const epoch = history.epoch();
  history.put('k1', 's1', 'v1', epoch);
  history.put('k2', 's2', 'v2', epoch);
  history.put('k3', 's3', 'v3', epoch);
  history.put('k4', 's4', 'v4', epoch);
  now += 45_000;
  assert.equal(history.get('k1'), 'v1');
  ttlMs = 30_000;
  assert.equal(history.get('k2'), undefined);
});

test('protected open session key registry and compact screen classification', () => {
  setProtectedOpenSessionKeys(['c1:s1', 'c1:s2', '']);
  assert.deepEqual([...getProtectedOpenSessionKeys()], ['c1:s1', 'c1:s2']);
  clearProtectedOpenSessionKeys();
  assert.equal(getProtectedOpenSessionKeys().size, 0);

  const compact = classifyScreenCapacityTier({ viewportWidth: 390, viewportHeight: 844, screenWidth: 390, screenHeight: 844, devicePixelRatio: 3 });
  assert.equal(compact.tier, 'compact');
  assert.equal(compact.estimatedPaneSlots, 1);
});
