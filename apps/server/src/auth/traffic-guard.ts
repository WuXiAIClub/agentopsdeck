import { createHash } from 'node:crypto';
import { normalizeRateLimitSubject } from '../auth-p2-hardening.js';
import { authSource } from './request-source.js';

export type TrafficGuardOptions = {
  name: string;
  maxRequestsPerWindow: number;
  requestWindowMs: number;
  maxFailures: number;
  failureWindowMs: number;
  banDurationsMs: readonly number[];
  strikeResetMs?: number;
  maxBuckets?: number;
  now?: () => number;
  onBan?: (event: {
    name: string;
    subjectHash: string;
    durationMs: number;
    strike: number;
    failures: number;
    reason?: string;
  }) => void;
};

export type TrafficGuardCheck =
  | { allowed: true }
  | { allowed: false; reason: 'banned' | 'rate_limited'; retryAfterSeconds: number };

export type TrafficGuardFailureResult = {
  banned: boolean;
  failureCount: number;
  strike: number;
  retryAfterSeconds?: number;
};

type GuardBucket = {
  requests: number[];
  failures: number[];
  bannedUntil: number;
  strike: number;
  strikeLastAt: number;
  lastSeenAt: number;
};

const OVERFLOW_KEY = '__overflow__';
const DEFAULT_MAX_BUCKETS = 4_096;
const DEFAULT_STRIKE_RESET_MS = 60 * 60 * 1000;

function hashSubject(subject: string): string {
  return createHash('sha256').update(subject).digest('hex').slice(0, 16);
}

function secondsUntil(until: number, now: number): number {
  return Math.max(1, Math.ceil((until - now) / 1000));
}

function pruneTimestamps(list: number[], cutoff: number): void {
  let firstValid = 0;
  while (firstValid < list.length && list[firstValid]! <= cutoff) firstValid++;
  if (firstValid > 0) list.splice(0, firstValid);
}

/**
 * Memory-bounded, process-local sliding-window rate limiter with escalating
 * temporary bans for repeated authentication/signature anomalies.
 *
 * Uses normalized IPv6 /64 buckets and a single overflow bucket when full so
 * address-spray floods cannot exhaust memory or evict active bans.
 */
export class TrafficGuard {
  readonly name: string;
  private readonly maxRequestsPerWindow: number;
  private readonly requestWindowMs: number;
  private readonly maxFailures: number;
  private readonly failureWindowMs: number;
  private readonly banDurationsMs: readonly number[];
  private readonly strikeResetMs: number;
  private readonly maxBuckets: number;
  private readonly nowFn: () => number;
  private readonly onBan: TrafficGuardOptions['onBan'];
  private readonly buckets = new Map<string, GuardBucket>();
  private lastPruneAt = 0;

  constructor(options: TrafficGuardOptions) {
    if (!Number.isInteger(options.maxRequestsPerWindow) || options.maxRequestsPerWindow < 1) {
      throw new Error('TrafficGuard maxRequestsPerWindow must be a positive integer');
    }
    if (!Number.isFinite(options.requestWindowMs) || options.requestWindowMs < 1) {
      throw new Error('TrafficGuard requestWindowMs must be positive');
    }
    if (!Number.isInteger(options.maxFailures) || options.maxFailures < 1) {
      throw new Error('TrafficGuard maxFailures must be a positive integer');
    }
    if (!Number.isFinite(options.failureWindowMs) || options.failureWindowMs < 1) {
      throw new Error('TrafficGuard failureWindowMs must be positive');
    }
    if (!options.banDurationsMs.length || options.banDurationsMs.some(ms => !Number.isFinite(ms) || ms < 1)) {
      throw new Error('TrafficGuard banDurationsMs must contain positive durations');
    }
    this.name = options.name;
    this.maxRequestsPerWindow = options.maxRequestsPerWindow;
    this.requestWindowMs = options.requestWindowMs;
    this.maxFailures = options.maxFailures;
    this.failureWindowMs = options.failureWindowMs;
    this.banDurationsMs = [...options.banDurationsMs];
    this.strikeResetMs = options.strikeResetMs ?? DEFAULT_STRIKE_RESET_MS;
    this.maxBuckets = options.maxBuckets ?? DEFAULT_MAX_BUCKETS;
    this.nowFn = options.now ?? Date.now;
    this.onBan = options.onBan;
  }

  private normalizeKey(rawSubject: string): string {
    const trimmed = rawSubject.trim();
    if (!trimmed) return 'unknown-ip';
    return normalizeRateLimitSubject(trimmed);
  }

  private pruneIdle(now: number, force = false): void {
    if (!force && now - this.lastPruneAt < 10_000) return;
    this.lastPruneAt = now;
    const reqCutoff = now - this.requestWindowMs;
    const failCutoff = now - this.failureWindowMs;
    const strikeCutoff = now - this.strikeResetMs;
    for (const [key, bucket] of this.buckets) {
      if (bucket.bannedUntil > now) continue;
      pruneTimestamps(bucket.requests, reqCutoff);
      pruneTimestamps(bucket.failures, failCutoff);
      if (bucket.strikeLastAt <= strikeCutoff) bucket.strike = 0;
      if (bucket.requests.length === 0 && bucket.failures.length === 0 && bucket.strike === 0) {
        this.buckets.delete(key);
      }
    }
  }

