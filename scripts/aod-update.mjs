#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { compareSemver, isPreviewReleaseTag, parseSemver } from './release.mjs';
import { inspectDaemonStatus, installDaemons, parseCliArgs as parseDaemonCliArgs } from './aod-runtime-daemons.mjs';

const defaultRepoDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');

export function channelToBranch(channel) {
  if (channel === 'preview') return 'dev';
  if (channel === 'stable') return 'main';
  throw new Error(`Unsupported release channel: ${channel}. Expected stable or preview.`);
}

export function parseCliArgs(argv) {
  const options = {
    channel: 'stable',
    mode: 'check',
    json: false,
    dryRun: false,
    skipInstall: false,
    skipBuild: false,
    withDaemons: false,
    remote: 'origin',
    repoDir: defaultRepoDir,
    help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      options.help = true;
    } else if (arg === '--channel' || arg === '-c') {
      const value = argv[++i];
      if (value !== 'stable' && value !== 'preview') {
        throw new Error(`Invalid --channel value "${value ?? ''}". Expected stable or preview.`);
      }
      options.channel = value;
    } else if (arg.startsWith('--channel=')) {
      const value = arg.slice('--channel='.length);
      if (value !== 'stable' && value !== 'preview') {
        throw new Error(`Invalid --channel value "${value}". Expected stable or preview.`);
      }
      options.channel = value;
    } else if (arg === '--check') {
      options.mode = 'check';
    } else if (arg === '--apply' || arg === '--install') {
      options.mode = 'apply';
    } else if (arg === '--json') {
      options.json = true;
    } else if (arg === '--dry-run') {
      options.dryRun = true;
    } else if (arg === '--skip-install') {
      options.skipInstall = true;
    } else if (arg === '--skip-build') {
      options.skipBuild = true;
    } else if (arg === '--with-daemons') {
      options.withDaemons = true;
    } else if (arg === '--remote') {
      const value = argv[++i];
      if (!value || value.startsWith('-') || !/^[A-Za-z0-9._-]+$/.test(value)) throw new Error('Invalid value for --remote');
      options.remote = value;
    } else if (arg.startsWith('--remote=')) {
      const value = arg.slice('--remote='.length);
      if (!value || value.startsWith('-') || !/^[A-Za-z0-9._-]+$/.test(value)) throw new Error('Invalid value for --remote');
      options.remote = value;
    } else if (arg === '--repo') {
      const value = argv[++i];
      if (!value) throw new Error('Missing value for --repo');
      options.repoDir = resolve(value);
    } else if (arg.startsWith('--repo=')) {
      const value = arg.slice('--repo='.length);
      if (!value) throw new Error('Invalid value for --repo');
      options.repoDir = resolve(value);
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }
  return options;
}

export function selectLatestChannelTag(tags, channel) {
  let best = null;
  for (const entry of tags) {
    const tag = typeof entry === 'string' ? entry : entry.tag;
    const parsed = parseSemver(tag);
    if (!parsed) continue;
    if (channel === 'stable' && isPreviewReleaseTag(tag)) continue;
    if (!best || compareSemver(parsed, best.parsed) > 0) {
      best = {
        tag: parsed.tag,
        commit: typeof entry === 'string' ? undefined : entry.commit,
        parsed,
      };
    }
  }
  return best ? { tag: best.tag, ...(best.commit ? { commit: best.commit } : {}) } : null;
}

export function parseLsRemoteTags(stdout) {
  const byTag = new Map();
  for (const rawLine of String(stdout ?? '').split('\n')) {
    const line = rawLine.trim();
    if (!line) continue;
    const [commit, ref] = line.split(/\s+/);
    if (!commit || !ref || !ref.startsWith('refs/tags/')) continue;
    const rawName = ref.slice('refs/tags/'.length);
    const isPeeled = rawName.endsWith('^{}');
    const tag = isPeeled ? rawName.slice(0, -3) : rawName;
    if (!parseSemver(tag)) continue;
    const existing = byTag.get(tag);
    if (!existing || isPeeled) {
      byTag.set(tag, { commit: commit.slice(0, 64), peeled: isPeeled });
    }
  }
  return [...byTag.entries()].map(([tag, info]) => ({ tag, commit: info.commit }));
}

