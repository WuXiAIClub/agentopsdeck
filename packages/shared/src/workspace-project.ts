/**
 * Virtual Project topology types, cross-OS logical URI path algebra, and pure validators.
 *
 * Host-OS independent by construction: all path operations dispatch explicitly
 * on `HostPlatform` ('darwin' | 'win32' | 'linux') without calling host-dependent
 * `node:path.resolve` or `process.platform`, making this module safe both in
 * cross-platform Hub orchestration and in browser bundles.
 */

export type HostPlatform = 'darwin' | 'win32' | 'linux';
export type A2APermissionTier = 'read-only' | 'workspace-auto' | 'full-auto';
export type ProjectSessionKind = 'standard' | 'ephemeral_subagent' | 'promoted_subagent';
export type LogicalProjectUri = `project://${string}`;

export type ProjectA2APolicy = {
  defaultPermissionTier?: A2APermissionTier;
  maxDepth?: number;
  maxConcurrentChildren?: number;
  allowSlotOverlay?: boolean;
};

export type ProjectSlot = {
  projectId: string;
  slotId: string;
  label: string;
  isPrimary: boolean;
  readOnly: boolean;
  gitRemote?: string;
  sortOrder: number;
};

export type ProjectEnvironment = {
  projectId: string;
  envId: string;
  connectionId: string;
  label: string;
  platform: HostPlatform;
  roleTag: string;
  defaultRuntime?: string;
  allowedRuntimes: string[];
  slotPaths: Record<string, string>;
  maxPermissionTier: A2APermissionTier;
  updatedAt: number;
};

export type WorkspaceProject = {
  projectId: string;
  ownerUserId: string;
  slug: string;
  name: string;
  description: string;
  defaultEnvId?: string;
  defaultSlotId: string;
  sharedNotebookId?: string;
  a2aPolicy: ProjectA2APolicy;
  revision: number;
  createdAt: number;
  updatedAt: number;
  slots: ProjectSlot[];
  environments: ProjectEnvironment[];
};

export type SessionProjectBinding = {
  ownerUserId: string;
  hubSessionId: string;
  projectId?: string;
  envId?: string;
  primarySlotId?: string;
  sessionKind: ProjectSessionKind;
  parentHubSessionId?: string;
  originA2ATaskId?: string;
  handedOverFrom?: string;
  handedOverTo?: string;
  createdAt: number;
  updatedAt: number;
};

export type ConnectorWorkspaceRoot = {
  id: string;
  path: string;
  writable: boolean;
};

export type ConnectorRuntimeCapability = {
  customCwd: boolean;
  multiRoot: 'native' | 'sandbox_roots' | 'context_only';
  permissionHooks: boolean;
  upstreamTools: 'dynamic_tools' | 'mcp' | 'sdk_tools' | 'directive_fallback';
};

export type ProjectSlotInput = {
  slotId: string;
  label: string;
  isPrimary?: boolean;
  readOnly?: boolean;
  gitRemote?: string;
  sortOrder?: number;
};

export type ProjectEnvironmentInput = {
  envId: string;
  connectionId: string;
  label: string;
  platform: HostPlatform;
  roleTag?: string;
  defaultRuntime?: string;
  allowedRuntimes?: string[];
  slotPaths: Record<string, string>;
  maxPermissionTier?: A2APermissionTier;
};

export type ProjectCreateInput = {
  slug: string;
  name: string;
  description?: string;
  defaultEnvId?: string;
  defaultSlotId?: string;
  sharedNotebookId?: string;
  a2aPolicy?: ProjectA2APolicy;
  slots?: ProjectSlotInput[];
  environments?: ProjectEnvironmentInput[];
};

export type ProjectPatchInput = {
  slug?: string;
  name?: string;
  description?: string;
  defaultEnvId?: string | null;
  defaultSlotId?: string;
  sharedNotebookId?: string | null;
  a2aPolicy?: ProjectA2APolicy;
  expectedRevision?: number;
  slots?: ProjectSlotInput[];
  environments?: ProjectEnvironmentInput[];
};

export type SessionProjectBindingInput = {
  projectId?: string | null;
  envId?: string | null;
  primarySlotId?: string | null;
  sessionKind?: ProjectSessionKind;
  parentHubSessionId?: string | null;
  originA2ATaskId?: string | null;
  handedOverFrom?: string | null;
  handedOverTo?: string | null;
};

