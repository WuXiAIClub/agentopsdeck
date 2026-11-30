import assert from 'node:assert/strict';
import test from 'node:test';
import { extractUserInputMapItems } from './session-input-map.js';

test('extractUserInputMapItems extracts only root user messages in order with clamped previews and media fallback', () => {
  const longText = `  First\n\nline   ${'x'.repeat(220)}  `;
  const items = extractUserInputMapItems([
    { id: 'u1', role: 'user', text: longText, createdAt: 1000 },
    { id: 't1', role: 'tool', text: 'read_file', createdAt: 1100 },
    { id: 'a1', role: 'assistant', text: 'Done', createdAt: 1200 },
    { id: 'u-child', role: 'user', text: 'child prompt', createdAt: 1250, parentToolUseId: 't1' },
    { id: 'u-empty', role: 'user', text: '   ', createdAt: 1300 },
    { id: 'u2', role: 'user', text: '', createdAt: 1400, media: [{ type: 'image', name: 'a.png' }, { type: 'file', name: 'b.pdf' }] },
    { id: 'u3', role: 'user', text: 'Second question', createdAt: 1500, status: 'sent' },
  ], 'Attachment');

  assert.equal(items.length, 3);
  assert.equal(items[0]!.id, 'u1');
  assert.equal(items[0]!.index, 1);
  assert.equal(items[0]!.preview.startsWith('First line '), true);
  assert.equal(items[0]!.preview.endsWith('…'), true);
  assert.equal(items[0]!.preview.length, 180);

  assert.equal(items[1]!.id, 'u2');
  assert.equal(items[1]!.index, 2);
  assert.equal(items[1]!.preview, '[Attachment ×2]');
  assert.equal(items[1]!.mediaCount, 2);

  assert.equal(items[2]!.id, 'u3');
  assert.equal(items[2]!.index, 3);
  assert.equal(items[2]!.preview, 'Second question');
  assert.equal(items[2]!.status, 'sent');
});
