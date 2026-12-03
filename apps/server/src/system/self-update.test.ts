import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { isSafeGitBranchName, parseAodSelfUpdateApplyRequest } from '@agentopsdeck/shared';
import { loadConfig } from '../config.js';
import { AodSelfUpdateError, AodSelfUpdateService, type SelfUpdateCommandResult } from './self-update.js';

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
    });
    assert.equal(cfg.selfUpdate.enabled, true);
    assert.equal(cfg.selfUpdate.repoDir, dir);
    assert.equal(cfg.selfUpdate.remote, 'origin');
    assert.equal(cfg.selfUpdate.branch, 'main');
    assert.equal(cfg.selfUpdate.systemdUnit, 'agentopsdeck.service');
    assert.equal(cfg.selfUpdate.ignoreScripts, true);

    assert.throws(() => loadConfig({ HOME: dir, AOD_SELF_UPDATE_REPO_DIR: 'relative/path' }), /absolute path/);
    assert.throws(() => loadConfig({ HOME: dir, AOD_SELF_UPDATE_SYSTEMD_UNIT: 'bad unit; rm -rf /' }), /\.service/);
    assert.throws(() => loadConfig({ HOME: dir, AOD_SELF_UPDATE_BRANCH: '../escape' }), /branch/);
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
