/**
 * Full-jitter exponential backoff with offline awareness for SSE/stream reconnects (STR-13).
 */

export interface ReconnectBackoffOptions {
  baseMs?: number;
  maxMs?: number;
  random?: () => number;
}

export function computeReconnectDelayMs(
  attempt: number,
  options: ReconnectBackoffOptions = {},
): number {
  const baseMs = Math.max(100, options.baseMs ?? 500);
  const maxMs = Math.max(baseMs, options.maxMs ?? 30_000);
  const rand = options.random ?? Math.random;
  const safeAttempt = Math.max(0, Math.floor(attempt));
  const ceiling = Math.min(maxMs, baseMs * Math.pow(2, safeAttempt));
  return Math.max(baseMs, Math.round(ceiling * (0.5 + 0.5 * Math.min(1, Math.max(0, rand())))));
}

export function shouldAttemptStreamReconnect(online: boolean = typeof navigator !== 'undefined' ? navigator.onLine : true): boolean {
  return Boolean(online);
}
