import assert from 'node:assert/strict';
import test from 'node:test';
import { formatBytes, formatDateTime, formatRelativeTime } from './format.js';

test('formatBytes formats IEC byte units cleanly', () => {
  assert.equal(formatBytes(0), '0 B');
  assert.equal(formatBytes(512), '512 B');
  assert.equal(formatBytes(1536, 'en'), '1.5 KB');
  assert.equal(formatBytes(1024 * 1024 * 2.5, 'en'), '2.5 MB');
  assert.equal(formatBytes(-5), '0 B');
});

test('formatRelativeTime and formatDateTime follow the requested locale', () => {
  const now = 1_700_000_000_000;
  assert.match(formatRelativeTime(now - 120_000, 'en', now), /2 minutes ago/);
  assert.match(formatRelativeTime(now - 120_000, 'zh-CN', now), /2分钟前/);
  assert.ok(formatDateTime(now, 'en').length > 0);
  assert.equal(formatDateTime(Number.NaN, 'en'), '');
});
