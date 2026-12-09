#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir, platform as osPlatform } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const DEFAULT_REPO_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..');

export const RUNTIME_SPECS = {
  codex: {
    id: 'codex',
    label: 'Codex',
    envKey: 'AOD_CODEX_DAEMON_SOCKET',
    urlEnvKey: 'AOD_CODEX_DAEMON_URL',
    socketName: 'agentopsdeck-codex.sock',
    systemdUnit: 'agentopsdeck-codex-daemon.service',
    launchdLabel: 'com.agentopsdeck.codex-daemon',
    entryRelPath: 'apps/server/dist/codex/daemon-entry.js',
  },
  antigravity: {
    id: 'antigravity',
    label: 'Antigravity',
    envKey: 'AOD_ANTIGRAVITY_DAEMON_SOCKET',
    urlEnvKey: 'AOD_ANTIGRAVITY_DAEMON_URL',
    socketName: 'agentopsdeck-antigravity.sock',
    systemdUnit: 'agentopsdeck-antigravity-daemon.service',
    launchdLabel: 'com.agentopsdeck.antigravity-daemon',
    entryRelPath: 'apps/server/dist/antigravity/daemon-entry.js',
  },
};

export function detectPlatform(rawPlatform = osPlatform()) {
  if (rawPlatform === 'darwin' || rawPlatform === 'macos') return 'macos';
  if (rawPlatform === 'linux') return 'linux';
  throw new Error(`Unsupported platform "${rawPlatform}". Expected linux or macos.`);
}

