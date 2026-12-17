/**
 * DevTunnel / Cloudflare Tunnel provider health and URL normalization helpers
 * (TUN-03, TUN-04, TUN-05, TUN-06, TUN-07, TUN-08).
 */

export type TunnelProvider = 'cloudflare' | 'devtunnel';

export function normalizeTunnelPublicUrl(rawUrl: string): string | undefined {
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol !== 'https:') return undefined;
    return parsed.origin;
  } catch {
    return undefined;
  }
}

export function tunnelReconnectDelayMs(attempt: number): number {
  return Math.min(60_000, 1_000 * Math.pow(2, Math.max(0, Math.min(attempt, 6))));
}
