import { unwrapFastFrame } from './sse-fast-path.js';
import assert from 'node:assert/strict';
import test from 'node:test';
import type { ChatMessage, FastMessagePatch, FastSessionPatch, SessionSummary } from '@agentopsdeck/shared';
import { applyFastMessagePatch, applyFastSessionPatchToSelected, applyFastSessionPatchToState, applyFastSessionPatchToSummary } from './sse-fast-path.js';

function makeMessage(overrides: Partial<ChatMessage> = {}): ChatMessage {
  return {
    id: 'm1',
    sessionKey: 's1',
    role: 'assistant',
    text: 'Hello',
    createdAt: 100,
    updatedAt: 100,
    status: 'sent',
    ...overrides,
  };
}

test('applyFastMessagePatch applies matching deltas, inserts new messages, and flags reconciliation on gaps', () => {
  const createdPatch: FastMessagePatch = {
    kind: 'delta',
    id: 'm1',
    sessionKey: 's1',
    role: 'assistant',
    baseLength: 0,
    delta: 'Hello',
    textLength: 5,
    createdAt: 100,
    status: 'sent',
  };
  const step1 = applyFastMessagePatch([], 's1', createdPatch);
  assert.equal(step1.applied, true);
  assert.equal(step1.needsReconcile, false);
  assert.equal(step1.items[0]?.text, 'Hello');

  const appendPatch: FastMessagePatch = {
    kind: 'delta',
    id: 'm1',
    sessionKey: 's1',
    role: 'assistant',
    baseLength: 5,
    delta: ' world',
    textLength: 11,
    createdAt: 100,
    updatedAt: 105,
    status: 'sent',
  };
  const step2 = applyFastMessagePatch(step1.items, 's1', appendPatch);
  assert.equal(step2.applied, true);
  assert.equal(step2.needsReconcile, false);
  assert.equal(step2.items[0]?.text, 'Hello world');

  const gapPatch: FastMessagePatch = {
    kind: 'delta',
    id: 'm1',
    sessionKey: 's1',
    role: 'assistant',
    baseLength: 20,
    delta: '!',
    textLength: 21,
    createdAt: 100,
  };
  const gap = applyFastMessagePatch(step2.items, 's1', gapPatch);
  assert.equal(gap.applied, false);
  assert.equal(gap.needsReconcile, true);

  const duplicateDelta = applyFastMessagePatch(step2.items, 's1', appendPatch);
  assert.equal(duplicateDelta.applied, false);
  assert.equal(duplicateDelta.needsReconcile, false);
});

test('applyFastMessagePatch handles snapshots, truncated snapshots, deletions, and ignores other sessions', () => {
  const initial = [makeMessage({ id: 'm1', text: 'Short' })];

  const otherSession = applyFastMessagePatch(initial, 's2', {
    kind: 'snapshot',
    id: 'm1',
    sessionKey: 's1',
    role: 'assistant',
    text: 'Ignored',
    textLength: 7,
    createdAt: 100,
  });
  assert.equal(otherSession.applied, false);
  assert.equal(otherSession.needsReconcile, false);

  const truncated = applyFastMessagePatch(initial, 's1', {
    kind: 'snapshot',
    id: 'm1',
    sessionKey: 's1',
    role: 'assistant',
    text: 'Longer preview...',
    textLength: 50000,
    textTruncated: true,
    createdAt: 100,
  });
  assert.equal(truncated.applied, true);
  assert.equal(truncated.needsReconcile, true);
  assert.equal(truncated.items[0]?.text, 'Longer preview...');

  const deleted = applyFastMessagePatch(truncated.items, 's1', {
    kind: 'deleted',
    id: 'm1',
    sessionKey: 's1',
  });
  assert.equal(deleted.applied, true);
  assert.equal(deleted.needsReconcile, true);
  assert.equal(deleted.items.length, 0);
});

test('applyFastSessionPatchToState updates matching session summary in place', () => {
  const session: SessionSummary = {
    sessionKey: 's1',
    title: 'Original',
    status: 'idle',
    hasActiveRun: false,
  };
  const patch: FastSessionPatch = {
    sessionKey: 's1',
    status: 'running',
    hasActiveRun: true,
    recent: 'Working...',
    lastActiveAt: 2000,
  };
  const updatedSummary = applyFastSessionPatchToSummary(session, patch);
  assert.equal(updatedSummary.status, 'running');
  assert.equal(updatedSummary.hasActiveRun, true);
  assert.equal(updatedSummary.recent, 'Working...');

  const state = {
    updatedAt: 1000,
    groups: [{ agentId: 'codex', agentName: 'Codex', sessions: [session] }],
  };
  const result = applyFastSessionPatchToState(state, patch);
  assert.equal(result.applied, true);
  assert.equal(result.state.groups[0]?.sessions[0]?.status, 'running');

  const miss = applyFastSessionPatchToState(state, { ...patch, sessionKey: 'unknown' });
  assert.equal(miss.applied, false);
  assert.equal(miss.state, state);

  const updatedSelected = applyFastSessionPatchToSelected(session, patch);
  assert.equal(updatedSelected?.status, 'running');
  assert.equal(updatedSelected?.hasActiveRun, true);
  assert.equal(applyFastSessionPatchToSelected(session, { ...patch, sessionKey: 'other' }), session);
  assert.equal(applyFastSessionPatchToSelected(undefined, patch), undefined);
});

