import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ConnectorUserStore } from '../connector/connector-user-store.js';
import { DeckStore } from '../projection/deck-store.js';
import { CodexAppServer, isPayloadTooLargeError } from './app-server.js';

function createFixture(context: test.TestContext) {
  const directory = mkdtempSync(join(tmpdir(), 'aod-paginated-history-'));
  const database = new ConnectorUserStore(':memory:');
  const store = new DeckStore({ sessionTitlesFile: join(directory, 'titles.json') });
  const codex = new CodexAppServer({
    enabled: true,
    command: 'must-not-launch',
    defaultCwd: directory,
    defaultModel: 'synthetic-model',
    approvalPolicy: 'never',
    store,
    turnQueue: database.turns,
    executions: database.codexExecutions,
    authorizeTurn: () => true,
  });
  const runtime = codex as any;
  runtime.ensureStarted = async () => {};
  runtime.setConnection('conn-initial');
  context.after(async () => {
    await codex.close();
    database.close();
    rmSync(directory, { recursive: true, force: true });
  });
  return { directory, database, store, codex, runtime };
}

test('paginated threads hydrate via thread/read(includeTurns: false) + thread/turns/list without full-history RPCs and retry mid-page updates', async context => {
  const f = createFixture(context);
  const threadId = 'paginated-thread';
  const sessionKey = `codex:${threadId}`;
  const rolloutPath = join(f.directory, 'paginated.jsonl');
  writeFileSync(rolloutPath, JSON.stringify({
    timestamp: '2026-11-28T00:00:00.000Z',
    type: 'session_meta',
    payload: { id: threadId },
  }) + '\n');

  const allTurns = Array.from({ length: 30 }, (_, idx) => ({
    id: `turn-${idx + 1}`,
    status: 'completed',
    itemsView: 'full',
    items: [
      { id: `user-${idx + 1}`, type: 'userMessage', content: [{ type: 'text', text: `Prompt ${idx + 1}` }] },
      { id: `reply-${idx + 1}`, type: 'agentMessage', text: `Reply ${idx + 1}` },
    ],
  }));

  let updatedAt = 1000;
  let mutateMidPaginationOnce = true;
  const calls: { method: string; params: any }[] = [];

  f.runtime.request = async (method: string, params: any) => {
    calls.push({ method, params });
    if (method === 'thread/list') {
      return {
        data: [{
          id: threadId,
          name: 'Paginated Long Session',
          historyMode: 'paginated',
          status: { type: 'idle' },
          updatedAt,
        }],
        nextCursor: null,
      };
    }
    if (method === 'thread/read') {
      assert.equal(params.includeTurns, false, 'paginated threads must never request deprecated includeTurns: true');
      return {
        thread: {
          id: threadId,
          name: 'Paginated Long Session',
          historyMode: 'paginated',
          path: rolloutPath,
          status: { type: 'idle' },
          updatedAt,
          turns: [],
        },
      };
    }
    if (method === 'thread/turns/list') {
      assert.equal(params.sortDirection, 'asc');
      assert.equal(params.itemsView, 'full');
      const offset = params.cursor ? Number(String(params.cursor).slice('cursor-'.length)) : 0;
      const slice = allTurns.slice(offset, offset + params.limit);
      const nextOffset = offset + slice.length;
      if (offset === 0 && mutateMidPaginationOnce) {
        mutateMidPaginationOnce = false;
        updatedAt = 1001;
      }
      return {
        data: slice,
        nextCursor: nextOffset < allTurns.length ? `cursor-${nextOffset}` : null,
      };
    }
    if (method === 'thread/backgroundTerminals/list') return { data: [] };
    if (method === 'thread/goal/get') return { goal: null };
    throw new Error(`unexpected method: ${method}`);
  };

  await f.codex.refreshSessions();
  assert.equal(f.runtime.paginatedThreadIds.has(threadId), true);

  await f.codex.refreshSession(sessionKey, { readOnly: true });
  assert.equal(f.codex.isSessionHistoryReady(sessionKey), true);
  assert.equal(f.store.getMessages(sessionKey).length, 60);
  assert.equal(f.store.getMessages(sessionKey).at(-1)?.text, 'Reply 30');
  assert.equal(calls.some(c => c.method === 'thread/read' && c.params?.includeTurns === true), false);
  assert.ok(calls.filter(c => c.method === 'thread/turns/list').length >= 4, 'multi-page mid-read update retried cleanly');
});

