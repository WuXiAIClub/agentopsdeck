import test from 'node:test';
import assert from 'node:assert/strict';
import { readdir } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { discoverTests, resolveCoverageFlags, testArguments } from './run-source-tests.mjs';

const REPO_ROOT = resolve(import.meta.dirname, '..');

test('resolveCoverageFlags enables experimental test coverage when AOD_TEST_COVERAGE=1', () => {
  assert.deepEqual(resolveCoverageFlags({}), []);
  assert.deepEqual(resolveCoverageFlags({ AOD_TEST_COVERAGE: '0' }), []);
  assert.deepEqual(resolveCoverageFlags({ AOD_TEST_COVERAGE: '1' }), ['--experimental-test-coverage']);
  const args = testArguments('server', ['a.test.ts'], { AOD_TEST_COVERAGE: '1' });
  assert.ok(args.includes('--experimental-test-coverage'));
});

test('no orphan test files exist outside discovered src trees in apps/server and apps/web', async () => {
  const serverTests = await discoverTests(join(REPO_ROOT, 'apps/server/src'));
  const webTests = await discoverTests(join(REPO_ROOT, 'apps/web/src'));
  assert.ok(serverTests.length > 0, 'server tests should be discovered');
  assert.ok(webTests.length > 0, 'web tests should be discovered');

  for (const appDir of ['apps/server', 'apps/web']) {
    const entries = await readdir(join(REPO_ROOT, appDir), { withFileTypes: true });
    const rootOrphans = entries
      .filter((e) => e.isFile() && /\.test\.(ts|tsx|js|mjs)$/.test(e.name))
      .map((e) => e.name);
    assert.deepEqual(rootOrphans, [], `unexpected orphan test files in ${appDir}`);
  }
});