export function parseCliArgs(argv) {
  const home = homedir();
  const options = {
    mode: 'status',
    platform: undefined,
    runtimes: [],
    envFile: join(home, '.config', 'agentopsdeck', 'env'),
    runtimeDir: undefined,
    releaseRoot: join(home, '.local', 'share', 'agentopsdeck', 'releases', 'current'),
    serviceUnit: 'agentopsdeck.service',
    nodePath: process.execPath,
    start: false,
    json: false,
    help: false,
  };
  for (let idx = 0; idx < argv.length; idx += 1) {
    const arg = argv[idx];
    if (arg === '--help' || arg === '-h') {
      options.help = true;
    } else if (arg === '--install') {
      options.mode = 'install';
    } else if (arg === '--status') {
      options.mode = 'status';
    } else if (arg === '--render') {
      options.mode = 'render';
    } else if (arg === '--start') {
      options.start = true;
    } else if (arg === '--codex') {
      if (!options.runtimes.includes('codex')) options.runtimes.push('codex');
    } else if (arg === '--antigravity') {
      if (!options.runtimes.includes('antigravity')) options.runtimes.push('antigravity');
    } else if (arg === '--json') {
      options.json = true;
    } else if (arg === '--platform') {
      const val = argv[++idx];
      options.platform = detectPlatform(val);
    } else if (arg.startsWith('--platform=')) {
      options.platform = detectPlatform(arg.slice('--platform='.length));
    } else if (arg === '--env-file') {
      const val = argv[++idx];
      if (!val) throw new Error('Missing value for --env-file');
      options.envFile = resolve(val);
    } else if (arg.startsWith('--env-file=')) {
      const val = arg.slice('--env-file='.length);
      if (!val) throw new Error('Invalid value for --env-file');
      options.envFile = resolve(val);
    } else if (arg === '--runtime-dir') {
      const val = argv[++idx];
      if (!val) throw new Error('Missing value for --runtime-dir');
      options.runtimeDir = resolve(val);
    } else if (arg.startsWith('--runtime-dir=')) {
      const val = arg.slice('--runtime-dir='.length);
      if (!val) throw new Error('Invalid value for --runtime-dir');
      options.runtimeDir = resolve(val);
    } else if (arg === '--release-root') {
      const val = argv[++idx];
      if (!val) throw new Error('Missing value for --release-root');
      options.releaseRoot = resolve(val);
    } else if (arg.startsWith('--release-root=')) {
      const val = arg.slice('--release-root='.length);
      if (!val) throw new Error('Invalid value for --release-root');
      options.releaseRoot = resolve(val);
    } else if (arg === '--service-unit') {
      const val = argv[++idx];
      if (!val || !/^[A-Za-z0-9@._-]+$/.test(val) || val.includes('..')) throw new Error('Invalid value for --service-unit');
      options.serviceUnit = val;
    } else if (arg.startsWith('--service-unit=')) {
      const val = arg.slice('--service-unit='.length);
      if (!val || !/^[A-Za-z0-9@._-]+$/.test(val) || val.includes('..')) throw new Error('Invalid value for --service-unit');
      options.serviceUnit = val;
    } else if (arg === '--node') {
      const val = argv[++idx];
      if (!val) throw new Error('Missing value for --node');
      options.nodePath = val;
    } else if (arg.startsWith('--node=')) {
      const val = arg.slice('--node='.length);
      if (!val) throw new Error('Invalid value for --node');
      options.nodePath = val;
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }
  if (options.runtimes.length === 0) {
    options.runtimes = ['codex', 'antigravity'];
  }
  if (!options.platform) {
    options.platform = detectPlatform();
  }
  if (!options.runtimeDir) {
    options.runtimeDir = options.platform === 'macos'
      ? join(home, '.local', 'share', 'agentopsdeck', 'run')
      : (process.env.XDG_RUNTIME_DIR || join(home, '.local', 'share', 'agentopsdeck', 'run'));
  }
  return options;
}

export function resolveEntryPath(releaseRoot, entryRelPath) {
  const candidate = join(releaseRoot, entryRelPath);
  if (existsSync(candidate)) return candidate;
  const repoCandidate = join(DEFAULT_REPO_DIR, entryRelPath);
  if (existsSync(repoCandidate)) return repoCandidate;
  return candidate;
}

export function renderSystemdUnit(spec, options) {
  const socketPath = join(options.runtimeDir, spec.socketName);
  const entryPath = resolveEntryPath(options.releaseRoot, spec.entryRelPath);
  return [
    '[Unit]',
    `Description=AgentOpsDeck Detached ${spec.label} Runtime Daemon`,
    'After=network-online.target',
    '',
    '[Service]',
    'Type=simple',
    `EnvironmentFile=-${options.envFile}`,
    `Environment=${spec.envKey}=${socketPath}`,
    `ExecStart=${options.nodePath} ${entryPath}`,
    'Restart=on-failure',
    'RestartSec=3',
    '',
    '[Install]',
    'WantedBy=default.target',
    '',
  ].join('\n');
}

export function renderSystemdDropIn(runtimes, options) {
  const units = runtimes.map(id => RUNTIME_SPECS[id].systemdUnit).join(' ');
  const envLines = runtimes.map(id => {
    const spec = RUNTIME_SPECS[id];
    return `Environment=${spec.envKey}=${join(options.runtimeDir, spec.socketName)}`;
  });
  return [
    '[Unit]',
    `Wants=${units}`,
    `After=${units}`,
    '',
    '[Service]',
    ...envLines,
    '',
  ].join('\n');
}

function escapeXml(value) {
  return String(value)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

export function renderLaunchdPlist(spec, options) {
  const socketPath = join(options.runtimeDir, spec.socketName);
  const entryPath = resolveEntryPath(options.releaseRoot, spec.entryRelPath);
  const logDir = join(dirname(options.runtimeDir), 'logs');
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    '<dict>',
    '  <key>Label</key>',
    `  <string>${escapeXml(spec.launchdLabel)}</string>`,
    '  <key>ProgramArguments</key>',
    '  <array>',
    `    <string>${escapeXml(options.nodePath)}</string>`,
    `    <string>${escapeXml(entryPath)}</string>`,
    '  </array>',
    '  <key>EnvironmentVariables</key>',
    '  <dict>',
    `    <key>${escapeXml(spec.envKey)}</key>`,
    `    <string>${escapeXml(socketPath)}</string>`,
    '  </dict>',
    '  <key>RunAtLoad</key>',
    '  <true/>',
    '  <key>KeepAlive</key>',
    '  <true/>',
    '  <key>StandardOutPath</key>',
    `  <string>${escapeXml(join(logDir, `${spec.id}-daemon.out.log`))}</string>`,
    '  <key>StandardErrorPath</key>',
    `  <string>${escapeXml(join(logDir, `${spec.id}-daemon.err.log`))}</string>`,
    '</dict>',
    '</plist>',
    '',
  ].join('\n');
}

export function upsertEnvContent(existingContent, updates) {
  const lines = existingContent ? existingContent.replace(/\r\n/g, '\n').split('\n') : [];
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
  const remaining = new Map(Object.entries(updates));
  const nextLines = lines.map(line => {
    const match = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=/.exec(line);
    if (!match) return line;
    const key = match[1];
    if (!remaining.has(key)) return line;
    const value = remaining.get(key);
    remaining.delete(key);
    return `${key}=${value}`;
  });
  for (const [key, value] of remaining.entries()) {
    nextLines.push(`${key}=${value}`);
  }
  return `${nextLines.join('\n')}\n`;
}

export function parseEnvFile(content) {
  const out = {};
  for (const rawLine of String(content ?? '').split('\n')) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    const val = line.slice(eq + 1).trim();
    out[key] = val;
  }
  return out;
}

