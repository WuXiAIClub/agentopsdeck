export type AodReleaseChannel = 'stable' | 'preview';

export function isAodReleaseChannel(value: unknown): value is AodReleaseChannel {
  return value === 'stable' || value === 'preview';
}

export function channelToDefaultBranch(channel: AodReleaseChannel): 'main' | 'dev' {
  return channel === 'preview' ? 'dev' : 'main';
}

export type AodSelfUpdatePhase =
  | 'idle'
  | 'checking'
  | 'fetching'
  | 'pulling'
  | 'installing'
  | 'building'
  | 'staging'
  | 'draining'
  | 'restarting'
  | 'succeeded'
  | 'failed';

export type AodSelfUpdateCommit = {
  hash: string;
  shortHash: string;
  subject: string;
  authoredAt?: string;
};

export type AodRuntimeDaemonStatus = {
  runtime: 'codex' | 'antigravity' | 'ghcp' | 'claude-code';
  enabled: boolean;
  mode: 'daemon' | 'drain-resume';
  autoStart?: boolean;
  endpoint?: string;
};

export type AodDetachedRuntimeStatus = {
  configured: boolean;
  connected: boolean;
};

export type AodDetachedRuntimesStatus = {
  codex?: AodDetachedRuntimeStatus;
  antigravity?: AodDetachedRuntimeStatus;
};

export type AodAutoUpdateSchedulePolicy = {
  enabled: boolean;
  channel: AodReleaseChannel;
  checkIntervalHours: number;
  autoApplyWhenIdle: boolean;
  idleMinMinutes: number;
};

export type AodAutoUpdateScheduleStatus = {
  policy: AodAutoUpdateSchedulePolicy;
  lastScheduledCheckAt?: number;
  nextScheduledCheckAt?: number;
  idleSince?: number;
  pendingApply?: boolean;
  lastAutoApplyAt?: number;
  lastAutoApplySkippedReason?: string;
};

export const DEFAULT_AOD_AUTO_UPDATE_SCHEDULE: AodAutoUpdateSchedulePolicy = {
  enabled: false,
  channel: 'stable',
  checkIntervalHours: 24,
  autoApplyWhenIdle: true,
  idleMinMinutes: 10,
};

export type AodSelfUpdateSnapshot = {
  enabled: boolean;
  configured: boolean;
  reason?: string;
  currentVersion: string;
  currentRevision: string;
  currentBuildTime?: string;
  channel?: AodReleaseChannel;
  remote: string;
  branch: string;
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
  autoCheckIntervalMs?: number;
  commits?: AodSelfUpdateCommit[];
  workingTreeDirty?: boolean;
  hasReleaseStaging: boolean;
  hasRestartUnit: boolean;
  phase: AodSelfUpdatePhase;
  jobId?: string;
  startedAt?: number;
  finishedAt?: number;
  lastCheckedAt?: number;
  targetCommit?: string;
  stagedReleaseDir?: string;
  draining?: boolean;
  drainingActiveRuns?: number;
  drainStartedAt?: number;
  drainTimeoutMs?: number;
  resumedSessions?: string[];
  daemonStatus?: AodRuntimeDaemonStatus[];
  detachedRuntimes?: AodDetachedRuntimesStatus;
  autoUpdateSchedule?: AodAutoUpdateScheduleStatus;
  error?: string;
  logs: string[];
};

export type AodSelfUpdateApplyRequest = {
  channel?: AodReleaseChannel;
  branch?: string;
  skipInstall?: boolean;
  dryRun?: boolean;
  restart?: boolean;
  forceRestart?: boolean;
  drainTimeoutMs?: number;
  autoResumeOnTimeout?: boolean;
};

export type AodSelfUpdateCheckRequest = {
  channel?: AodReleaseChannel;
};

export type AodSelfUpdateDrainRequest = {
  drainTimeoutMs?: number;
};

export const AOD_SELF_UPDATE_ACTIVE_PHASES: readonly AodSelfUpdatePhase[] = [
  'checking',
  'fetching',
  'pulling',
  'installing',
  'building',
  'staging',
  'draining',
  'restarting',
];

export function isAodSelfUpdateActivePhase(phase: AodSelfUpdatePhase): boolean {
  return AOD_SELF_UPDATE_ACTIVE_PHASES.includes(phase);
}

const SAFE_GIT_REF_RE = /^[A-Za-z0-9._/-]{1,128}$/;

export function isSafeGitBranchName(value: unknown): value is string {
  return typeof value === 'string'
    && SAFE_GIT_REF_RE.test(value)
    && !value.startsWith('-')
    && !value.startsWith('/')
    && !value.endsWith('/')
    && !value.includes('..')
    && !value.includes('//')
    && !value.endsWith('.lock');
}

