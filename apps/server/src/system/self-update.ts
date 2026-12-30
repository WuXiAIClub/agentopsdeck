import { durableRenameSync } from '../utils/durable-rename.js';
import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { mkdir, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import {
  AGENTOPSDECK_BUILD,
  AGENTOPSDECK_VERSION,
  DEFAULT_AOD_AUTO_UPDATE_SCHEDULE,
  channelToDefaultBranch,
  isAodReleaseChannel,
  isAodSelfUpdateActivePhase,
  isNewerReleaseTag,
  isSafeGitBranchName,
  parseAodAutoUpdateSchedulePolicy,
  parseReleaseTag,
  selectLatestReleaseTagForChannel,
  type AodAutoUpdateSchedulePolicy,
  type AodAutoUpdateScheduleStatus,
  type AodDetachedRuntimesStatus,
  type AodReleaseChannel,
  type AodRuntimeDaemonStatus,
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
const DEFAULT_DRAIN_TIMEOUT_MS = 10 * 60_000;
const DEFAULT_DRAIN_POLL_INTERVAL_MS = 2_000;
const DEFAULT_RESUME_STARTUP_DELAY_MS = 4_000;
const DEFAULT_RESUME_RETRY_INTERVAL_MS = 4_000;
const DEFAULT_RESUME_MAX_ATTEMPTS = 15;
const DEFAULT_RESUME_PROMPT = '服务已完成升级重启，请从刚才中断的地方继续执行未完成的任务。';
const INITIAL_AUTO_CHECK_DELAY_MS = 15_000;
const MIN_BUILD_OLD_SPACE_MB = 2048;

export type SelfUpdateActiveSession = {
  sessionKey: string;
  runtime?: string;
  title?: string;
};

export type RestartResumeLedgerEntry = {
  sessionKey: string;
  runtime?: string;
  title?: string;
  interruptedAt: number;
  jobId?: string;
  targetCommit?: string;
};

type RestartResumeLedgerFile = {
  version: 1;
  createdAt: number;
  jobId?: string;
  targetCommit?: string;
  entries: RestartResumeLedgerEntry[];
};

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
  autoUpdateTickIntervalMs?: number;
  getActiveSessions?: () => Promise<SelfUpdateActiveSession[]> | SelfUpdateActiveSession[];
  getDetachedRuntimes?: () => AodDetachedRuntimesStatus | undefined;
  onDrainStart?: () => void;
  onDrainEnd?: () => void;
  resumeSession?: (entry: RestartResumeLedgerEntry, prompt: string) => Promise<boolean>;
  getDaemonStatus?: () => AodRuntimeDaemonStatus[];
  drainPollIntervalMs?: number;
  resumeStartupDelayMs?: number;
  resumeRetryIntervalMs?: number;
  resumeMaxAttempts?: number;
  resumePrompt?: string;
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
  externalDrain?: boolean;
  drainingActiveRuns?: number;
  drainStartedAt?: number;
  drainTimeoutMs?: number;
  resumedSessions?: string[];
  autoUpdateSchedule?: AodAutoUpdateSchedulePolicy;
  lastScheduledCheckAt?: number;
  lastAutoApplyAt?: number;
  lastAutoApplySkippedReason?: string;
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
  'SystemRoot',
  'WINDIR',
  'COMSPEC',
  'ComSpec',
  'PATHEXT',
  'USERPROFILE',
  'APPDATA',
  'LOCALAPPDATA',
  'ProgramFiles',
  'ProgramFiles(x86)',
  'SSH_AUTH_SOCK',
  'GIT_SSH_COMMAND',
  'GIT_CONFIG_GLOBAL',
  'GH_CONFIG_DIR',
  'XDG_RUNTIME_DIR',
  'DBUS_SESSION_BUS_ADDRESS',
  'NODE_OPTIONS',
  'COREPACK_HOME',
  'PNPM_HOME',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'ALL_PROXY',
  'NO_PROXY',
  'http_proxy',
  'https_proxy',
  'all_proxy',
  'no_proxy',
  'GIT_SSL_CAINFO',
  'SSL_CERT_FILE',
  'SSL_CERT_DIR',
  'NODE_EXTRA_CA_CERTS',
  'npm_config_proxy',
  'npm_config_https_proxy',
  'npm_config_noproxy',
]);

const SAFE_RESTART_UNIT_RE = /^[A-Za-z0-9_.@-]{1,128}$/;