test('reconnect automatically reconciles settled worker-owned cold sessions back to idle in the background', async context => {
  const f = createFixture(context);
  const threadId = 'settled-reconnect';
  const sessionKey = `codex:${threadId}`;
  const rolloutPath = join(f.directory, 'settled.jsonl');
  writeFileSync(rolloutPath, JSON.stringify({
    timestamp: '2026-11-28T00:00:00.000Z',
    type: 'event_msg',
    payload: { type: 'task_complete', turn_id: 'run-1' },
  }) + '\n');

  f.database.codexExecutions.begin(sessionKey, 'cmd-1', 'conn-initial');
  f.database.codexExecutions.acknowledge(sessionKey, 'cmd-1', 'conn-initial', 'run-1', () => {});
  f.database.codexExecutions.observe(sessionKey, 'conn-initial', 'run-1', 'completed');
  f.database.codexExecutions.settleHistory({ sessionKey, commandId: 'cmd-1', runId: 'run-1' }, 'current');

  f.store.upsertSession({
    sessionKey,
    agentId: 'codex',
    title: 'Settled Session',
    status: 'idle',
    runtime: {
      turnId: 'run-1',
      phase: 'completed',
      threadActivity: 'idle',
      connection: 'connected',
      sync: 'current',
      lastEventAt: 1,
    },
  });
  f.runtime.touchProjection(sessionKey);
  f.runtime.paginatedThreadIds.add(threadId);
  f.runtime.child = { stdin: { writable: true } };
  f.runtime.options.queuedConsumer = { run: async () => 'not_started', close: async () => {} };
  f.runtime.options.nativeJournal = {
    projection: {
      get: (key: string) => f.database.codexExecutions.get(key),
      sessionPage: (after: string, limit: number) => f.database.codexExecutions.sessionPage(after, limit),
    },
    settleConnectionPage: async (after: string, prev: string | undefined, next: string | undefined) => {
      const page = f.database.codexExecutions.sessionPage(after, 64);
      for (const k of page) {
        if (next && prev) f.database.codexExecutions.disconnectAcknowledged(k, prev);
      }
      return page;
    },
    readHistory: async (key: string) => ({
      execution: f.database.codexExecutions.get(key) ?? null,
      deleted: false,
      outcomeUnknown: false,
    }),
    readExecution: async (key: string) => f.database.codexExecutions.get(key),
    cleanupRecovered: async () => false,
    fileIndexProjection: async () => true,
  };
  f.runtime.options.historyReader = {
    prepare: async (_key: string, messages: any[]) => ({ messages, sourceIds: messages.map(m => m.id), queue: [] }),
    close: async () => {},
  };

  f.runtime.request = async (method: string, params: any) => {
    if (method === 'thread/read') {
      assert.equal(params.includeTurns, false);
      return {
        thread: {
          id: threadId,
          historyMode: 'paginated',
          path: rolloutPath,
          status: { type: 'notLoaded' },
          updatedAt: 50,
          turns: [],
        },
      };
    }
    if (method === 'thread/turns/list') {
      return {
        data: [{
          id: 'run-1',
          status: 'completed',
          itemsView: 'full',
          items: [{ id: 'ans-1', type: 'agentMessage', text: 'Done' }],
        }],
        nextCursor: null,
      };
    }
    if (method === 'thread/goal/get') return { goal: null };
    throw new Error(`unexpected RPC during reconnect reconciliation: ${method}`);
  };

  try {
    f.runtime.setConnection(undefined);
    await f.runtime.nativeObservations.drain();
    assert.equal(f.store.getSession(sessionKey)?.status, 'unknown');

    f.runtime.setConnection('conn-replacement');
    await f.runtime.nativeObservations.drain();
    assert.equal(f.runtime.reconnectActivityPending.has(sessionKey), true);

    await f.runtime.turnWorker.recoveryWorker.pass();
    assert.equal(f.runtime.reconnectActivityPending.has(sessionKey), false);
    assert.equal(f.store.getSession(sessionKey)?.runtime?.threadActivity, 'idle');
    assert.equal(f.store.getSession(sessionKey)?.status, 'idle');
    assert.equal(f.store.getSession(sessionKey)?.hasActiveRun, false);
  } finally {
    f.runtime.child = undefined;
  }
});

test('isPayloadTooLargeError matches Vekil/Copilot/OpenAI/Gemini context-window overflow errors without matching rate limits or schema errors', () => {
  for (const positive of [
    '413 Payload Too Large',
    'HTTP 413: Request Entity Too Large',
    'upstream error (400): This model\'s maximum context length is 933888 tokens (code=context_length_exceeded)',
    'Codex error: contextWindowExceeded',
    'The input token count (980120) exceeds the maximum number of tokens allowed (933888)',
    'prompt token count of 950000 exceeds the limit of 933888',
    'Request exceeds the context window of this model',
  ]) {
    assert.equal(isPayloadTooLargeError(positive), true, positive);
  }

  for (const negative of [
    'upstream error (400): invalid request body (code=invalid_request_body)',
    'rateLimitExceeded: too many requests',
    'usageLimitExceeded',
    'user rejected MCP tool call',
    '',
  ]) {
    assert.equal(isPayloadTooLargeError(negative), false, negative);
  }
});

test('rollbackTurnsForRecovery uses thread/revert on paginated threads and falls back when thread/rollback is unsupported', async context => {
  const f = createFixture(context);
  const threadId = 'thread-revert-1';
  const turns = [
    { id: 'turn-ok', status: 'completed', items: [] },
    { id: 'turn-413', status: 'failed', items: [] },
  ];

  // 1. Paginated thread goes straight to thread/revert with beforeTurnId.
  f.runtime.paginatedThreadIds.add(threadId);
  const paginatedCalls: Array<{ method: string; params: unknown }> = [];
  await f.runtime.rollbackTurnsForRecovery(threadId, turns, 1, async (method: string, params: unknown) => {
    paginatedCalls.push({ method, params });
    return {};
  });
  assert.deepEqual(paginatedCalls, [
    { method: 'thread/revert', params: { threadId, beforeTurnId: 'turn-413' } },
  ]);

  // 2. Non-paginated thread tries thread/rollback and falls back to thread/revert on -32600.
  f.runtime.paginatedThreadIds.delete(threadId);
  const fallbackCalls: Array<{ method: string; params: unknown }> = [];
  await f.runtime.rollbackTurnsForRecovery(threadId, turns, 1, async (method: string, params: unknown) => {
    fallbackCalls.push({ method, params });
    if (method === 'thread/rollback') {
      throw new Error('Invalid request: unknown variant `thread/rollback`, expected one of `thread/revert`');
    }
    return {};
  });
  assert.deepEqual(fallbackCalls, [
    { method: 'thread/rollback', params: { threadId, numTurns: 1 } },
    { method: 'thread/revert', params: { threadId, beforeTurnId: 'turn-413' } },
  ]);
});

