import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeManagementSection, readHashRoute, writeHashRoute } from './management-routes.js';

test('normalizeManagementSection maps canonical and legacy management sections', () => {
  assert.equal(normalizeManagementSection(undefined), 'nodes');
  assert.equal(normalizeManagementSection(''), 'nodes');
  assert.equal(normalizeManagementSection('connectors'), 'nodes');
  assert.equal(normalizeManagementSection('nodes'), 'nodes');
  assert.equal(normalizeManagementSection('federation'), 'federation');
  assert.equal(normalizeManagementSection('access'), 'access');
  assert.equal(normalizeManagementSection('users'), 'access');
  assert.equal(normalizeManagementSection('system'), 'system');
  assert.equal(normalizeManagementSection('hub'), 'system');
  assert.equal(normalizeManagementSection('unknown'), 'nodes');
});

test('readHashRoute and writeHashRoute round-trip management section sub-routes', () => {
  const prevWindow = (globalThis as { window?: unknown }).window;
  let currentHash = '#/tab/gateway/federation';
  const dispatched: string[] = [];
  (globalThis as { window?: unknown }).window = {
    location: {
      get hash() { return currentHash; },
    },
    history: {
      replaceState(_s: unknown, _t: string, next: string) { currentHash = next; },
    },
    dispatchEvent(event: Event) {
      dispatched.push(event.type);
      return true;
    },
  };
  try {
    assert.deepEqual(readHashRoute(), { tab: 'gateway', section: 'federation' });

    writeHashRoute({ tab: 'gateway', section: 'system' });
    assert.equal(currentHash, '#/tab/gateway/system');
    assert.deepEqual(readHashRoute(), { tab: 'gateway', section: 'system' });

    writeHashRoute({ tab: 'gateway' });
    assert.equal(currentHash, '#/tab/gateway');
    assert.deepEqual(readHashRoute(), { tab: 'gateway' });
    assert.ok(dispatched.includes('agentopsdeck:route-changed'));
  } finally {
    if (prevWindow === undefined) delete (globalThis as { window?: unknown }).window;
    else (globalThis as { window?: unknown }).window = prevWindow;
  }
});
