import assert from 'node:assert/strict';
import { mkdtempSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { prepareOwnedTempRoot, sweepStaleOwnedTempRoots } from './owned-temp-root.js';

test('sweepStaleOwnedTempRoots removes prior boot directories while preserving current bootId', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'aod-owned-tmp-'));
  try {
    const oldBoot = await prepareOwnedTempRoot(dir, 'boot-old-1');
    const currentBoot = await prepareOwnedTempRoot(dir, 'boot-current-2');
    assert.equal(existsSync(oldBoot.root), true);
    assert.equal(existsSync(currentBoot.root), true);

    const removed = await sweepStaleOwnedTempRoots(dir, currentBoot.bootId);
    assert.deepEqual(removed, ['boot-old-1']);
    assert.equal(existsSync(oldBoot.root), false);
    assert.equal(existsSync(currentBoot.root), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
