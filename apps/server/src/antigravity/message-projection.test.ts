import assert from 'node:assert/strict';
import test from 'node:test';
import { projectAntigravityUpdate } from './message-projection.js';

test('Antigravity text projection strips metadata and rejects oversized or malformed text', () => {
  assert.deepEqual(projectAntigravityUpdate({ sessionUpdate: 'agent_message_chunk',
    content: { type: 'text', text: '你好', _meta: 'synthetic-private' }, _meta: 'synthetic-private' }), {
    sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '你好' },
  });
  for (const text of [[], 1, null]) {
    assert.throws(() => projectAntigravityUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } }));
  }
  const oversized = projectAntigravityUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '好'.repeat(174763) } });
  assert.equal(oversized?.sessionUpdate, 'agent_message_chunk');
  assert.ok(oversized && 'content' in oversized && Buffer.byteLength(oversized.content.text) <= 524_288);
  for (const sessionUpdate of ['agent_thought_chunk', 'user_message_chunk', 'session_info_update', 'plan']) {
    assert.equal(projectAntigravityUpdate({ sessionUpdate, content: { type: 'text', text: 'synthetic-private' } }), undefined);
  }
  assert.equal(projectAntigravityUpdate({ sessionUpdate: 'agent_message_chunk',
    content: { type: 'image', data: 'synthetic-native-body' } }), undefined);
});

test('Antigravity tool projection whitelists metadata, not executable input or native output', () => {
  assert.deepEqual(projectAntigravityUpdate({ sessionUpdate: 'tool_call_update', toolCallId: 'synthetic-tool',
    status: 'failed', rawInput: 'synthetic-private', rawOutput: 'synthetic-private', content: ['synthetic-native-body'] }), {
    sessionUpdate: 'tool_call_update', toolCallId: 'synthetic-tool', status: 'failed',
  });
  assert.deepEqual(projectAntigravityUpdate({ sessionUpdate: 'tool_call_update', toolCallId: 'synthetic-tool',
    title: null, status: null, kind: null }), {
    sessionUpdate: 'tool_call_update', toolCallId: 'synthetic-tool',
  });
  assert.equal(projectAntigravityUpdate({ sessionUpdate: 'tool_call', toolCallId: '' }), undefined);
  const normalizedLong = projectAntigravityUpdate({ sessionUpdate: 'tool_call', toolCallId: 'synthetic-tool', title: '好'.repeat(171) });
  assert.equal(normalizedLong?.sessionUpdate, 'tool_call');
  assert.ok(normalizedLong && 'title' in normalizedLong && Buffer.byteLength(normalizedLong.title!) <= 512);
  const normalizedCtrl = projectAntigravityUpdate({ sessionUpdate: 'tool_call', toolCallId: 'synthetic-tool', title: 'synthetic\nprivate' });
  assert.equal(normalizedCtrl?.sessionUpdate, 'tool_call');
  assert.ok(normalizedCtrl && 'title' in normalizedCtrl && !/[\x00-\x1f\x7f]/.test(normalizedCtrl.title!));
  assert.deepEqual(projectAntigravityUpdate({ sessionUpdate: 'tool_call', toolCallId: 'synthetic-tool',
    title: ['Read'], status: 'queued_future', kind: 'native-exec' }), {
    sessionUpdate: 'tool_call', toolCallId: 'synthetic-tool', kind: 'other',
  });
  for (const invalid of [[], null, { sessionUpdate: [] }]) assert.throws(() => projectAntigravityUpdate(invalid));
});