test('applyFastMessagePatch rejects non-finite numbers and tolerates malformed existing message text', () => {
  const malformed = [{ ...makeMessage(), text: undefined as unknown as string }];
  const badPatch = {
    kind: 'delta',
    id: 'm1',
    sessionKey: 's1',
    role: 'assistant',
    baseLength: 0,
    delta: 'ok',
    textLength: Number.NaN,
    createdAt: 100,
  };
  const rejected = applyFastMessagePatch(malformed, 's1', badPatch);
  assert.equal(rejected.applied, false);
  assert.equal(rejected.needsReconcile, false);

  const okPatch: FastMessagePatch = {
    kind: 'delta',
    id: 'm1',
    sessionKey: 's1',
    role: 'assistant',
    baseLength: 0,
    delta: 'recovered',
    textLength: 9,
    createdAt: 100,
  };
  const recovered = applyFastMessagePatch(malformed, 's1', okPatch);
  assert.equal(recovered.applied, true);
  assert.equal(recovered.items[0]?.text, 'recovered');
});

test('applyFastMessagePatch recovers from overlapping delta prefixes and clears stale transient status on snapshot', () => {
  const initial = [makeMessage({ text: 'Hello world', status: 'sending' })];
  const overlap: FastMessagePatch = {
    kind: 'delta',
    id: 'm1',
    sessionKey: 's1',
    role: 'assistant',
    baseLength: 6,
    delta: 'world!',
    textLength: 12,
    createdAt: 100,
  };
  const afterOverlap = applyFastMessagePatch(initial, 's1', overlap);
  assert.equal(afterOverlap.applied, true);
  assert.equal(afterOverlap.needsReconcile, false);
  assert.equal(afterOverlap.items[0]?.text, 'Hello world!');

  const snapshot: FastMessagePatch = {
    kind: 'snapshot',
    id: 'm1',
    sessionKey: 's1',
    role: 'assistant',
    text: 'Hello world!',
    textLength: 12,
    createdAt: 100,
  };
  const afterSnapshot = applyFastMessagePatch(afterOverlap.items, 's1', snapshot);
  assert.equal(afterSnapshot.applied, true);
  assert.equal(afterSnapshot.items[0]?.status, undefined);
});

test('unwrapFastFrame extracts patch from Hub/Connector envelopes and accepts bare patches', () => {
  const bare = {
    kind: 'delta',
    id: 'm1',
    sessionKey: 'hub:s1',
    role: 'assistant',
    baseLength: 0,
    delta: 'Hello',
    textLength: 5,
    createdAt: 10,
    updatedAt: 20,
  };
  const hubEnvelope = JSON.stringify({
    envConnectionId: 'local',
    hubSessionId: 'hub:s1',
    sessionKey: 'hub:s1',
    type: 'message.fast',
    ts: 20,
    payload: bare,
  });
  const connectorEnvelope = JSON.stringify({ id: '', type: 'message.fast', ts: 20, sessionKey: 'hub:s1', payload: bare });

  for (const raw of [hubEnvelope, connectorEnvelope, JSON.stringify(bare)]) {
    const unwrapped = unwrapFastFrame(raw);
    assert.ok(unwrapped);
    assert.equal(unwrapped.sessionKey, 'hub:s1');
    const applied = applyFastMessagePatch([], 'hub:s1', unwrapped.patch);
    assert.equal(applied.applied, true);
    assert.equal(applied.items[0]?.text, 'Hello');
  }

  assert.equal(unwrapFastFrame('not-json'), undefined);
  assert.equal(unwrapFastFrame(JSON.stringify({ payload: [1, 2, 3] })), undefined);
});

test('applyFastMessagePatch deduplicates recent identical/prefix messages with different IDs across fast and durable paths', () => {
  const durable: ChatMessage[] = [
    { id: 'durable-1', sessionKey: 's1', role: 'assistant', text: 'Hello world', createdAt: 1000 },
  ];
  const fastDup = applyFastMessagePatch(durable, 's1', {
    kind: 'snapshot',
    id: 'fast-temp-1',
    sessionKey: 's1',
    role: 'assistant',
    text: 'Hello world',
    textLength: 11,
    createdAt: 1005,
  });
  assert.equal(fastDup.items.length, 1);
  assert.equal(fastDup.items[0]?.text, 'Hello world');
});