export type ParsedReleaseTag = {
  raw: string;
  major: number;
  minor: number;
  patch: number;
  previewBuild?: number;
  prerelease: string[];
};

const SEMVER_TAG_RE = /^v?(\d+)\.(\d+)\.(\d+)(?:\.(\d+))?(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;

export function parseReleaseTag(raw: string | undefined): ParsedReleaseTag | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  const match = SEMVER_TAG_RE.exec(trimmed);
  if (!match) return undefined;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = Number(match[3]);
  const previewBuild = match[4] !== undefined ? Number(match[4]) : undefined;
  if (!Number.isSafeInteger(major) || !Number.isSafeInteger(minor) || !Number.isSafeInteger(patch)) {
    return undefined;
  }
  if (previewBuild !== undefined && (!Number.isSafeInteger(previewBuild) || previewBuild < 0)) {
    return undefined;
  }
  const prerelease = match[5]
    ? match[5].split('.').filter(Boolean)
    : previewBuild !== undefined
      ? ['preview', String(previewBuild)]
      : [];
  return { raw: trimmed, major, minor, patch, ...(previewBuild !== undefined ? { previewBuild } : {}), prerelease };
}

export function isPreviewReleaseTag(raw: string | undefined): boolean {
  const parsed = parseReleaseTag(raw);
  if (!parsed) return false;
  return parsed.previewBuild !== undefined || parsed.prerelease.length > 0;
}

function comparePrerelease(a: string[], b: string[]): number {
  if (a.length === 0 && b.length === 0) return 0;
  if (a.length === 0) return 1;
  if (b.length === 0) return -1;
  const len = Math.max(a.length, b.length);
  for (let index = 0; index < len; index += 1) {
    const left = a[index];
    const right = b[index];
    if (left === undefined) return -1;
    if (right === undefined) return 1;
    if (left === right) continue;
    const leftNum = /^\d+$/.test(left);
    const rightNum = /^\d+$/.test(right);
    if (leftNum && rightNum) {
      const diff = Number(left) - Number(right);
      if (diff !== 0) return diff > 0 ? 1 : -1;
    } else if (leftNum !== rightNum) {
      return leftNum ? -1 : 1;
    } else {
      return left < right ? -1 : 1;
    }
  }
  return 0;
}

export function compareReleaseTags(leftRaw: string | undefined, rightRaw: string | undefined): number | undefined {
  const left = parseReleaseTag(leftRaw);
  const right = parseReleaseTag(rightRaw);
  if (!left || !right) return undefined;
  if (left.major !== right.major) return left.major > right.major ? 1 : -1;
  if (left.minor !== right.minor) return left.minor > right.minor ? 1 : -1;
  if (left.patch !== right.patch) return left.patch > right.patch ? 1 : -1;
  return comparePrerelease(left.prerelease, right.prerelease);
}

export function isNewerReleaseTag(candidateTag: string | undefined, currentTagOrVersion: string | undefined): boolean {
  const cmp = compareReleaseTags(candidateTag, currentTagOrVersion);
  return cmp !== undefined && cmp > 0;
}

export function selectLatestReleaseTag(
  entries: ReadonlyArray<{ tag: string; commit?: string }>,
): { tag: string; commit?: string } | undefined {
  let best: { tag: string; commit?: string } | undefined;
  for (const entry of entries) {
    if (!parseReleaseTag(entry.tag)) continue;
    if (!best) {
      best = entry;
      continue;
    }
    const cmp = compareReleaseTags(entry.tag, best.tag);
    if (cmp !== undefined && cmp > 0) best = entry;
  }
  return best;
}

export function selectLatestReleaseTagForChannel(
  entries: ReadonlyArray<{ tag: string; commit?: string }>,
  channel: AodReleaseChannel,
): { tag: string; commit?: string } | undefined {
  const filtered = channel === 'preview'
    ? entries.filter((entry) => parseReleaseTag(entry.tag) !== undefined)
    : entries.filter((entry) => parseReleaseTag(entry.tag) !== undefined && !isPreviewReleaseTag(entry.tag));
  return selectLatestReleaseTag(filtered);
}

