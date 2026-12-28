import { posix } from 'node:path';

const BLOCKED_HUB_PROXY_PREFIXES = [
  '/api/auth',
  '/api/federation/peer',
  '/api/hub/v1/federation',
  '/api/hub/v1/access',
  '/api/hub/v1/tokens',
  '/api/hub/v1/users',
  '/api/hub/v1/passkeys',
  '/api/hub/v1/pairing',
  '/api/connector',
] as const;

export function normalizeAllowedHubProxyPath(rawPath: string): string | undefined {
  if (!rawPath || !rawPath.startsWith('/api/') || rawPath.length > 4096) return undefined;
  if (/[\x00-\x1f\s\\]/.test(rawPath) || rawPath.startsWith('//')) return undefined;
  const [pathPart = '', queryPart] = rawPath.split('?', 2);
  // Reject double-encoding or encoded path separators/dots inside the route path.
  if (/%(?:25|2e|2f|5c)/i.test(pathPart)) return undefined;
  let decoded: string;
  try {
    decoded = decodeURIComponent(pathPart);
  } catch {
    return undefined;
  }
  if (decoded.includes('..') || decoded.includes('\\') || /[\x00-\x1f]/.test(decoded)) return undefined;
  let url: URL;
  try {
    url = new URL('http://local.hub' + rawPath);
  } catch {
    return undefined;
  }
  const canonicalRaw = url.pathname.toLowerCase();
  const canonicalDecoded = posix.normalize(decoded).toLowerCase();
  for (const prefix of BLOCKED_HUB_PROXY_PREFIXES) {
    if (canonicalRaw === prefix || canonicalRaw.startsWith(prefix + '/')) return undefined;
    if (canonicalDecoded === prefix || canonicalDecoded.startsWith(prefix + '/')) return undefined;
  }
  if (!canonicalRaw.startsWith('/api/') || !canonicalDecoded.startsWith('/api/')) return undefined;
  return url.pathname + (queryPart !== undefined ? url.search : '');
}

export function isAllowedHubProxyPath(rawPath: string): boolean {
  return normalizeAllowedHubProxyPath(rawPath) !== undefined;
}

const SCOPED_SESSION_READ_RE =
  /^\/api\/hub\/v1\/sessions\/([^/]+)\/(?:messages(?:\/[^/]+(?:\/media\/[a-f0-9]{64})?)?|token-usage|files|skills|goal|guidance|interactions|automation|scheduled-messages)$/;

/**
 * Default restricted allowlist for recipients without `allowFullProxy`.
 * Only permits read-only GET/HEAD requests targeting sessions explicitly
 * shared (accepted and unexpired) with this peer.
 */
export function normalizeScopedHubProxyPath(
  rawPath: string,
  method: string,
  allowedSessionKeys: ReadonlySet<string>,
): string | undefined {
  const upperMethod = method.toUpperCase();
  if (upperMethod !== 'GET' && upperMethod !== 'HEAD') return undefined;
  const normalized = normalizeAllowedHubProxyPath(rawPath);
  if (!normalized) return undefined;
  const pathname = normalized.split('?', 1)[0] ?? '';
  const match = SCOPED_SESSION_READ_RE.exec(pathname);
  if (!match?.[1]) return undefined;
  let sessionId: string;
  try {
    sessionId = decodeURIComponent(match[1]);
  } catch {
    return undefined;
  }
  if (!allowedSessionKeys.has(sessionId)) return undefined;
  return normalized;
}