export const HOST_PLATFORMS = ['darwin', 'win32', 'linux'] as const;
export const A2A_PERMISSION_TIERS = ['read-only', 'workspace-auto', 'full-auto'] as const;
export const PROJECT_SESSION_KINDS = ['standard', 'ephemeral_subagent', 'promoted_subagent'] as const;

export const PROJECT_MAX_SLOTS = 32;
export const PROJECT_MAX_ENVIRONMENTS = 32;
export const PROJECT_MAX_PATH_BYTES = 1024;
export const PROJECT_DEFAULT_MAX_DEPTH = 2;
export const PROJECT_MAX_DEPTH_LIMIT = 4;
export const PROJECT_DEFAULT_MAX_CONCURRENT_CHILDREN = 4;
export const PROJECT_MAX_CONCURRENT_CHILDREN_LIMIT = 16;

const SLUG_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const SLOT_ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/i;
const ENV_ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/i;
const ROLE_TAG_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/i;
const PROJECT_URI_RE = /^project:\/\/([a-z0-9][a-z0-9_-]{0,63})(?:\/(.*))?$/i;
const CTRL_RE = /[\x00-\x1f\x7f]/;
const WIN_DRIVE_RE = /^([a-zA-Z]):([\\/].*)?$/;
const WIN_UNC_RE = /^\\\\([^\\/]+)\\([^\\/]+)(?:\\(.*))?$/;

const PERMISSION_TIER_RANK: Record<A2APermissionTier, number> = {
  'read-only': 0,
  'workspace-auto': 1,
  'full-auto': 2,
};

export function validHostPlatform(value: unknown): value is HostPlatform {
  return typeof value === 'string' && (HOST_PLATFORMS as readonly string[]).includes(value);
}

export function validA2APermissionTier(value: unknown): value is A2APermissionTier {
  return typeof value === 'string' && (A2A_PERMISSION_TIERS as readonly string[]).includes(value);
}

export function validProjectSessionKind(value: unknown): value is ProjectSessionKind {
  return typeof value === 'string' && (PROJECT_SESSION_KINDS as readonly string[]).includes(value);
}

export function validProjectSlug(value: unknown): value is string {
  return typeof value === 'string' && SLUG_RE.test(value);
}

export function validProjectSlotId(value: unknown): value is string {
  return typeof value === 'string' && SLOT_ID_RE.test(value);
}

export function validProjectEnvId(value: unknown): value is string {
  return typeof value === 'string' && ENV_ID_RE.test(value);
}

export function clampPermissionTier(requested: A2APermissionTier, maxAllowed: A2APermissionTier): A2APermissionTier {
  return PERMISSION_TIER_RANK[requested] <= PERMISSION_TIER_RANK[maxAllowed] ? requested : maxAllowed;
}

// ---------------------------------------------------------------------------
// Explicit platform-dispatched path algebra (matching node:path.posix / win32)
// ---------------------------------------------------------------------------

type PlatformPathApi = {
  sep: '/' | '\\';
  isAbsolute(input: string): boolean;
  normalize(input: string): string;
  relative(from: string, to: string): string;
  join(base: string, ...segments: string[]): string;
};

function collapseSegments(segments: string[], allowLeadingDotDot: boolean): string[] {
  const out: string[] = [];
  for (const seg of segments) {
    if (!seg || seg === '.') continue;
    if (seg === '..') {
      if (out.length > 0 && out[out.length - 1] !== '..') out.pop();
      else if (allowLeadingDotDot) out.push('..');
    } else {
      out.push(seg);
    }
  }
  return out;
}

const posixPathApi: PlatformPathApi = {
  sep: '/',
  isAbsolute(input: string): boolean {
    return input.startsWith('/');
  },
  normalize(input: string): string {
    if (!input) return '.';
    const isAbs = input.startsWith('/');
    const trailingSlash = input.endsWith('/') && input.length > 1;
    const parts = collapseSegments(input.split('/'), !isAbs);
    let result = (isAbs ? '/' : '') + parts.join('/');
    if (!result) result = isAbs ? '/' : '.';
    else if (trailingSlash && result !== '/') result += '/';
    return result;
  },
  relative(from: string, to: string): string {
    const f = posixPathApi.normalize(from).replace(/\/+$/, '') || '/';
    const t = posixPathApi.normalize(to).replace(/\/+$/, '') || '/';
    if (f === t) return '';
    const fParts = f === '/' ? [] : f.slice(1).split('/');
    const tParts = t === '/' ? [] : t.slice(1).split('/');
    let common = 0;
    const max = Math.min(fParts.length, tParts.length);
    while (common < max && fParts[common] === tParts[common]) common++;
    const up = new Array<string>(fParts.length - common).fill('..');
    return [...up, ...tParts.slice(common)].join('/');
  },
  join(base: string, ...segments: string[]): string {
    const joined = [base, ...segments].filter(Boolean).join('/');
    return posixPathApi.normalize(joined);
  },
};

