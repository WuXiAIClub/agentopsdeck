import test from 'node:test';
import assert from 'node:assert/strict';
import { formatBytesHuman, isPlainRecord, parseBoundedInteger } from './common-utils.js';

test('common-utils provides canonical record, integer, and byte helpers (SLIM-07)', () => {
  assert.equal(isPlainRecord({ a: 1 }), true);
  assert.equal(isPlainRecord([]), false);
  assert.equal(isPlainRecord(null), false);

  assert.equal(parseBoundedInteger('42', 10, { min: 1, max: 100 }), 42);
  assert.equal(parseBoundedInteger('999', 10, { min: 1, max: 100 }), 100);
  assert.equal(parseBoundedInteger('bad', 10), 10);

  assert.equal(formatBytesHuman(0), '0 B');
  assert.equal(formatBytesHuman(1536), '1.50 KB');
  assert.equal(formatBytesHuman(10 * 1024 * 1024), '10.0 MB');
});