export function filteredCommandEnv(envOverrides?: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    GIT_TERMINAL_PROMPT: '0',
    CI: 'true',
  };
  for (const key of SAFE_ENV_KEYS) {
    const value = process.env[key];
    if (value !== undefined) env[key] = value;
  }
  if (process.platform === 'win32' && !env.PATH) {
    for (const [key, value] of Object.entries(process.env)) {
      if (key.toUpperCase() === 'PATH' && value !== undefined) {
        env.PATH = value;
        break;
      }
    }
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
  const isWin = process.platform === 'win32';
  let file = options.file;
  let args = options.args;
  if (isWin && (file === 'pnpm' || file.toLowerCase().endsWith('.cmd') || file.toLowerCase().endsWith('.bat'))) {
    const cmdTarget = file === 'pnpm' ? 'pnpm.cmd' : file;
    file = process.env.ComSpec || process.env.COMSPEC || 'cmd.exe';
    args = ['/d', '/s', '/c', cmdTarget, ...options.args];
  }
  const { stdout, stderr } = await execFileAsync(file, args, {
    cwd: options.cwd,
    env: filteredCommandEnv(options.envOverrides),
    timeout: options.timeoutMs,
    maxBuffer: 8 * 1024 * 1024,
    windowsHide: isWin,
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
  if (process.platform === 'win32') {
    symlinkSync(targetDir, tempLink, 'junction');
    try {
      const existing = lstatSync(symlinkPath);
      if (!existing.isSymbolicLink()) {
        rmSync(tempLink, { recursive: true, force: true });
        throw new Error(`Refusing to overwrite non-symlink path: ${symlinkPath}`);
      }
      rmSync(symlinkPath, { recursive: true, force: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') throw error;
    }
    durableRenameSync(tempLink, symlinkPath);
    return;
  }
  symlinkSync(targetDir, tempLink);
  durableRenameSync(tempLink, symlinkPath);
}

function defaultScheduleRestart(unit: string): void {
  if (!SAFE_RESTART_UNIT_RE.test(unit)) {
    throw new Error('Invalid service unit name for restart');
  }
  // Spawn a detached Node one-liner with shell: false so the HTTP response
  // finishes cleanly (~1.5s) before the OS service manager restarts the host.
  const restartScript = process.platform === 'darwin'
    ? 'const { execFileSync } = require("node:child_process"); const label = process.argv[1]; const uid = process.getuid ? process.getuid() : ""; setTimeout(() => { try { execFileSync("launchctl", ["kickstart", "-k", `gui/${uid}/${label}`], { stdio: "ignore" }); } catch {} }, 1500);'
    : process.platform === 'win32'
      ? 'const { execFileSync } = require("node:child_process"); const name = process.argv[1]; const escaped = name.replace(/\'/g, "\'\'"); setTimeout(() => { try { execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", `Restart-Service -Name \'${escaped}\' -Force`], { stdio: "ignore", windowsHide: true }); } catch { try { execFileSync("schtasks.exe", ["/Run", "/TN", name], { stdio: "ignore", windowsHide: true }); } catch {} } }, 1500);'
      : 'const { execFileSync } = require("node:child_process"); const unit = process.argv[1]; setTimeout(() => { try { execFileSync("systemctl", ["--user", "restart", unit], { stdio: "ignore" }); } catch {} }, 1500);';
  const child = spawn(
    process.execPath,
    [
      '-e',
      restartScript,
      unit,
    ],
    {
      detached: true,
      stdio: 'ignore',
      windowsHide: process.platform === 'win32',
      env: filteredCommandEnv(),
    },
  );
  child.on('error', (error) => {
    console.error(`[self-update] Detached restart helper failed: ${error.message}`);
  });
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
  private readonly getActiveSessions: (() => Promise<SelfUpdateActiveSession[]> | SelfUpdateActiveSession[]) | undefined;
  private readonly getDetachedRuntimes: (() => AodDetachedRuntimesStatus | undefined) | undefined;
  private readonly onDrainStart: (() => void) | undefined;
  private readonly onDrainEnd: (() => void) | undefined;
  private readonly resumeSession: ((entry: RestartResumeLedgerEntry, prompt: string) => Promise<boolean>) | undefined;
  private readonly getDaemonStatus: (() => AodRuntimeDaemonStatus[]) | undefined;
  private readonly drainPollIntervalMs: number;
  private readonly resumeStartupDelayMs: number;
  private readonly resumeRetryIntervalMs: number;
  private readonly resumeMaxAttempts: number;
  private readonly resumePrompt: string;
  private readonly autoUpdateTickIntervalMsOverride: number | undefined;
  private state: PersistedSelfUpdateState;
  private activeJob: Promise<void> | undefined;
  private activeCheck: Promise<AodSelfUpdateSnapshot> | undefined;
  private activeTagCheck: Promise<AodSelfUpdateSnapshot> | undefined;
  private autoCheckInitialTimer: NodeJS.Timeout | undefined;
  private autoCheckTimer: NodeJS.Timeout | undefined;
  private scheduledAutoUpdateTimer: NodeJS.Timeout | undefined;
  private scheduledIdleSince: number | undefined;
  private activeScheduleTick: Promise<{ checked: boolean; applied: boolean; reason?: string }> | undefined;
  private resumeStartupTimer: NodeJS.Timeout | undefined;
  private resumeAttempts = 0;
  private activeResumePass: Promise<string[]> | undefined;
  private forceRestartRequested = false;
  private cancelDrainRequested = false;
  private draining = false;
  private externalDrain = false;
  private drainWakeup: (() => void) | undefined;
  private pendingPersist: Promise<void> = Promise.resolve();
  private readonly closeAbort = new AbortController();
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
    this.getActiveSessions = deps.getActiveSessions;
    this.getDetachedRuntimes = deps.getDetachedRuntimes;
    this.onDrainStart = deps.onDrainStart;
    this.onDrainEnd = deps.onDrainEnd;
    this.resumeSession = deps.resumeSession;
    this.getDaemonStatus = deps.getDaemonStatus;
    this.drainPollIntervalMs = Math.max(10, deps.drainPollIntervalMs ?? DEFAULT_DRAIN_POLL_INTERVAL_MS);
    this.resumeStartupDelayMs = Math.max(0, deps.resumeStartupDelayMs ?? DEFAULT_RESUME_STARTUP_DELAY_MS);
    this.resumeRetryIntervalMs = Math.max(10, deps.resumeRetryIntervalMs ?? DEFAULT_RESUME_RETRY_INTERVAL_MS);
    this.resumeMaxAttempts = Math.max(1, deps.resumeMaxAttempts ?? DEFAULT_RESUME_MAX_ATTEMPTS);
    this.resumePrompt = deps.resumePrompt ?? DEFAULT_RESUME_PROMPT;
    this.autoUpdateTickIntervalMsOverride = deps.autoUpdateTickIntervalMs;
    this.state = this.loadState();
    this.reconcileOnStartup();
    this.startAutoCheckScheduler(deps.initialAutoCheckDelayMs ?? INITIAL_AUTO_CHECK_DELAY_MS);
    this.armScheduledAutoUpdateTimer();
    this.scheduleStartupResumePass();
  }

  private resolveResumeLedgerFile(): string {
    return this.config.resumeLedgerFile ?? join(dirname(this.config.stateFile), '.agentopsdeck-restart-resume.json');
  }

  private readResumeLedger(): RestartResumeLedgerFile | undefined {
    const file = this.resolveResumeLedgerFile();
    try {
      if (!existsSync(file)) return undefined;
      const parsed = JSON.parse(readFileSync(file, 'utf8')) as Partial<RestartResumeLedgerFile>;
      if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.entries)) return undefined;
      const entries: RestartResumeLedgerEntry[] = [];
      for (const rawEntry of parsed.entries) {
        if (!rawEntry || typeof rawEntry !== 'object') continue;
        const sessionKey = typeof rawEntry.sessionKey === 'string' ? rawEntry.sessionKey.trim() : '';
        if (!sessionKey) continue;
        entries.push({
          sessionKey,
          ...(typeof rawEntry.runtime === 'string' && rawEntry.runtime ? { runtime: rawEntry.runtime } : {}),
          ...(typeof rawEntry.title === 'string' && rawEntry.title ? { title: rawEntry.title } : {}),
          interruptedAt: typeof rawEntry.interruptedAt === 'number' ? rawEntry.interruptedAt : this.now(),
          ...(typeof rawEntry.jobId === 'string' ? { jobId: rawEntry.jobId } : {}),
          ...(typeof rawEntry.targetCommit === 'string' ? { targetCommit: rawEntry.targetCommit } : {}),
        });
      }
      if (entries.length === 0) return undefined;
      return {
        version: 1,
        createdAt: typeof parsed.createdAt === 'number' ? parsed.createdAt : this.now(),
        ...(typeof parsed.jobId === 'string' ? { jobId: parsed.jobId } : {}),
        ...(typeof parsed.targetCommit === 'string' ? { targetCommit: parsed.targetCommit } : {}),
        entries,
      };
    } catch {
      return undefined;
    }
  }

  private async writeResumeLedger(entries: RestartResumeLedgerEntry[], jobId?: string, targetCommit?: string): Promise<void> {
    const file = this.resolveResumeLedgerFile();
    if (entries.length === 0) {
      await rm(file, { force: true }).catch(() => {});
      return;
    }
    const payload: RestartResumeLedgerFile = {
      version: 1,
      createdAt: this.now(),
      ...(jobId ? { jobId } : {}),
      ...(targetCommit ? { targetCommit } : {}),
      entries,
    };
    const tmp = `${file}.${randomUUID()}.tmp`;
    try {
      await mkdir(dirname(file), { recursive: true, mode: 0o700 });
      await writeFile(tmp, JSON.stringify(payload, null, 2), { mode: 0o600 });
      await rename(tmp, file);
    } catch {
      await rm(tmp, { force: true }).catch(() => {});
    }
  }

  private scheduleStartupResumePass(): void {
    if (!this.resumeSession) return;
    const ledger = this.readResumeLedger();
    if (!ledger || ledger.entries.length === 0) return;
    this.scheduleNextResumePass(this.resumeStartupDelayMs);
  }

  private scheduleNextResumePass(delayMs: number): void {
    if (this.closed || !this.resumeSession || this.resumeStartupTimer) return;
    if (this.resumeAttempts >= this.resumeMaxAttempts) return;
    if (delayMs === 0) {
      void this.processPendingResumes();
      return;
    }
    this.resumeStartupTimer = setTimeout(() => {
      this.resumeStartupTimer = undefined;
      if (this.closed) return;
      void this.processPendingResumes();
    }, Math.max(0, delayMs));
    this.resumeStartupTimer.unref?.();
  }

  async processPendingResumes(): Promise<string[]> {
    if (this.closed || !this.resumeSession) return [];
    if (this.activeResumePass) return this.activeResumePass;
    const run = (async () => {
      this.resumeAttempts += 1;
      const ledger = this.readResumeLedger();
      if (!ledger || ledger.entries.length === 0) return [];
      const resumed: string[] = [];
      const remaining: RestartResumeLedgerEntry[] = [];
      // Clear/update ledger per entry so each resumed session never double-fires even if a later entry throws.
      for (let index = 0; index < ledger.entries.length; index += 1) {
        const entry = ledger.entries[index]!;
        if (this.closed) {
          remaining.push(...ledger.entries.slice(index));
          break;
        }
        try {
          const ok = await this.resumeSession!(entry, this.resumePrompt);
          if (ok) {
            resumed.push(entry.sessionKey);
            this.appendLog(`Auto-resumed interrupted session ${entry.title ?? entry.sessionKey} after restart.`);
          } else {
            remaining.push(entry);
            this.appendLog(`Deferred auto-resume for session ${entry.title ?? entry.sessionKey}.`);
          }
        } catch (error) {
          remaining.push(entry);
          this.appendLog(`Auto-resume failed for ${entry.title ?? entry.sessionKey}: ${extractCommandFailureMessage(error)}`);
        }
        await this.writeResumeLedger([...remaining, ...ledger.entries.slice(index + 1)], ledger.jobId, ledger.targetCommit);
      }
      if (resumed.length > 0) {
        const existing = this.state.resumedSessions ?? [];
        this.state.resumedSessions = [...new Set([...existing, ...resumed])];
        this.persistState();
      }
      if (!this.closed && remaining.length > 0 && this.resumeAttempts < this.resumeMaxAttempts) {
        this.scheduleNextResumePass(this.resumeRetryIntervalMs);
      } else if (!this.closed && remaining.length > 0) {
        this.appendLog(`Stopped retrying auto-resume after ${this.resumeAttempts} attempts (${remaining.length} session(s) remaining).`);
      }
      return resumed;
    })().finally(() => {
      if (this.activeResumePass === run) this.activeResumePass = undefined;
    });
    this.activeResumePass = run;
    return run;
  }

  requestForceRestart(): { accepted: boolean; update: AodSelfUpdateSnapshot } {
    if (this.state.phase !== 'draining') {
      return { accepted: false, update: this.snapshot() };
    }
    this.forceRestartRequested = true;
    this.appendLog('Force restart requested during graceful drain.');
    this.persistState();
    this.drainWakeup?.();
    return { accepted: true, update: this.snapshot() };
  }

  private effectiveAutoUpdatePolicy(): AodAutoUpdateSchedulePolicy {
    if (this.state.autoUpdateSchedule) {
      return { ...this.state.autoUpdateSchedule };
    }
    return {
      ...DEFAULT_AOD_AUTO_UPDATE_SCHEDULE,
      channel: this.activeChannel(),
    };
  }

  updateAutoUpdateSchedule(policy: AodAutoUpdateSchedulePolicy): AodSelfUpdateSnapshot {
    this.state.autoUpdateSchedule = { ...policy };
    this.state.channel = policy.channel;
    this.scheduledIdleSince = undefined;
    delete this.state.lastAutoApplySkippedReason;
    this.appendLog(
      policy.enabled
        ? `Scheduled auto-update enabled (${policy.channel}, check every ${policy.checkIntervalHours}h, ${policy.autoApplyWhenIdle ? `auto-apply after ${policy.idleMinMinutes}m idle` : 'check only'}).`
        : 'Scheduled auto-update disabled.',
    );
    this.persistState();
    this.armScheduledAutoUpdateTimer();
    return this.snapshot();
  }

  private armScheduledAutoUpdateTimer(): void {
    if (this.scheduledAutoUpdateTimer) {
      clearInterval(this.scheduledAutoUpdateTimer);
      this.scheduledAutoUpdateTimer = undefined;
    }
    if (this.closed) return;
    const policy = this.state.autoUpdateSchedule;
    if (!policy?.enabled || !this.isConfigured().configured) return;
    const tickMs = this.autoUpdateTickIntervalMsOverride !== undefined
      ? Math.max(10, this.autoUpdateTickIntervalMsOverride)
      : Math.min(60_000, Math.max(15_000, Math.floor((policy.idleMinMinutes * 60_000) / 2)));
    this.scheduledAutoUpdateTimer = setInterval(() => {
      if (this.closed) return;
      void this.runScheduledAutoUpdateTick().catch(() => {
        /* Scheduled checks are best-effort; transient errors retry on next tick */
      });
    }, tickMs);
    this.scheduledAutoUpdateTimer.unref?.();
  }

  async runScheduledAutoUpdateTick(signal?: AbortSignal): Promise<{ checked: boolean; applied: boolean; reason?: string }> {
    if (this.closed) return { checked: false, applied: false, reason: 'closed' };
    if (this.activeScheduleTick) return this.activeScheduleTick;
    const run = (async (): Promise<{ checked: boolean; applied: boolean; reason?: string }> => {
      const policy = this.state.autoUpdateSchedule;
      if (!policy?.enabled) return { checked: false, applied: false, reason: 'disabled' };
      if (!this.isConfigured().configured) return { checked: false, applied: false, reason: 'not_configured' };
      if (this.activeJob || this.activeCheck || isAodSelfUpdateActivePhase(this.state.phase)) {
        return { checked: false, applied: false, reason: 'busy' };
      }

      const nowMs = this.now();
      const intervalMs = policy.checkIntervalHours * 3_600_000;
      const lastCheck = this.state.lastScheduledCheckAt ?? 0;
      let checked = false;
      if (lastCheck === 0 || nowMs - lastCheck >= intervalMs) {
        try {
          await this.check(signal, { channel: policy.channel });
          this.state.lastScheduledCheckAt = this.now();
          checked = true;
          this.persistState();
        } catch {
          return { checked: false, applied: false, reason: 'check_failed' };
        }
      }

      if (this.closed) return { checked, applied: false, reason: 'closed' };
      if (!policy.autoApplyWhenIdle) {
        this.scheduledIdleSince = undefined;
        return { checked, applied: false, reason: 'auto_apply_disabled' };
      }

      const hasPendingUpdate = (this.state.behindCount ?? 0) > 0;
      if (!hasPendingUpdate) {
        this.scheduledIdleSince = undefined;
        if (this.state.lastAutoApplySkippedReason) {
          delete this.state.lastAutoApplySkippedReason;
          this.persistState();
        }
        return { checked, applied: false, reason: 'up_to_date' };
      }

      if (this.state.workingTreeDirty) {
        this.scheduledIdleSince = undefined;
        this.state.lastAutoApplySkippedReason = 'working_tree_dirty';
        this.persistState();
        return { checked, applied: false, reason: 'working_tree_dirty' };
      }

      const { drainable } = await this.queryDrainableSessionsSafe();
      if (this.closed) return { checked, applied: false, reason: 'closed' };
      if (drainable.length > 0) {
        this.scheduledIdleSince = undefined;
        if (this.state.lastAutoApplySkippedReason !== 'active_sessions') {
          this.state.lastAutoApplySkippedReason = 'active_sessions';
          this.persistState();
        }
        return { checked, applied: false, reason: 'active_sessions' };
      }

      const idleCheckNow = this.now();
      if (this.scheduledIdleSince === undefined) {
        this.scheduledIdleSince = idleCheckNow;
      }
      const requiredIdleMs = policy.idleMinMinutes * 60_000;
      if (idleCheckNow - this.scheduledIdleSince < requiredIdleMs) {
        if (this.state.lastAutoApplySkippedReason !== 'waiting_idle_window') {
          this.state.lastAutoApplySkippedReason = 'waiting_idle_window';
          this.persistState();
        }
        return { checked, applied: false, reason: 'waiting_idle_window' };
      }

      this.scheduledIdleSince = undefined;
      this.state.lastAutoApplyAt = idleCheckNow;
      delete this.state.lastAutoApplySkippedReason;
      this.appendLog(`Scheduled auto-update applying ${policy.channel} update while idle (${policy.idleMinMinutes}m idle window satisfied).`);
      this.startUpdate({ channel: policy.channel });
      return { checked, applied: true };
    })().finally(() => {
      if (this.activeScheduleTick === run) this.activeScheduleTick = undefined;
    });
    this.activeScheduleTick = run;
    return run;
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
        ...(typeof raw.externalDrain === 'boolean' ? { externalDrain: raw.externalDrain } : {}),
        ...(typeof raw.drainingActiveRuns === 'number' ? { drainingActiveRuns: raw.drainingActiveRuns } : {}),
        ...(typeof raw.drainStartedAt === 'number' ? { drainStartedAt: raw.drainStartedAt } : {}),
        ...(typeof raw.drainTimeoutMs === 'number' ? { drainTimeoutMs: raw.drainTimeoutMs } : {}),
        ...(Array.isArray(raw.resumedSessions) ? { resumedSessions: raw.resumedSessions.filter((s): s is string => typeof s === 'string') } : {}),
        ...(() => {
          const parsedPolicy = parseAodAutoUpdateSchedulePolicy(raw.autoUpdateSchedule);
          return parsedPolicy ? { autoUpdateSchedule: parsedPolicy } : {};
        })(),
        ...(typeof raw.lastScheduledCheckAt === 'number' ? { lastScheduledCheckAt: raw.lastScheduledCheckAt } : {}),
        ...(typeof raw.lastAutoApplyAt === 'number' ? { lastAutoApplyAt: raw.lastAutoApplyAt } : {}),
        ...(typeof raw.lastAutoApplySkippedReason === 'string' ? { lastAutoApplySkippedReason: raw.lastAutoApplySkippedReason } : {}),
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
      durableRenameSync(tmp, this.config.stateFile);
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
    } else if (this.state.phase === 'draining' && this.state.externalDrain) {
      this.state.phase = 'idle';
      this.state.finishedAt = this.now();
      delete this.state.externalDrain;
      delete this.state.drainingActiveRuns;
      delete this.state.drainStartedAt;
      delete this.state.drainTimeoutMs;
      delete this.state.error;
      this.appendLog(`Service restarted cleanly after external drain on revision ${this.currentRevision || 'unknown'}.`);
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
    const detachedRuntimes = this.readDetachedRuntimesSafe();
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
      ...(this.isDraining() ? { draining: true } : {}),
      ...(this.state.drainingActiveRuns !== undefined ? { drainingActiveRuns: this.state.drainingActiveRuns } : {}),
      ...(this.state.drainStartedAt !== undefined ? { drainStartedAt: this.state.drainStartedAt } : {}),
      ...(this.state.drainTimeoutMs !== undefined ? { drainTimeoutMs: this.state.drainTimeoutMs } : {}),
      ...(this.state.resumedSessions !== undefined && this.state.resumedSessions.length > 0 ? { resumedSessions: [...this.state.resumedSessions] } : {}),
      ...(this.getDaemonStatus ? { daemonStatus: this.getDaemonStatus() } : {}),
      ...(detachedRuntimes ? { detachedRuntimes } : {}),
      autoUpdateSchedule: ((): AodAutoUpdateScheduleStatus => {
        const policy = this.effectiveAutoUpdatePolicy();
        const intervalMs = policy.checkIntervalHours * 3_600_000;
        const nextCheck = policy.enabled
          ? (this.state.lastScheduledCheckAt ? this.state.lastScheduledCheckAt + intervalMs : this.now())
          : undefined;
        return {
          policy,
          ...(this.state.lastScheduledCheckAt !== undefined ? { lastScheduledCheckAt: this.state.lastScheduledCheckAt } : {}),
          ...(nextCheck !== undefined ? { nextScheduledCheckAt: nextCheck } : {}),
          ...(this.scheduledIdleSince !== undefined ? { idleSince: this.scheduledIdleSince } : {}),
          ...(policy.enabled && policy.autoApplyWhenIdle && (this.state.behindCount ?? 0) > 0 ? { pendingApply: true } : {}),
          ...(this.state.lastAutoApplyAt !== undefined ? { lastAutoApplyAt: this.state.lastAutoApplyAt } : {}),
          ...(this.state.lastAutoApplySkippedReason !== undefined ? { lastAutoApplySkippedReason: this.state.lastAutoApplySkippedReason } : {}),
        };
      })(),
      ...(this.state.error !== undefined ? { error: this.state.error } : {}),
      logs: [...this.state.logs],
    };
  }

  private async git(repoDir: string, args: string[], timeoutMs = DEFAULT_GIT_TIMEOUT_MS, signal?: AbortSignal): Promise<SelfUpdateCommandResult> {
    const effectiveSignal = signal ? AbortSignal.any([signal, this.closeAbort.signal]) : this.closeAbort.signal;
    return this.runCommand({
      file: 'git',
      args: ['-c', 'core.hooksPath=/dev/null', ...args],
      cwd: repoDir,
      timeoutMs,
      signal: effectiveSignal,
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
    let hasNewReleaseTag = Boolean(latestRemote && isNewerReleaseTag(latestRemote.tag, baseline));
    if (hasNewReleaseTag && latestRemote?.commit) {
      if (this.currentRevision && this.currentRevision !== 'unknown' && commitMatchesRevision(latestRemote.commit, this.currentRevision)) {
        hasNewReleaseTag = false;
      } else {
        const ref = this.currentRevision && /^[a-f0-9]{7,40}$/i.test(this.currentRevision) ? this.currentRevision : 'HEAD';
        const isAncestor = await this.git(repoDir, ['merge-base', '--is-ancestor', latestRemote.commit, ref], DEFAULT_GIT_TIMEOUT_MS, signal)
          .then(() => true)
          .catch(() => false);
        if (isAncestor) hasNewReleaseTag = false;
      }
    }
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

  isDraining(): boolean {
    return this.draining || this.closed || this.state.phase === 'restarting';
  }

  private setDraining(active: boolean): void {
    if (this.draining === active) return;
    this.draining = active;
    try {
      if (active) this.onDrainStart?.();
      else this.onDrainEnd?.();
    } catch {
      /* Drain hook failures must not break self-update state transitions */
    }
  }

  async beginDrain(options: { drainTimeoutMs?: number } = {}): Promise<{
    draining: true;
    drainingActiveRuns: number;
    activeSessions: SelfUpdateActiveSession[];
    update: AodSelfUpdateSnapshot;
  }> {
    if (this.closed) throw new AodSelfUpdateError(503, 'server_draining', 'Server is shutting down');
    if (this.activeJob || this.activeCheck) {
      if (this.state.phase === 'draining') {
        const activeSessions = await this.refreshDrainStatus();
        return { draining: true, drainingActiveRuns: activeSessions.length, activeSessions, update: this.snapshot() };
      }
      throw new AodSelfUpdateError(409, 'update_already_running', 'An update or check is already in progress');
    }
    const { drainable } = await this.queryDrainableSessionsSafe();
    if (this.closed) throw new AodSelfUpdateError(503, 'server_draining', 'Server is shutting down');
    const now = this.now();
    const alreadyExternal = this.externalDrain && this.state.phase === 'draining';
    this.cancelDrainRequested = false;
    this.forceRestartRequested = false;
    this.externalDrain = true;
    this.state.phase = 'draining';
    this.state.externalDrain = true;
    this.state.drainingActiveRuns = drainable.length;
    if (!alreadyExternal || this.state.drainStartedAt === undefined) {
      this.state.drainStartedAt = now;
    }
    if (options.drainTimeoutMs !== undefined) {
      this.state.drainTimeoutMs = options.drainTimeoutMs;
    }
    delete this.state.finishedAt;
    delete this.state.error;
    this.setDraining(true);
    if (!alreadyExternal) {
      this.appendLog(`External drain started (${drainable.length} active run(s)); new turns paused.`);
    }
    this.persistState();
    return { draining: true, drainingActiveRuns: drainable.length, activeSessions: drainable, update: this.snapshot() };
  }

  async refreshDrainStatus(): Promise<SelfUpdateActiveSession[]> {
    const { drainable } = await this.queryDrainableSessionsSafe();
    if (!this.closed && this.state.phase === 'draining') {
      this.state.drainingActiveRuns = drainable.length;
    }
    return drainable;
  }

  cancelDrain(): { draining: false; update: AodSelfUpdateSnapshot } {
    if (this.closed) throw new AodSelfUpdateError(503, 'server_draining', 'Server is shutting down');
    if (this.state.phase === 'restarting') {
      throw new AodSelfUpdateError(409, 'restart_already_scheduled', 'Restart has already been scheduled and cannot be cancelled');
    }
    if (!this.externalDrain && this.state.phase !== 'draining' && !this.draining) {
      return { draining: false, update: this.snapshot() };
    }
    this.cancelDrainRequested = true;
    this.externalDrain = false;
    delete this.state.externalDrain;
    delete this.state.drainingActiveRuns;
    delete this.state.drainStartedAt;
    delete this.state.drainTimeoutMs;
    this.state.phase = 'idle';
    this.state.finishedAt = this.now();
    this.setDraining(false);
    this.drainWakeup?.();
    this.appendLog('Graceful drain cancelled; resuming normal turn admission.');
    this.persistState();
    return { draining: false, update: this.snapshot() };
  }

  startRestart(options: Pick<AodSelfUpdateApplyRequest, 'forceRestart' | 'drainTimeoutMs' | 'autoResumeOnTimeout'> = {}): { accepted: true; jobId: string; update: AodSelfUpdateSnapshot } {
    if (this.closed) throw new AodSelfUpdateError(503, 'server_draining', 'Server is shutting down');
    const unit = this.config.systemdUnit;
    if (!unit || !SAFE_RESTART_UNIT_RE.test(unit)) {
      throw new AodSelfUpdateError(409, 'self_update_restart_unavailable', 'No safe restart service unit is configured');
    }
    if (this.activeJob || this.activeCheck) {
      if (this.state.phase === 'draining' && options.forceRestart === true) {
        this.requestForceRestart();
        return { accepted: true, jobId: this.state.jobId ?? randomUUID(), update: this.snapshot() };
      }
      throw new AodSelfUpdateError(409, 'update_already_running', 'An update or check is already in progress');
    }
    const jobId = randomUUID();
    const startedAt = this.now();
    this.cancelDrainRequested = false;
    this.forceRestartRequested = false;
    this.externalDrain = false;
    this.state = {
      ...this.state,
      phase: 'draining',
      jobId,
      startedAt,
      logs: [],
    };
    delete this.state.externalDrain;
    delete this.state.finishedAt;
    delete this.state.error;
    delete this.state.targetCommit;
    delete this.state.stagedReleaseDir;
    delete this.state.drainingActiveRuns;
    delete this.state.drainStartedAt;
    delete this.state.drainTimeoutMs;
    this.setDraining(true);
    this.appendLog(`Starting safe restart of ${unit} (job ${jobId.slice(0, 8)}).`);
    this.persistState();

    const job = this.executeRestart(unit, options).finally(() => {
      if (this.activeJob === job) this.activeJob = undefined;
    });
    this.activeJob = job;
    return { accepted: true, jobId, update: this.snapshot() };
  }

  private async executeRestart(unit: string, options: Pick<AodSelfUpdateApplyRequest, 'forceRestart' | 'drainTimeoutMs' | 'autoResumeOnTimeout'>): Promise<void> {
    try {
      const remainingActive = await this.waitForGracefulDrain(options);
      if (this.closed || this.cancelDrainRequested) {
        if (!this.closed) this.setDraining(false);
        return;
      }
      if (remainingActive.length > 0 && options.autoResumeOnTimeout !== false) {
        const interruptedAt = this.now();
        const ledgerEntries: RestartResumeLedgerEntry[] = remainingActive.map(session => ({
          sessionKey: session.sessionKey,
          ...(session.runtime ? { runtime: session.runtime } : {}),
          ...(session.title ? { title: session.title } : {}),
          interruptedAt,
          ...(this.state.jobId ? { jobId: this.state.jobId } : {}),
        }));
        await this.writeResumeLedger(ledgerEntries, this.state.jobId);
        this.appendLog(`Saved ${ledgerEntries.length} active session(s) to post-restart auto-resume ledger.`);
      }
      delete this.state.drainingActiveRuns;
      delete this.state.drainStartedAt;
      delete this.state.drainTimeoutMs;
      delete this.state.targetCommit;
      this.state.phase = 'restarting';
      this.appendLog(`Scheduling safe restart of ${unit}…`);
      this.persistState();
      await this.pendingPersist;
      this.scheduleRestart(unit);
    } catch (error) {
      if (this.closed) return;
      this.setDraining(false);
      const message = extractCommandFailureMessage(error);
      this.state.phase = 'failed';
      this.state.finishedAt = this.now();
      this.state.error = message;
      this.appendLog(`Restart failed: ${message}`);
      this.persistState();
    }
  }

  startUpdate(options: AodSelfUpdateApplyRequest = {}): { accepted: true; jobId: string; update: AodSelfUpdateSnapshot } {
    if (this.closed) throw new AodSelfUpdateError(503, 'server_draining', 'Server is shutting down');
    const cfg = this.isConfigured();
    if (!cfg.configured || !cfg.repoDir) {
      throw new AodSelfUpdateError(409, 'self_update_not_configured', cfg.reason ?? 'Self-update is not configured');
    }
    if (this.activeJob || this.activeCheck) {
      if (this.state.phase === 'draining' && options.forceRestart === true) {
        this.requestForceRestart();
        return { accepted: true, jobId: this.state.jobId ?? randomUUID(), update: this.snapshot() };
      }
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
    delete this.state.drainingActiveRuns;
    delete this.state.drainStartedAt;
    delete this.state.drainTimeoutMs;
    delete this.state.resumedSessions;
    this.forceRestartRequested = false;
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
      if (this.closed) return;
      this.state.phase = 'fetching';
      this.persistState();
      await this.git(repoDir, ['fetch', '--prune', remote, branch]);
      if (this.closed) return;
      const statusOut = await this.git(repoDir, ['status', '--porcelain']);
      if (this.closed) return;
      const dirty = statusOut.stdout.trim().length > 0;
      this.state.workingTreeDirty = dirty;
      if (dirty) {
        throw new Error('Repository working tree has uncommitted changes; clean or stash them before updating.');
      }

      this.state.phase = 'pulling';
      this.appendLog(`Fast-forwarding ${branch} from ${remote}/${branch}…`);
      this.persistState();
      const currentBranchOut = await this.git(repoDir, ['rev-parse', '--abbrev-ref', 'HEAD']);
      if (this.closed) return;
      if (currentBranchOut.stdout.trim() !== branch) {
        try {
          await this.git(repoDir, ['checkout', branch]);
        } catch {
          await this.git(repoDir, ['checkout', '-B', branch, `${remote}/${branch}`]);
        }
      }
      if (this.closed) return;
      await this.git(repoDir, ['merge', '--ff-only', `${remote}/${branch}`]);
      if (this.closed) return;
      const newHeadOut = await this.git(repoDir, ['rev-parse', 'HEAD']);
      if (this.closed) return;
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
        if (this.closed) return;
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
            signal: this.closeAbort.signal,
          });
        } catch (installErr) {
          if (this.closed) return;
          if (!this.config.ignoreScripts && isMissingNativeBuildToolError(installErr)) {
            this.appendLog('Native build tool unavailable during pnpm install; retrying with --ignore-scripts…');
            this.persistState();
            await this.runCommand({
              file: 'pnpm',
              args: ['install', '--frozen-lockfile', '--prod=false', '--ignore-scripts'],
              cwd: repoDir,
              timeoutMs: DEFAULT_BUILD_TIMEOUT_MS,
              signal: this.closeAbort.signal,
            });
          } else {
            throw installErr;
          }
        }
      }

      if (this.closed) return;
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
        signal: this.closeAbort.signal,
      });

      if (this.closed) return;
      if (this.config.releasesDir && this.config.currentSymlink && !options.dryRun) {
        this.state.phase = 'staging';
        const safeBranch = branch.replace(/[^A-Za-z0-9._-]/g, '-');
        const destination = resolve(this.config.releasesDir, `${safeBranch}-${targetCommit.slice(0, 7)}-${this.now()}`);
        this.appendLog(`Staging candidate release at ${destination}…`);
        this.persistState();
        const staged = await this.stageRelease({ repoDir, destination });
        if (this.closed) return;
        this.state.stagedReleaseDir = staged.destination;
        this.swapSymlink(staged.destination, this.config.currentSymlink);
        this.appendLog(`Switched current release symlink to ${staged.destination}.`);
        this.persistState();
      }

      if (this.closed) return;
      if (this.config.systemdUnit && options.restart !== false && !options.dryRun) {
        this.cancelDrainRequested = false;
        this.setDraining(true);
        const remainingActive = await this.waitForGracefulDrain(options);
        if (this.closed || this.cancelDrainRequested) {
          if (!this.closed) this.setDraining(false);
          return;
        }
        if (remainingActive.length > 0 && options.autoResumeOnTimeout !== false) {
          const interruptedAt = this.now();
          const ledgerEntries: RestartResumeLedgerEntry[] = remainingActive.map(session => ({
            sessionKey: session.sessionKey,
            ...(session.runtime ? { runtime: session.runtime } : {}),
            ...(session.title ? { title: session.title } : {}),
            interruptedAt,
            ...(this.state.jobId ? { jobId: this.state.jobId } : {}),
            ...(targetCommit ? { targetCommit } : {}),
          }));
          await this.writeResumeLedger(ledgerEntries, this.state.jobId, targetCommit);
          this.appendLog(`Saved ${ledgerEntries.length} active session(s) to post-restart auto-resume ledger.`);
        }
        delete this.state.drainingActiveRuns;
        delete this.state.drainStartedAt;
        delete this.state.drainTimeoutMs;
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
      if (this.closed) return;
      this.setDraining(false);
      const message = extractCommandFailureMessage(error);
      this.state.phase = 'failed';
      this.state.finishedAt = this.now();
      this.state.error = message;
      this.appendLog(`Update failed: ${message}`);
      this.persistState();
    }
  }

  private readDetachedRuntimesSafe(): AodDetachedRuntimesStatus | undefined {
    if (!this.getDetachedRuntimes) return undefined;
    try {
      const raw = this.getDetachedRuntimes();
      if (!raw || typeof raw !== 'object') return undefined;
      const out: AodDetachedRuntimesStatus = {};
      if (raw.codex && typeof raw.codex === 'object') {
        out.codex = { configured: Boolean(raw.codex.configured), connected: Boolean(raw.codex.connected) };
      }
      if (raw.antigravity && typeof raw.antigravity === 'object') {
        out.antigravity = { configured: Boolean(raw.antigravity.configured), connected: Boolean(raw.antigravity.connected) };
      }
      return out.codex || out.antigravity ? out : undefined;
    } catch {
      return undefined;
    }
  }

  private isSessionDetached(session: SelfUpdateActiveSession, detached: AodDetachedRuntimesStatus | undefined): boolean {
    if (!detached) return false;
    const runtime = (session.runtime ?? '').trim().toLowerCase();
    if (runtime === 'codex') return Boolean(detached.codex?.configured && detached.codex?.connected);
    if (runtime === 'antigravity') return Boolean(detached.antigravity?.configured && detached.antigravity?.connected);
    return false;
  }

  private async queryDrainableSessionsSafe(): Promise<{ drainable: SelfUpdateActiveSession[]; detachedCount: number }> {
    const all = await this.queryActiveSessionsSafe();
    if (all.length === 0) return { drainable: [], detachedCount: 0 };
    const detached = this.readDetachedRuntimesSafe();
    if (!detached) return { drainable: all, detachedCount: 0 };
    const drainable: SelfUpdateActiveSession[] = [];
    let detachedCount = 0;
    for (const session of all) {
      if (this.isSessionDetached(session, detached)) {
        detachedCount += 1;
      } else {
        drainable.push(session);
      }
    }
    return { drainable, detachedCount };
  }

  private async queryActiveSessionsSafe(): Promise<SelfUpdateActiveSession[]> {
    if (!this.getActiveSessions) return [];
    try {
      const list = await this.getActiveSessions();
      if (!Array.isArray(list)) return [];
      const seen = new Set<string>();
      const deduped: SelfUpdateActiveSession[] = [];
      for (const item of list) {
        if (!item || typeof item.sessionKey !== 'string' || !item.sessionKey.trim()) continue;
        if (seen.has(item.sessionKey)) continue;
        seen.add(item.sessionKey);
        deduped.push(item);
      }
      return deduped;
    } catch {
      return [];
    }
  }

  private waitForDrainStep(ms: number): Promise<void> {
    return new Promise(resolve => {
      const timer = setTimeout(() => {
        this.drainWakeup = undefined;
        resolve();
      }, ms);
      this.drainWakeup = () => {
        clearTimeout(timer);
        this.drainWakeup = undefined;
        resolve();
      };
    });
  }

  private async waitForGracefulDrain(options: AodSelfUpdateApplyRequest): Promise<SelfUpdateActiveSession[]> {
    if (!this.getActiveSessions) return [];
    const initial = await this.queryDrainableSessionsSafe();
    if (this.closed || this.cancelDrainRequested) return initial.drainable;
    if (initial.detachedCount > 0) {
      this.appendLog(`Skipping drain for ${initial.detachedCount} active session(s) running on detached daemon(s); they will continue uninterrupted across restart.`);
    }
    const initialActive = initial.drainable;
    if (initialActive.length === 0) return [];
    if (options.forceRestart === true) {
      this.appendLog(`Force restart enabled with ${initialActive.length} active session(s); skipping graceful drain.`);
      return initialActive;
    }
    const drainTimeoutMs = options.drainTimeoutMs ?? this.config.drainTimeoutMs ?? DEFAULT_DRAIN_TIMEOUT_MS;
    if (drainTimeoutMs <= 0) {
      this.appendLog(`Drain timeout is 0ms with ${initialActive.length} active session(s); proceeding to restart.`);
      return initialActive;
    }
    const startedAt = this.now();
    this.state.phase = 'draining';
    this.state.drainingActiveRuns = initialActive.length;
    this.state.drainStartedAt = startedAt;
    this.state.drainTimeoutMs = drainTimeoutMs;
    this.appendLog(`Waiting for ${initialActive.length} active agent run(s) to finish before restart (timeout ${Math.round(drainTimeoutMs / 1000)}s)…`);
    this.persistState();

    let currentActive = initialActive;
    while (!this.closed && !this.forceRestartRequested && !this.cancelDrainRequested) {
      const elapsed = this.now() - startedAt;
      if (elapsed >= drainTimeoutMs) {
        this.appendLog(`Graceful drain timed out after ${Math.round(elapsed / 1000)}s with ${currentActive.length} active run(s) remaining.`);
        return currentActive;
      }
      const remainingMs = Math.max(10, Math.min(this.drainPollIntervalMs, drainTimeoutMs - elapsed));
      await this.waitForDrainStep(remainingMs);
      if (this.closed || this.cancelDrainRequested) return currentActive;
      currentActive = (await this.queryDrainableSessionsSafe()).drainable;
      if (currentActive.length === 0) {
        this.state.drainingActiveRuns = 0;
        this.appendLog('All active agent runs completed cleanly; proceeding to restart.');
        this.persistState();
        return [];
      }
      if (currentActive.length !== this.state.drainingActiveRuns) {
        this.state.drainingActiveRuns = currentActive.length;
        this.appendLog(`Graceful drain: ${currentActive.length} active agent run(s) remaining…`);
        this.persistState();
      }
    }
    if (this.forceRestartRequested) {
      currentActive = (await this.queryDrainableSessionsSafe()).drainable;
      this.appendLog(`Proceeding with force restart (${currentActive.length} active run(s) remaining).`);
    }
    return currentActive;
  }

  close(): void {
    this.closed = true;
    this.setDraining(false);
    this.closeAbort.abort();
    this.drainWakeup?.();
    if (this.autoCheckInitialTimer) {
      clearTimeout(this.autoCheckInitialTimer);
      this.autoCheckInitialTimer = undefined;
    }
    if (this.autoCheckTimer) {
      clearInterval(this.autoCheckTimer);
      this.autoCheckTimer = undefined;
    }
    if (this.scheduledAutoUpdateTimer) {
      clearInterval(this.scheduledAutoUpdateTimer);
      this.scheduledAutoUpdateTimer = undefined;
    }
    if (this.resumeStartupTimer) {
      clearTimeout(this.resumeStartupTimer);
      this.resumeStartupTimer = undefined;
    }
  }
}