  private getOrCreateBucket(rawSubject: string, now: number): GuardBucket {
    const key = this.normalizeKey(rawSubject);
    let bucket = this.buckets.get(key);
    if (bucket) {
      bucket.lastSeenAt = now;
      return bucket;
    }
    if (this.buckets.size >= this.maxBuckets) {
      this.pruneIdle(now, true);
    }
    const targetKey = this.buckets.size >= this.maxBuckets ? OVERFLOW_KEY : key;
    bucket = this.buckets.get(targetKey);
    if (!bucket) {
      bucket = { requests: [], failures: [], bannedUntil: 0, strike: 0, strikeLastAt: 0, lastSeenAt: now };
      this.buckets.set(targetKey, bucket);
    } else {
      bucket.lastSeenAt = now;
    }
    return bucket;
  }

  check(rawSubject: string): TrafficGuardCheck {
    const now = this.nowFn();
    this.pruneIdle(now);
    const key = this.normalizeKey(rawSubject);
    const bucket = this.buckets.get(key) ?? (this.buckets.size >= this.maxBuckets ? this.buckets.get(OVERFLOW_KEY) : undefined);
    if (bucket && bucket.bannedUntil > now) {
      return { allowed: false, reason: 'banned', retryAfterSeconds: secondsUntil(bucket.bannedUntil, now) };
    }
    const active = bucket ?? this.getOrCreateBucket(rawSubject, now);
    pruneTimestamps(active.requests, now - this.requestWindowMs);
    if (active.requests.length >= this.maxRequestsPerWindow) {
      const oldest = active.requests[0] ?? now;
      return { allowed: false, reason: 'rate_limited', retryAfterSeconds: secondsUntil(oldest + this.requestWindowMs, now) };
    }
    active.requests.push(now);
    active.lastSeenAt = now;
    return { allowed: true };
  }

  recordFailure(rawSubject: string, reason?: string): TrafficGuardFailureResult {
    const now = this.nowFn();
    this.pruneIdle(now);
    const key = this.normalizeKey(rawSubject);
    const isOverflow = !this.buckets.has(key) && this.buckets.size >= this.maxBuckets;
    const bucket = this.getOrCreateBucket(rawSubject, now);
    // Overflow bucket protects memory only: never ban unrelated healthy clients
    // sharing the overflow fallback when cardinality saturates.
    if (isOverflow || key === OVERFLOW_KEY) {
      return { banned: false, failureCount: 0, strike: 0 };
    }
    if (bucket.bannedUntil > now) {
      return {
        banned: true,
        failureCount: this.maxFailures,
        strike: bucket.strike,
        retryAfterSeconds: secondsUntil(bucket.bannedUntil, now),
      };
    }
    pruneTimestamps(bucket.failures, now - this.failureWindowMs);
    bucket.failures.push(now);
    if (bucket.failures.length >= this.maxFailures) {
      const strike = (bucket.strikeLastAt + this.strikeResetMs > now ? bucket.strike : 0) + 1;
      const durationMs = this.banDurationsMs[Math.min(strike, this.banDurationsMs.length) - 1]!;
      const failures = bucket.failures.length;
      bucket.strike = strike;
      bucket.strikeLastAt = now;
      bucket.bannedUntil = now + durationMs;
      bucket.failures = [];
      this.onBan?.({
        name: this.name,
        subjectHash: hashSubject(this.normalizeKey(rawSubject)),
        durationMs,
        strike,
        failures,
        ...(reason ? { reason } : {}),
      });
      return {
        banned: true,
        failureCount: failures,
        strike,
        retryAfterSeconds: secondsUntil(bucket.bannedUntil, now),
      };
    }
    return { banned: false, failureCount: bucket.failures.length, strike: bucket.strike };
  }

  recordSuccess(rawSubject: string): void {
    const now = this.nowFn();
    const key = this.normalizeKey(rawSubject);
    const bucket = this.buckets.get(key);
    if (!bucket) return;
    // Never lift an active ban or reset strike history on a stray valid request.
    if (bucket.bannedUntil <= now) {
      bucket.failures = [];
    }
  }

  status(): { name: string; buckets: number; activeBans: number } {
    const now = this.nowFn();
    let activeBans = 0;
    for (const bucket of this.buckets.values()) {
      if (bucket.bannedUntil > now) activeBans++;
    }
    return { name: this.name, buckets: this.buckets.size, activeBans };
  }
}

export const DEFAULT_TRAFFIC_BAN_LADDER_MS = [60_000, 300_000, 900_000] as const;

export function createDefaultTrafficGuard(name: string, overrides: Partial<TrafficGuardOptions> = {}): TrafficGuard {
  return new TrafficGuard({
    name,
    maxRequestsPerWindow: 600,
    requestWindowMs: 60_000,
    maxFailures: 20,
    failureWindowMs: 60_000,
    banDurationsMs: DEFAULT_TRAFFIC_BAN_LADDER_MS,
    onBan: event => {
      console.warn(
        `[traffic-guard] Temporarily banned source on ${event.name}: subject=${event.subjectHash} strike=${event.strike} durationSec=${Math.ceil(event.durationMs / 1000)}${event.reason ? ` reason=${event.reason}` : ''}`,
      );
    },
    ...overrides,
  });
}

export function trafficGuardSubject(request: Request): string {
  return authSource(request) ?? 'unknown-ip';
}

export function trafficGuardResponse(decision: Extract<TrafficGuardCheck, { allowed: false }>): Response {
  return new Response(
    JSON.stringify({
      error: decision.reason === 'banned' ? 'temporarily_banned' : 'rate_limited',
      retryAfterSeconds: decision.retryAfterSeconds,
    }),
    {
      status: 429,
      headers: {
        'content-type': 'application/json',
        'retry-after': String(decision.retryAfterSeconds),
        'cache-control': 'private, no-store',
      },
    },
  );
}
