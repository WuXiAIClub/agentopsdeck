/**
 * Dedicated tunnel ingress rate-limiting and client-subject policy (TUN-02).
 */

export interface TunnelIngressPolicy {
  maxRequestsPerMinute: number;
  burstLimit: number;
  requireClientSubject: boolean;
}

export const DEFAULT_TUNNEL_INGRESS_POLICY: TunnelIngressPolicy = {
  maxRequestsPerMinute: 120,
  burstLimit: 30,
  requireClientSubject: true,
};

export interface TunnelRateWindow {
  count: number;
  resetAtMs: number;
}

export class TunnelSubjectRateLimiter {
  private readonly windows = new Map<string, TunnelRateWindow>();
  private readonly policy: TunnelIngressPolicy;

  constructor(policy: Partial<TunnelIngressPolicy> = {}) {
    this.policy = { ...DEFAULT_TUNNEL_INGRESS_POLICY, ...policy };
  }

  allow(subject: string, nowMs = Date.now()): { allowed: boolean; remaining: number; retryAfterSec: number } {
    const key = subject.trim();
    if (!key && this.policy.requireClientSubject) {
      return { allowed: false, remaining: 0, retryAfterSec: 60 };
    }
    const bucketKey = key || 'anonymous';
    const existing = this.windows.get(bucketKey);
    if (!existing || nowMs >= existing.resetAtMs) {
      this.windows.set(bucketKey, { count: 1, resetAtMs: nowMs + 60_000 });
      return { allowed: true, remaining: Math.max(0, this.policy.maxRequestsPerMinute - 1), retryAfterSec: 0 };
    }
    if (existing.count >= this.policy.maxRequestsPerMinute) {
      return {
        allowed: false,
        remaining: 0,
        retryAfterSec: Math.max(1, Math.ceil((existing.resetAtMs - nowMs) / 1000)),
      };
    }
    existing.count += 1;
    return {
      allowed: true,
      remaining: Math.max(0, this.policy.maxRequestsPerMinute - existing.count),
      retryAfterSec: 0,
    };
  }
}