export function inspectDaemonStatus(options, deps = {}) {
  const exists = deps.existsSync ?? existsSync;
  const readFile = deps.readFileSync ?? ((file) => readFileSync(file, 'utf8'));
  const envVars = exists(options.envFile) ? parseEnvFile(readFile(options.envFile)) : {};
  const home = deps.homeDir ?? homedir();
  const runtimes = {};
  for (const id of options.runtimes) {
    const spec = RUNTIME_SPECS[id];
    const configuredSocket = envVars[spec.envKey] || undefined;
    const configuredUrl = envVars[spec.urlEnvKey] || undefined;
    const expectedSocket = configuredSocket ?? join(options.runtimeDir, spec.socketName);
    const unitFile = options.platform === 'macos'
      ? join(home, 'Library', 'LaunchAgents', `${spec.launchdLabel}.plist`)
      : join(home, '.config', 'systemd', 'user', spec.systemdUnit);
    runtimes[id] = {
      configured: Boolean(configuredSocket || configuredUrl),
      ...(configuredSocket ? { socket: configuredSocket } : {}),
      ...(configuredUrl ? { url: configuredUrl } : {}),
      socketExists: exists(expectedSocket),
      unitFile,
      unitInstalled: exists(unitFile),
    };
  }
  return {
    platform: options.platform,
    envFile: options.envFile,
    runtimeDir: options.runtimeDir,
    runtimes,
  };
}

export function renderArtifacts(options, deps = {}) {
  const home = deps.homeDir ?? homedir();
  const files = [];
  const envUpdates = {};
  for (const id of options.runtimes) {
    const spec = RUNTIME_SPECS[id];
    const socketPath = join(options.runtimeDir, spec.socketName);
    envUpdates[spec.envKey] = socketPath;
    if (options.platform === 'macos') {
      files.push({
        path: join(home, 'Library', 'LaunchAgents', `${spec.launchdLabel}.plist`),
        content: renderLaunchdPlist(spec, options),
      });
    } else {
      files.push({
        path: join(home, '.config', 'systemd', 'user', spec.systemdUnit),
        content: renderSystemdUnit(spec, options),
      });
    }
  }
  if (options.platform === 'linux') {
    files.push({
      path: join(home, '.config', 'systemd', 'user', `${options.serviceUnit}.d`, '10-detached-daemons.conf'),
      content: renderSystemdDropIn(options.runtimes, options),
    });
  }
  return { files, envUpdates };
}

