/**
 * Connector update manifest transport & archive path validation (SEC-08).
 */

export function isAllowedUpdateManifestUrl(urlStr: string): boolean {
  try {
    const parsed = new URL(urlStr);
    if (parsed.protocol === 'https:') return true;
    const host = parsed.hostname.toLowerCase();
    return parsed.protocol === 'http:' && (host === 'localhost' || host === '127.0.0.1' || host === '::1');
  } catch {
    return false;
  }
}

export function isSafeArchiveEntryPath(entryPath: string): boolean {
  const cleaned = entryPath.replace(/\\/g, '/').trim();
  if (!cleaned) return false;
  if (cleaned.startsWith('/') || /^[a-zA-Z]:/.test(cleaned)) return false;
  const parts = cleaned.split('/');
  return !parts.some((p) => p === '..');
}