export function parseAodSelfUpdateCheckRequest(raw: unknown): AodSelfUpdateCheckRequest | undefined {
  if (raw === undefined || raw === null) return {};
  if (typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;
  for (const key of Object.keys(obj)) {
    if (key !== 'channel') return undefined;
  }
  const out: AodSelfUpdateCheckRequest = {};
  if (obj.channel !== undefined) {
    if (!isAodReleaseChannel(obj.channel)) return undefined;
    out.channel = obj.channel;
  }
  return out;
}

export function parseAodSelfUpdateDrainRequest(raw: unknown): AodSelfUpdateDrainRequest | undefined {
  if (raw === undefined || raw === null) return {};
  if (typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;
  for (const key of Object.keys(obj)) {
    if (key !== 'drainTimeoutMs') return undefined;
  }
  const out: AodSelfUpdateDrainRequest = {};
  if (obj.drainTimeoutMs !== undefined) {
    if (typeof obj.drainTimeoutMs !== 'number' || !Number.isFinite(obj.drainTimeoutMs) || obj.drainTimeoutMs < 0 || obj.drainTimeoutMs > 3_600_000) {
      return undefined;
    }
    out.drainTimeoutMs = Math.round(obj.drainTimeoutMs);
  }
  return out;
}

export function parseAodSelfUpdateApplyRequest(raw: unknown): AodSelfUpdateApplyRequest | undefined {
  if (raw === undefined || raw === null) return {};
  if (typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;
  const allowed = new Set([
    'channel',
    'branch',
    'skipInstall',
    'dryRun',
    'restart',
    'forceRestart',
    'drainTimeoutMs',
    'autoResumeOnTimeout',
  ]);
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) return undefined;
  }
  const out: AodSelfUpdateApplyRequest = {};
  if (obj.channel !== undefined) {
    if (!isAodReleaseChannel(obj.channel)) return undefined;
    out.channel = obj.channel;
  }
  if (obj.branch !== undefined) {
    if (!isSafeGitBranchName(obj.branch)) return undefined;
    out.branch = obj.branch;
  }
  if (obj.skipInstall !== undefined) {
    if (typeof obj.skipInstall !== 'boolean') return undefined;
    out.skipInstall = obj.skipInstall;
  }
  if (obj.dryRun !== undefined) {
    if (typeof obj.dryRun !== 'boolean') return undefined;
    out.dryRun = obj.dryRun;
  }
  if (obj.restart !== undefined) {
    if (typeof obj.restart !== 'boolean') return undefined;
    out.restart = obj.restart;
  }
  if (obj.forceRestart !== undefined) {
    if (typeof obj.forceRestart !== 'boolean') return undefined;
    out.forceRestart = obj.forceRestart;
  }
  if (obj.drainTimeoutMs !== undefined) {
    if (typeof obj.drainTimeoutMs !== 'number' || !Number.isFinite(obj.drainTimeoutMs) || obj.drainTimeoutMs < 0 || obj.drainTimeoutMs > 3_600_000) {
      return undefined;
    }
    out.drainTimeoutMs = Math.round(obj.drainTimeoutMs);
  }
  if (obj.autoResumeOnTimeout !== undefined) {
    if (typeof obj.autoResumeOnTimeout !== 'boolean') return undefined;
    out.autoResumeOnTimeout = obj.autoResumeOnTimeout;
  }
  return out;
}

export function parseAodAutoUpdateSchedulePolicy(raw: unknown): AodAutoUpdateSchedulePolicy | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;
  const allowed = new Set(['enabled', 'channel', 'checkIntervalHours', 'autoApplyWhenIdle', 'idleMinMinutes']);
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) return undefined;
  }
  if (typeof obj.enabled !== 'boolean') return undefined;
  const channel = obj.channel === undefined ? DEFAULT_AOD_AUTO_UPDATE_SCHEDULE.channel : obj.channel;
  if (!isAodReleaseChannel(channel)) return undefined;
  const checkIntervalHours = obj.checkIntervalHours === undefined
    ? DEFAULT_AOD_AUTO_UPDATE_SCHEDULE.checkIntervalHours
    : Number(obj.checkIntervalHours);
  if (!Number.isFinite(checkIntervalHours) || checkIntervalHours < 1 || checkIntervalHours > 168) {
    return undefined;
  }
  const autoApplyWhenIdle = obj.autoApplyWhenIdle === undefined
    ? DEFAULT_AOD_AUTO_UPDATE_SCHEDULE.autoApplyWhenIdle
    : obj.autoApplyWhenIdle;
  if (typeof autoApplyWhenIdle !== 'boolean') return undefined;
  const idleMinMinutes = obj.idleMinMinutes === undefined
    ? DEFAULT_AOD_AUTO_UPDATE_SCHEDULE.idleMinMinutes
    : Number(obj.idleMinMinutes);
  if (!Number.isFinite(idleMinMinutes) || idleMinMinutes < 1 || idleMinMinutes > 240) {
    return undefined;
  }
  return {
    enabled: obj.enabled,
    channel,
    checkIntervalHours: Math.round(checkIntervalHours),
    autoApplyWhenIdle,
    idleMinMinutes: Math.round(idleMinMinutes),
  };
}
