import assert from 'node:assert/strict';
import test from 'node:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  buildReleaseNotes,
  bumpSemver,
  classifyCommit,
  compareSemver,
  computeNextPreviewTag,
  extractChangelogSection,
  insertChangelogEntry,
  isPreviewReleaseTag,
  isValidReleaseTag,
  parseSemver,
  prepareRelease,
  renderChangelogSection,
  syncAllVersionFiles,
  tagRelease,
} from './release.mjs';

function makeReleaseRepo(context, initialVersion = '1.0.0') {
  const root = mkdtempSync(join(tmpdir(), 'aod-release-test-'));
  context.after(() => rmSync(root, { recursive: true, force: true }));
  const git = (args) => execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  git(['init', '--initial-branch=main']);
  git(['config', 'user.name', 'WuXiAIClub']);
  git(['config', 'user.email', 'hi@wuxiaiclub.com']);

  for (const rel of ['package.json', 'packages/shared/package.json', 'apps/server/package.json', 'apps/web/package.json']) {
    mkdirSync(join(root, rel, '..'), { recursive: true });
    writeFileSync(join(root, rel), `${JSON.stringify({ name: rel, version: initialVersion }, null, 2)}\n`);
  }
  mkdirSync(join(root, 'packages/shared/src'), { recursive: true });
  writeFileSync(join(root, 'packages/shared/src/protocol.ts'), `export const AGENTOPSDECK_VERSION = '${initialVersion}';\n`);
  mkdirSync(join(root, 'docs/api'), { recursive: true });
  writeFileSync(join(root, 'docs/api/openapi.json'), `${JSON.stringify({ openapi: '3.1.0', info: { title: 'AgentOpsDeck API', version: initialVersion } }, null, 2)}\n`);
  git(['add', '.']);
  git(['commit', '-m', 'chore: initial release 1.0.0']);
  git(['tag', '-a', `v${initialVersion}`, '-m', `Release v${initialVersion}`]);
  return { root, git };
}

test('weekly release SemVer rules default to patch (1.0.x), with minor for milestone updates and major/rc for breaking generations', () => {
  assert.equal(bumpSemver('1.0.0').normalized, '1.0.1');
  assert.equal(bumpSemver('1.0.0', 'patch').normalized, '1.0.1');
  assert.equal(bumpSemver('1.0.1', 'patch').normalized, '1.0.2');
  assert.equal(bumpSemver('1.0.2', 'minor').normalized, '1.1.0');
  assert.equal(bumpSemver('1.1.0', 'patch').normalized, '1.1.1');
  assert.equal(bumpSemver('1.5.2', 'major').normalized, '2.0.0');
  assert.equal(bumpSemver('1.5.2', 'rc').normalized, '2.0.0-rc.1');
  assert.equal(bumpSemver('2.0.0-rc.1', 'rc').normalized, '2.0.0-rc.2');
  assert.equal(bumpSemver('2.0.0-rc.2', 'major').normalized, '2.0.0');

  assert.ok(compareSemver('1.1.0', '1.0.9') > 0);
  assert.ok(compareSemver('2.0.0', '2.0.0-rc.1') > 0);
  assert.equal(isValidReleaseTag('v1.0.1'), true);
  assert.equal(isValidReleaseTag('v1.1.0'), true);
  assert.equal(isValidReleaseTag('v2.0.0-rc.1'), true);
  assert.equal(isValidReleaseTag('v1.0.4.001'), true);
  assert.equal(isValidReleaseTag('v1.0.4-preview.20261207.1'), true);
  assert.equal(isValidReleaseTag('1.0.1'), false);
  assert.equal(isValidReleaseTag('v1.0.1-nightly.1'), false);
  assert.equal(parseSemver('not-a-version'), null);

  assert.equal(bumpSemver('1.0.3', 'preview').normalized, '1.0.4.001');
  assert.equal(bumpSemver('1.0.4.001', 'preview').normalized, '1.0.4.002');
  assert.equal(isPreviewReleaseTag('v1.0.4.001'), true);
  assert.equal(isPreviewReleaseTag('v1.0.4'), false);
  assert.ok(compareSemver('1.0.4', '1.0.4.002') > 0);
  assert.ok(compareSemver('1.0.4.002', '1.0.4.001') > 0);

  const firstPreview = computeNextPreviewTag({ currentVersion: '1.0.3', existingTags: ['v1.0.3'] });
  assert.equal(firstPreview.tag, 'v1.0.4.001');
  const nextPreview = computeNextPreviewTag({
    currentVersion: '1.0.3',
    existingTags: ['v1.0.3', 'v1.0.4.001', 'v1.0.4.002'],
  });
  assert.equal(nextPreview.tag, 'v1.0.4.003');
  const overridePreview = computeNextPreviewTag({
    currentVersion: '1.0.3',
    existingTags: ['v1.1.0.004'],
    baseVersionOverride: '1.1.0',
  });
  assert.equal(overridePreview.tag, 'v1.1.0.005');
});

test('classifyCommit categorizes features, fixes, improvements, security, breaking changes and ignores release prep', () => {
  assert.equal(classifyCommit('feat(web): add session hub card (#22)').category, 'features');
  assert.equal(classifyCommit('polish(web): compact git status hero (#22)').category, 'improvements');
  assert.equal(classifyCommit('fix(web): restore api.gitAccounts (#30)').category, 'fixes');
  assert.equal(classifyCommit('fix(security): resolve all 47 open CodeQL alerts (#26)').category, 'security');
  assert.equal(classifyCommit('feat(protocol)!: bump connector v2 (#99)').category, 'breaking');
  assert.equal(classifyCommit('feat(api): drop legacy route', 'BREAKING CHANGE: old route removed').category, 'breaking');
  assert.equal(classifyCommit('chore(release): prepare v1.1.0').category, 'ignore');
});

