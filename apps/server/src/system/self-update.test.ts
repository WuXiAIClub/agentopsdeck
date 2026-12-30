import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  compareReleaseTags,
  isNewerReleaseTag,
  isPreviewReleaseTag,
  isSafeGitBranchName,
  parseAodSelfUpdateApplyRequest,
  parseAodSelfUpdateCheckRequest,
  parseReleaseTag,
  selectLatestReleaseTag,
  selectLatestReleaseTagForChannel,
} from '@agentopsdeck/shared';
import { loadConfig } from '../config.js';
import {
  AodSelfUpdateError,
  AodSelfUpdateService,
  ensureBuildNodeOptions,
  filteredCommandEnv,
  parseLsRemoteTags,
  type SelfUpdateCommandResult,
} from './self-update.js';

function createTempDir() {
  return mkdtempSync(join(tmpdir(), 'aod-self-update-test-'));
}

test('self-update request and branch validators reject unsafe refs and unknown fields', () => {
  assert.equal(isSafeGitBranchName('main'), true);
  assert.equal(isSafeGitBranchName('release/1.0'), true);
  assert.equal(isSafeGitBranchName('-evil'), false);
  assert.equal(isSafeGitBranchName('main..other'), false);
  assert.equal(isSafeGitBranchName('main.lock'), false);
  assert.equal(isSafeGitBranchName(''), false);

  assert.deepEqual(parseAodSelfUpdateApplyRequest(undefined), {});
  assert.deepEqual(parseAodSelfUpdateApplyRequest({ branch: 'main', dryRun: true, skipInstall: false, restart: false }), {
    branch: 'main',
    dryRun: true,
    skipInstall: false,
    restart: false,
  });
  assert.equal(parseAodSelfUpdateApplyRequest({ branch: '--upload-pack=bad' }), undefined);
  assert.equal(parseAodSelfUpdateApplyRequest({ extra: true }), undefined);
  assert.equal(parseAodSelfUpdateApplyRequest({ dryRun: 'yes' }), undefined);
});

