import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, symlinkSync, writeFileSync } from 'node:fs';
import { mkdir, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import {
  AGENTOPSDECK_BUILD,
  AGENTOPSDECK_VERSION,
  channelToDefaultBranch,
  isAodReleaseChannel,
  isAodSelfUpdateActivePhase,
  isNewerReleaseTag,
  isSafeGitBranchName,
  parseReleaseTag,
  selectLatestReleaseTagForChannel,
  type AodReleaseChannel,
  type AodSelfUpdateApplyRequest,
  type AodSelfUpdateCheckRequest,
  type AodSelfUpdateCommit,
  type AodSelfUpdatePhase,
  type AodSelfUpdateSnapshot,
} from '@agentopsdeck/shared';
import type { ServerConfig } from '../config.js';

const execFileAsync = promisify(execFile);

const MAX_LOG_LINES = 80;
const MAX_LOG_LINE_CHARS = 320;
const MAX_ERROR_CHARS = 500;
const DEFAULT_GIT_TIMEOUT_MS = 60_000;
const DEFAULT_BUILD_TIMEOUT_MS = 10 * 60_000;
const INITIAL_AUTO_CHECK_DELAY_MS = 15_000;
const MIN_BUILD_OLD_SPACE_MB = 2048;

export class AodSelfUpdateError extends Error {
  constructor(
    readonly status: 400 | 403 | 409 | 500 | 503,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

export type SelfUpdateCommandResult = {
  stdout: string;
  stderr: string;
};

export type SelfUpdateCommandRunner = (options: {
  file: string;
  args: string[];
  cwd: string;
  timeoutMs: number;
  signal?: AbortSignal | undefined;
  envOverrides?: NodeJS.ProcessEnv | undefined;
}) => Promise<SelfUpdateCommandResult>;

export type SelfUpdateStageRelease = (options: {
  repoDir: string;
  destination: string;
}) => Promise<{ destination: string; files?: number }>;

export type SelfUpdateDependencies = {
  config: ServerConfig['selfUpdate'];
  currentVersion?: string;
  currentRevision?: string;
  currentBuildTime?: string;
  now?: () => number;
  runCommand?: SelfUpdateCommandRunner;
  stageRelease?: SelfUpdateStageRelease;
  swapSymlink?: (targetDir: string, symlinkPath: string) => void;
  scheduleRestart?: (unit: string) => void;
  verifyRepoDir?: (repoDir: string) => boolean;
  initialAutoCheckDelayMs?: number;
};

type PersistedSelfUpdateState = {
  phase: AodSelfUpdatePhase;
  channel?: AodReleaseChannel;
  jobId?: string;
  startedAt?: number;
  finishedAt?: number;
  lastCheckedAt?: number;
  localCommit?: string;
  remoteCommit?: string;
  behindCount?: number;
  aheadCount?: number;
  upToDate?: boolean;
  currentTag?: string;
  latestTag?: string;
  latestTagCommit?: string;
  hasNewReleaseTag?: boolean;
  lastAutoCheckedAt?: number;
  commits?: AodSelfUpdateCommit[];
  workingTreeDirty?: boolean;
  targetCommit?: string;
  stagedReleaseDir?: string;
  error?: string;
  logs: string[];
};

const SAFE_ENV_KEYS = new Set([
  'PATH',
  'HOME',
  'USER',
  'LOGNAME',
  'LANG',
  'LC_ALL',
  'TMPDIR',
  'TEMP',
  'TMP',
  'SSH_AUTH_SOCK',
  'GIT_SSH_COMMAND',
  'GIT_CONFIG_GLOBAL',
  'GH_CONFIG_DIR',
  'XDG_RUNTIME_DIR',
  'DBUS_SESSION_BUS_ADDRESS',
  'NODE_OPTIONS',
  'COREPACK_HOME',
  'PNPM_HOME',
]);

function filteredCommandEnv(envOverrides?: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    GIT_TERMINAL_PROMPT: '0',
    CI: 'true',
  };
  for (const key of SAFE_ENV_KEYS) {
    const value = process.env[key];
    if (value !== undefined) env[key] = value;
  }
  if (envOverrides) {
    for (const [key, value] of Object.entries(envOverrides)) {
      if (value === undefined) delete env[key];
      else env[key] = value;
    }
  }
  return env;
}

export function ensureBuildNodeOptions(existingNodeOptions: string | undefined, minOldSpaceMb = MIN_BUILD_OLD_SPACE_MB): string {
  const raw = (existingNodeOptions ?? '').trim();
  if (!raw) return `--max-old-space-size=${minOldSpaceMb}`;
  const matches = [...raw.matchAll(/--max-old-space-size(?:=|\s+)(\d+)/g)];
  if (matches.length === 0) {
    return `${raw} --max-old-space-size=${minOldSpaceMb}`;
  }
  const maxConfigured = matches.reduce((best, match) => {
    const parsed = Number(match[1]);
    return Number.isFinite(parsed) && parsed > best ? parsed : best;
  }, 0);
  if (maxConfigured >= minOldSpaceMb) return raw;
  const stripped = raw.replace(/(?:^|\s)--max-old-space-size(?:=|\s+)\d+/g, '').trim();
  return stripped ? `${stripped} --max-old-space-size=${minOldSpaceMb}` : `--max-old-space-size=${minOldSpaceMb}`;
}

function commitMatchesRevision(commit: string | undefined, revision: string | undefined): boolean {
  const left = commit?.trim();
  const right = revision?.trim();
  if (!left || !right || right === 'unknown') return false;
  return left === right || left.startsWith(right) || right.startsWith(left);
}

function sanitizeLine(input: string, maxLen = MAX_LOG_LINE_CHARS): string {
  return input
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '')
    .replace(/(https?:\/\/)[^@\s/]+@/gi, '$1***@')
    .replace(/\b(gh[pousr]_[A-Za-z0-9_]{12,}|github_pat_[A-Za-z0-9_]{12,}|Bearer\s+[A-Za-z0-9._-]{12,})\b/gi, '***')
    .trim()
    .slice(0, maxLen);
}

async function defaultRunCommand(options: {
  file: string;
  args: string[];
  cwd: string;
  timeoutMs: number;
  signal?: AbortSignal | undefined;
  envOverrides?: NodeJS.ProcessEnv | undefined;
}): Promise<SelfUpdateCommandResult> {
  const { stdout, stderr } = await execFileAsync(options.file, options.args, {
    cwd: options.cwd,
    env: filteredCommandEnv(options.envOverrides),
    timeout: options.timeoutMs,
    maxBuffer: 8 * 1024 * 1024,
    ...(options.signal ? { signal: options.signal } : {}),
  });
  return { stdout: String(stdout ?? ''), stderr: String(stderr ?? '') };
}

async function defaultStageRelease(options: {
  repoDir: string;
  destination: string;
}): Promise<{ destination: string; files?: number }> {
  const scriptPath = join(options.repoDir, 'scripts', 'stage-candidate-release.mjs');
  const { stdout } = await execFileAsync(process.execPath, [scriptPath, options.destination], {
    cwd: options.repoDir,
    env: filteredCommandEnv(),
    timeout: DEFAULT_BUILD_TIMEOUT_MS,
    maxBuffer: 8 * 1024 * 1024,
  });
  const parsed = JSON.parse(String(stdout ?? '').trim()) as { destination?: unknown; files?: unknown };
  if (typeof parsed.destination !== 'string' || !parsed.destination) {
    throw new Error('stage-candidate-release.mjs returned invalid staging metadata');
  }
  return {
    destination: parsed.destination,
    ...(typeof parsed.files === 'number' ? { files: parsed.files } : {}),
  };
}

function defaultSwapSymlink(targetDir: string, symlinkPath: string): void {
  const parent = dirname(symlinkPath);
  mkdirSync(parent, { recursive: true });
  const tempLink = join(parent, `.current-swap-${randomUUID()}`);
  symlinkSync(targetDir, tempLink);
  renameSync(tempLink, symlinkPath);
}

function defaultScheduleRestart(unit: string): void {
  // Spawn a detached Node one-liner with shell: false so the HTTP response
  // finishes cleanly (~1.5s) before systemd restarts the host service.
  const child = spawn(
    process.execPath,
    [
      '-e',
      'const { execFileSync } = require("node:child_process"); const unit = process.argv[1]; setTimeout(() => { try { execFileSync("systemctl", ["--user", "restart", unit], { stdio: "ignore" }); } catch {} }, 1500);',
      unit,
    ],
    {
      detached: true,
      stdio: 'ignore',
      env: filteredCommandEnv(),
    },
  );
  child.unref();
}

function parseAheadBehind(stdout: string): { aheadCount: number; behindCount: number } {
  const parts = stdout.trim().split(/\s+/);
  const aheadCount = Number(parts[0] ?? 0);
  const behindCount = Number(parts[1] ?? 0);
  return {
    aheadCount: Number.isSafeInteger(aheadCount) && aheadCount >= 0 ? aheadCount : 0,
    behindCount: Number.isSafeInteger(behindCount) && behindCount >= 0 ? behindCount : 0,
  };
}

function parseCommits(stdout: string): AodSelfUpdateCommit[] {
  const commits: AodSelfUpdateCommit[] = [];
  for (const rawLine of stdout.split('\n')) {
    const line = rawLine.trim();
    if (!line) continue;
    const [hash, shortHash, subject, authoredAt] = line.split('\x1f');
    if (!hash || !shortHash) continue;
    commits.push({
      hash: hash.slice(0, 64),
      shortHash: shortHash.slice(0, 16),
      subject: sanitizeLine(subject ?? '', 180),
      ...(authoredAt ? { authoredAt: authoredAt.slice(0, 48) } : {}),
    });
  }
  return commits;
}

export function parseLsRemoteTags(stdout: string): Array<{ tag: string; commit: string }> {
  const byTag = new Map<string, { commit: string; peeled: boolean }>();
  for (const rawLine of stdout.split('\n')) {
    const line = rawLine.trim();
    if (!line) continue;
    const [commit, ref] = line.split(/\s+/);
    if (!commit || !ref || !ref.startsWith('refs/tags/')) continue;
    const rawName = ref.slice('refs/tags/'.length);
    const isPeeled = rawName.endsWith('^{}');
    const tag = isPeeled ? rawName.slice(0, -3) : rawName;
    if (!parseReleaseTag(tag)) continue;
    const existing = byTag.get(tag);
    if (!existing || isPeeled) {
      byTag.set(tag, { commit: commit.slice(0, 64), peeled: isPeeled });
    }
  }
  return [...byTag.entries()].map(([tag, info]) => ({ tag, commit: info.commit }));
}

function parseLocalTags(stdout: string): Array<{ tag: string }> {
  const tags: Array<{ tag: string }> = [];
  for (const rawLine of stdout.split('\n')) {
    const tag = rawLine.trim();
    if (!tag || !parseReleaseTag(tag)) continue;
    tags.push({ tag });
  }
  return tags;
}

function extractCommandFailureMessage(error: unknown): string {
  if (error && typeof error === 'object') {
    const record = error as { stderr?: unknown; stdout?: unknown; message?: unknown };
    const stderr = typeof record.stderr === 'string' ? record.stderr.trim() : '';
    if (stderr) {
      const lines = stderr.split('\n').map(line => line.trim()).filter(Boolean);
      const tail = lines.slice(-3).join(' | ');
      if (tail) return sanitizeLine(tail, MAX_ERROR_CHARS);
    }
    if (typeof record.message === 'string' && record.message.trim()) {
      return sanitizeLine(record.message, MAX_ERROR_CHARS);
    }
  }
  return sanitizeLine(String(error ?? 'Update failed'), MAX_ERROR_CHARS);
}

function isMissingNativeBuildToolError(error: unknown): boolean {
  const combined = [
    error && typeof error === 'object' && typeof (error as { stderr?: unknown }).stderr === 'string' ? (error as { stderr: string }).stderr : '',
    error && typeof error === 'object' && typeof (error as { stdout?: unknown }).stdout === 'string' ? (error as { stdout: string }).stdout : '',
    error instanceof Error ? error.message : '',
  ].join('\n');
  return /not found:\s*make|gyp ERR!|node-pty/i.test(combined);
}

export class AodSelfUpdateService {
  private readonly config: ServerConfig['selfUpdate'];
  private readonly currentVersion: string;
  private readonly currentRevision: string;
  private readonly currentBuildTime: string | undefined;
  private readonly now: () => number;
  private readonly runCommand: SelfUpdateCommandRunner;
  private readonly stageRelease: SelfUpdateStageRelease;
  private readonly swapSymlink: (targetDir: string, symlinkPath: string) => void;
  private readonly scheduleRestart: (unit: string) => void;
  private readonly verifyRepoDir: (repoDir: string) => boolean;
  private state: PersistedSelfUpdateState;
  private activeJob: Promise<void> | undefined;
  private activeCheck: Promise<AodSelfUpdateSnapshot> | undefined;
  private activeTagCheck: Promise<AodSelfUpdateSnapshot> | undefined;
  private autoCheckInitialTimer: NodeJS.Timeout | undefined;
  private autoCheckTimer: NodeJS.Timeout | undefined;
  private pendingPersist: Promise<void> = Promise.resolve();
  private closed = false;

  constructor(deps: SelfUpdateDependencies) {
    this.config = deps.config;
    this.currentVersion = deps.currentVersion ?? AGENTOPSDECK_VERSION;
    this.currentRevision = deps.currentRevision ?? AGENTOPSDECK_BUILD.revision;
    this.currentBuildTime = deps.currentBuildTime ?? AGENTOPSDECK_BUILD.builtAt;
    this.now = deps.now ?? Date.now;
    this.runCommand = deps.runCommand ?? defaultRunCommand;
    this.stageRelease = deps.stageRelease ?? defaultStageRelease;
    this.swapSymlink = deps.swapSymlink ?? defaultSwapSymlink;
    this.scheduleRestart = deps.scheduleRestart ?? defaultScheduleRestart;
    this.verifyRepoDir = deps.verifyRepoDir ?? (dir => existsSync(join(dir, '.git')));
    this.state = this.loadState();
    this.reconcileOnStartup();
    this.startAutoCheckScheduler(deps.initialAutoCheckDelayMs ?? INITIAL_AUTO_CHECK_DELAY_MS);
  }

  private startAutoCheckScheduler(initialDelayMs: number): void {
    const intervalMs = this.config.autoCheckIntervalMs ?? 0;
    if (intervalMs <= 0) return;
    const cfg = this.isConfigured();
    if (!cfg.configured) return;
    const runSafely = () => {
      if (this.closed || this.activeJob || this.activeCheck || this.activeTagCheck) return;
      void this.checkReleaseTags().catch(() => {
        /* Background release-tag check is best-effort and silent on transient errors */
      });
    };
    this.autoCheckInitialTimer = setTimeout(() => {
      this.autoCheckInitialTimer = undefined;
      runSafely();
      if (this.closed) return;
      this.autoCheckTimer = setInterval(runSafely, intervalMs);
      this.autoCheckTimer.unref?.();
    }, Math.max(0, initialDelayMs));
    this.autoCheckInitialTimer.unref?.();
  }

  private loadState(): PersistedSelfUpdateState {
    try {
      if (!existsSync(this.config.stateFile)) {
        return { phase: 'idle', logs: [] };
      }
      const raw = JSON.parse(readFileSync(this.config.stateFile, 'utf8')) as Partial<PersistedSelfUpdateState>;
      if (!raw || typeof raw !== 'object') return { phase: 'idle', logs: [] };
      return {
        phase: typeof raw.phase === 'string' ? (raw.phase as AodSelfUpdatePhase) : 'idle',
        ...(isAodReleaseChannel(raw.channel) ? { channel: raw.channel } : {}),
        ...(typeof raw.jobId === 'string' ? { jobId: raw.jobId } : {}),
        ...(typeof raw.startedAt === 'number' ? { startedAt: raw.startedAt } : {}),
        ...(typeof raw.finishedAt === 'number' ? { finishedAt: raw.finishedAt } : {}),
        ...(typeof raw.lastCheckedAt === 'number' ? { lastCheckedAt: raw.lastCheckedAt } : {}),
        ...(typeof raw.localCommit === 'string' ? { localCommit: raw.localCommit } : {}),
        ...(typeof raw.remoteCommit === 'string' ? { remoteCommit: raw.remoteCommit } : {}),
        ...(typeof raw.behindCount === 'number' ? { behindCount: raw.behindCount } : {}),
        ...(typeof raw.aheadCount === 'number' ? { aheadCount: raw.aheadCount } : {}),
        ...(typeof raw.upToDate === 'boolean' ? { upToDate: raw.upToDate } : {}),
        ...(typeof raw.currentTag === 'string' ? { currentTag: raw.currentTag } : {}),
        ...(typeof raw.latestTag === 'string' ? { latestTag: raw.latestTag } : {}),
        ...(typeof raw.latestTagCommit === 'string' ? { latestTagCommit: raw.latestTagCommit } : {}),
        ...(typeof raw.hasNewReleaseTag === 'boolean' ? { hasNewReleaseTag: raw.hasNewReleaseTag } : {}),
        ...(typeof raw.lastAutoCheckedAt === 'number' ? { lastAutoCheckedAt: raw.lastAutoCheckedAt } : {}),
        ...(Array.isArray(raw.commits) ? { commits: raw.commits } : {}),
        ...(typeof raw.workingTreeDirty === 'boolean' ? { workingTreeDirty: raw.workingTreeDirty } : {}),
        ...(typeof raw.targetCommit === 'string' ? { targetCommit: raw.targetCommit } : {}),
        ...(typeof raw.stagedReleaseDir === 'string' ? { stagedReleaseDir: raw.stagedReleaseDir } : {}),
        ...(typeof raw.error === 'string' ? { error: raw.error } : {}),
        logs: Array.isArray(raw.logs) ? raw.logs.filter((line): line is string => typeof line === 'string').slice(-MAX_LOG_LINES) : [],
      };
    } catch {
      return { phase: 'idle', logs: [] };
    }
  }

  private persistState(): void {
    const snapshotJson = JSON.stringify(this.state, null, 2);
    const stateFile = this.config.stateFile;
    this.pendingPersist = this.pendingPersist
      .catch(() => {})
      .then(async () => {
        const tmp = `${stateFile}.${randomUUID()}.tmp`;
        try {
          await mkdir(dirname(stateFile), { recursive: true, mode: 0o700 });
          await writeFile(tmp, snapshotJson, { mode: 0o600 });
          await rename(tmp, stateFile);
        } catch {
          await rm(tmp, { force: true }).catch(() => {});
          /* State persistence is best-effort and must not abort update flow */
        }
      });
  }

  private persistStateSync(): void {
    try {
      mkdirSync(dirname(this.config.stateFile), { recursive: true, mode: 0o700 });
      const tmp = `${this.config.stateFile}.${randomUUID()}.tmp`;
      writeFileSync(tmp, JSON.stringify(this.state, null, 2), { mode: 0o600 });
      renameSync(tmp, this.config.stateFile);
    } catch {
      /* State persistence is best-effort and must not abort update flow */
    }
  }

  private reconcileOnStartup(): void {
    if (this.state.phase === 'restarting') {
      const target = this.state.targetCommit?.trim();
      const current = this.currentRevision?.trim();
      const revisionMatches = Boolean(
        target
        && current
        && current !== 'unknown'
        && (target === current || target.startsWith(current) || current.startsWith(target)),
      );
      if (revisionMatches || !target) {
        this.state.phase = 'succeeded';
        this.state.finishedAt = this.now();
        this.state.localCommit = target ?? current;
        this.state.upToDate = true;
        this.state.behindCount = 0;
        this.state.commits = [];
        if (this.state.latestTag) {
          if (!isNewerReleaseTag(this.state.latestTag, this.currentVersion)) {
            this.state.hasNewReleaseTag = false;
          } else if (this.state.latestTagCommit && target && this.state.latestTagCommit.startsWith(target.slice(0, 7))) {
            this.state.currentTag = this.state.latestTag;
            this.state.hasNewReleaseTag = false;
          }
        }
        delete this.state.error;
        this.appendLog(`Service restarted cleanly on revision ${current || target || 'latest'}.`);
      } else {
        this.state.phase = 'failed';
        this.state.finishedAt = this.now();
        this.state.error = `Service restarted on revision ${current || 'unknown'} instead of expected ${target.slice(0, 7)}.`;
        this.appendLog(this.state.error);
      }
      this.persistStateSync();
    } else if (isAodSelfUpdateActivePhase(this.state.phase)) {
      this.state.phase = 'failed';
      this.state.finishedAt = this.now();
      this.state.error = 'Previous update was interrupted before completion.';
      this.appendLog(this.state.error);
      this.persistStateSync();
    }
  }

  private appendLog(message: string): void {
    const clean = sanitizeLine(message);
    if (!clean) return;
    const stamp = new Date(this.now()).toISOString().slice(11, 19);
    this.state.logs = [...this.state.logs, `[${stamp}] ${clean}`].slice(-MAX_LOG_LINES);
  }

  private resolveConfiguredRepoDir(): string | undefined {
    const dir = this.config.repoDir;
    if (!dir) return undefined;
    return this.verifyRepoDir(dir) ? dir : undefined;
  }

  private isConfigured(): { configured: boolean; reason?: string; repoDir?: string } {
    if (!this.config.enabled) {
      return { configured: false, reason: 'Self-update is disabled. Set AOD_SELF_UPDATE_ENABLED=true and AOD_SELF_UPDATE_REPO_DIR to enable web updates.' };
    }
    if (!this.config.repoDir) {
      return { configured: false, reason: 'AOD_SELF_UPDATE_REPO_DIR is not configured.' };
    }
    const repoDir = this.resolveConfiguredRepoDir();
    if (!repoDir) {
      return { configured: false, reason: 'Configured repository directory is not a valid git checkout.' };
    }
    return { configured: true, repoDir };
  }

  private activeChannel(override?: AodReleaseChannel): AodReleaseChannel {
    if (override && isAodReleaseChannel(override)) return override;
    if (this.state.channel && isAodReleaseChannel(this.state.channel)) return this.state.channel;
    return this.config.channel ?? 'stable';
  }

  private resolveBranchForChannel(channel: AodReleaseChannel, explicitBranch?: string): string {
    if (explicitBranch) return explicitBranch;
    if (channel === (this.config.channel ?? 'stable')) return this.config.branch;
    return channelToDefaultBranch(channel);
  }

  snapshot(): AodSelfUpdateSnapshot {
    const check = this.isConfigured();
    const channel = this.activeChannel();
    const branch = this.resolveBranchForChannel(channel);
    return {
      enabled: this.config.enabled,
      configured: check.configured,
      ...(check.reason ? { reason: check.reason } : {}),
      currentVersion: this.currentVersion,
      currentRevision: this.currentRevision,
      ...(this.currentBuildTime ? { currentBuildTime: this.currentBuildTime } : {}),
      remote: this.config.remote,
      branch,
      channel,
      ...(this.state.localCommit !== undefined ? { localCommit: this.state.localCommit } : {}),
      ...(this.state.remoteCommit !== undefined ? { remoteCommit: this.state.remoteCommit } : {}),
      ...(this.state.behindCount !== undefined ? { behindCount: this.state.behindCount } : {}),
      ...(this.state.aheadCount !== undefined ? { aheadCount: this.state.aheadCount } : {}),
      ...(this.state.upToDate !== undefined ? { upToDate: this.state.upToDate } : {}),
      ...(this.state.currentTag !== undefined ? { currentTag: this.state.currentTag } : {}),
      ...(this.state.latestTag !== undefined ? { latestTag: this.state.latestTag } : {}),
      ...(this.state.latestTagCommit !== undefined ? { latestTagCommit: this.state.latestTagCommit } : {}),
      ...(this.state.hasNewReleaseTag !== undefined ? { hasNewReleaseTag: this.state.hasNewReleaseTag } : {}),
      ...(this.state.lastAutoCheckedAt !== undefined ? { lastAutoCheckedAt: this.state.lastAutoCheckedAt } : {}),
      ...((this.config.autoCheckIntervalMs ?? 0) > 0 ? { autoCheckIntervalMs: this.config.autoCheckIntervalMs } : {}),
      ...(this.state.commits !== undefined ? { commits: this.state.commits } : {}),
      ...(this.state.workingTreeDirty !== undefined ? { workingTreeDirty: this.state.workingTreeDirty } : {}),
      hasReleaseStaging: Boolean(this.config.releasesDir && this.config.currentSymlink),
      hasRestartUnit: Boolean(this.config.systemdUnit),
      phase: this.state.phase,
      ...(this.state.jobId !== undefined ? { jobId: this.state.jobId } : {}),
      ...(this.state.startedAt !== undefined ? { startedAt: this.state.startedAt } : {}),
      ...(this.state.finishedAt !== undefined ? { finishedAt: this.state.finishedAt } : {}),
      ...(this.state.lastCheckedAt !== undefined ? { lastCheckedAt: this.state.lastCheckedAt } : {}),
      ...(this.state.targetCommit !== undefined ? { targetCommit: this.state.targetCommit } : {}),
      ...(this.state.stagedReleaseDir !== undefined ? { stagedReleaseDir: this.state.stagedReleaseDir } : {}),
      ...(this.state.error !== undefined ? { error: this.state.error } : {}),
      logs: [...this.state.logs],
    };
  }

  private async git(repoDir: string, args: string[], timeoutMs = DEFAULT_GIT_TIMEOUT_MS, signal?: AbortSignal): Promise<SelfUpdateCommandResult> {
    return this.runCommand({
      file: 'git',
      args: ['-c', 'core.hooksPath=/dev/null', ...args],
      cwd: repoDir,
      timeoutMs,
      signal,
    });
  }

  private async inspectReleaseTags(repoDir: string, remote: string, channel: AodReleaseChannel, signal?: AbortSignal): Promise<{
    currentTag?: string;
    latestTag?: string;
    latestTagCommit?: string;
    hasNewReleaseTag: boolean;
  }> {
    const [localTagsOut, remoteTagsOut] = await Promise.all([
      this.git(repoDir, ['tag', '--points-at', 'HEAD'], DEFAULT_GIT_TIMEOUT_MS, signal).catch(() => ({ stdout: '', stderr: '' })),
      this.git(repoDir, ['ls-remote', '--tags', remote], DEFAULT_GIT_TIMEOUT_MS, signal).catch(() => ({ stdout: '', stderr: '' })),
    ]);
    const currentTag = selectLatestReleaseTagForChannel(parseLocalTags(localTagsOut.stdout), channel)?.tag;
    const latestRemote = selectLatestReleaseTagForChannel(parseLsRemoteTags(remoteTagsOut.stdout), channel);
    const baseline = currentTag ?? this.currentVersion;
    const hasNewReleaseTag = Boolean(latestRemote && isNewerReleaseTag(latestRemote.tag, baseline));
    return {
      ...(currentTag ? { currentTag } : {}),
      ...(latestRemote ? { latestTag: latestRemote.tag, ...(latestRemote.commit ? { latestTagCommit: latestRemote.commit } : {}) } : {}),
      hasNewReleaseTag,
    };
  }

  private applyReleaseTagState(tagInfo: {
    currentTag?: string;
    latestTag?: string;
    latestTagCommit?: string;
    hasNewReleaseTag: boolean;
  }): void {
    if (tagInfo.currentTag !== undefined) this.state.currentTag = tagInfo.currentTag;
    else delete this.state.currentTag;
    if (tagInfo.latestTag !== undefined) this.state.latestTag = tagInfo.latestTag;
    else delete this.state.latestTag;
    if (tagInfo.latestTagCommit !== undefined) this.state.latestTagCommit = tagInfo.latestTagCommit;
    else delete this.state.latestTagCommit;
    this.state.hasNewReleaseTag = tagInfo.hasNewReleaseTag;
  }

  async checkReleaseTags(signal?: AbortSignal): Promise<AodSelfUpdateSnapshot> {
    if (this.closed) return this.snapshot();
    const cfg = this.isConfigured();
    if (!cfg.configured || !cfg.repoDir) return this.snapshot();
    if (this.activeJob || this.activeCheck) return this.snapshot();
    if (this.activeTagCheck) return this.activeTagCheck;

    const repoDir = cfg.repoDir;
    const remote = this.config.remote;
    const channel = this.activeChannel();
    const run = (async () => {
      const tagInfo = await this.inspectReleaseTags(repoDir, remote, channel, signal);
      if (this.closed) return this.snapshot();
      this.applyReleaseTagState(tagInfo);
      this.state.lastAutoCheckedAt = this.now();
      this.persistState();
      return this.snapshot();
    })().finally(() => {
      if (this.activeTagCheck === run) this.activeTagCheck = undefined;
    });

    this.activeTagCheck = run;
    return run;
  }

  async check(signal?: AbortSignal, options: AodSelfUpdateCheckRequest = {}): Promise<AodSelfUpdateSnapshot> {
    if (this.closed) throw new AodSelfUpdateError(503, 'server_draining', 'Server is shutting down');
    const cfg = this.isConfigured();
    if (!cfg.configured || !cfg.repoDir) {
      throw new AodSelfUpdateError(409, 'self_update_not_configured', cfg.reason ?? 'Self-update is not configured');
    }
    if (this.activeJob) {
      throw new AodSelfUpdateError(409, 'update_already_running', 'An update is currently in progress');
    }
    if (this.activeCheck) return this.activeCheck;

    const repoDir = cfg.repoDir;
    const remote = this.config.remote;
    const channel = this.activeChannel(options.channel);
    if (options.channel) {
      this.state.channel = channel;
    }
    const branch = this.resolveBranchForChannel(channel);
    const previousPhase = this.state.phase;
    this.state.phase = 'checking';
    delete this.state.error;

    const run = (async () => {
      try {
        await this.git(repoDir, ['fetch', '--prune', remote, branch], DEFAULT_GIT_TIMEOUT_MS, signal);
        const [localHead, remoteHead, revCounts, commitLog, statusOut, tagInfo] = await Promise.all([
          this.git(repoDir, ['rev-parse', 'HEAD'], DEFAULT_GIT_TIMEOUT_MS, signal),
          this.git(repoDir, ['rev-parse', `${remote}/${branch}`], DEFAULT_GIT_TIMEOUT_MS, signal),
          this.git(repoDir, ['rev-list', '--left-right', '--count', `HEAD...${remote}/${branch}`], DEFAULT_GIT_TIMEOUT_MS, signal),
          this.git(repoDir, ['log', '--format=%H%x1f%h%x1f%s%x1f%aI', '-n', '20', `HEAD..${remote}/${branch}`], DEFAULT_GIT_TIMEOUT_MS, signal),
          this.git(repoDir, ['status', '--porcelain'], DEFAULT_GIT_TIMEOUT_MS, signal),
          this.inspectReleaseTags(repoDir, remote, channel, signal),
        ]);
      const localCommit = localHead.stdout.trim();
      const remoteCommit = remoteHead.stdout.trim();
      const { aheadCount, behindCount } = parseAheadBehind(revCounts.stdout);
      const commits = parseCommits(commitLog.stdout);
      const workingTreeDirty = statusOut.stdout.trim().length > 0;
      const checkedAt = this.now();
      const runningMatchesRemote = this.currentRevision === 'unknown'
        ? true
        : commitMatchesRevision(remoteCommit, this.currentRevision);
      this.state.localCommit = localCommit;
      this.state.remoteCommit = remoteCommit;
      this.state.aheadCount = aheadCount;
      this.state.behindCount = behindCount;
      this.state.upToDate = behindCount === 0 && localCommit === remoteCommit && runningMatchesRemote;
      this.state.commits = commits;
      this.state.workingTreeDirty = workingTreeDirty;
      this.state.lastCheckedAt = checkedAt;
      this.state.lastAutoCheckedAt = checkedAt;
      this.applyReleaseTagState(tagInfo);
      this.state.phase = previousPhase === 'succeeded' ? 'succeeded' : 'idle';
      const tagNote = tagInfo.hasNewReleaseTag && tagInfo.latestTag
        ? ` New release tag ${tagInfo.latestTag} available.`
        : tagInfo.latestTag
          ? ` Latest tag ${tagInfo.latestTag}.`
          : '';
      this.appendLog(
        (this.state.upToDate
          ? `Up to date on ${branch} (${localCommit.slice(0, 7)}).`
          : behindCount > 0 || localCommit !== remoteCommit
            ? `Found ${behindCount} new commit(s) on ${remote}/${branch} (${localCommit.slice(0, 7)} -> ${remoteCommit.slice(0, 7)}).`
            : `Running revision ${this.currentRevision.slice(0, 7)} differs from checked-out ${branch} (${localCommit.slice(0, 7)}); rebuild/restart required.`) + tagNote,
      );
      this.persistState();
      return this.snapshot();
      } catch (error) {
        const message = extractCommandFailureMessage(error);
        this.state.phase = previousPhase === 'succeeded' ? 'succeeded' : 'idle';
        this.state.error = message;
        this.appendLog(`Check failed: ${message}`);
        this.persistState();
        throw new AodSelfUpdateError(503, 'self_update_check_failed', message);
      }
    })().finally(() => {
      if (this.activeCheck === run) this.activeCheck = undefined;
    });

    this.activeCheck = run;
    return run;
  }

  startUpdate(options: AodSelfUpdateApplyRequest = {}): { accepted: true; jobId: string; update: AodSelfUpdateSnapshot } {
    if (this.closed) throw new AodSelfUpdateError(503, 'server_draining', 'Server is shutting down');
    const cfg = this.isConfigured();
    if (!cfg.configured || !cfg.repoDir) {
      throw new AodSelfUpdateError(409, 'self_update_not_configured', cfg.reason ?? 'Self-update is not configured');
    }
    if (this.activeJob || this.activeCheck) {
      throw new AodSelfUpdateError(409, 'update_already_running', 'An update or check is already in progress');
    }
    const channel = this.activeChannel(options.channel);
    const branch = this.resolveBranchForChannel(channel, options.branch);
    if (!isSafeGitBranchName(branch)) {
      throw new AodSelfUpdateError(400, 'invalid_update_branch', 'Invalid git branch name');
    }

    const jobId = randomUUID();
    const startedAt = this.now();
    this.state = {
      ...this.state,
      phase: 'fetching',
      channel,
      jobId,
      startedAt,
      logs: [],
    };
    delete this.state.finishedAt;
    delete this.state.error;
    delete this.state.targetCommit;
    delete this.state.stagedReleaseDir;
    this.appendLog(`Starting AOD update (${channel}) from ${this.config.remote}/${branch} (job ${jobId.slice(0, 8)}).`);
    this.persistState();

    const repoDir = cfg.repoDir;
    const job = this.executeUpdate(repoDir, branch, options).finally(() => {
      if (this.activeJob === job) this.activeJob = undefined;
    });
    this.activeJob = job;

    return { accepted: true, jobId, update: this.snapshot() };
  }

  /** Exposed for unit tests to await completion of an in-flight update job. */
  waitForIdle(): Promise<void> {
    return (this.activeJob ?? Promise.resolve()).then(() => this.pendingPersist);
  }

  private async executeUpdate(repoDir: string, branch: string, options: AodSelfUpdateApplyRequest): Promise<void> {
    const remote = this.config.remote;
    try {
      this.state.phase = 'fetching';
      this.persistState();
      await this.git(repoDir, ['fetch', '--prune', remote, branch]);
      const statusOut = await this.git(repoDir, ['status', '--porcelain']);
      const dirty = statusOut.stdout.trim().length > 0;
      this.state.workingTreeDirty = dirty;
      if (dirty) {
        throw new Error('Repository working tree has uncommitted changes; clean or stash them before updating.');
      }

      this.state.phase = 'pulling';
      this.appendLog(`Fast-forwarding ${branch} from ${remote}/${branch}…`);
      this.persistState();
      const currentBranchOut = await this.git(repoDir, ['rev-parse', '--abbrev-ref', 'HEAD']);
      if (currentBranchOut.stdout.trim() !== branch) {
        try {
          await this.git(repoDir, ['checkout', branch]);
        } catch {
          await this.git(repoDir, ['checkout', '-B', branch, `${remote}/${branch}`]);
        }
      }
      await this.git(repoDir, ['merge', '--ff-only', `${remote}/${branch}`]);
      const newHeadOut = await this.git(repoDir, ['rev-parse', 'HEAD']);
      const targetCommit = newHeadOut.stdout.trim();
      this.state.targetCommit = targetCommit;
      this.state.localCommit = targetCommit;
      this.state.remoteCommit = targetCommit;
      this.state.behindCount = 0;
      this.state.aheadCount = 0;
      this.state.upToDate = this.currentRevision === 'unknown'
        ? false
        : commitMatchesRevision(targetCommit, this.currentRevision);
      this.state.commits = [];
      this.appendLog(`Checked out ${branch} at ${targetCommit.slice(0, 7)}.`);
      this.persistState();

      if (!options.skipInstall) {
        this.state.phase = 'installing';
        this.appendLog('Installing workspace dependencies with pnpm…');
        this.persistState();
        const installArgs = ['install', '--frozen-lockfile', '--prod=false'];
        if (this.config.ignoreScripts) installArgs.push('--ignore-scripts');
        try {
          await this.runCommand({
            file: 'pnpm',
            args: installArgs,
            cwd: repoDir,
            timeoutMs: DEFAULT_BUILD_TIMEOUT_MS,
          });
        } catch (installErr) {
          if (!this.config.ignoreScripts && isMissingNativeBuildToolError(installErr)) {
            this.appendLog('Native build tool unavailable during pnpm install; retrying with --ignore-scripts…');
            this.persistState();
            await this.runCommand({
              file: 'pnpm',
              args: ['install', '--frozen-lockfile', '--prod=false', '--ignore-scripts'],
              cwd: repoDir,
              timeoutMs: DEFAULT_BUILD_TIMEOUT_MS,
            });
          } else {
            throw installErr;
          }
        }
      }

      this.state.phase = 'building';
      this.appendLog('Building shared, server, and web workspaces…');
      this.persistState();
      const buildEnvOverrides: NodeJS.ProcessEnv = {
        NODE_OPTIONS: ensureBuildNodeOptions(process.env.NODE_OPTIONS),
      };
      await this.runCommand({
        file: 'pnpm',
        args: ['--workspace-concurrency=1', '-r', 'build'],
        cwd: repoDir,
        timeoutMs: DEFAULT_BUILD_TIMEOUT_MS,
        envOverrides: buildEnvOverrides,
      });

      if (this.config.releasesDir && this.config.currentSymlink && !options.dryRun) {
        this.state.phase = 'staging';
        const safeBranch = branch.replace(/[^A-Za-z0-9._-]/g, '-');
        const destination = resolve(this.config.releasesDir, `${safeBranch}-${targetCommit.slice(0, 7)}-${this.now()}`);
        this.appendLog(`Staging candidate release at ${destination}…`);
        this.persistState();
        const staged = await this.stageRelease({ repoDir, destination });
        this.state.stagedReleaseDir = staged.destination;
        this.swapSymlink(staged.destination, this.config.currentSymlink);
        this.appendLog(`Switched current release symlink to ${staged.destination}.`);
        this.persistState();
      }

      if (this.config.systemdUnit && options.restart !== false && !options.dryRun) {
        this.state.phase = 'restarting';
        this.appendLog(`Scheduling restart of ${this.config.systemdUnit}…`);
        this.persistState();
        await this.pendingPersist;
        this.scheduleRestart(this.config.systemdUnit);
        return;
      }

      this.state.phase = 'succeeded';
      this.state.finishedAt = this.now();
      if (!options.dryRun) {
        this.state.upToDate = true;
      }
      this.appendLog(options.dryRun
        ? `Dry-run build succeeded at ${targetCommit.slice(0, 7)} (release swap and restart skipped).`
        : `Update completed at ${targetCommit.slice(0, 7)}.`);
      this.persistState();
    } catch (error) {
      const message = extractCommandFailureMessage(error);
      this.state.phase = 'failed';
      this.state.finishedAt = this.now();
      this.state.error = message;
      this.appendLog(`Update failed: ${message}`);
      this.persistState();
    }
  }

  close(): void {
    this.closed = true;
    if (this.autoCheckInitialTimer) {
      clearTimeout(this.autoCheckInitialTimer);
      this.autoCheckInitialTimer = undefined;
    }
    if (this.autoCheckTimer) {
      clearInterval(this.autoCheckTimer);
      this.autoCheckTimer = undefined;
    }
  }
}