test('prepareRelease synchronizes all 5 version files, renders bilingual changelogs idempotently, and skips empty weeks', (context) => {
  const { root, git } = makeReleaseRepo(context, '1.0.0');

  // Empty week with no commits since v1.0.0 is skipped cleanly.
  const skipped = prepareRelease({ root, date: '2026-12-04', syncReview: false });
  assert.equal(skipped.skipped, true);
  assert.equal(skipped.reason, 'no_changes_since_last_tag');

  // Add realistic weekly commits.
  writeFileSync(join(root, 'feature.txt'), 'a\n');
  git(['add', 'feature.txt']);
  git(['commit', '-m', 'feat(web): add multi-session switcher card (#22)']);

  writeFileSync(join(root, 'security.txt'), 'b\n');
  git(['add', 'security.txt']);
  git(['commit', '-m', 'fix(security): resolve CodeQL alerts (#26)']);

  // Dry run defaults to patch (1.0.0 -> 1.0.1) and does not mutate files.
  const preview = prepareRelease({ root, date: '2026-12-04', dryRun: true, syncReview: false });
  assert.equal(preview.skipped, false);
  assert.equal(preview.version, '1.0.1');
  assert.equal(preview.tag, 'v1.0.1');
  assert.equal(JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).version, '1.0.0');

  // Real prepare updates all 5 version files and both EN/ZH-CN changelogs.
  const prepared = prepareRelease({ root, date: '2026-12-04', syncReview: false });
  assert.equal(prepared.version, '1.0.1');
  assert.equal(prepared.commitCount, 2);
  for (const rel of ['package.json', 'packages/shared/package.json', 'apps/server/package.json', 'apps/web/package.json']) {
    assert.equal(JSON.parse(readFileSync(join(root, rel), 'utf8')).version, '1.0.1');
  }
  assert.match(readFileSync(join(root, 'packages/shared/src/protocol.ts'), 'utf8'), /AGENTOPSDECK_VERSION = '1\.0\.1'/);

  const enLog = readFileSync(join(root, 'CHANGELOG.md'), 'utf8');
  const zhLog = readFileSync(join(root, 'CHANGELOG.zh-CN.md'), 'utf8');
  assert.match(enLog, /## \[1\.0\.1\] - 2026-12-04/);
  assert.match(enLog, /### Features/);
  assert.match(enLog, /### Security/);
  assert.match(enLog, /v1\.0\.0\.\.\.v1\.0\.1/);
  assert.match(zhLog, /## \[1\.0\.1\] - 2026-12-04/);
  assert.match(zhLog, /### 新增功能/);
  assert.match(zhLog, /### 安全加固/);

  // Re-running prepare for the same version replaces the section cleanly without duplicating headings.
  const second = renderChangelogSection({
    version: '1.0.1',
    date: '2026-12-04',
    previousTag: 'v1.0.0',
    commits: [{ sha: 'abcdef1', subject: 'feat(web): updated summary', body: '' }],
    locale: 'en',
  });
  const replaced = insertChangelogEntry(enLog, second, '1.0.1');
  assert.equal((replaced.match(/## \[1\.0\.1\]/g) ?? []).length, 1);

  const extracted = buildReleaseNotes({ root, version: '1.0.1' });
  assert.ok(extracted.includes('### Features'));
  assert.ok(extracted.includes('### 新增功能'));
  assert.equal(extractChangelogSection(enLog, '9.9.9'), null);

  // Commit release prep and create annotated tag v1.0.1.
  git(['add', '.']);
  git(['commit', '-m', 'chore(release): prepare v1.0.1']);
  const tagged = tagRelease({ root, version: '1.0.1', push: false });
  assert.equal(tagged.tag, 'v1.0.1');
  assert.equal(git(['tag', '--list', 'v1.0.1']), 'v1.0.1');
  assert.throws(() => tagRelease({ root, version: '1.0.1', push: false }), /already exists/);
});

test('syncAllVersionFiles keeps workspace manifests and protocol version aligned', (context) => {
  const { root } = makeReleaseRepo(context, '1.0.0');
  const changed = syncAllVersionFiles(root, '1.2.0');
  assert.equal(changed.length, 6);
  assert.deepEqual(syncAllVersionFiles(root, '1.2.0'), []);
});

test('stable prepare ignores newer dev preview tags and anchors on the reachable stable tag', (context) => {
  const { root, git } = makeReleaseRepo(context, '1.0.5');
  writeFileSync(join(root, 'fix.txt'), 'fix\n');
  git(['add', 'fix.txt']);
  git(['commit', '-m', 'fix(web): main-only fix (#145)']);
  git(['checkout', '-b', 'dev']);
  writeFileSync(join(root, 'feat.txt'), 'feat\n');
  git(['add', 'feat.txt']);
  git(['commit', '-m', 'feat(web): dev-only feature (#159)']);
  git(['tag', '-a', 'v1.0.6.001', '-m', 'Preview release v1.0.6.001']);
  git(['checkout', 'main']);
  const result = prepareRelease({ root, bump: 'patch', date: '2026-12-18', dryRun: false, syncReview: false });
  assert.equal(result.skipped, false);
  assert.equal(result.previousTag, 'v1.0.5');
  assert.equal(result.commitCount, 1);
  assert.ok(result.changedFiles.includes('docs/api/openapi.json'));
});
