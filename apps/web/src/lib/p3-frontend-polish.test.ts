import test from 'node:test';
import assert from 'node:assert/strict';
import {
  computeReadableBubbleMaxWidthPx,
  createStableAttachmentKey,
  isShortVoiceRecording,
} from './p3-frontend-polish.js';

test('p3-frontend-polish clamps reading width, detects short recordings, and builds stable keys', () => {
  assert.equal(computeReadableBubbleMaxWidthPx(2000), 820);
  assert.equal(computeReadableBubbleMaxWidthPx(500), 420);
  assert.equal(isShortVoiceRecording(200), true);
  assert.equal(isShortVoiceRecording(600), false);
  assert.equal(createStableAttachmentKey('att-1', 'pic.png', 1024), 'att-1:pic.png:1024');
});
