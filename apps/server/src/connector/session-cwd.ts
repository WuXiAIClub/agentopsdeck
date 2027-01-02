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

function tryRealpath(target: string): string | undefined {
  try {
    return realpathSync(target);
  } catch {
    return undefined;
  }
}

/**
 * Resolves a requested session cwd safely against filesystem existence and
 * protected runtime directories (homeDirectory, sdkDirectory, apiKeyFile, etc.).
 * Throws if `strict` is true and the path is invalid or enters a protected path;
 * otherwise falls back to `fallback`.
 */
export function resolveSafeRequestedCwd(
  requested: string | undefined,
  fallback: string,
  blockedPaths: readonly (string | undefined)[],
  options: { strict?: boolean; mustBeWithin?: string | undefined } = {},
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
    const root = normalizeForCompare(tryRealpath(options.mustBeWithin) ?? path.resolve(options.mustBeWithin));
    const rel = path.relative(root, normalizeForCompare(resolved));
    if (rel.startsWith('..') || path.isAbsolute(rel)) {
      return fail('Session working directory must remain inside configured workspace');
    }
  }
  return resolved;
}
