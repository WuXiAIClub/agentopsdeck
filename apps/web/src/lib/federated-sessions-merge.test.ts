import assert from 'node:assert/strict';
import test from 'node:test';
import type { ChatMessage, SessionSummary } from '@agentopsdeck/shared';
import { mergeFederatedSessionsState, selectMessagesToCache } from './federated-sessions-merge.js';

function session(sessionKey: string, envConnectionId: string, title = sessionKey): SessionSummary {
  return {
    sessionKey,
    envConnectionId,
    title,
    status: 'idle',
    source: 'connector',
    lastActiveAt: 1,
  } as SessionSummary;
}

function message(id: string, text: string, extra?: Partial<ChatMessage>): ChatMessage {
  return {
    id,
    sessionKey: 'conn-a:1',
    role: 'assistant',
    text,
    createdAt: 1,
    ...extra,
  };
}

test('mergeFederatedSessionsState keeps previous sessions only for unavailable sources', () => {
  const previous = [
    session('conn-a:1', 'conn-a', 'Old A1'),
    session('conn-b:1', 'conn-b', 'Old B1'),
    session('conn-c:1', 'conn-c', 'Old C1'),
    session('conn-d:1', 'conn-d', 'Old D1'),
    session('conn-e:1', 'conn-e', 'Old E1'),
  ];
  const merged = mergeFederatedSessionsState(previous, {
    groups: [{ sessions: [session('conn-b:1', 'conn-b', 'New B1'), session('conn-b:2', 'conn-b', 'New B2')] }],
    sourceStates: [
      { connectionId: 'conn-a', state: 'unavailable' },
      { connectionId: 'conn-b', state: 'ready' },
      { connectionId: 'conn-c', state: 'denied' },
      { connectionId: 'conn-d', state: 'disabled' },
      { connectionId: 'conn-e', state: 'changed' },
    ],
  });

  assert.equal(merged.degraded, true);
  assert.equal(merged.preservedCount, 1);
  assert.deepEqual(
    merged.sessions.map(s => [s.sessionKey, s.title]),
    [
      ['conn-b:1', 'New B1'],
      ['conn-b:2', 'New B2'],
      ['conn-a:1', 'Old A1'],
    ],
  );
});

test('mergeFederatedSessionsState prefers incoming session when same key appears', () => {
  const previous = [session('conn-a:1', 'conn-a', 'Cached')];
  const merged = mergeFederatedSessionsState(previous, {
    groups: [{ sessions: [session('conn-a:1', 'conn-a', 'Fresh')] }],
    sourceStates: [{ connectionId: 'conn-a', state: 'unavailable' }],
  });
  assert.equal(merged.degraded, true);
  assert.equal(merged.preservedCount, 0);
  assert.deepEqual(merged.sessions.map(s => s.title), ['Fresh']);
});

test('mergeFederatedSessionsState clears list when source is ready and genuinely empty', () => {
  const previous = [session('conn-a:1', 'conn-a')];
  const merged = mergeFederatedSessionsState(previous, {
    groups: [],
    sourceStates: [{ connectionId: 'conn-a', state: 'ready' }],
  });
  assert.equal(merged.degraded, false);
  assert.equal(merged.preservedCount, 0);
  assert.deepEqual(merged.sessions, []);
});

test('selectMessagesToCache ignores empty lists, strips data URLs, and trims older messages to fit budget', () => {
  assert.equal(selectMessagesToCache([]), undefined);

  const withDataUrl = selectMessagesToCache([
    message('m1', 'hi', { media: [{ type: 'image', name: 'a.png', url: 'data:image/png;base64,AAAA' }, { type: 'file', name: 'b.txt', url: '/api/media/b.txt' }] }),
  ]);
  assert.ok(withDataUrl);
  const parsed = JSON.parse(withDataUrl) as ChatMessage[];
  assert.deepEqual(parsed[0]?.media, [{ type: 'file', name: 'b.txt', url: '/api/media/b.txt' }]);

  const bigMessages = [
    message('m1', 'x'.repeat(25_000)),
    message('m2', 'y'.repeat(25_000)),
    message('m3', 'latest'),
  ];
  const trimmed = selectMessagesToCache(bigMessages, 20, 30_000);
  assert.ok(trimmed);
  const kept = JSON.parse(trimmed) as ChatMessage[];
  assert.deepEqual(kept.map(m => m.id), ['m2', 'm3']);

  assert.equal(selectMessagesToCache([message('huge', 'z'.repeat(40_000))], 20, 10_000), undefined);
});
