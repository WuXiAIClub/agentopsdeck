import assert from 'node:assert/strict';
import test from 'node:test';
import { cardConfigStorageKey, normalizeSyncedCardConfig, readCardConfig, writeCardConfig } from './card-config-sync.js';

function withMockStorage(run: (store: Map<string, string>) => void) {
  const store = new Map<string, string>();
  const prevWindow = (globalThis as { window?: unknown }).window;
  (globalThis as { window?: unknown }).window = {
    localStorage: {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => { store.set(key, value); },
    },
  };
  try {
    run(store);
  } finally {
    if (prevWindow === undefined) delete (globalThis as { window?: unknown }).window;
    else (globalThis as { window?: unknown }).window = prevWindow;
  }
}

test('normalizeSyncedCardConfig sanitizes types, trims strings, and caps list sizes', () => {
  assert.deepEqual(normalizeSyncedCardConfig(null), {});
  assert.deepEqual(normalizeSyncedCardConfig(['bad']), {});
  assert.deepEqual(
    normalizeSyncedCardConfig({
      connectorId: '  conn-1  ',
      customTitle: '  My Group  ',
      virtualMode: true,
      virtualMembers: ['s1', '', 42, 's2'],
      showOtherModels: false,
    }),
    {
      connectorId: 'conn-1',
      customTitle: 'My Group',
      virtualMode: true,
      virtualMembers: ['s1', 's2'],
      showOtherModels: false,
    },
  );
  const longMembers = Array.from({ length: 100 }, (_, i) => `s${i}`);
  assert.equal(normalizeSyncedCardConfig({ virtualMembers: longMembers }).virtualMembers?.length, 64);
  assert.equal(normalizeSyncedCardConfig({ connectorId: 'a'.repeat(200) }).connectorId?.length, 128);
});

test('readCardConfig prefers layoutConfig over localStorage and tolerates corrupt storage', () => {
  withMockStorage(store => {
    const key = cardConfigStorageKey('scope-a', 'card-1');
    store.set(key, JSON.stringify({ connectorId: 'local-conn', showOtherModels: true }));
    assert.deepEqual(
      readCardConfig('scope-a', 'card-1', { connectorId: 'layout-conn', showOtherModels: false }),
      { connectorId: 'layout-conn', showOtherModels: false },
    );
    assert.deepEqual(readCardConfig('scope-a', 'card-1'), { connectorId: 'local-conn', showOtherModels: true });
    store.set(key, '{bad json');
    assert.deepEqual(readCardConfig('scope-a', 'card-1'), {});
  });
});

test('writeCardConfig merges patch, persists to localStorage, and notifies layout callback', () => {
  withMockStorage(store => {
    const updates: unknown[] = [];
    const first = writeCardConfig(
      'scope-b',
      'card-2',
      { connectorId: 'conn-mac', showOtherModels: false },
      undefined,
      next => updates.push(next),
    );
    assert.deepEqual(first, { connectorId: 'conn-mac', showOtherModels: false });
    const second = writeCardConfig(
      'scope-b',
      'card-2',
      { customTitle: 'Build Watch' },
      first,
      next => updates.push(next),
    );
    assert.deepEqual(second, { connectorId: 'conn-mac', showOtherModels: false, customTitle: 'Build Watch' });
    assert.equal(updates.length, 2);
    assert.deepEqual(
      JSON.parse(store.get(cardConfigStorageKey('scope-b', 'card-2')) ?? '{}'),
      second,
    );
  });
});
