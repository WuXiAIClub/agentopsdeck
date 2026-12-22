export function isAllowedHubProxyPath(rawPath: string): boolean {
  if (!rawPath || !rawPath.startsWith('/api/') || rawPath.length > 4096) return false;
  if (/[\x00-\x1f\s\\]/.test(rawPath) || rawPath.startsWith('//')) return false;
  let pathname: string;
  try {
    const decoded = decodeURIComponent(rawPath.split('?')[0] ?? '');
    if (decoded.includes('..') || decoded.includes('\\') || /[\x00-\x1f]/.test(decoded)) return false;
    pathname = new URL('http://local.hub' + rawPath).pathname;
  } catch {
    return false;
  }
  const blocked = [
    '/api/auth',
    '/api/federation/peer',
    '/api/hub/v1/federation',
    '/api/hub/v1/access',
    '/api/hub/v1/tokens',
    '/api/hub/v1/users',
    '/api/hub/v1/passkeys',
    '/api/hub/v1/pairing',
    '/api/connector',
  ];
  for (const prefix of blocked) {
    if (pathname === prefix || pathname.startsWith(prefix + '/')) return false;
  }
  return pathname.startsWith('/api/');
}
