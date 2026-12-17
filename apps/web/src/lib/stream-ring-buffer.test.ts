import test from 'node:test';
import assert from 'node:assert/strict';
import { OverflowAwareRingBuffer } from './stream-ring-buffer.js';

test('OverflowAwareRingBuffer tracks dropped frames on slow consumers (STR-05..16)', () => {
  const buf = new OverflowAwareRingBuffer<number>(2);
  assert.equal(buf.push(1).overflowed, false);
  assert.equal(buf.push(2).overflowed, false);
  assert.equal(buf.push(3).overflowed, true);
  assert.deepEqual(buf.drain(), { items: [2, 3], dropped: 1 });
});
