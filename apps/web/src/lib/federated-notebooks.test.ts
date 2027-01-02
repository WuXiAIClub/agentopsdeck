import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { FederatedNotebookSnapshot } from '@agentopsdeck/shared';
import {
  FEDERATED_NOTEBOOK_CACHE_MAX_ENTRIES,
  federatedNotebooksApi,
  parseFederatedNotebookSseChunk,
  purgeFederatedNotebookState,
  readCachedFederatedNotebook,
  readFederatedNotebookDraft,
  saveFederatedNotebookWithMerge,
  writeCachedFederatedNotebook,
  writeFederatedNotebookDraft,
  type StorageLike,
} from './federated-notebooks.js';
import { setWorkspaceSyncScope } from './workspace-sync-preference.js';

function memoryStorage(): StorageLike {
  const data = new Map<string, string>();
  return {
    getItem: (key) => data.get(key) ?? null,
    setItem: (key, value) => { data.set(key, value); },
    removeItem: (key) => { data.delete(key); },
  };
}

function makeSnapshot(overrides: Partial<FederatedNotebookSnapshot> = {}): FederatedNotebookSnapshot {
  return {
    mountId: 'm1',
    resourceId: 'r1',
    title: 'Shared Spec',
    text: 'Alpha\n\nBeta',
    revision: 1,
    updatedAt: 1000,
    scope: 'edit',
    includeArchive: false,
    policyVersion: 1,
    etag: '0123456789abcdef01234567',
    ...overrides,
  };
}

test('federated notebook LRU cache caps entry count and purges on revoke', () => {
  const local = memoryStorage();
  const session = memoryStorage();
  for (let i = 0; i < FEDERATED_NOTEBOOK_CACHE_MAX_ENTRIES + 5; i++) {
    writeCachedFederatedNotebook('scope-a', `m-${i}`, makeSnapshot({ mountId: `m-${i}` }), local, 1000 + i);
  }
  // Oldest 5 evicted, newest retained.
  assert.equal(readCachedFederatedNotebook('scope-a', 'm-0', local), undefined);
  assert.equal(readCachedFederatedNotebook('scope-a', 'm-4', local), undefined);
  assert.ok(readCachedFederatedNotebook('scope-a', `m-${FEDERATED_NOTEBOOK_CACHE_MAX_ENTRIES + 4}`, local));

  const target = `m-${FEDERATED_NOTEBOOK_CACHE_MAX_ENTRIES + 4}`;
  writeFederatedNotebookDraft('scope-a', target, { baseText: 'a', text: 'b', revision: 1, policyVersion: 1, updatedAt: 1 }, session);
  assert.ok(readFederatedNotebookDraft('scope-a', target, session));
  purgeFederatedNotebookState('scope-a', target, local, session);
  assert.equal(readCachedFederatedNotebook('scope-a', target, local), undefined);
  assert.equal(readFederatedNotebookDraft('scope-a', target, session), undefined);
});

test('federated notebook save auto-merges non-overlapping 409 conflict once', async () => {
  const calls: Array<{ expectedRevision: number; text: string; policyVersion: number }> = [];
  const outcome = await saveFederatedNotebookWithMerge(
    { baseText: 'Para 1\n\nPara 2', localText: 'Para 1 local\n\nPara 2', expectedRevision: 1, policyVersion: 1 },
    async (input) => {
      calls.push(input);
      if (calls.length === 1) {
        return {
          status: 409,
          conflict: true,
          current: makeSnapshot({ text: 'Para 1\n\nPara 2 remote', revision: 2 }),
        };
      }
      return {
        status: 200,
        snapshot: makeSnapshot({ text: input.text, revision: 3 }),
      };
    },
  );
  assert.equal(outcome.status, 'saved');
  assert.equal(outcome.autoMerged, true);
  assert.equal(calls.length, 2);
  assert.equal(calls[1]!.expectedRevision, 2);
  assert.equal(calls[1]!.text, 'Para 1 local\n\nPara 2 remote');
});

test('federated notebook save surfaces conflict on overlapping edits or scope downgrade', async () => {
  const overlap = await saveFederatedNotebookWithMerge(
    { baseText: 'Same', localText: 'Local', expectedRevision: 1, policyVersion: 1 },
    async () => ({
      status: 409,
      conflict: true,
      current: makeSnapshot({ text: 'Remote', revision: 2 }),
    }),
  );
  assert.equal(overlap.status, 'conflict');
  if (overlap.status === 'conflict') {
    assert.equal(overlap.merge.conflict, true);
  }

  const downgraded = await saveFederatedNotebookWithMerge(
    { baseText: 'A\n\nB', localText: 'A1\n\nB', expectedRevision: 1, policyVersion: 1 },
    async () => ({
      status: 409,
      conflict: true,
      current: makeSnapshot({ text: 'A\n\nB1', revision: 2, scope: 'read', policyVersion: 2 }),
    }),
  );
  assert.equal(downgraded.status, 'conflict');
});

test('parseFederatedNotebookSseChunk parses partial buffers cleanly', () => {
  const first = parseFederatedNotebookSseChunk('event: status\ndata: {"etag":"abc","scope":"read","policyVersion":2}\n\nevent: rev');
  assert.equal(first.events.length, 1);
  assert.deepEqual(first.events[0], { type: 'status', etag: 'abc', scope: 'read', policyVersion: 2 });
  const second = parseFederatedNotebookSseChunk(`${first.rest}oked\ndata: {"grantId":"g1"}\n\n`);
  assert.equal(second.events.length, 1);
  assert.deepEqual(second.events[0], { type: 'revoked', grantId: 'g1' });
});

test('federatedNotebooksApi sends x-agentopsdeck-recovery-scope and credentials include', async () => {
  const originalFetch = globalThis.fetch;
  const seen: Array<{ url: string; credentials?: RequestCredentials | undefined; scope?: string | null | undefined }> = [];
  setWorkspaceSyncScope('a'.repeat(64));
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    seen.push({
      url: String(input),
      credentials: init?.credentials,
      scope: headers.get('x-agentopsdeck-recovery-scope'),
    });
    return new Response(JSON.stringify({ grants: [] }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  }) as typeof fetch;
  try {
    await federatedNotebooksApi.listGrants();
    assert.equal(seen.length, 1);
    assert.equal(seen[0]!.credentials, 'include');
    assert.equal(seen[0]!.scope, 'a'.repeat(64));
  } finally {
    globalThis.fetch = originalFetch;
    setWorkspaceSyncScope(undefined);
  }
});
