/**
 * Fault-isolation & recovery guards (RES-05, RES-06, RES-09, RES-10, RES-12).
 */

/** Resettable circuit state so transient observation/preflight failures can retry (RES-05, RES-06). */
export class ResettableRetryGate {
  private failures = 0;
  private nextAllowedAtMs = 0;

  constructor(private readonly cooldownMs = 5_000) {}

  canAttempt(nowMs = Date.now()): boolean {
    return nowMs >= this.nextAllowedAtMs;
  }

  recordFailure(nowMs = Date.now()): void {
    this.failures += 1;
    this.nextAllowedAtMs = nowMs + Math.min(60_000, this.cooldownMs * Math.pow(2, this.failures - 1));
  }

  recordSuccess(): void {
    this.failures = 0;
    this.nextAllowedAtMs = 0;
  }
}

/** Frame queue epoch guard to drop stale daemon-bridge frames after child exit (RES-09). */
export class FrameEpochGuard {
  private epoch = 0;

  currentEpoch(): number {
    return this.epoch;
  }

  onProcessExit(): number {
    this.epoch += 1;
    return this.epoch;
  }

  isCurrent(frameEpoch: number): boolean {
    return frameEpoch === this.epoch;
  }
}

/** Check early native turn evidence before abandoning unbound unknown runs (RES-10). */
export function shouldAbandonUnboundRun(hasPendingNativeTurnEvidence: boolean): boolean {
  return !hasPendingNativeTurnEvidence;
}

/** Deterministic cross-tab quota resume key (RES-12). */
export function buildQuotaResumeKey(sessionId: string, resumeAtMs: number): string {
  return `aod:quota-resume:${sessionId}:${Math.floor(resumeAtMs / 1000)}`;
}
