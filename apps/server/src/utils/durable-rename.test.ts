import assert from 'node:assert/strict';
import test from 'node:test';
import { durableRename, durableRenameSync } from './durable-rename.js';

test('durableRename retries transient EBUSY/EPERM on win32 and succeeds', async () => {
  let calls = 0;
  await durableRename('a', 'b', {
    platform: 'win32',
    attempts: 4,
    renameFn: async () => {
      calls += 1;
      if (calls < 3) throw Object.assign(new Error('busy'), { code: 'EBUSY' });
    },
  });
  assert.equal(calls, 3);
});

test('durableRename does not retry on linux or on ENOENT', async () => {
  let linuxCalls = 0;
  await assert.rejects(
    durableRename('a', 'b', {
      platform: 'linux',
      renameFn: async () => {
        linuxCalls += 1;
        throw Object.assign(new Error('busy'), { code: 'EBUSY' });
      },
    }),
    /busy/,
  );
  assert.equal(linuxCalls, 1);

  let enoentCalls = 0;
  await assert.rejects(
    durableRename('a', 'b', {
      platform: 'win32',
      renameFn: async () => {
        enoentCalls += 1;
        throw Object.assign(new Error('missing'), { code: 'ENOENT' });
      },
    }),
    /missing/,
  );
  assert.equal(enoentCalls, 1);
});

test('durableRenameSync retries transient EACCES on win32', () => {
  let calls = 0;
  durableRenameSync('a', 'b', {
    platform: 'win32',
    attempts: 3,
    renameFn: () => {
      calls += 1;
      if (calls < 2) throw Object.assign(new Error('access'), { code: 'EACCES' });
    },
  });
  assert.equal(calls, 2);
});
