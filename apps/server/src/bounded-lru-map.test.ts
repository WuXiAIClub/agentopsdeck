import test from 'node:test';
import assert from 'node:assert/strict';
import { BoundedLruMap } from './bounded-lru-map.js';

test('BoundedLruMap evicts oldest entries and respects TTL (MEM-04)', () => {
  const cache = new BoundedLruMap<string, number>(2, 100);
  cache.set('a', 1, 0);
  cache.set('b', 2, 0);
  assert.equal(cache.get('a', 10), 1);
  cache.set('c', 3, 10);
  assert.equal(cache.get('b', 10), undefined);
  assert.equal(cache.get('a', 150), undefined);
});
