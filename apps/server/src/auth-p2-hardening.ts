import { createHash } from 'node:crypto';

/**
 * Auth P2 hardening helpers (AUTH-07, AUTH-08, AUTH-09, AUTH-10, AUTH-12).
 */

/** Bucket IPv6 addresses to /64 prefix to prevent /128 rate-limit bypass (AUTH-07). */
export function normalizeRateLimitSubject(ip: string): string {
  const trimmed = ip.trim().toLowerCase();
  if (!trimmed.includes(':')) return trimmed;
  const zoneFree = trimmed.split('%', 1)[0]!;
  const [leftRaw = '', rightRaw] = zoneFree.split('::');
  const left = leftRaw ? leftRaw.split(':').filter(Boolean) : [];
  let groups: string[];
  if (rightRaw !== undefined) {
    const right = rightRaw ? rightRaw.split(':').filter(Boolean) : [];
    const fill = Math.max(0, 8 - left.length - right.length);
    groups = [...left, ...Array<string>(fill).fill('0'), ...right];
  } else {
    groups = left;
  }
  const normalized = groups.slice(0, 4).map(g => g.padStart(4, '0'));
  while (normalized.length < 4) normalized.push('0000');
  return `${normalized.join(':')}::/64`;
}

/** Hash session tokens before disk persistence so raw tokens are never stored (AUTH-08). */
export function digestSessionToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

/** Warn or reject plaintext http connector URLs unless loopback (AUTH-09). */
export function evaluateConnectorEndpointTransport(urlStr: string): { secure: boolean; warning?: string } {
  const parsed = new URL(urlStr);
  if (parsed.protocol === 'https:') return { secure: true };
  const host = parsed.hostname.toLowerCase();
  if (host === 'localhost' || host === '127.0.0.1' || host === '::1') {
    return { secure: true };
  }
  return { secure: false, warning: `Plaintext HTTP connector endpoint (${parsed.origin}) is discouraged outside loopback` };
}

/** Determine Cookie Secure flag from configured public origin rather than untrusted headers (AUTH-10). */
export function shouldSetSecureCookie(publicOrigin: string | undefined, requestIsHttps: boolean): boolean {
  if (publicOrigin && publicOrigin.startsWith('https://')) return true;
  return requestIsHttps;
}

/** Epoch-based revoke-all-devices tracker without rotating master keys (AUTH-12). */
export class SessionRevocationEpoch {
  private epochMs = 0;

  revokeAllDevices(nowMs = Date.now()): number {
    this.epochMs = Math.max(this.epochMs, nowMs);
    return this.epochMs;
  }

  isSessionValid(issuedAtMs: number): boolean {
    return issuedAtMs >= this.epochMs;
  }
}