function defaultRun(file, args, cwd) {
  if (process.platform === 'win32' && file === 'pnpm') {
    return execFileSync(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', 'pnpm.cmd', ...args], {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
  }
  return execFileSync(file, args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
}

export function runAodUpdate(options, deps = {}) {
  const run = deps.run ?? defaultRun;
  const nullHooksPath = process.platform === 'win32' ? 'NUL' : '/dev/null';
  const git = (args) => String(run('git', ['-c', `core.hooksPath=${nullHooksPath}`, ...args], options.repoDir) ?? '').trim();
  const branch = channelToBranch(options.channel);
  const remote = options.remote;

  git(['fetch', '--prune', remote, branch]);
  const localCommit = git(['rev-parse', 'HEAD']);
  const remoteCommit = git(['rev-parse', `${remote}/${branch}`]);
  const revCounts = git(['rev-list', '--left-right', '--count', `HEAD...${remote}/${branch}`]);
  const [aheadRaw, behindRaw] = revCounts.split(/\s+/);
  const aheadCount = Number(aheadRaw ?? 0) || 0;
  const behindCount = Number(behindRaw ?? 0) || 0;
  const dirty = git(['status', '--porcelain']).length > 0;
  const localTagsRaw = git(['tag', '--points-at', 'HEAD']);
  const remoteTagsRaw = git(['ls-remote', '--tags', remote]);
  const currentTag = selectLatestChannelTag(localTagsRaw.split('\n').filter(Boolean), options.channel)?.tag;
  const latestTagEntry = selectLatestChannelTag(parseLsRemoteTags(remoteTagsRaw), options.channel);
  const daemonInspector = deps.inspectDaemons ?? (() => inspectDaemonStatus(parseDaemonCliArgs(['--status'])));
  const detachedDaemons = (() => {
    try {
      return daemonInspector();
    } catch {
      return undefined;
    }
  })();

  const summary = {
    channel: options.channel,
    remote,
    branch,
    repoDir: options.repoDir,
    localCommit,
    remoteCommit,
    aheadCount,
    behindCount,
    upToDate: behindCount === 0 && localCommit === remoteCommit,
    workingTreeDirty: dirty,
    ...(currentTag ? { currentTag } : {}),
    ...(latestTagEntry ? { latestTag: latestTagEntry.tag, ...(latestTagEntry.commit ? { latestTagCommit: latestTagEntry.commit } : {}) } : {}),
    applied: false,
    dryRun: options.dryRun,
    ...(detachedDaemons ? { detachedDaemons } : {}),
  };

  if (options.mode === 'check') {
    return summary;
  }

  if (dirty) {
    throw new Error('Working tree has uncommitted changes; clean or stash them before applying updates.');
  }

  if (options.dryRun) {
    return { ...summary, applied: false, dryRun: true };
  }

  const currentBranch = git(['rev-parse', '--abbrev-ref', 'HEAD']);
  if (currentBranch !== branch) {
    try {
      git(['checkout', branch]);
    } catch {
      git(['checkout', '-B', branch, `${remote}/${branch}`]);
    }
  }
  git(['merge', '--ff-only', `${remote}/${branch}`]);
  const updatedCommit = git(['rev-parse', 'HEAD']);

  if (!options.skipInstall) {
    run('pnpm', ['install', '--frozen-lockfile', '--prod=false'], options.repoDir);
  }
  if (!options.skipBuild) {
    run('pnpm', ['--workspace-concurrency=1', '-r', 'build'], options.repoDir);
  }

  let daemonsInstalled;
  if (options.withDaemons) {
    const daemonInstaller = deps.installDaemons ?? (() => installDaemons(parseDaemonCliArgs(['--install', '--start'])));
    daemonsInstalled = daemonInstaller();
  }

  return {
    ...summary,
    localCommit: updatedCommit,
    behindCount: 0,
    aheadCount: 0,
    upToDate: updatedCommit === remoteCommit,
    applied: true,
    ...(daemonsInstalled ? { daemonsInstalled } : {}),
  };
}

function printHelp() {
  console.log([
    'Usage: node scripts/aod-update.mjs [options]',
    '',
    'Options:',
    '  --channel <stable|preview>  Release channel to track (stable -> main, preview -> dev). Default: stable',
    '  --check                     Check remote commits and latest channel release tag (default)',
    '  --apply                     Switch/fast-forward to the channel branch, install deps, and build',
    '  --dry-run                   Preview --apply without modifying git checkout or building',
    '  --skip-install              Skip pnpm install during --apply',
    '  --skip-build                Skip pnpm build during --apply',
    '  --with-daemons              Also install & start detached Codex/Antigravity daemons during --apply',
    '  --remote <name>             Git remote name (default: origin)',
    '  --repo <dir>                Repository directory (default: current workspace root)',
    '  --json                      Print machine-readable JSON summary',
    '  -h, --help                  Show this help message',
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
    const result = runAodUpdate(options);
    if (options.json) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      console.log(`Channel: ${result.channel} (${result.remote}/${result.branch})`);
      console.log(`Local:   ${result.localCommit.slice(0, 7)}${result.currentTag ? ` (${result.currentTag})` : ''}`);
      console.log(`Remote:  ${result.remoteCommit.slice(0, 7)}${result.latestTag ? ` (latest ${result.channel} tag: ${result.latestTag})` : ''}`);
      console.log(`Status:  ${result.applied ? 'Updated' : result.upToDate ? 'Up to date' : `${result.behindCount} commit(s) behind`}${result.dryRun ? ' [dry-run]' : ''}`);
    }
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  }
}
