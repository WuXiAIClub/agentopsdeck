export type AodSelfUpdatePhase =
  | 'idle'
  | 'checking'
  | 'fetching'
  | 'pulling'
  | 'installing'
  | 'building'
  | 'staging'
  | 'restarting'
  | 'succeeded'
  | 'failed';

export type AodSelfUpdateCommit = {
  hash: string;
  shortHash: string;
  subject: string;
  authoredAt?: string;
};

export type AodSelfUpdateSnapshot = {
  enabled: boolean;
  configured: boolean;
  reason?: string;
  currentVersion: string;
  currentRevision: string;
  currentBuildTime?: string;
  remote: string;
  branch: string;
  localCommit?: string;
  remoteCommit?: string;
  behindCount?: number;
  aheadCount?: number;
  upToDate?: boolean;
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
  error?: string;
  logs: string[];
};

export type AodSelfUpdateApplyRequest = {
  branch?: string;
  skipInstall?: boolean;
  dryRun?: boolean;
  restart?: boolean;
};

export const AOD_SELF_UPDATE_ACTIVE_PHASES: readonly AodSelfUpdatePhase[] = [
  'checking',
  'fetching',
  'pulling',
  'installing',
  'building',
  'staging',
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

export function parseAodSelfUpdateApplyRequest(raw: unknown): AodSelfUpdateApplyRequest | undefined {
  if (raw === undefined || raw === null) return {};
  if (typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;
  const allowed = new Set(['branch', 'skipInstall', 'dryRun', 'restart']);
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) return undefined;
  }
  const out: AodSelfUpdateApplyRequest = {};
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
  return out;
}