test('loadConfig validates AOD_SELF_UPDATE_* environment variables', () => {
  const dir = createTempDir();
  try {
    const cfg = loadConfig({
      HOME: dir,
      AOD_SELF_UPDATE_ENABLED: 'true',
      AOD_SELF_UPDATE_REPO_DIR: dir,
      AOD_SELF_UPDATE_REMOTE: 'origin',
      AOD_SELF_UPDATE_BRANCH: 'main',
      AOD_SELF_UPDATE_RELEASES_DIR: join(dir, 'releases'),
      AOD_SELF_UPDATE_CURRENT_SYMLINK: join(dir, 'releases', 'current'),
      AOD_SELF_UPDATE_SYSTEMD_UNIT: 'agentopsdeck.service',
      AOD_SELF_UPDATE_IGNORE_SCRIPTS: 'true',
      AOD_SELF_UPDATE_AUTO_CHECK_MINUTES: '15',
    });
    assert.equal(cfg.selfUpdate.enabled, true);
    assert.equal(cfg.selfUpdate.repoDir, dir);
    assert.equal(cfg.selfUpdate.remote, 'origin');
    assert.equal(cfg.selfUpdate.branch, 'main');
    assert.equal(cfg.selfUpdate.systemdUnit, 'agentopsdeck.service');
    assert.equal(cfg.selfUpdate.ignoreScripts, true);
    assert.equal(cfg.selfUpdate.autoCheckIntervalMs, 15 * 60_000);

    assert.throws(() => loadConfig({ HOME: dir, AOD_SELF_UPDATE_REPO_DIR: 'relative/path' }), /absolute path/);
    assert.throws(() => loadConfig({ HOME: dir, AOD_SELF_UPDATE_SYSTEMD_UNIT: 'bad unit; rm -rf /' }), /\*\.service unit name|service name or launchd label/);
    assert.throws(() => loadConfig({ HOME: dir, AOD_SELF_UPDATE_BRANCH: '../escape' }), /branch/);
    assert.throws(() => loadConfig({ HOME: dir, AOD_SELF_UPDATE_AUTO_CHECK_MINUTES: '-5' }), /0 and 1440/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('AodSelfUpdateService fails closed when disabled and checks remote commits cleanly', async () => {
  const dir = createTempDir();
  try {
    const disabled = new AodSelfUpdateService({
      config: {
        enabled: false,
        repoDir: undefined,
        remote: 'origin',
        branch: 'main',
        releasesDir: undefined,
        currentSymlink: undefined,
        systemdUnit: undefined,
        stateFile: join(dir, 'disabled-state.json'),
        ignoreScripts: false,
        autoCheckIntervalMs: 0,
      },
    });
    assert.equal(disabled.snapshot().configured, false);
    await assert.rejects(() => disabled.check(), (err: unknown) => err instanceof AodSelfUpdateError && err.status === 409);
    assert.throws(() => disabled.startUpdate(), (err: unknown) => err instanceof AodSelfUpdateError && err.status === 409);

    const calls: Array<{ file: string; args: string[] }> = [];
    const service = new AodSelfUpdateService({
      config: {
        enabled: true,
        repoDir: dir,
        remote: 'origin',
        branch: 'main',
        releasesDir: undefined,
        currentSymlink: undefined,
        systemdUnit: undefined,
        stateFile: join(dir, 'state.json'),
        ignoreScripts: false,
        autoCheckIntervalMs: 0,
      },
      currentVersion: '1.0.0',
      currentRevision: '1111111',
      verifyRepoDir: () => true,
      runCommand: async ({ file, args }): Promise<SelfUpdateCommandResult> => {
        calls.push({ file, args });
        const joined = args.join(' ');
        if (joined.includes('rev-parse HEAD')) return { stdout: '1111111111111111111111111111111111111111\n', stderr: '' };
        if (joined.includes('rev-parse origin/main')) return { stdout: '2222222222222222222222222222222222222222\n', stderr: '' };
        if (joined.includes('rev-list')) return { stdout: '0\t2\n', stderr: '' };
        if (joined.includes('log')) {
          return {
            stdout: [
              '2222222222222222222222222222222222222222\x1f2222222\x1ffeat: latest commit\x1f2026-12-03T01:00:00Z',
              '3333333333333333333333333333333333333333\x1f3333333\x1ffix: earlier commit\x1f2026-12-03T00:00:00Z',
            ].join('\n'),
            stderr: '',
          };
        }
        return { stdout: '', stderr: '' };
      },
    });

    const checked = await service.check();
    assert.equal(checked.configured, true);
    assert.equal(checked.behindCount, 2);
    assert.equal(checked.aheadCount, 0);
    assert.equal(checked.upToDate, false);
    assert.equal(checked.commits?.length, 2);
    assert.equal(checked.commits?.[0]?.shortHash, '2222222');
    assert.equal(checked.workingTreeDirty, false);
    assert.equal(calls.some(call => call.file === 'git' && call.args.includes('core.hooksPath=/dev/null')), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('AodSelfUpdateService runs pull, install fallback, build, release staging, symlink swap, restart, and startup reconciliation', async () => {
  const dir = createTempDir();
  const stateFile = join(dir, 'self-update-state.json');
  const releasesDir = join(dir, 'releases');
  const currentSymlink = join(releasesDir, 'current');
  const calls: string[] = [];
  let swapped: { target: string; link: string } | undefined;
  let restartedUnit: string | undefined;
  let installAttempt = 0;

  try {
    const service = new AodSelfUpdateService({
      config: {
        enabled: true,
        repoDir: dir,
        remote: 'origin',
        branch: 'main',
        releasesDir,
        currentSymlink,
        systemdUnit: 'agentopsdeck.service',
        stateFile,
        ignoreScripts: false,
        autoCheckIntervalMs: 0,
      },
      currentVersion: '1.0.0',
      currentRevision: 'aaaaaaa',
      now: () => 1_700_000_000_000,
      verifyRepoDir: () => true,
      runCommand: async ({ file, args }) => {
        calls.push(`${file} ${args.join(' ')}`);
        if (file === 'git' && args.includes('--abbrev-ref')) return { stdout: 'main\n', stderr: '' };
        if (file === 'git' && args.includes('rev-parse') && args.includes('HEAD')) return { stdout: 'bbbbbbb1234567890\n', stderr: '' };
        if (file === 'pnpm' && args[0] === 'install') {
          installAttempt += 1;
          if (installAttempt === 1) {
            const err = Object.assign(new Error('gyp failed'), { stderr: 'gyp ERR! not found: make' });
            throw err;
          }
        }
        return { stdout: '', stderr: '' };
      },
      stageRelease: async ({ destination }) => ({ destination, files: 42 }),
      swapSymlink: (target, link) => { swapped = { target, link }; },
      scheduleRestart: unit => { restartedUnit = unit; },
    });

    const started = service.startUpdate();
    assert.equal(started.accepted, true);
    assert.throws(() => service.startUpdate(), (err: unknown) => err instanceof AodSelfUpdateError && err.status === 409);

    await service.waitForIdle();
    const snap = service.snapshot();
    assert.equal(snap.phase, 'restarting');
    assert.equal(snap.targetCommit, 'bbbbbbb1234567890');
    assert.equal(installAttempt, 2);
    assert.equal(calls.some(line => line.includes('pnpm install --frozen-lockfile --prod=false --ignore-scripts')), true);
    assert.equal(calls.some(line => line.includes('pnpm --workspace-concurrency=1 -r build')), true);
    assert.equal(swapped?.link, currentSymlink);
    assert.equal(restartedUnit, 'agentopsdeck.service');

    // Simulate process restart on the new revision -> reconciles to succeeded.
    const restartedService = new AodSelfUpdateService({
      config: {
        enabled: true,
        repoDir: dir,
        remote: 'origin',
        branch: 'main',
        releasesDir,
        currentSymlink,
        systemdUnit: 'agentopsdeck.service',
        stateFile,
        ignoreScripts: false,
        autoCheckIntervalMs: 0,
      },
      currentVersion: '1.0.0',
      currentRevision: 'bbbbbbb',
      verifyRepoDir: () => true,
    });
    assert.equal(restartedService.snapshot().phase, 'succeeded');
    assert.equal(restartedService.snapshot().upToDate, true);

    // Simulate restart on an unexpected revision -> reconciles to failed.
    writeFileSync(stateFile, JSON.stringify({ phase: 'restarting', targetCommit: 'ccccccc999', logs: [] }));
    const mismatchedService = new AodSelfUpdateService({
      config: {
        enabled: true,
        repoDir: dir,
        remote: 'origin',
        branch: 'main',
        releasesDir,
        currentSymlink,
        systemdUnit: 'agentopsdeck.service',
        stateFile,
        ignoreScripts: false,
        autoCheckIntervalMs: 0,
      },
      currentVersion: '1.0.0',
      currentRevision: 'bbbbbbb',
      verifyRepoDir: () => true,
    });
    assert.equal(mismatchedService.snapshot().phase, 'failed');
    assert.match(mismatchedService.snapshot().error ?? '', /instead of expected ccccccc/);
    assert.match(readFileSync(stateFile, 'utf8'), /"phase": "failed"/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('AodSelfUpdateService refuses to overwrite a dirty git working tree', async () => {
  const dir = createTempDir();
  try {
    const service = new AodSelfUpdateService({
      config: {
        enabled: true,
        repoDir: dir,
        remote: 'origin',
        branch: 'main',
        releasesDir: undefined,
        currentSymlink: undefined,
        systemdUnit: undefined,
        stateFile: join(dir, 'dirty-state.json'),
        ignoreScripts: false,
        autoCheckIntervalMs: 0,
      },
      verifyRepoDir: () => true,
      runCommand: async ({ args }) => {
        if (args.includes('--porcelain')) return { stdout: ' M apps/web/src/main.tsx\n', stderr: '' };
        return { stdout: '', stderr: '' };
      },
    });
    service.startUpdate();
    await service.waitForIdle();
    const snap = service.snapshot();
    assert.equal(snap.phase, 'failed');
    assert.equal(snap.workingTreeDirty, true);
    assert.match(snap.error ?? '', /uncommitted changes/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('release-tag helpers parse semver tags, ignore non-semver refs, and only flag newer tags', () => {
  assert.equal(compareReleaseTags('v1.2.0', 'v1.1.9'), 1);
  assert.equal(compareReleaseTags('v1.0.0', '1.0.0'), 0);
  assert.equal(compareReleaseTags('v1.0.0', 'v1.0.0-rc.1'), 1);
  assert.equal(isNewerReleaseTag('v1.0.1', '1.0.0'), true);
  assert.equal(isNewerReleaseTag('v1.0.0', '1.0.0'), false);
  assert.equal(isNewerReleaseTag('v0.9.9', '1.0.0'), false);

  const parsed = parseLsRemoteTags([
    '1111111111111111111111111111111111111111\trefs/tags/v1.0.0',
    '2222222222222222222222222222222222222222\trefs/tags/v1.1.0',
    '3333333333333333333333333333333333333333\trefs/tags/v1.1.0^{}',
    '4444444444444444444444444444444444444444\trefs/tags/nightly-20261203',
  ].join('\n'));
  const latest = selectLatestReleaseTag(parsed);
  assert.equal(latest?.tag, 'v1.1.0');
  assert.equal(latest?.commit, '3333333333333333333333333333333333333333');
});

test('AodSelfUpdateService auto-check tracks newer release tags without flagging commit-only changes', async () => {
  const dir = createTempDir();
  try {
    let remoteTagsOutput = '1111111111111111111111111111111111111111\trefs/tags/v1.0.0\n';
    const service = new AodSelfUpdateService({
      config: {
        enabled: true,
        repoDir: dir,
        remote: 'origin',
        branch: 'main',
        releasesDir: undefined,
        currentSymlink: undefined,
        systemdUnit: undefined,
        stateFile: join(dir, 'tag-state.json'),
        ignoreScripts: false,
        autoCheckIntervalMs: 0,
      },
      currentVersion: '1.0.0',
      currentRevision: '1111111',
      now: () => 1_700_000_000_000,
      verifyRepoDir: () => true,
      runCommand: async ({ args }): Promise<SelfUpdateCommandResult> => {
        const joined = args.join(' ');
        if (joined.includes('tag --points-at HEAD')) return { stdout: 'v1.0.0\n', stderr: '' };
        if (joined.includes('ls-remote --tags')) return { stdout: remoteTagsOutput, stderr: '' };
        if (joined.includes('merge-base --is-ancestor')) throw new Error('not ancestor');
        if (joined.includes('rev-parse HEAD')) return { stdout: '1111111111111111111111111111111111111111\n', stderr: '' };
        if (joined.includes('rev-parse origin/main')) return { stdout: '2222222222222222222222222222222222222222\n', stderr: '' };
        if (joined.includes('rev-list')) return { stdout: '0\t3\n', stderr: '' };
        return { stdout: '', stderr: '' };
      },
    });

    // New commits exist on main (behindCount=3), but no newer tag -> hasNewReleaseTag stays false
    const checkedSameTag = await service.check();
    assert.equal(checkedSameTag.behindCount, 3);
    assert.equal(checkedSameTag.currentTag, 'v1.0.0');
    assert.equal(checkedSameTag.latestTag, 'v1.0.0');
    assert.equal(checkedSameTag.hasNewReleaseTag, false);

    // Publish a newer release tag -> checkReleaseTags flags hasNewReleaseTag=true
    remoteTagsOutput += '9999999999999999999999999999999999999999\trefs/tags/v1.0.1\n';
    const checkedNewTag = await service.checkReleaseTags();
    assert.equal(checkedNewTag.latestTag, 'v1.0.1');
    assert.equal(checkedNewTag.latestTagCommit, '9999999999999999999999999999999999999999');
    assert.equal(checkedNewTag.hasNewReleaseTag, true);
    assert.equal(checkedNewTag.lastAutoCheckedAt, 1_700_000_000_000);
    service.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('AodSelfUpdateService retries deferred startup auto-resume passes until sessions recover', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'aod-self-update-resume-retry-'));
  try {
    const stateFile = join(dir, 'self-update-state.json');
    const resumeLedgerFile = join(dir, '.agentopsdeck-restart-resume.json');
    writeFileSync(resumeLedgerFile, JSON.stringify({
      version: 1,
      createdAt: Date.now(),
      jobId: 'job-retry',
      targetCommit: 'abc1234',
      entries: [
        { sessionKey: 'codex:retry-1', runtime: 'codex', title: 'Retry Session', interruptedAt: Date.now(), jobId: 'job-retry' },
      ],
    }, null, 2));

    const baseConfig = loadConfig({ HOME: dir });
    let attempts = 0;
    const resumedKeys: string[] = [];
    const service = new AodSelfUpdateService({
      config: {
        ...baseConfig.selfUpdate,
        enabled: true,
        repoDir: dir,
        stateFile,
        resumeLedgerFile,
        autoCheckIntervalMs: 0,
      },
      verifyRepoDir: () => true,
      resumeStartupDelayMs: 15,
      resumeRetryIntervalMs: 20,
      resumeMaxAttempts: 5,
      resumeSession: async (entry) => {
        attempts += 1;
        if (attempts < 3) return false;
        resumedKeys.push(entry.sessionKey);
        return true;
      },
    });

    const deadline = Date.now() + 2_000;
    while ((resumedKeys.length === 0 || !service.snapshot().resumedSessions?.length || existsSync(resumeLedgerFile)) && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 15));
    }
    assert.equal(attempts, 3);
    assert.deepEqual(resumedKeys, ['codex:retry-1']);
    assert.deepEqual(service.snapshot().resumedSessions, ['codex:retry-1']);
    assert.equal(existsSync(resumeLedgerFile), false);
    service.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('ensureBuildNodeOptions raises low max-old-space-size while preserving higher limits and other flags', () => {
  assert.equal(ensureBuildNodeOptions(undefined), '--max-old-space-size=2048');
  assert.equal(ensureBuildNodeOptions('--max-old-space-size=768'), '--max-old-space-size=2048');
  assert.equal(ensureBuildNodeOptions('--enable-source-maps --max-old-space-size=512'), '--enable-source-maps --max-old-space-size=2048');
  assert.equal(ensureBuildNodeOptions('--enable-source-maps --max-old-space-size=4096'), '--enable-source-maps --max-old-space-size=4096');
  assert.equal(ensureBuildNodeOptions('--trace-warnings'), '--trace-warnings --max-old-space-size=2048');
});

test('AodSelfUpdateService keeps upToDate=false when running revision lags checked-out commit and overrides NODE_OPTIONS for build', async () => {
  const dir = createTempDir();
  try {
    let capturedBuildNodeOptions: string | undefined;
    const service = new AodSelfUpdateService({
      config: {
        enabled: true,
        repoDir: dir,
        remote: 'origin',
        branch: 'main',
        releasesDir: undefined,
        currentSymlink: undefined,
        systemdUnit: undefined,
        stateFile: join(dir, 'build-mem-state.json'),
        ignoreScripts: true,
        autoCheckIntervalMs: 0,
      },
      currentVersion: '1.0.0',
      currentRevision: '8a8fcc2',
      verifyRepoDir: () => true,
      runCommand: async ({ file, args, envOverrides }): Promise<SelfUpdateCommandResult> => {
        const joined = args.join(' ');
        if (joined.includes('rev-parse HEAD')) return { stdout: '1ccc072cbec8e40e6f7047297887bdee24645fdf\n', stderr: '' };
        if (joined.includes('rev-parse origin/main')) return { stdout: '1ccc072cbec8e40e6f7047297887bdee24645fdf\n', stderr: '' };
        if (joined.includes('rev-parse --abbrev-ref HEAD')) return { stdout: 'main\n', stderr: '' };
        if (joined.includes('rev-list')) return { stdout: '0\t0\n', stderr: '' };
        if (file === 'pnpm' && args.includes('build')) {
          capturedBuildNodeOptions = envOverrides?.NODE_OPTIONS;
          throw new Error('simulated build OOM');
        }
        return { stdout: '', stderr: '' };
      },
    });

    const checked = await service.check();
    assert.equal(checked.behindCount, 0);
    assert.equal(checked.upToDate, false);

    service.startUpdate();
    await service.waitForIdle();
    const failed = service.snapshot();
    assert.equal(failed.phase, 'failed');
    assert.equal(failed.upToDate, false);
    assert.match(capturedBuildNodeOptions ?? '', /--max-old-space-size=2048/);
    service.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('release channels: config, 4-segment preview tags, and switching between stable (main) and preview (dev)', async () => {
  const dir = createTempDir();
  try {
    const previewCfg = loadConfig({
      HOME: dir,
      AOD_SELF_UPDATE_ENABLED: 'true',
      AOD_SELF_UPDATE_REPO_DIR: dir,
      AOD_SELF_UPDATE_CHANNEL: 'preview',
    });
    assert.equal(previewCfg.selfUpdate.channel, 'preview');
    assert.equal(previewCfg.selfUpdate.branch, 'dev');

    const stableCfg = loadConfig({
      HOME: dir,
      AOD_SELF_UPDATE_ENABLED: 'true',
      AOD_SELF_UPDATE_REPO_DIR: dir,
    });
    assert.equal(stableCfg.selfUpdate.channel, 'stable');
    assert.equal(stableCfg.selfUpdate.branch, 'main');

    assert.throws(() => loadConfig({ HOME: dir, AOD_SELF_UPDATE_CHANNEL: 'nightly' }), /"stable" or "preview"/);

    assert.deepEqual(parseAodSelfUpdateCheckRequest({}), {});
    assert.deepEqual(parseAodSelfUpdateCheckRequest({ channel: 'preview' }), { channel: 'preview' });
    assert.equal(parseAodSelfUpdateCheckRequest({ channel: 'canary' }), undefined);
    assert.deepEqual(parseAodSelfUpdateApplyRequest({ channel: 'preview', dryRun: true }), { channel: 'preview', dryRun: true });

    assert.ok(parseReleaseTag('v1.0.4.001'));
    assert.equal(isPreviewReleaseTag('v1.0.4.001'), true);
    assert.equal(isPreviewReleaseTag('v1.0.4-preview.20261207.1'), true);
    assert.equal(isPreviewReleaseTag('v1.0.4'), false);
    assert.ok((compareReleaseTags('v1.0.4.002', 'v1.0.4.001') ?? 0) > 0);
    assert.ok((compareReleaseTags('v1.0.4', 'v1.0.4.002') ?? 0) > 0);

    const tags = [
      { tag: 'v1.0.3', commit: 'aaa' },
      { tag: 'v1.0.4.001', commit: 'bbb' },
      { tag: 'v1.0.4.002', commit: 'ccc' },
    ];
    assert.equal(selectLatestReleaseTagForChannel(tags, 'stable')?.tag, 'v1.0.3');
    assert.equal(selectLatestReleaseTagForChannel(tags, 'preview')?.tag, 'v1.0.4.002');

    const fetchedBranches: string[] = [];
    const checkoutCalls: string[][] = [];
    const service = new AodSelfUpdateService({
      config: {
        enabled: true,
        repoDir: dir,
        channel: 'stable',
        remote: 'origin',
        branch: 'main',
        releasesDir: undefined,
        currentSymlink: undefined,
        systemdUnit: undefined,
        stateFile: join(dir, 'channel-state.json'),
        ignoreScripts: true,
        autoCheckIntervalMs: 0,
      },
      currentVersion: '1.0.3',
      currentRevision: '1111111',
      verifyRepoDir: () => true,
      runCommand: async ({ file, args }): Promise<SelfUpdateCommandResult> => {
        const joined = args.join(' ');
        if (joined.includes('fetch --prune origin')) {
          fetchedBranches.push(args[args.length - 1] ?? '');
          return { stdout: '', stderr: '' };
        }
        if (joined.includes('rev-parse HEAD')) return { stdout: '1111111111111111111111111111111111111111\n', stderr: '' };
        if (joined.includes('rev-parse origin/main')) return { stdout: '1111111111111111111111111111111111111111\n', stderr: '' };
        if (joined.includes('rev-parse origin/dev')) return { stdout: '2222222222222222222222222222222222222222\n', stderr: '' };
        if (joined.includes('rev-parse --abbrev-ref HEAD')) return { stdout: 'main\n', stderr: '' };
        if (joined.includes('rev-list')) return { stdout: '0\t2\n', stderr: '' };
        if (joined.includes('merge-base --is-ancestor')) throw new Error('not ancestor');
        if (joined.includes('ls-remote --tags')) {
          return {
            stdout: [
              '1111111111111111111111111111111111111111\trefs/tags/v1.0.3',
              '2222222222222222222222222222222222222222\trefs/tags/v1.0.4.001',
            ].join('\n'),
            stderr: '',
          };
        }
        if (joined.includes('tag --points-at HEAD')) return { stdout: 'v1.0.3\n', stderr: '' };
        if (file === 'git' && args.includes('checkout')) {
          checkoutCalls.push(args);
          if (!args.includes('-B')) {
            throw new Error("pathspec 'dev' did not match");
          }
          return { stdout: '', stderr: '' };
        }
        return { stdout: '', stderr: '' };
      },
    });

    const stableSnap = await service.check(undefined, { channel: 'stable' });
    assert.equal(stableSnap.channel, 'stable');
    assert.equal(stableSnap.branch, 'main');
    assert.equal(stableSnap.latestTag, 'v1.0.3');
    assert.equal(stableSnap.hasNewReleaseTag, false);

    const previewSnap = await service.check(undefined, { channel: 'preview' });
    assert.equal(previewSnap.channel, 'preview');
    assert.equal(previewSnap.branch, 'dev');
    assert.equal(previewSnap.latestTag, 'v1.0.4.001');
    assert.equal(previewSnap.hasNewReleaseTag, true);
    assert.deepEqual(fetchedBranches, ['main', 'dev']);

    service.startUpdate({ channel: 'preview', dryRun: true, skipInstall: true, restart: false });
    await service.waitForIdle();
    assert.equal(service.snapshot().phase, 'succeeded');
    assert.ok(checkoutCalls.some(args => args.includes('-B') && args.includes('dev') && args.includes('origin/dev')));
    service.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('graceful drain waits for active sessions to finish before restart without writing resume ledger', async () => {
  const dir = createTempDir();
  try {
    const resumeLedgerFile = join(dir, 'resume-ledger.json');
    let pollCount = 0;
    let restartScheduled = false;
    const seenPhases: string[] = [];

    const service = new AodSelfUpdateService({
      config: {
        enabled: true,
        repoDir: dir,
        channel: 'preview',
        remote: 'origin',
        branch: 'dev',
        releasesDir: undefined,
        currentSymlink: undefined,
        systemdUnit: 'agentopsdeck.service',
        stateFile: join(dir, 'drain-state.json'),
        resumeLedgerFile,
        drainTimeoutMs: 5_000,
        ignoreScripts: true,
        autoCheckIntervalMs: 0,
      },
      currentVersion: '1.0.4',
      currentRevision: '1111111',
      verifyRepoDir: () => true,
      drainPollIntervalMs: 15,
      getActiveSessions: () => {
        pollCount += 1;
        seenPhases.push(service.snapshot().phase);
        if (pollCount <= 2) {
          return [{ sessionKey: 'codex:thread-drain-1', title: 'Drain Test', agentType: 'codex' }];
        }
        return [];
      },
      scheduleRestart: () => {
        restartScheduled = true;
      },
      runCommand: async ({ args }): Promise<SelfUpdateCommandResult> => {
        const joined = args.join(' ');
        if (joined.includes('rev-parse HEAD')) return { stdout: '2222222222222222222222222222222222222222\n', stderr: '' };
        if (joined.includes('rev-parse origin/dev')) return { stdout: '2222222222222222222222222222222222222222\n', stderr: '' };
        if (joined.includes('rev-parse --abbrev-ref HEAD')) return { stdout: 'dev\n', stderr: '' };
        if (joined.includes('rev-list')) return { stdout: '0\t0\n', stderr: '' };
        return { stdout: '', stderr: '' };
      },
    });

    assert.deepEqual(
      parseAodSelfUpdateApplyRequest({ forceRestart: true, drainTimeoutMs: 12000, autoResumeOnTimeout: false }),
      { forceRestart: true, drainTimeoutMs: 12000, autoResumeOnTimeout: false },
    );

    service.startUpdate({ skipInstall: true, restart: true });
    await service.waitForIdle();
    assert.equal(restartScheduled, true);
    assert.equal(pollCount >= 3, true);
    assert.ok(seenPhases.includes('draining'));
    assert.equal(existsSync(resumeLedgerFile), false);
    service.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('graceful drain timeout / forceRestart writes resume ledger and new instance auto-resumes once', async () => {
  const dir = createTempDir();
  try {
    const stateFile = join(dir, 'force-state.json');
    const resumeLedgerFile = join(dir, 'force-resume-ledger.json');
    let restartScheduled = false;
    let enteredDraining = false;

    const service = new AodSelfUpdateService({
      config: {
        enabled: true,
        repoDir: dir,
        channel: 'preview',
        remote: 'origin',
        branch: 'dev',
        releasesDir: undefined,
        currentSymlink: undefined,
        systemdUnit: 'agentopsdeck.service',
        stateFile,
        resumeLedgerFile,
        drainTimeoutMs: 30_000,
        ignoreScripts: true,
        autoCheckIntervalMs: 0,
      },
      currentVersion: '1.0.4',
      currentRevision: '1111111',
      verifyRepoDir: () => true,
      drainPollIntervalMs: 20,
      getActiveSessions: () => {
        if (service.snapshot().phase === 'draining' && !enteredDraining) {
          enteredDraining = true;
          queueMicrotask(() => {
            const forced = service.startUpdate({ forceRestart: true });
            assert.equal(forced.accepted, true);
          });
        }
        return [
          { sessionKey: 'codex:thread-resume-a', title: 'Session A', agentType: 'codex' },
          { sessionKey: 'codex:thread-resume-b', title: 'Session B', agentType: 'codex' },
        ];
      },
      scheduleRestart: () => {
        restartScheduled = true;
      },
      runCommand: async ({ args }): Promise<SelfUpdateCommandResult> => {
        const joined = args.join(' ');
        if (joined.includes('rev-parse HEAD')) return { stdout: '3333333333333333333333333333333333333333\n', stderr: '' };
        if (joined.includes('rev-parse origin/dev')) return { stdout: '3333333333333333333333333333333333333333\n', stderr: '' };
        if (joined.includes('rev-parse --abbrev-ref HEAD')) return { stdout: 'dev\n', stderr: '' };
        if (joined.includes('rev-list')) return { stdout: '0\t0\n', stderr: '' };
        return { stdout: '', stderr: '' };
      },
    });

    service.startUpdate({ skipInstall: true, restart: true });
    await service.waitForIdle();
    assert.equal(restartScheduled, true);
    assert.equal(enteredDraining, true);
    assert.equal(existsSync(resumeLedgerFile), true);
    service.close();

    const resumedCalls: Array<{ sessionKey: string; prompt: string }> = [];
    const restartedService = new AodSelfUpdateService({
      config: {
        enabled: true,
        repoDir: dir,
        channel: 'preview',
        remote: 'origin',
        branch: 'dev',
        releasesDir: undefined,
        currentSymlink: undefined,
        systemdUnit: 'agentopsdeck.service',
        stateFile,
        resumeLedgerFile,
        drainTimeoutMs: 30_000,
        ignoreScripts: true,
        autoCheckIntervalMs: 0,
      },
      currentVersion: '1.0.4',
      currentRevision: '3333333',
      verifyRepoDir: () => true,
      resumeStartupDelayMs: 0,
      resumeSession: async (entry, prompt) => {
        resumedCalls.push({ sessionKey: entry.sessionKey, prompt });
        return true;
      },
    });

    const firstPass = await restartedService.processPendingResumes();
    assert.deepEqual(firstPass, ['codex:thread-resume-a', 'codex:thread-resume-b']);
    assert.equal(resumedCalls.length, 2);
    assert.deepEqual(restartedService.snapshot().resumedSessions, [
      'codex:thread-resume-a',
      'codex:thread-resume-b',
    ]);

    const secondPass = await restartedService.processPendingResumes();
    assert.deepEqual(secondPass, []);
    assert.equal(resumedCalls.length, 2);
    restartedService.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('AodSelfUpdateService skips drain and resume ledger for active sessions on connected detached daemons', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'aod-self-update-detached-'));
  const stateFile = join(dir, 'state.json');
  const resumeLedgerFile = join(dir, 'resume-ledger.json');
  try {
    let restartScheduled = false;
    const service = new AodSelfUpdateService({
      config: {
        enabled: true,
        repoDir: dir,
        channel: 'preview',
        remote: 'origin',
        branch: 'dev',
        releasesDir: undefined,
        currentSymlink: undefined,
        systemdUnit: 'agentopsdeck.service',
        stateFile,
        resumeLedgerFile,
        drainTimeoutMs: 120,
        ignoreScripts: true,
        autoCheckIntervalMs: 0,
      },
      currentVersion: '1.0.4',
      currentRevision: '1111111',
      verifyRepoDir: () => true,
      drainPollIntervalMs: 15,
      getDetachedRuntimes: () => ({
        codex: { configured: true, connected: true },
        antigravity: { configured: true, connected: true },
      }),
      getActiveSessions: () => [
        { sessionKey: 'codex:detached-1', runtime: 'codex', title: 'Detached Codex' },
        { sessionKey: 'antigravity:detached-2', runtime: 'antigravity', title: 'Detached Antigravity' },
        { sessionKey: 'claude:inproc-3', runtime: 'claude', title: 'In-process Claude' },
      ],
      scheduleRestart: () => {
        restartScheduled = true;
      },
      runCommand: async ({ args }) => {
        const joined = args.join(' ');
        if (joined.includes('status --porcelain')) return { stdout: '', stderr: '' };
        if (joined.includes('rev-parse --abbrev-ref HEAD')) return { stdout: 'dev\n', stderr: '' };
        if (joined.includes('rev-parse HEAD')) return { stdout: '4444444444444444444444444444444444444444\n', stderr: '' };
        return { stdout: '', stderr: '' };
      },
    });

    const initialSnap = service.snapshot();
    assert.deepEqual(initialSnap.detachedRuntimes, {
      codex: { configured: true, connected: true },
      antigravity: { configured: true, connected: true },
    });

    service.startUpdate({ skipInstall: true, restart: true });
    await service.waitForIdle();
    assert.equal(restartScheduled, true);
    assert.equal(existsSync(resumeLedgerFile), true);
    const ledgerRaw = JSON.parse(readFileSync(resumeLedgerFile, 'utf8')) as { entries: Array<{ sessionKey: string }> };
    assert.deepEqual(ledgerRaw.entries.map(e => e.sessionKey), ['claude:inproc-3']);
    assert.ok(service.snapshot().logs.some(line => line.includes('Skipping drain for 2 active session(s) running on detached daemon(s)')));
    service.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('AodSelfUpdateService rejects unsafe restart unit names in defaultScheduleRestart', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'aod-self-update-badunit-'));
  try {
    const baseConfig = loadConfig({ HOME: dir });
    const service = new AodSelfUpdateService({
      config: {
        ...baseConfig.selfUpdate,
        enabled: true,
        repoDir: dir,
        systemdUnit: 'agentopsdeck.service; rm -rf /',
      },
      verifyRepoDir: () => true,
      runCommand: async ({ args }) => {
        const joined = args.join(' ');
        if (joined.includes('status --porcelain')) return { stdout: '', stderr: '' };
        if (joined.includes('rev-parse --abbrev-ref HEAD')) return { stdout: 'main\n', stderr: '' };
        if (joined.includes('rev-parse HEAD')) return { stdout: '5555555555555555555555555555555555555555\n', stderr: '' };
        return { stdout: '', stderr: '' };
      },
    });
    service.startUpdate({ skipInstall: true, restart: true });
    await service.waitForIdle();
    const snap = service.snapshot();
    assert.equal(snap.phase, 'failed');
    assert.match(snap.error ?? '', /Invalid service unit name for restart/i);
    service.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('AodSelfUpdateService suppresses hasNewReleaseTag when tag commit is current or already an ancestor', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'aod-self-update-ancestor-'));
  try {
    const baseConfig = loadConfig({ HOME: dir });
    let tagCommit = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
    const service = new AodSelfUpdateService({
      config: { ...baseConfig.selfUpdate, enabled: true, repoDir: dir, channel: 'preview' },
      currentVersion: '1.0.8',
      currentRevision: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
      verifyRepoDir: () => true,
      runCommand: async ({ args }) => {
        const joined = args.join(' ');
        if (joined.includes('ls-remote --tags')) return { stdout: `${tagCommit}\trefs/tags/v1.0.9.001\n`, stderr: '' };
        if (joined.includes('merge-base --is-ancestor')) {
          if (tagCommit.startsWith('aaaa')) return { stdout: '', stderr: '' };
          throw new Error('not ancestor');
        }
        return { stdout: '', stderr: '' };
      },
    });

    const ancestorSnap = await service.checkReleaseTags();
    assert.equal(ancestorSnap.latestTag, 'v1.0.9.001');
    assert.equal(ancestorSnap.hasNewReleaseTag, false);

    tagCommit = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
    const sameSnap = await service.checkReleaseTags();
    assert.equal(sameSnap.hasNewReleaseTag, false);

    tagCommit = 'cccccccccccccccccccccccccccccccccccccccc';
    const newerSnap = await service.checkReleaseTags();
    assert.equal(newerSnap.hasNewReleaseTag, true);
    service.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('AodSelfUpdateService scheduled idle auto-update persists policy, waits for idle window, and applies when idle', async () => {
  const { parseAodAutoUpdateSchedulePolicy } = await import('@agentopsdeck/shared');
  assert.equal(parseAodAutoUpdateSchedulePolicy({ enabled: true, channel: 'invalid' }), undefined);
  assert.equal(parseAodAutoUpdateSchedulePolicy({ enabled: true, checkIntervalHours: 0 }), undefined);
  assert.deepEqual(parseAodAutoUpdateSchedulePolicy({ enabled: true, channel: 'preview', checkIntervalHours: 24, autoApplyWhenIdle: true, idleMinMinutes: 10 }), {
    enabled: true,
    channel: 'preview',
    checkIntervalHours: 24,
    autoApplyWhenIdle: true,
    idleMinMinutes: 10,
  });

  const dir = mkdtempSync(join(tmpdir(), 'aod-self-update-schedule-'));
  const stateFile = join(dir, 'state.json');
  try {
    let clock = 1_700_000_000_000;
    let activeSessions: Array<{ sessionKey: string; runtime?: string }> = [{ sessionKey: 'codex:active-1', runtime: 'codex' }];
    let updated = false;
    const baseConfig = loadConfig({ HOME: dir });
    const service = new AodSelfUpdateService({
      config: { ...baseConfig.selfUpdate, enabled: true, repoDir: dir, stateFile, channel: 'preview', branch: 'dev', autoCheckIntervalMs: 0 },
      currentVersion: '1.0.8',
      currentRevision: '1111111',
      now: () => clock,
      verifyRepoDir: () => true,
      autoUpdateTickIntervalMs: 60_000,
      getActiveSessions: () => activeSessions,
      runCommand: async ({ file, args }) => {
        const joined = args.join(' ');
        if (file === 'pnpm') {
          updated = true;
          return { stdout: 'ok\n', stderr: '' };
        }
        if (joined.includes('rev-parse HEAD')) return { stdout: '1111111111111111111111111111111111111111\n', stderr: '' };
        if (joined.includes('rev-parse origin/dev')) return { stdout: '2222222222222222222222222222222222222222\n', stderr: '' };
        if (joined.includes('rev-parse --abbrev-ref HEAD')) return { stdout: 'dev\n', stderr: '' };
        if (joined.includes('rev-list')) return { stdout: '0\t2\n', stderr: '' };
        if (joined.includes('status --porcelain')) return { stdout: '', stderr: '' };
        return { stdout: '', stderr: '' };
      },
    });

    const configured = service.updateAutoUpdateSchedule({
      enabled: true,
      channel: 'preview',
      checkIntervalHours: 24,
      autoApplyWhenIdle: true,
      idleMinMinutes: 10,
    });
    assert.equal(configured.autoUpdateSchedule?.policy.enabled, true);
    assert.equal(configured.autoUpdateSchedule?.policy.channel, 'preview');

    // Active session running -> check succeeds, auto-apply deferred.
    const tick1 = await service.runScheduledAutoUpdateTick();
    assert.equal(tick1.checked, true);
    assert.equal(tick1.applied, false);
    assert.equal(tick1.reason, 'active_sessions');

    // Session finishes -> starts idle countdown.
    activeSessions = [];
    clock += 60_000;
    const tick2 = await service.runScheduledAutoUpdateTick();
    assert.equal(tick2.checked, false);
    assert.equal(tick2.applied, false);
    assert.equal(tick2.reason, 'waiting_idle_window');

    // 5 minutes later -> still within 10-minute idle window.
    clock += 5 * 60_000;
    const tick3 = await service.runScheduledAutoUpdateTick();
    assert.equal(tick3.applied, false);
    assert.equal(tick3.reason, 'waiting_idle_window');

    // 10+ minutes idle -> auto-apply fires!
    clock += 6 * 60_000;
    const tick4 = await service.runScheduledAutoUpdateTick();
    assert.equal(tick4.applied, true);
    await service.waitForIdle();
    assert.equal(updated, true);
    service.close();

    // Policy persists across service reload.
    const reloaded = new AodSelfUpdateService({
      config: { ...baseConfig.selfUpdate, enabled: true, repoDir: dir, stateFile, channel: 'preview', branch: 'dev', autoCheckIntervalMs: 0 },
      currentVersion: '1.0.8',
      currentRevision: '2222222',
      verifyRepoDir: () => true,
      autoUpdateTickIntervalMs: 60_000,
    });
    assert.equal(reloaded.snapshot().autoUpdateSchedule?.policy.enabled, true);
    assert.equal(reloaded.snapshot().autoUpdateSchedule?.policy.idleMinMinutes, 10);
    reloaded.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('filteredCommandEnv forwards proxy and CA env vars while stripping secrets', () => {
  const keys = [
    'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY',
    'http_proxy', 'https_proxy', 'all_proxy', 'no_proxy',
    'GIT_SSL_CAINFO', 'SSL_CERT_FILE', 'NODE_EXTRA_CA_CERTS',
    'AOD_ACCESS_KEY', 'AOD_HUB_VAULT_SECRET', 'OPENAI_API_KEY',
  ] as const;
  const saved = new Map<string, string | undefined>();
  for (const key of keys) saved.set(key, process.env[key]);
  try {
    process.env.HTTP_PROXY = 'http://proxy.example.invalid:8080';
    process.env.HTTPS_PROXY = 'http://proxy.example.invalid:8443';
    process.env.ALL_PROXY = 'socks5://proxy.example.invalid:1080';
    process.env.NO_PROXY = 'localhost,127.0.0.1';
    process.env.http_proxy = 'http://lower.example.invalid:8080';
    process.env.https_proxy = 'http://lower.example.invalid:8443';
    process.env.all_proxy = 'socks5://lower.example.invalid:1080';
    process.env.no_proxy = '.local';
    process.env.GIT_SSL_CAINFO = '/etc/ssl/example.pem';
    process.env.SSL_CERT_FILE = '/etc/ssl/certs/ca-certificates.crt';
    process.env.NODE_EXTRA_CA_CERTS = '/etc/ssl/extra.pem';
    process.env.AOD_ACCESS_KEY = 'secret-access-key';
    process.env.AOD_HUB_VAULT_SECRET = 'secret-vault';
    process.env.OPENAI_API_KEY = 'sk-secret';

    const env = filteredCommandEnv();
    assert.equal(env.GIT_TERMINAL_PROMPT, '0');
    assert.equal(env.CI, 'true');
    assert.equal(env.HTTP_PROXY, 'http://proxy.example.invalid:8080');
    assert.equal(env.HTTPS_PROXY, 'http://proxy.example.invalid:8443');
    assert.equal(env.ALL_PROXY, 'socks5://proxy.example.invalid:1080');
    assert.equal(env.NO_PROXY, 'localhost,127.0.0.1');
    assert.equal(env.http_proxy, 'http://lower.example.invalid:8080');
    assert.equal(env.https_proxy, 'http://lower.example.invalid:8443');
    assert.equal(env.all_proxy, 'socks5://lower.example.invalid:1080');
    assert.equal(env.no_proxy, '.local');
    assert.equal(env.GIT_SSL_CAINFO, '/etc/ssl/example.pem');
    assert.equal(env.SSL_CERT_FILE, '/etc/ssl/certs/ca-certificates.crt');
    assert.equal(env.NODE_EXTRA_CA_CERTS, '/etc/ssl/extra.pem');
    assert.equal(env.AOD_ACCESS_KEY, undefined);
    assert.equal(env.AOD_HUB_VAULT_SECRET, undefined);
    assert.equal(env.OPENAI_API_KEY, undefined);
  } finally {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

test('startRestart rejects without unit and clears targetCommit when scheduling restart', async () => {
  const dir = createTempDir();
  try {
    const noUnit = new AodSelfUpdateService({
      config: {
        enabled: true,
        repoDir: dir,
        remote: 'origin',
        branch: 'dev',
        releasesDir: undefined,
        currentSymlink: undefined,
        systemdUnit: undefined,
        stateFile: join(dir, 'no-unit-state.json'),
        ignoreScripts: false,
        autoCheckIntervalMs: 0,
      },
    });
    assert.throws(
      () => noUnit.startRestart(),
      (err: unknown) => err instanceof AodSelfUpdateError && err.status === 409 && err.code === 'self_update_restart_unavailable',
    );

    const restartedUnits: string[] = [];
    const stateFile = join(dir, 'restart-state.json');
    writeFileSync(stateFile, JSON.stringify({ phase: 'succeeded', targetCommit: 'deadbeef1234', logs: [] }));
    const svc = new AodSelfUpdateService({
      config: {
        enabled: true,
        repoDir: dir,
        remote: 'origin',
        branch: 'dev',
        releasesDir: undefined,
        currentSymlink: undefined,
        systemdUnit: 'agentopsdeck.service',
        stateFile,
        ignoreScripts: false,
        autoCheckIntervalMs: 0,
      },
      getActiveSessions: async () => [],
      scheduleRestart: unit => { restartedUnits.push(unit); },
    });
    const res = svc.startRestart();
    assert.equal(res.accepted, true);
    await new Promise(resolve => setTimeout(resolve, 50));
    assert.deepEqual(restartedUnits, ['agentopsdeck.service']);
    const persisted = JSON.parse(readFileSync(stateFile, 'utf8')) as { phase?: string; targetCommit?: string };
    assert.equal(persisted.phase, 'restarting');
    assert.equal(persisted.targetCommit, undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('external beginDrain/cancelDrain toggles drain hooks across runtimes and reconciles cleanly on restart', async () => {
  const dir = createTempDir();
  try {
    const stateFile = join(dir, 'external-drain-state.json');
    const hookEvents: string[] = [];
    let activeSessions = [
      { sessionKey: 'codex:1', runtime: 'codex', title: 'Codex task' },
      { sessionKey: 'ghcp:1', runtime: 'ghcp', title: 'GHCP task' },
      { sessionKey: 'antigravity:1', runtime: 'antigravity', title: 'AG task' },
    ];
    const svc = new AodSelfUpdateService({
      config: {
        enabled: true,
        repoDir: dir,
        remote: 'origin',
        branch: 'dev',
        releasesDir: undefined,
        currentSymlink: undefined,
        systemdUnit: undefined,
        stateFile,
        ignoreScripts: false,
        autoCheckIntervalMs: 0,
      },
      getActiveSessions: () => activeSessions,
      onDrainStart: () => { hookEvents.push('start'); },
      onDrainEnd: () => { hookEvents.push('end'); },
    });

    assert.equal(svc.isDraining(), false);
    const first = await svc.beginDrain({ drainTimeoutMs: 60_000 });
    assert.equal(first.draining, true);
    assert.equal(first.drainingActiveRuns, 3);
    assert.equal(first.activeSessions.length, 3);
    assert.equal(svc.isDraining(), true);
    assert.equal(svc.snapshot().draining, true);
    assert.equal(svc.snapshot().phase, 'draining');
    assert.deepEqual(hookEvents, ['start']);

    // Idempotent beginDrain refreshes active count without re-firing hook.
    activeSessions = [{ sessionKey: 'antigravity:1', runtime: 'antigravity', title: 'AG task' }];
    const second = await svc.beginDrain();
    assert.equal(second.drainingActiveRuns, 1);
    assert.deepEqual(hookEvents, ['start']);

    // Refresh updates count to 0 once runs finish.
    activeSessions = [];
    const remaining = await svc.refreshDrainStatus();
    assert.equal(remaining.length, 0);
    assert.equal(svc.snapshot().drainingActiveRuns, 0);

    // Wait for async persistence, then simulate restart after external drain.
    await svc.waitForIdle();
    const restarted = new AodSelfUpdateService({
      config: {
        enabled: true,
        repoDir: dir,
        remote: 'origin',
        branch: 'dev',
        releasesDir: undefined,
        currentSymlink: undefined,
        systemdUnit: undefined,
        stateFile,
        ignoreScripts: false,
        autoCheckIntervalMs: 0,
      },
    });
    assert.equal(restarted.snapshot().phase, 'idle');
    assert.equal(restarted.snapshot().error, undefined);
    assert.equal(restarted.isDraining(), false);

    // Cancel drain clears hold and fires onDrainEnd.
    const cancelled = svc.cancelDrain();
    assert.equal(cancelled.draining, false);
    assert.equal(svc.isDraining(), false);
    assert.equal(svc.snapshot().phase, 'idle');
    assert.deepEqual(hookEvents, ['start', 'end']);
    restarted.close();
    svc.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('startRestart engages drain hooks immediately and cancelDrain aborts before scheduling restart', async () => {
  const dir = createTempDir();
  try {
    const stateFile = join(dir, 'cancel-restart-state.json');
    const hookEvents: string[] = [];
    let restartCalled = false;
    const svc = new AodSelfUpdateService({
      config: {
        enabled: true,
        repoDir: dir,
        remote: 'origin',
        branch: 'dev',
        releasesDir: undefined,
        currentSymlink: undefined,
        systemdUnit: 'agentopsdeck.service',
        stateFile,
        ignoreScripts: false,
        autoCheckIntervalMs: 0,
      },
      drainPollIntervalMs: 15,
      getActiveSessions: () => [{ sessionKey: 'antigravity:busy', runtime: 'antigravity' }],
      onDrainStart: () => { hookEvents.push('start'); },
      onDrainEnd: () => { hookEvents.push('end'); },
      scheduleRestart: () => { restartCalled = true; },
    });

    const started = svc.startRestart({ drainTimeoutMs: 30_000 });
    assert.equal(started.accepted, true);
    assert.equal(svc.isDraining(), true);
    assert.deepEqual(hookEvents, ['start']);

    const cancelled = svc.cancelDrain();
    assert.equal(cancelled.draining, false);
    await svc.waitForIdle();
    assert.equal(restartCalled, false);
    assert.equal(svc.isDraining(), false);
    assert.equal(svc.snapshot().phase, 'idle');
    assert.deepEqual(hookEvents, ['start', 'end']);
    svc.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
