import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { selectSourceShard } from './github-source-tests.mjs';
import { discoverTests } from './run-source-tests.mjs';
import { fileURLToPath } from 'node:url';

test('GitHub source shards cover every backend test exactly once', async () => {
  const files = await discoverTests(fileURLToPath(new URL('../apps/server/src', import.meta.url)));
  const selected = Array.from({ length: 12 }, (_, index) => selectSourceShard(files, index + 1, 12));
  assert.deepEqual(selected.flat().sort(), [...files].sort());
  assert.equal(new Set(selected.flat()).size, files.length);
  assert.throws(() => selectSourceShard(files, 0, 12));
  assert.throws(() => selectSourceShard(files, 13, 12));
  assert.throws(() => selectSourceShard(['same', 'same'], 1, 1));
});

test('GitHub CI is hosted, pinned, read-only and runs security/i18n/API/full-source tests', () => {
  const text = readFileSync(new URL('../.github/workflows/ci.yml', import.meta.url), 'utf8');
  assert.match(text, /contents: read/);
  assert.match(text, /persist-credentials: false/);
  assert.equal((text.match(/uses: actions\/[\w-]+@[a-f0-9]{40}\b/g) ?? []).length, 6);
  assert.match(text, /dev-fast-check:/);
  assert.doesNotMatch(text, /self-hosted|secrets\.|git push|systemctl|wrangler|deploy|upload-artifact/);
  for (const command of ['pnpm check:security', 'pnpm check:i18n', 'pnpm check:api', 'pnpm check:review', 'node scripts/run-script-tests.mjs', 'node scripts/run-source-tests.mjs web', 'node scripts/github-source-tests.mjs']) assert.ok(text.includes(command), command);
  assert.match(text, /shard: \[1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12\]/);
  assert.match(text, /fail-fast: false/);
  assert.ok(text.indexOf('pnpm audit --prod --audit-level=high') > text.indexOf('node scripts/run-source-tests.mjs web'));
  assert.match(text, /NODE_ENV: development/);
  assert.ok(text.includes('pnpm audit --audit-level=high'));
  const mirror = readFileSync(new URL('../.gitlab-ci.yml', import.meta.url), 'utf8');
  assert.doesNotMatch(mirror, /tags:|environment:|secrets\.|systemctl|git push|HTTP_PROXY/);
  assert.ok(mirror.includes('pnpm audit --prod --audit-level=high'));
  assert.ok(mirror.includes('pnpm audit --audit-level=high'));
  assert.match(mirror, /NODE_ENV: development/);
  assert.ok(mirror.includes('pnpm --workspace-concurrency=1 -r typecheck'));
  assert.ok(mirror.includes('pnpm check:review'));
});

test('release-prepare and preview-release workflows stage changedFiles and dispatch downstream workflows', () => {
  const rp = readFileSync(new URL('../.github/workflows/release-prepare.yml', import.meta.url), 'utf8');
  assert.doesNotMatch(rp, /git add package\.json/);
  assert.match(rp, /steps\.prepare\.outputs\.files/);
  assert.match(rp, /git add -- \$RELEASE_FILES/);
  assert.match(rp, /actions: write/);
  assert.match(rp, /gh workflow run ci\.yml --ref "\$RELEASE_BRANCH"/);
  assert.match(rp, /::notice title=Weekly release skipped::/);

  const pr = readFileSync(new URL('../.github/workflows/preview-release.yml', import.meta.url), 'utf8');
  assert.match(pr, /actions: write/);
  assert.match(pr, /gh workflow run release\.yml --ref dev -f tag="\$TAG"/);
});

test('release.yml refuses to overwrite already-published GitHub Release assets', () => {
  const rel = readFileSync(new URL('../.github/workflows/release.yml', import.meta.url), 'utf8');
  assert.doesNotMatch(rel, /--clobber/);
  assert.match(rel, /refusing to overwrite published immutable assets/);
});
