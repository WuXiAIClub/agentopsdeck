import { homedir } from 'node:os';
import { normalize } from 'node:path';

/**
 * Cross-platform path identity helpers (XPL-09).
 * Handles Windows backslashes, case-insensitive filesystems (win32/darwin), and `~` expansion.
 */

export function expandHomePrefix(input: string, homeDir: string = homedir()): string {
  if (input === '~') return homeDir;
  if (input.startsWith('~/') || input.startsWith('~\\')) {
    return `${homeDir}${input.slice(1)}`;
  }
  return input;
}

export function normalizePathIdentity(
  input: string,
  platform: NodeJS.Platform = process.platform,
): string {
  const expanded = expandHomePrefix(input.trim());
  const unified = expanded.replace(/\\/g, '/').replace(/\/+$/, '') || '/';
  const normalized = normalize(unified).replace(/\\/g, '/');
  return platform === 'win32' || platform === 'darwin' ? normalized.toLowerCase() : normalized;
}

export function areSamePathIdentity(
  a: string,
  b: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  return normalizePathIdentity(a, platform) === normalizePathIdentity(b, platform);
}
