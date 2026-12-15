import assert from 'node:assert/strict';
import test from 'node:test';
import { createAclCache, type AclIdentity } from './windows-acl-cache.js';

test('reuses positive ACL verification within TTL for unchanged file identity', () => {
  let checks = 0;
  let now = 1_000;
  const cache = createAclCache({
    identity: () => ({ dev: 1, ino: 42, ctimeMs: 500 }),
    check: () => { checks += 1; },
    now: () => now,
    ttlMs: 60_000,
  });

  cache('C:\\Users\\aod\\home');
  cache('c:\\users\\aod\\home');
  now += 59_999;
  cache('C:\\Users\\aod\\home');
  assert.equal(checks, 1);

  now += 1;
  cache('C:\\Users\\aod\\home');
  assert.equal(checks, 2);
});

test('invalidates immediately when inode or ctimeMs changes', () => {
  let checks = 0;
  let id: AclIdentity = { dev: 1, ino: 10, ctimeMs: 100 };
  const cache = createAclCache({
    identity: () => id,
    check: () => { checks += 1; },
    now: () => 1_000,
    ttlMs: 60_000,
  });

  cache('C:\\aod\\db');
  assert.equal(checks, 1);

  id = { dev: 1, ino: 11, ctimeMs: 100 };
  cache('C:\\aod\\db');
  assert.equal(checks, 2);

  id = { dev: 1, ino: 11, ctimeMs: 200 };
  cache('C:\\aod\\db');
  assert.equal(checks, 3);
});

test('never caches ACL check failures (fail-closed) and bounds cache size', () => {
  let checks = 0;
  let shouldFail = true;
  const cache = createAclCache({
    identity: (p) => ({ dev: 1, ino: p.length, ctimeMs: 1 }),
    check: () => {
      checks += 1;
      if (shouldFail) throw new Error('acl denied');
    },
    now: () => 1_000,
    ttlMs: 60_000,
    max: 3,
  });

  assert.throws(() => cache('C:\\a'), /acl denied/);
  assert.throws(() => cache('C:\\a'), /acl denied/);
  assert.equal(checks, 2);

  shouldFail = false;
  cache('C:\\p1');
  cache('C:\\p2');
  cache('C:\\p3');
  cache('C:\\p4');
  assert.equal(checks, 6);

  // p1 was evicted (max=3), so checking p1 again re-invokes check
  cache('C:\\p1');
  assert.equal(checks, 7);
});
