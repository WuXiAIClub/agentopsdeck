import { realpathSync, statSync } from 'node:fs';
import path from 'node:path';

/**
 * Pure syntactic validation for optional session working directories.
 * Never performs filesystem I/O so owner domains remain deterministic.
 */
export function validRequestedCwdSyntax(value: unknown): value is string {
  if (typeof value !== 'string' || !value || Buffer.byteLength(value) > 1024) return false;
  if (/[\x00-\x1f\x7f]/.test(value)) return false;
  if (!path.isAbsolute(value)) return false;
  const segments = value.split(/[\\/]+/);
  return !segments.includes('..');
}

function normalizeForCompare(target: string): string {
  const resolved = path.resolve(target);
  return process.platform === 'darwin' || process.platform === 'win32'
    ? resolved.toLowerCase()
    : resolved;
}

function overlaps(a: string, b: string): boolean {
  const normA = normalizeForCompare(a);
  const normB = normalizeForCompare(b);
  if (normA === normB) return true;
  const relAB = path.relative(normA, normB);
  if (relAB && !relAB.startsWith('..') && !path.isAbsolute(relAB)) return true;
  const relBA = path.relative(normB, normA);
  return Boolean(relBA && !relBA.startsWith('..') && !path.isAbsolute(relBA));
}

function isWithinRoot(root: string, candidate: string): boolean {
  const normRoot = normalizeForCompare(tryRealpath(root) ?? path.resolve(root));
  const normCandidate = normalizeForCompare(candidate);
  if (normRoot === normCandidate) return true;
  const rel = path.relative(normRoot, normCandidate);
  return Boolean(rel) && !rel.startsWith('..') && !path.isAbsolute(rel);
}

function tryRealpath(target: string): string | undefined {
  try {
    return realpathSync(target);
  } catch {
    return undefined;
  }
}

export type ResolveSafeCwdOptions = {
  strict?: boolean;
  mustBeWithin?: string | undefined;
  /** When provided, the resolved realpath must reside inside at least one authorized root. */
  mustBeWithinAny?: readonly string[] | undefined;
};

/**
 * Resolves a requested session cwd safely against filesystem existence,
 * protected runtime directories (homeDirectory, sdkDirectory, apiKeyFile, etc.),
 * and optional single or multi-root workspace allowlists.
 * Throws if `strict` is true and the path is invalid or escapes policy bounds;
 * otherwise falls back to `fallback`.
 */
export function resolveSafeRequestedCwd(
  requested: string | undefined,
  fallback: string,
  blockedPaths: readonly (string | undefined)[],
  options: ResolveSafeCwdOptions = {},
): string {
  if (!requested) return fallback;
  const fail = (message: string): string => {
    if (options.strict) throw new Error(message);
    return fallback;
  };
  if (!validRequestedCwdSyntax(requested)) return fail('Invalid session working directory');
  const resolved = tryRealpath(requested);
  if (!resolved) return fail('Session working directory does not exist');
  try {
    if (!statSync(resolved).isDirectory()) return fail('Session working directory is not a directory');
  } catch {
    return fail('Session working directory is not accessible');
  }
  for (const rawBlocked of blockedPaths) {
    if (!rawBlocked) continue;
    const blocked = tryRealpath(rawBlocked) ?? path.resolve(rawBlocked);
    if (overlaps(resolved, blocked)) return fail('Session working directory overlaps protected runtime path');
  }
  if (options.mustBeWithin) {
    if (!isWithinRoot(options.mustBeWithin, resolved)) {
      return fail('Session working directory must remain inside configured workspace');
    }
  }
  if (options.mustBeWithinAny !== undefined) {
    const allowed = options.mustBeWithinAny.filter((entry): entry is string => Boolean(entry));
    if (!allowed.some(root => isWithinRoot(root, resolved))) {
      return fail('Session working directory must remain inside an authorized workspace root');
    }
  }
  return resolved;
}

/**
 * Resolves and deduplicates companion slot directories safely against protected
 * runtime paths and optional workspace root allowlists.
 */
export function resolveSafeCompanionDirectories(
  requested: readonly string[] | undefined,
  blockedPaths: readonly (string | undefined)[],
  options: {
    strict?: boolean;
    mustBeWithin?: string | undefined;
    mustBeWithinAny?: readonly string[] | undefined;
    maxCount?: number;
  } = {},
): string[] {
  if (!requested || requested.length === 0) return [];
  const limit = options.maxCount ?? 16;
  const seen = new Set<string>();
  const resolvedDirs: string[] = [];
  for (const candidate of requested) {
    if (resolvedDirs.length >= limit) break;
    try {
      const safe = resolveSafeRequestedCwd(candidate, '', blockedPaths, {
        strict: true,
        ...(options.mustBeWithin !== undefined ? { mustBeWithin: options.mustBeWithin } : {}),
        ...(options.mustBeWithinAny !== undefined ? { mustBeWithinAny: options.mustBeWithinAny } : {}),
      });
      const dedupeKey = normalizeForCompare(safe);
      if (!seen.has(dedupeKey)) {
        seen.add(dedupeKey);
        resolvedDirs.push(safe);
      }
    } catch (error) {
      if (options.strict) throw error;
    }
  }
  return resolvedDirs;
}

/**
 * Parses an optional environment variable containing authorized workspace roots
 * (either a JSON string array or a platform-delimiter/comma-separated list).
 */
export function parseAuthorizedWorkspaceRoots(
  raw: string | undefined,
  fallbackRoots: readonly (string | undefined)[] = [],
): string[] {
  const collected: string[] = [];
  if (raw && raw.trim()) {
    const trimmed = raw.trim();
    if (trimmed.startsWith('[')) {
      let parsed: unknown;
      try { parsed = JSON.parse(trimmed); }
      catch { throw new Error('Workspace roots JSON must be an array of absolute directory paths'); }
      if (!Array.isArray(parsed) || parsed.some(item => !validRequestedCwdSyntax(item))) {
        throw new Error('Workspace roots JSON must contain only valid absolute directory paths');
      }
      collected.push(...(parsed as string[]));
    } else {
      const entries = trimmed.split(',').map(item => item.trim()).filter(Boolean);
      for (const entry of entries) {
        if (!validRequestedCwdSyntax(entry)) {
          throw new Error(`Invalid authorized workspace root: ${entry}`);
        }
        collected.push(entry);
      }
    }
  }
  for (const fallback of fallbackRoots) {
    if (fallback && validRequestedCwdSyntax(fallback)) collected.push(fallback);
  }
  const seen = new Set<string>();
  const unique: string[] = [];
  for (const item of collected) {
    const key = normalizeForCompare(item);
    if (!seen.has(key)) {
      seen.add(key);
      unique.push(path.resolve(item));
    }
  }
  return unique;
}