function parseWin32Root(input: string): { root: string; rest: string } | undefined {
  const sl = input.replace(/\//g, '\\');
  const drive = WIN_DRIVE_RE.exec(sl);
  if (drive) {
    const tail = drive[2] ?? '';
    if (!tail.startsWith('\\')) return undefined; // drive-relative like "C:foo" is NOT absolute
    return { root: `${drive[1]}:\\`, rest: tail.slice(1) };
  }
  const unc = WIN_UNC_RE.exec(sl);
  if (unc) {
    return { root: `\\\\${unc[1]}\\${unc[2]}\\`, rest: unc[3] ?? '' };
  }
  return undefined;
}

const win32PathApi: PlatformPathApi = {
  sep: '\\',
  isAbsolute(input: string): boolean {
    if (!input) return false;
    return parseWin32Root(input) !== undefined;
  },
  normalize(input: string): string {
    if (!input) return '.';
    const sl = input.replace(/\//g, '\\');
    const parsed = parseWin32Root(sl);
    if (parsed) {
      const trailing = sl.endsWith('\\') && sl.length > parsed.root.length;
      const parts = collapseSegments(parsed.rest.split('\\'), false);
      const body = parts.join('\\');
      if (!body) return parsed.root;
      return trailing ? `${parsed.root}${body}\\` : `${parsed.root}${body}`;
    }
    const parts = collapseSegments(sl.split('\\'), true);
    return parts.join('\\') || '.';
  },
  relative(from: string, to: string): string {
    const fParsed = parseWin32Root(win32PathApi.normalize(from));
    const tParsed = parseWin32Root(win32PathApi.normalize(to));
    if (!fParsed || !tParsed) return to;
    if (fParsed.root.toLowerCase() !== tParsed.root.toLowerCase()) {
      return win32PathApi.normalize(to);
    }
    const fParts = fParsed.rest.split('\\').filter(Boolean);
    const tParts = tParsed.rest.split('\\').filter(Boolean);
    let common = 0;
    const max = Math.min(fParts.length, tParts.length);
    while (common < max && fParts[common] === tParts[common]) common++;
    const up = new Array<string>(fParts.length - common).fill('..');
    return [...up, ...tParts.slice(common)].join('\\');
  },
  join(base: string, ...segments: string[]): string {
    const joined = [base, ...segments].filter(Boolean).join('\\');
    return win32PathApi.normalize(joined);
  },
};

function pathApi(platform: HostPlatform): PlatformPathApi {
  return platform === 'win32' ? win32PathApi : posixPathApi;
}

function stripTrailingSeparators(normalized: string, platform: HostPlatform): string {
  if (platform === 'win32') {
    const parsed = parseWin32Root(normalized);
    if (parsed && !parsed.rest.replace(/\\+$/, '')) return parsed.root;
    return normalized.replace(/\\+$/, '');
  }
  return normalized === '/' ? '/' : normalized.replace(/\/+$/, '');
}

function normalizeHostCompare(rawPath: string, platform: HostPlatform): string {
  const api = pathApi(platform);
  const resolved = stripTrailingSeparators(api.normalize(rawPath), platform);
  return platform === 'darwin' || platform === 'win32' ? resolved.toLowerCase() : resolved;
}

/**
 * Pure syntactic validation for a host path on a given target OS platform.
 * Rejects relative paths, `..` traversal segments, control characters, and oversized paths.
 */
export function validHostAbsolutePath(value: unknown, platform: HostPlatform): value is string {
  if (typeof value !== 'string' || !value || value.length > PROJECT_MAX_PATH_BYTES) return false;
  if (CTRL_RE.test(value)) return false;
  if (!pathApi(platform).isAbsolute(value)) return false;
  const segments = value.split(/[\\/]+/);
  return !segments.includes('..');
}

/**
 * Collapse an absolute host path on a Connector into a logical project URI:
 * e.g. `C:\work\backend\src\index.ts` -> `project://backend/src/index.ts`.
 *
 * Matches the longest slot prefix first so nested slots never misattribute to parent slots.
 */
export function toLogicalProjectUri(
  hostPath: string,
  platform: HostPlatform,
  slotPaths: Readonly<Record<string, string>>,
): LogicalProjectUri | undefined {
  if (!hostPath || hostPath.length > PROJECT_MAX_PATH_BYTES || CTRL_RE.test(hostPath)) return undefined;
  const api = pathApi(platform);
  if (!api.isAbsolute(hostPath)) return undefined;
  if (hostPath.split(/[\\/]+/).includes('..')) return undefined;

  const targetNorm = normalizeHostCompare(hostPath, platform);
  const entries = Object.entries(slotPaths)
    .filter(([slotId, rawRoot]) => validProjectSlotId(slotId) && typeof rawRoot === 'string' && api.isAbsolute(rawRoot) && !CTRL_RE.test(rawRoot))
    .sort((a, b) => normalizeHostCompare(b[1], platform).length - normalizeHostCompare(a[1], platform).length);

  for (const [slotId, rawRoot] of entries) {
    const rootNorm = normalizeHostCompare(rawRoot, platform);
    const relNorm = api.relative(rootNorm, targetNorm);
    if (relNorm === '') return `project://${slotId}`;
    if (!relNorm.startsWith('..') && !api.isAbsolute(relNorm)) {
      const cleanRoot = stripTrailingSeparators(api.normalize(rawRoot), platform);
      const cleanHost = stripTrailingSeparators(api.normalize(hostPath), platform);
      const rootPrefixLen = cleanRoot.endsWith(api.sep) ? cleanRoot.length : cleanRoot.length;
      const rawTail = cleanHost.slice(rootPrefixLen).replace(/^[\\/]+/, '');
      const posixRel = rawTail.split(/[\\/]+/).filter(Boolean);
      if (posixRel.includes('..') || posixRel.includes('.')) return undefined;
      return posixRel.length ? `project://${slotId}/${posixRel.join('/')}` : `project://${slotId}`;
    }
  }
  return undefined;
}

/**
 * Expand a logical URI `project://<slotId>/<posixRel>` into a native host absolute path
 * for the target Connector's OS platform.
 */
export function materializeLogicalProjectUri(
  uri: string,
  targetPlatform: HostPlatform,
  targetSlotPaths: Readonly<Record<string, string>>,
): { slotId: string; hostPath: string; relativePosix: string } | undefined {
  if (typeof uri !== 'string' || uri.length > PROJECT_MAX_PATH_BYTES || CTRL_RE.test(uri)) return undefined;
  const match = PROJECT_URI_RE.exec(uri);
  if (!match) return undefined;
  const slotId = match[1]!;
  const rawRel = match[2] ?? '';
  const trimmedRel = rawRel.replace(/\/+$/, '');
  const segments = trimmedRel ? trimmedRel.split('/') : [];
  if (segments.some(seg => !seg || seg === '.' || seg === '..' || seg.includes('\\') || CTRL_RE.test(seg))) {
    return undefined;
  }
  if (targetPlatform === 'win32' && segments.some(seg => /[:"<>|?*]/.test(seg))) {
    return undefined;
  }
  const slotRoot = targetSlotPaths[slotId];
  const api = pathApi(targetPlatform);
  if (!slotRoot || !validHostAbsolutePath(slotRoot, targetPlatform)) return undefined;
  const cleanRoot = stripTrailingSeparators(api.normalize(slotRoot), targetPlatform);
  const hostPath = segments.length ? api.join(cleanRoot, ...segments) : cleanRoot;
  return { slotId, hostPath, relativePosix: segments.join('/') };
}

/**
 * Translate an absolute host path from a source Connector environment directly
 * to the corresponding native absolute path on a target Connector environment.
 */
export function translateProjectPathBetweenEnvs(
  hostPath: string,
  sourcePlatform: HostPlatform,
  sourceSlotPaths: Readonly<Record<string, string>>,
  targetPlatform: HostPlatform,
  targetSlotPaths: Readonly<Record<string, string>>,
): { uri: LogicalProjectUri; slotId: string; hostPath: string; relativePosix: string } | undefined {
  const uri = toLogicalProjectUri(hostPath, sourcePlatform, sourceSlotPaths);
  if (!uri) return undefined;
  const materialized = materializeLogicalProjectUri(uri, targetPlatform, targetSlotPaths);
  if (!materialized) return undefined;
  return { uri, ...materialized };
}

/**
 * Replace any source-environment slot paths (and `project://` URIs) embedded in
 * text with target-environment native paths. Used when forwarding instructions
 * or returning subagent summaries across heterogeneous OS environments.
 */
export function translateProjectPathsInText(
  text: string,
  sourcePlatform: HostPlatform,
  sourceSlotPaths: Readonly<Record<string, string>>,
  targetPlatform: HostPlatform,
  targetSlotPaths: Readonly<Record<string, string>>,
): string {
  if (!text) return text;
  const srcApi = pathApi(sourcePlatform);
  const tgtApi = pathApi(targetPlatform);

  // 1. Replace source host slot roots (longest first) with target host paths
  const entries = Object.entries(sourceSlotPaths)
    .filter(([slotId, srcRoot]) => validProjectSlotId(slotId) && validHostAbsolutePath(srcRoot, sourcePlatform)
      && typeof targetSlotPaths[slotId] === 'string' && validHostAbsolutePath(targetSlotPaths[slotId], targetPlatform))
    .sort((a, b) => b[1].length - a[1].length);

  let output = text;
  for (const [slotId, rawSrcRoot] of entries) {
    const cleanSrcRoot = stripTrailingSeparators(srcApi.normalize(rawSrcRoot), sourcePlatform);
    const cleanTgtRoot = stripTrailingSeparators(tgtApi.normalize(targetSlotPaths[slotId]!), targetPlatform);
    const escapedRoot = cleanSrcRoot.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const flags = sourcePlatform === 'linux' ? 'g' : 'gi';
    const re = new RegExp(`${escapedRoot}((?:[\\\\/][^\\s"'\\\`<>|()\\[\\]{},;]+)*)`, flags);
    output = output.replace(re, (full, tail: string) => {
      if (!tail) return cleanTgtRoot;
      const parts = tail.split(/[\\/]+/).filter(Boolean);
      if (parts.some(p => p === '..' || p === '.')) return full;
      return parts.length ? tgtApi.join(cleanTgtRoot, ...parts) : cleanTgtRoot;
    });
  }

  // 2. Materialize explicit project://<slotId>/<rel> URIs for the target environment
  output = output.replace(/project:\/\/[a-z0-9][a-z0-9_-]{0,63}(?:\/[^\s"'`<>|()[\]{},;]+)?/gi, (match) => {
    const materialized = materializeLogicalProjectUri(match, targetPlatform, targetSlotPaths);
    return materialized ? materialized.hostPath : match;
  });

  return output;
}

/**
 * Format a compact, deterministic topology block for injection into TurnContext
 * so runtimes without native multi-root APIs (or with companion slots) understand
 * every directory slot and peer environment in the Virtual Project.
 */
export function formatProjectTopologyContext(
  project: Pick<WorkspaceProject, 'projectId' | 'slug' | 'name' | 'slots' | 'environments'>,
  activeEnvId?: string,
  activePrimarySlotId?: string,
): string {
  const activeEnv = activeEnvId
    ? project.environments.find(env => env.envId === activeEnvId)
    : undefined;
  const lines: string[] = [
    `[AOD Virtual Project: ${project.name} (${project.slug})]`,
  ];
  if (activeEnv) {
    lines.push(`Current environment: ${activeEnv.label} (${activeEnv.envId}, ${activeEnv.platform}, role=${activeEnv.roleTag})`);
    if (project.slots.length > 0) {
      lines.push('Directory slots on this environment:');
      for (const slot of project.slots) {
        const mappedPath = activeEnv.slotPaths[slot.slotId];
        const marker = slot.slotId === activePrimarySlotId ? ' [primary]' : '';
        const ro = slot.readOnly ? ' [read-only]' : '';
        lines.push(`- project://${slot.slotId} (${slot.label})${marker}${ro}: ${mappedPath ?? '(unmounted)'}`);
      }
    }
  }
  const peers = project.environments.filter(env => env.envId !== activeEnvId);
  if (peers.length > 0) {
    lines.push('Peer environments in this project:');
    for (const peer of peers) {
      const runtimes = peer.allowedRuntimes.length ? peer.allowedRuntimes.join(', ') : (peer.defaultRuntime ?? 'any');
      lines.push(`- ${peer.envId} (${peer.label}, ${peer.platform}, role=${peer.roleTag}, runtimes=${runtimes})`);
    }
  }
  return lines.join('\n');
}

// ---------------------------------------------------------------------------
// Input validators for Hub REST APIs
// ---------------------------------------------------------------------------

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

export function validProjectA2APolicy(value: unknown): value is ProjectA2APolicy {
  if (!isRecord(value)) return false;
  if (value.defaultPermissionTier !== undefined && !validA2APermissionTier(value.defaultPermissionTier)) return false;
  if (value.maxDepth !== undefined && (!Number.isInteger(value.maxDepth) || Number(value.maxDepth) < 1 || Number(value.maxDepth) > PROJECT_MAX_DEPTH_LIMIT)) return false;
  if (value.maxConcurrentChildren !== undefined && (!Number.isInteger(value.maxConcurrentChildren) || Number(value.maxConcurrentChildren) < 1 || Number(value.maxConcurrentChildren) > PROJECT_MAX_CONCURRENT_CHILDREN_LIMIT)) return false;
  if (value.allowSlotOverlay !== undefined && typeof value.allowSlotOverlay !== 'boolean') return false;
  return true;
}

export function validProjectSlotInput(value: unknown): value is ProjectSlotInput {
  if (!isRecord(value)) return false;
  if (!validProjectSlotId(value.slotId)) return false;
  if (typeof value.label !== 'string' || !value.label.trim() || value.label.length > 120 || CTRL_RE.test(value.label)) return false;
  if (value.isPrimary !== undefined && typeof value.isPrimary !== 'boolean') return false;
  if (value.readOnly !== undefined && typeof value.readOnly !== 'boolean') return false;
  if (value.gitRemote !== undefined && (typeof value.gitRemote !== 'string' || value.gitRemote.length > 512 || CTRL_RE.test(value.gitRemote))) return false;
  if (value.sortOrder !== undefined && (!Number.isInteger(value.sortOrder) || Number(value.sortOrder) < 0 || Number(value.sortOrder) > 10_000)) return false;
  return true;
}

export function validProjectEnvironmentInput(value: unknown): value is ProjectEnvironmentInput {
  if (!isRecord(value)) return false;
  if (!validProjectEnvId(value.envId)) return false;
  if (typeof value.connectionId !== 'string' || !value.connectionId.trim() || value.connectionId.length > 128 || CTRL_RE.test(value.connectionId)) return false;
  if (typeof value.label !== 'string' || !value.label.trim() || value.label.length > 120 || CTRL_RE.test(value.label)) return false;
  if (!validHostPlatform(value.platform)) return false;
  if (value.roleTag !== undefined && (typeof value.roleTag !== 'string' || !ROLE_TAG_RE.test(value.roleTag))) return false;
  if (value.defaultRuntime !== undefined && (typeof value.defaultRuntime !== 'string' || value.defaultRuntime.length > 64 || CTRL_RE.test(value.defaultRuntime))) return false;
  if (value.allowedRuntimes !== undefined) {
    if (!Array.isArray(value.allowedRuntimes) || value.allowedRuntimes.length > 32
      || value.allowedRuntimes.some(r => typeof r !== 'string' || !r.trim() || r.length > 64 || CTRL_RE.test(r))) return false;
  }
  if (!isRecord(value.slotPaths)) return false;
  const entries = Object.entries(value.slotPaths);
  if (entries.length > PROJECT_MAX_SLOTS) return false;
  for (const [slotId, hostPath] of entries) {
    if (!validProjectSlotId(slotId)) return false;
    if (!validHostAbsolutePath(hostPath, value.platform)) return false;
  }
  if (value.maxPermissionTier !== undefined && !validA2APermissionTier(value.maxPermissionTier)) return false;
  return true;
}

export function validProjectCreateInput(value: unknown): value is ProjectCreateInput {
  if (!isRecord(value)) return false;
  if (!validProjectSlug(value.slug)) return false;
  if (typeof value.name !== 'string' || !value.name.trim() || value.name.length > 120 || CTRL_RE.test(value.name)) return false;
  if (value.description !== undefined && (typeof value.description !== 'string' || value.description.length > 2000)) return false;
  if (value.defaultEnvId !== undefined && !validProjectEnvId(value.defaultEnvId)) return false;
  if (value.defaultSlotId !== undefined && !validProjectSlotId(value.defaultSlotId)) return false;
  if (value.sharedNotebookId !== undefined && (typeof value.sharedNotebookId !== 'string' || !value.sharedNotebookId.trim() || value.sharedNotebookId.length > 128 || CTRL_RE.test(value.sharedNotebookId))) return false;
  if (value.a2aPolicy !== undefined && !validProjectA2APolicy(value.a2aPolicy)) return false;
  if (value.slots !== undefined) {
    if (!Array.isArray(value.slots) || value.slots.length > PROJECT_MAX_SLOTS || !value.slots.every(validProjectSlotInput)) return false;
    const ids = new Set(value.slots.map(s => s.slotId));
    if (ids.size !== value.slots.length) return false;
  }
  if (value.environments !== undefined) {
    if (!Array.isArray(value.environments) || value.environments.length > PROJECT_MAX_ENVIRONMENTS || !value.environments.every(validProjectEnvironmentInput)) return false;
    const ids = new Set(value.environments.map(e => e.envId));
    if (ids.size !== value.environments.length) return false;
  }
  return true;
}

export function validProjectPatchInput(value: unknown): value is ProjectPatchInput {
  if (!isRecord(value)) return false;
  if (value.slug !== undefined && !validProjectSlug(value.slug)) return false;
  if (value.name !== undefined && (typeof value.name !== 'string' || !value.name.trim() || value.name.length > 120 || CTRL_RE.test(value.name))) return false;
  if (value.description !== undefined && (typeof value.description !== 'string' || value.description.length > 2000)) return false;
  if (value.defaultEnvId !== undefined && value.defaultEnvId !== null && !validProjectEnvId(value.defaultEnvId)) return false;
  if (value.defaultSlotId !== undefined && !validProjectSlotId(value.defaultSlotId)) return false;
  if (value.sharedNotebookId !== undefined && value.sharedNotebookId !== null && (typeof value.sharedNotebookId !== 'string' || !value.sharedNotebookId.trim() || value.sharedNotebookId.length > 128 || CTRL_RE.test(value.sharedNotebookId))) return false;
  if (value.a2aPolicy !== undefined && !validProjectA2APolicy(value.a2aPolicy)) return false;
  if (value.expectedRevision !== undefined && (!Number.isSafeInteger(value.expectedRevision) || Number(value.expectedRevision) < 1)) return false;
  if (value.slots !== undefined) {
    if (!Array.isArray(value.slots) || value.slots.length > PROJECT_MAX_SLOTS || !value.slots.every(validProjectSlotInput)) return false;
    const ids = new Set(value.slots.map(s => s.slotId));
    if (ids.size !== value.slots.length) return false;
  }
  if (value.environments !== undefined) {
    if (!Array.isArray(value.environments) || value.environments.length > PROJECT_MAX_ENVIRONMENTS || !value.environments.every(validProjectEnvironmentInput)) return false;
    const ids = new Set(value.environments.map(e => e.envId));
    if (ids.size !== value.environments.length) return false;
  }
  return true;
}

export function validSessionProjectBindingInput(value: unknown): value is SessionProjectBindingInput {
  if (!isRecord(value)) return false;
  const optId = (v: unknown) => v === undefined || v === null || (typeof v === 'string' && v.trim().length > 0 && v.length <= 256 && !CTRL_RE.test(v));
  if (!optId(value.projectId)) return false;
  if (value.envId !== undefined && value.envId !== null && !validProjectEnvId(value.envId)) return false;
  if (value.primarySlotId !== undefined && value.primarySlotId !== null && !validProjectSlotId(value.primarySlotId)) return false;
  if (value.sessionKind !== undefined && !validProjectSessionKind(value.sessionKind)) return false;
  if (!optId(value.parentHubSessionId)) return false;
  if (!optId(value.originA2ATaskId)) return false;
  if (!optId(value.handedOverFrom)) return false;
  if (!optId(value.handedOverTo)) return false;
  return true;
}
