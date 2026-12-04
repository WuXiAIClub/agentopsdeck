import assert from 'node:assert/strict';
import test from 'node:test';
import {
  FAST_MESSAGE_EVENT_TYPE,
  FAST_MESSAGE_MAX_DELTA_CHARS,
  FAST_MESSAGE_MAX_TEXT_CHARS,
  FAST_SESSION_EVENT_TYPE,
  type ChatMessage,
  type FastMessagePatch,
  type SessionSummary,
} from '@agentopsdeck/shared';
import { DeckStore } from './deck-store.js';
import { buildFastMessagePatch, EphemeralFastPathBus } from './fast-path-bus.js';

function makeMessage(overrides: Partial<ChatMessage> = {}): ChatMessage {
  return {
    id: 'msg-1',
    sessionKey: 'sess-1',
    role: 'assistant',
    text: 'hello',
    createdAt: 1000,
    updatedAt: 1000,
    status: 'sent',
    ...overrides,
  };
}

function makeSession(overrides: Partial<SessionSummary> = {}): SessionSummary {
  return {
    sessionKey: 'sess-1',
    title: 'Demo',
    status: 'running',
    hasActiveRun: true,
    lastActiveAt: 1000,
    ...overrides,
  };
}

test('buildFastMessagePatch emits compact delta for append-only updates and snapshot for replacements or oversized text', () => {
  const prev = makeMessage({ text: 'hello' });
  const next = makeMessage({ text: 'hello world', updatedAt: 1005 });
  const delta = buildFastMessagePatch(prev, next);
  assert.equal(delta?.kind, 'delta');
  if (delta?.kind === 'delta') {
    assert.equal(delta.baseLength, 5);
    assert.equal(delta.delta, ' world');
    assert.equal(delta.textLength, 11);
  }

  const replaced = buildFastMessagePatch(prev, makeMessage({ text: 'rewritten' }));
  assert.equal(replaced?.kind, 'snapshot');
  if (replaced?.kind === 'snapshot') {
    assert.equal(replaced.text, 'rewritten');
    assert.equal(replaced.textTruncated, undefined);
  }

  const hugeText = 'x'.repeat(FAST_MESSAGE_MAX_TEXT_CHARS + 500);
  const truncated = buildFastMessagePatch(undefined, makeMessage({ text: hugeText }));
  assert.equal(truncated?.kind, 'snapshot');
  if (truncated?.kind === 'snapshot') {
    assert.equal(truncated.text.length, FAST_MESSAGE_MAX_TEXT_CHARS);
    assert.equal(truncated.textLength, hugeText.length);
    assert.equal(truncated.textTruncated, true);
  }

  const hugeAppend = 'y'.repeat(FAST_MESSAGE_MAX_DELTA_CHARS + 10);
  const fallbackSnapshot = buildFastMessagePatch(prev, makeMessage({ text: prev.text + hugeAppend }));
  assert.equal(fallbackSnapshot?.kind, 'snapshot');
});

test('EphemeralFastPathBus coalesces contiguous deltas and consecutive session frames within bounded ring', () => {
  const bus = new EphemeralFastPathBus(4);
  const msg1 = makeMessage({ text: 'A' });
  const msg2 = makeMessage({ text: 'AB' });
  const msg3 = makeMessage({ text: 'ABCD' });
  bus.emitMessage(msg1, msg2);
  bus.emitMessage(msg2, msg3);

  const { cursor, frames } = bus.since(0);
  assert.equal(cursor, 2);
  assert.equal(frames.length, 1);
  assert.equal(frames[0]?.event.type, FAST_MESSAGE_EVENT_TYPE);
  const patch = frames[0]?.event.payload as FastMessagePatch;
  assert.equal(patch.kind, 'delta');
  if (patch.kind === 'delta') {
    assert.equal(patch.baseLength, 1);
    assert.equal(patch.delta, 'BCD');
    assert.equal(patch.textLength, 4);
  }

  bus.emitSession(makeSession({ status: 'running', recent: 'A' }));
  bus.emitSession(makeSession({ status: 'idle', hasActiveRun: false, recent: 'ABCD' }));
  const afterSession = bus.since(cursor);
  assert.equal(afterSession.frames.length, 1);
  assert.equal(afterSession.frames[0]?.event.type, FAST_SESSION_EVENT_TYPE);
  assert.equal((afterSession.frames[0]?.event.payload as { status: string }).status, 'idle');

  for (let i = 0; i < 10; i++) {
    bus.emitMessageDeleted('sess-1', `msg-${i}`);
  }
  const bounded = bus.since(0);
  assert.equal(bounded.frames.length, 4);
});

test('DeckStore emits ephemeral fast-path frames alongside durable events without polluting durable event log', () => {
  const store = new DeckStore();
  const session = makeSession({ sessionKey: 'codex:sess-store', agentId: 'codex', source: 'codex', status: 'running' });
  store.upsertSession(session);
  store.addMessage(makeMessage({ sessionKey: 'codex:sess-store', id: 'm1', text: 'Hel' }));
  store.addMessage(makeMessage({ sessionKey: 'codex:sess-store', id: 'm1', text: 'Hello!' }));
  store.removeMessage('codex:sess-store', 'm1');

  const durable = store.getEventsSince();
  assert.ok(durable.length >= 3);
  assert.equal(durable.some(event => event.type === FAST_MESSAGE_EVENT_TYPE || event.type === FAST_SESSION_EVENT_TYPE), false);

  const ephemeral = store.fastPath.since(0).frames;
  assert.ok(ephemeral.some(frame => frame.event.type === FAST_SESSION_EVENT_TYPE));
  assert.ok(ephemeral.some(frame => frame.event.type === FAST_MESSAGE_EVENT_TYPE));
  const lastPatch = ephemeral[ephemeral.length - 1]?.event.payload as FastMessagePatch;
  assert.equal(lastPatch.kind, 'deleted');
});