function defaultRun(file, args) {
  return execFileSync(file, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

export function installDaemons(options, deps = {}) {
  const run = deps.run ?? defaultRun;
  const artifacts = renderArtifacts(options, deps);
  const writtenFiles = [];
  mkdirSync(options.runtimeDir, { recursive: true, mode: 0o700 });
  if (options.platform === 'macos') {
    mkdirSync(join(dirname(options.runtimeDir), 'logs'), { recursive: true, mode: 0o700 });
  }
  for (const file of artifacts.files) {
    mkdirSync(dirname(file.path), { recursive: true });
    writeFileSync(file.path, file.content, 'utf8');
    writtenFiles.push(file.path);
  }
  const existingEnv = existsSync(options.envFile) ? readFileSync(options.envFile, 'utf8') : '';
  const nextEnv = upsertEnvContent(existingEnv, artifacts.envUpdates);
  mkdirSync(dirname(options.envFile), { recursive: true });
  writeFileSync(options.envFile, nextEnv, { encoding: 'utf8', mode: 0o600 });
  writtenFiles.push(options.envFile);

  const executedCommands = [];
  if (options.start) {
    if (options.platform === 'linux') {
      run('systemctl', ['--user', 'daemon-reload']);
      executedCommands.push('systemctl --user daemon-reload');
      for (const id of options.runtimes) {
        const unit = RUNTIME_SPECS[id].systemdUnit;
        run('systemctl', ['--user', 'enable', '--now', unit]);
        executedCommands.push(`systemctl --user enable --now ${unit}`);
      }
    } else {
      const home = deps.homeDir ?? homedir();
      for (const id of options.runtimes) {
        const plist = join(home, 'Library', 'LaunchAgents', `${RUNTIME_SPECS[id].launchdLabel}.plist`);
        run('launchctl', ['load', '-w', plist]);
        executedCommands.push(`launchctl load -w ${plist}`);
      }
    }
  }
  return {
    platform: options.platform,
    runtimes: options.runtimes,
    envFile: options.envFile,
    envUpdates: artifacts.envUpdates,
    writtenFiles,
    started: options.start,
    executedCommands,
  };
}

function printHelp() {
  console.log([
    'Usage: node scripts/aod-runtime-daemons.mjs [options]',
    '',
    'One-click setup & status for AgentOpsDeck detached runtime daemons (Codex & Antigravity).',
    '',
    'Modes:',
    '  --status                 Inspect configured env vars, unit files, and sockets (default)',
    '  --render                 Print generated systemd/launchd unit files without writing',
    '  --install                Write unit files, systemd drop-in, and update env file',
    '',
    'Options:',
    '  --start                  Enable & start installed daemons (with --install)',
    '  --codex                  Manage Codex detached daemon (default: both codex & antigravity)',
    '  --antigravity            Manage Antigravity detached daemon',
    '  --platform <linux|macos> Target init system (default: auto-detected)',
    '  --env-file <path>        Env file to update (default: ~/.config/agentopsdeck/env)',
    '  --runtime-dir <dir>      Socket directory (default: $XDG_RUNTIME_DIR or ~/.local/share/agentopsdeck/run)',
    '  --release-root <dir>     AOD release root (default: ~/.local/share/agentopsdeck/releases/current)',
    '  --service-unit <unit>    Main AOD systemd unit for drop-in (default: agentopsdeck.service)',
    '  --node <path>            Node.js binary path (default: current process.execPath)',
    '  --json                   Output machine-readable JSON',
    '  -h, --help               Show this help message',
  ].join('\n'));
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  try {
    const options = parseCliArgs(process.argv.slice(2));
    if (options.help) {
      printHelp();
      process.exit(0);
    }
    if (options.mode === 'render') {
      const rendered = renderArtifacts(options);
      if (options.json) {
        console.log(JSON.stringify(rendered, null, 2));
      } else {
        for (const file of rendered.files) {
          console.log(`# ${file.path}\n${file.content}`);
        }
      }
    } else if (options.mode === 'install') {
      const result = installDaemons(options);
      if (options.json) {
        console.log(JSON.stringify(result, null, 2));
      } else {
        console.log(`Installed detached runtime daemons (${result.runtimes.join(', ')}) for ${result.platform}:`);
        for (const file of result.writtenFiles) console.log(`  - ${file}`);
        if (result.started) {
          console.log('Started daemons via:');
          for (const cmd of result.executedCommands) console.log(`  $ ${cmd}`);
        } else {
          console.log('Re-run with --start (or run systemctl --user daemon-reload && enable --now) to activate.');
        }
      }
    } else {
      const status = inspectDaemonStatus(options);
      if (options.json) {
        console.log(JSON.stringify(status, null, 2));
      } else {
        console.log(`Detached runtime daemons (${status.platform}) · env: ${status.envFile}`);
        for (const [id, info] of Object.entries(status.runtimes)) {
          console.log(`  - ${id}: configured=${info.configured} unitInstalled=${info.unitInstalled} socketExists=${info.socketExists}`);
        }
      }
    }
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  }
}
