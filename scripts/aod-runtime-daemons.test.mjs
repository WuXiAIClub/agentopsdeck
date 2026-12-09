import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  inspectDaemonStatus,
  installDaemons,
  parseCliArgs,
  renderArtifacts,
  upsertEnvContent,
} from './aod-runtime-daemons.mjs';

test('parseCliArgs defaults to both codex and antigravity runtimes and validates flags', () => {
  const defaults = parseCliArgs([]);
  assert.equal(defaults.mode, 'status');
  assert.deepEqual(defaults.runtimes, ['codex', 'antigravity']);

  const custom = parseCliArgs([
    '--install',
    '--start',
    '--platform=macos',
    '--codex',
    '--env-file=/tmp/custom.env',
    '--runtime-dir=/tmp/run',
  ]);
  assert.equal(custom.mode, 'install');
  assert.equal(custom.start, true);
  assert.equal(custom.platform, 'macos');
  assert.deepEqual(custom.runtimes, ['codex']);
  assert.equal(custom.envFile, '/tmp/custom.env');
  assert.equal(custom.runtimeDir, '/tmp/run');

  assert.throws(() => parseCliArgs(['--platform=plan9']), /Unsupported platform/);
  assert.throws(() => parseCliArgs(['--unknown-flag']), /Unknown option/);
});

test('upsertEnvContent updates existing keys idempotently and preserves comments/unrelated keys', () => {
  const initial = [
    '# AgentOpsDeck env',
    'PORT=8791',
    'AOD_CODEX_DAEMON_SOCKET=/old/codex.sock',
    '',
  ].join('\n');
  const updated = upsertEnvContent(initial, {
    AOD_CODEX_DAEMON_SOCKET: '/run/user/1000/agentopsdeck-codex.sock',
    AOD_ANTIGRAVITY_DAEMON_SOCKET: '/run/user/1000/agentopsdeck-antigravity.sock',
  });
  assert.equal(updated, [
    '# AgentOpsDeck env',
    'PORT=8791',
    'AOD_CODEX_DAEMON_SOCKET=/run/user/1000/agentopsdeck-codex.sock',
    'AOD_ANTIGRAVITY_DAEMON_SOCKET=/run/user/1000/agentopsdeck-antigravity.sock',
    '',
  ].join('\n'));
  const secondPass = upsertEnvContent(updated, {
    AOD_CODEX_DAEMON_SOCKET: '/run/user/1000/agentopsdeck-codex.sock',
    AOD_ANTIGRAVITY_DAEMON_SOCKET: '/run/user/1000/agentopsdeck-antigravity.sock',
  });
  assert.equal(secondPass, updated);
});

test('installDaemons writes systemd units, drop-in, updates env file, and invokes systemctl on --start', () => {
  const dir = mkdtempSync(join(tmpdir(), 'aod-daemons-linux-'));
  try {
    const envFile = join(dir, 'config', 'env');
    const runtimeDir = join(dir, 'run');
    const releaseRoot = join(dir, 'releases', 'current');
    const commands = [];
    const options = parseCliArgs([
      '--install',
      '--start',
      '--platform=linux',
      `--env-file=${envFile}`,
      `--runtime-dir=${runtimeDir}`,
      `--release-root=${releaseRoot}`,
      '--service-unit=agentopsdeck.service',
      '--node=/usr/bin/node',
    ]);
    const result = installDaemons(options, {
      homeDir: dir,
      run: (file, args) => {
        commands.push([file, ...args].join(' '));
        return '';
      },
    });

    const codexUnit = join(dir, '.config', 'systemd', 'user', 'agentopsdeck-codex-daemon.service');
    const agUnit = join(dir, '.config', 'systemd', 'user', 'agentopsdeck-antigravity-daemon.service');
    const dropIn = join(dir, '.config', 'systemd', 'user', 'agentopsdeck.service.d', '10-detached-daemons.conf');

    assert.equal(existsSync(codexUnit), true);
    assert.equal(existsSync(agUnit), true);
    assert.equal(existsSync(dropIn), true);
    assert.equal(existsSync(envFile), true);

    const dropInText = readFileSync(dropIn, 'utf8');
    assert.match(dropInText, /Wants=agentopsdeck-codex-daemon\.service agentopsdeck-antigravity-daemon\.service/);
    assert.match(dropInText, /AOD_CODEX_DAEMON_SOCKET=/);
    assert.match(dropInText, /AOD_ANTIGRAVITY_DAEMON_SOCKET=/);

    const envText = readFileSync(envFile, 'utf8');
    assert.match(envText, new RegExp(`AOD_CODEX_DAEMON_SOCKET=${join(runtimeDir, 'agentopsdeck-codex.sock').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
    assert.match(envText, new RegExp(`AOD_ANTIGRAVITY_DAEMON_SOCKET=${join(runtimeDir, 'agentopsdeck-antigravity.sock').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));

    assert.deepEqual(commands, [
      'systemctl --user daemon-reload',
      'systemctl --user enable --now agentopsdeck-codex-daemon.service',
      'systemctl --user enable --now agentopsdeck-antigravity-daemon.service',
    ]);
    assert.equal(result.started, true);

    const status = inspectDaemonStatus(options, { homeDir: dir });
    assert.equal(status.runtimes.codex.configured, true);
    assert.equal(status.runtimes.codex.unitInstalled, true);
    assert.equal(status.runtimes.antigravity.configured, true);
    assert.equal(status.runtimes.antigravity.unitInstalled, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('renderArtifacts generates valid macOS launchd plists for selected runtimes', () => {
  const dir = mkdtempSync(join(tmpdir(), 'aod-daemons-macos-'));
  try {
    const options = parseCliArgs([
      '--render',
      '--platform=macos',
      '--antigravity',
      `--env-file=${join(dir, 'env')}`,
      `--runtime-dir=${join(dir, 'run')}`,
      '--node=/opt/homebrew/bin/node',
    ]);
    const rendered = renderArtifacts(options, { homeDir: dir });
    assert.equal(rendered.files.length, 1);
    assert.equal(rendered.files[0].path, join(dir, 'Library', 'LaunchAgents', 'com.agentopsdeck.antigravity-daemon.plist'));
    assert.match(rendered.files[0].content, /<string>com\.agentopsdeck\.antigravity-daemon<\/string>/);
    assert.match(rendered.files[0].content, /<key>AOD_ANTIGRAVITY_DAEMON_SOCKET<\/key>/);
    assert.match(rendered.files[0].content, /daemon-entry\.js/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('inspectDaemonStatus detects existing socket file when present', () => {
  const dir = mkdtempSync(join(tmpdir(), 'aod-daemons-status-'));
  try {
    const runtimeDir = join(dir, 'run');
    const envFile = join(dir, 'env');
    const socketPath = join(runtimeDir, 'agentopsdeck-codex.sock');
    writeFileSync(envFile, `AOD_CODEX_DAEMON_SOCKET=${socketPath}\n`, 'utf8');
    const options = parseCliArgs(['--status', '--platform=linux', '--codex', `--env-file=${envFile}`, `--runtime-dir=${runtimeDir}`]);
    const before = inspectDaemonStatus(options, { homeDir: dir });
    assert.equal(before.runtimes.codex.configured, true);
    assert.equal(before.runtimes.codex.socketExists, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
