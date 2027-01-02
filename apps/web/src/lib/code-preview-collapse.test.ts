import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readCodePreviewCollapsed, writeCodePreviewCollapsed } from './code-preview-collapse.js';

function createMemoryStorage(): Storage {
  const store = new Map<string, string>();
  return {
    get length() { return store.size; },
    clear() { store.clear(); },
    getItem(key: string) { return store.get(key) ?? null; },
    key(index: number) { return Array.from(store.keys())[index] ?? null; },
    removeItem(key: string) { store.delete(key); },
    setItem(key: string, value: string) { store.set(key, String(value)); },
  };
}

test('code preview collapse preference persists per session, binding, and scope and notifies listeners', () => {
  const originalWindow = (globalThis as { window?: unknown }).window;
  const target = new EventTarget();
  const localStorage = createMemoryStorage();
  const dispatched: Array<{ key?: string; collapsed?: boolean }> = [];
  const fakeWindow = {
    localStorage,
    dispatchEvent(event: Event) {
      dispatched.push((event as CustomEvent<{ key?: string; collapsed?: boolean }>).detail);
      return target.dispatchEvent(event);
    },
    addEventListener: target.addEventListener.bind(target),
    removeEventListener: target.removeEventListener.bind(target),
  };
  (globalThis as { window?: unknown }).window = fakeWindow;

  try {
    assert.equal(readCodePreviewCollapsed('sess-1', undefined, 'scope-a'), false);
    writeCodePreviewCollapsed('sess-1', true, undefined, 'scope-a');
    assert.equal(readCodePreviewCollapsed('sess-1', undefined, 'scope-a'), true);
    assert.equal(readCodePreviewCollapsed('sess-2', undefined, 'scope-a'), false);
    assert.equal(readCodePreviewCollapsed('sess-1', 'fed-hub-b', 'scope-a'), false);
    assert.equal(readCodePreviewCollapsed('sess-1', undefined, 'scope-b'), false);
    assert.equal(dispatched.length, 1);
    assert.equal(dispatched[0]?.collapsed, true);

    writeCodePreviewCollapsed('sess-1', false, undefined, 'scope-a');
    assert.equal(readCodePreviewCollapsed('sess-1', undefined, 'scope-a'), false);
    assert.equal(localStorage.length, 0);
    assert.equal(dispatched.length, 2);
    assert.equal(dispatched[1]?.collapsed, false);
  } finally {
    if (originalWindow === undefined) delete (globalThis as { window?: unknown }).window;
    else (globalThis as { window?: unknown }).window = originalWindow;
  }
});
