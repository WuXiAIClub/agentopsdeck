import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  COPILOT_CLI_VERSION,
  COPILOT_SDK_VERSION,
  isCompatibleCopilotCliVersion,
  isCompatibleCopilotSdkVersion,
  isCompatibleSemver,
} from '../copilot/dispatch-adapter.js';
import {
  RuntimeCliUpdateService,
  allowlistedUpdateCommand,
  detectRuntimeInstallMethod,
} from './runtime-cli-updater.js';

test('Copilot semver compatibility allows compatible minor/patch and fails closed on major/downgrade', () => {
  assert.equal(isCompatibleCopilotCliVersion(COPILOT_CLI_VERSION), true);
  assert.equal(isCompatibleCopilotCliVersion('1.0.99'), true);
  assert.equal(isCompatibleCopilotCliVersion('1.1.0'), true);
  assert.equal(isCompatibleCopilotCliVersion('1.0.84'), false);
  assert.equal(isCompatibleCopilotCliVersion('0.0.0'), false);
  assert.equal(isCompatibleCopilotCliVersion('2.0.0'), false);
  assert.equal(isCompatibleCopilotCliVersion('not-a-version'), false);
  assert.equal(isCompatibleCopilotSdkVersion(COPILOT_SDK_VERSION), true);
  assert.equal(isCompatibleCopilotSdkVersion('1.2.0'), true);
  assert.equal(isCompatibleSemver('2.0.0', '1.0.0'), false);
});

test('detectRuntimeInstallMethod and allowlistedUpdateCommand reject unsafe manual overwrites', () => {
  assert.equal(detectRuntimeInstallMethod('codex', '/opt/homebrew/bin/codex', () => '/opt/homebrew/Cellar/codex/0.1/bin/codex'), 'brew');
  assert.equal(detectRuntimeInstallMethod('codex', '/usr/local/bin/codex', () => '/usr/local/lib/node_modules/@openai/codex/bin/codex'), 'npm');
  assert.equal(detectRuntimeInstallMethod('codex', '/home/u/.local/share/pnpm/codex', p => p), 'pnpm');
  assert.equal(detectRuntimeInstallMethod('codex', '/opt/custom/codex', p => p), 'manual');
  assert.equal(detectRuntimeInstallMethod('agy', '/usr/local/bin/agy', p => p), 'builtin');
  assert.equal(detectRuntimeInstallMethod('ghcp', '/srv/copilot-sdk', p => p), 'sdk');

  assert.deepEqual(allowlistedUpdateCommand('codex', 'brew'), { file: 'brew', args: ['upgrade', 'codex'] });
  assert.deepEqual(allowlistedUpdateCommand('agy', 'builtin', '/usr/local/bin/agy'), { file: '/usr/local/bin/agy', args: ['update'] });
  assert.equal(allowlistedUpdateCommand('codex', 'manual'), undefined);
});

test('RuntimeCliUpdateService filters env, holds drain per runtime, and rolls back ghcp on preflight failure', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'aod-cli-updater-'));
  const prevProxy = process.env.HTTP_PROXY;
  const prevSecret = process.env.AOD_ACCESS_KEY;
  process.env.HTTP_PROXY = 'http://proxy.example.invalid:8080';
  process.env.AOD_ACCESS_KEY = 'super-secret-value';

  try {
    const sdkDir = join(dir, 'copilot-sdk');
    const stateDir = join(dir, 'state');
    const pkgDir = sdkDir;
    const { mkdirSync } = await import('node:fs');
    mkdirSync(pkgDir, { recursive: true });
    writeFileSync(join(pkgDir, 'package.json'), JSON.stringify({ name: '@github/copilot-sdk', version: '1.0.14' }));

    const calls: Array<{ file: string; args: readonly string[]; env: NodeJS.ProcessEnv }> = [];
    const drainEvents: Array<{ runtime: string; held: boolean }> = [];
    let busy = true;

    const svc = new RuntimeCliUpdateService({
      stateDir,
      codexBinary: '/opt/homebrew/bin/codex',
      copilotSdkDir: sdkDir,
      resolveRealPath: () => '/opt/homebrew/Cellar/codex/1.0/bin/codex',
      isIdle: () => !busy,
      setDrainHold: (runtime, held) => { drainEvents.push({ runtime, held }); },
      runner: async (file, args, opts) => {
        calls.push({ file, args, env: opts.env });
        if (opts.cwd) {
          writeFileSync(join(opts.cwd, 'package.json'), JSON.stringify({ name: '@github/copilot-sdk', version: '1.0.20' }));
        }
        return { stdout: '1.0.20\n', stderr: '' };
      },
      verifyRuntime: async (runtime) => runtime === 'ghcp' ? { ok: false, reason: 'Preflight mismatch' } : { ok: true },
    });

    // Busy runtime is skipped cleanly when idleOnly is enabled.
    const skipped = await svc.apply('codex');
    assert.equal(skipped.lastResult, 'skipped_busy');
    assert.equal(calls.length, 0);

    // Idle codex update preserves HTTP_PROXY, strips AOD_ACCESS_KEY, and releases drain hold.
    busy = false;
    const updated = await svc.apply('codex');
    assert.equal(updated.lastResult, 'ok');
    assert.equal(calls[0]!.env.HTTP_PROXY, 'http://proxy.example.invalid:8080');
    assert.equal(calls[0]!.env.AOD_ACCESS_KEY, undefined);
    assert.deepEqual(drainEvents, [
      { runtime: 'codex', held: true },
      { runtime: 'codex', held: false },
    ]);

    // ghcp staged swap automatically rolls back original package.json when preflight fails.
    const ghcp = await svc.apply('ghcp');
    assert.equal(ghcp.lastResult, 'rolled_back');
    const restored = JSON.parse(readFileSync(join(sdkDir, 'package.json'), 'utf8')) as { version: string };
    assert.equal(restored.version, '1.0.14');

    // Schedule persists across reloads.
    await svc.updateSchedule('codex', { enabled: true, intervalHours: 12, idleOnly: true });
    const reloaded = new RuntimeCliUpdateService({ stateDir });
    const codexStatus = reloaded.getStatus().find(s => s.runtime === 'codex')!;
    assert.deepEqual(codexStatus.schedule, { enabled: true, intervalHours: 12, idleOnly: true });
  } finally {
    if (prevProxy === undefined) delete process.env.HTTP_PROXY;
    else process.env.HTTP_PROXY = prevProxy;
    if (prevSecret === undefined) delete process.env.AOD_ACCESS_KEY;
    else process.env.AOD_ACCESS_KEY = prevSecret;
    rmSync(dir, { recursive: true, force: true });
  }
});
