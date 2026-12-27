import type { AntigravityUsage } from './antigravity-usage.js';
import type { AntigravityQuotaWaitState } from './antigravity-quota-wait.js';

export const ANTIGRAVITY_WEEKLY_QUOTA_MIN_REMAINING_MS = 24 * 60 * 60 * 1_000;
export const DEFAULT_ANTIGRAVITY_WEEKLY_QUOTA_GUARD_ACTION = 'queue' as const;

export type AntigravityWeeklyQuotaGuardAction = 'queue' | 'reject';

export type AntigravityWeeklyQuotaGuardPolicy = {
  /** Weekly quota percentage to keep in reserve (0..100). 0 disables the guard.
   * Example: reservePercent = 20 pauses/rejects once remaining <= 20% (used >= 80%) while >24h remain in the week. */
  reservePercent: number;
  /** Behavior when the weekly quota reserve guard is triggered:
   * - 'queue': pause active tasks and hold queued messages until remaining week time <= 24h (or quota resets)
   * - 'reject': pause active tasks and reject new inputs immediately */
  action: AntigravityWeeklyQuotaGuardAction;
};

export type AntigravityWeeklyQuotaGuardStatus = {
  active: boolean;
  reservePercent: number;
  action: AntigravityWeeklyQuotaGuardAction;
  minRemainingWindowMs: number;
  triggeredGroup?: string;
  remainingPercent?: number;
  usedPercent?: number;
  resetAt?: number | null;
  resumeAt?: number;
  remainingWindowMs?: number;
  reason?: string;
};

export type AntigravityQuotaGuardSnapshot = {
  policy: AntigravityWeeklyQuotaGuardPolicy;
  status: AntigravityWeeklyQuotaGuardStatus;
};

export function parseAntigravityWeeklyQuotaGuardPolicy(input: unknown): AntigravityWeeklyQuotaGuardPolicy | undefined {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return undefined;
  const record = input as Record<string, unknown>;
  const keys = Object.keys(record);
  if (keys.some(key => key !== 'reservePercent' && key !== 'action')) return undefined;
  const rawReserve = record.reservePercent;
  if (typeof rawReserve !== 'number' || !Number.isSafeInteger(rawReserve) || rawReserve < 0 || rawReserve > 100) {
    return undefined;
  }
  const rawAction = record.action === undefined ? DEFAULT_ANTIGRAVITY_WEEKLY_QUOTA_GUARD_ACTION : record.action;
  if (rawAction !== 'queue' && rawAction !== 'reject') {
    return undefined;
  }
  return { reservePercent: rawReserve, action: rawAction };
}

export function isAntigravityGeminiModel(model?: string): boolean {
  const normalized = model?.trim().toLowerCase();
  if (!normalized || normalized === 'default') return true;
  if (normalized.includes('gemini')) return true;
  if (
    normalized.includes('claude')
    || normalized.includes('gpt')
    || normalized.includes('openai')
    || /^o[134](?:[-_.]|$)/.test(normalized)
  ) {
    return false;
  }
  return true;
}

export function resolveAntigravityQuotaGroupName(
  model: string | undefined,
  groupNames: readonly string[],
): string | undefined {
  const normalized = model?.trim().toLowerCase();
  if (!normalized || normalized === 'default') return undefined;
  if (normalized.includes('gemini')) {
    return groupNames.find(name => name.toLowerCase().includes('gemini'));
  }
  if (
    normalized.includes('claude')
    || normalized.includes('gpt')
    || normalized.includes('openai')
    || /^o[134](?:[-_.]|$)/.test(normalized)
  ) {
    return groupNames.find(name => {
      const lower = name.toLowerCase();
      return lower.includes('claude') || lower.includes('gpt');
    });
  }
  return undefined;
}

function roundOneDecimal(value: number): number {
  return Math.round(value * 10) / 10;
}

export function evaluateAntigravityWeeklyQuotaGuard(
  usage: AntigravityUsage | null | undefined,
  policy: AntigravityWeeklyQuotaGuardPolicy,
  now = Date.now(),
  options: { model?: string | undefined; minRemainingWindowMs?: number | undefined } = {},
): AntigravityWeeklyQuotaGuardStatus {
  const minRemainingWindowMs = options.minRemainingWindowMs ?? ANTIGRAVITY_WEEKLY_QUOTA_MIN_REMAINING_MS;
  const base: AntigravityWeeklyQuotaGuardStatus = {
    active: false,
    reservePercent: policy.reservePercent,
    action: policy.action,
    minRemainingWindowMs,
  };
  if (!usage || !usage.groups.length) return base;

  const matchedGroupName = resolveAntigravityQuotaGroupName(
    options.model,
    usage.groups.map(group => group.name),
  );
  const isGeminiGroup = (name: string) => /gemini/i.test(name);
  const candidateGroups = (
    matchedGroupName
      ? usage.groups.filter(group => group.name === matchedGroupName)
      : usage.groups
  ).filter(group => isGeminiGroup(group.name));

  type Candidate = {
    groupName: string;
    remainingFraction: number;
    resetAt: number | null;
    remainingWindowMs: number | undefined;
  };
  const weeklyCandidates: Candidate[] = [];
  for (const group of candidateGroups) {
    for (const bucket of group.windows) {
      if (bucket.window.trim().toLowerCase() !== 'weekly') continue;
      const remainingWindowMs = bucket.resetAt !== null ? bucket.resetAt - now : undefined;
      weeklyCandidates.push({
        groupName: group.name,
        remainingFraction: bucket.remainingFraction,
        resetAt: bucket.resetAt,
        remainingWindowMs,
      });
    }
  }
  if (!weeklyCandidates.length) return base;

  if (policy.reservePercent > 0) {
    const reserveFraction = policy.reservePercent / 100;
    const triggered = weeklyCandidates.filter(
      candidate =>
        candidate.resetAt !== null
        && candidate.remainingWindowMs !== undefined
        && candidate.remainingWindowMs > minRemainingWindowMs
        && candidate.remainingFraction <= reserveFraction + 1e-9,
    );
    if (triggered.length > 0) {
      triggered.sort((left, right) => {
        if (left.remainingFraction !== right.remainingFraction) {
          return left.remainingFraction - right.remainingFraction;
        }
        return (right.resetAt ?? 0) - (left.resetAt ?? 0);
      });
      const hit = triggered[0]!;
      const remainingPercent = roundOneDecimal(hit.remainingFraction * 100);
      const usedPercent = roundOneDecimal((1 - hit.remainingFraction) * 100);
      const resumeAt = hit.resetAt! - minRemainingWindowMs;
      return {
        ...base,
        active: true,
        triggeredGroup: hit.groupName,
        remainingPercent,
        usedPercent,
        resetAt: hit.resetAt,
        resumeAt,
        remainingWindowMs: hit.remainingWindowMs!,
        reason: `Weekly quota reserve active (${policy.reservePercent}% reserved, ${remainingPercent}% remaining) · resumes when <=24h left`,
      };
    }
  }

  // Provide the lowest-remaining weekly bucket telemetry even when guard is not active.
  weeklyCandidates.sort((left, right) => left.remainingFraction - right.remainingFraction);
  const lowest = weeklyCandidates[0]!;
  return {
    ...base,
    remainingPercent: roundOneDecimal(lowest.remainingFraction * 100),
    usedPercent: roundOneDecimal((1 - lowest.remainingFraction) * 100),
    resetAt: lowest.resetAt,
    ...(lowest.remainingWindowMs !== undefined ? { remainingWindowMs: lowest.remainingWindowMs } : {}),
  };
}

export function weeklyQuotaGuardToWaitState(
  status: AntigravityWeeklyQuotaGuardStatus,
  now = Date.now(),
  detectedAt?: number,
): AntigravityQuotaWaitState | undefined {
  if (!status.active || !status.resumeAt || status.resumeAt <= now) return undefined;
  const anchor = typeof detectedAt === 'number' && Number.isFinite(detectedAt) && detectedAt > 0
    ? Math.min(detectedAt, now)
    : now;
  return {
    kind: 'weekly_reserve',
    retryAt: status.resumeAt,
    retryAfterMs: Math.max(1_000, status.resumeAt - anchor),
    detectedAt: anchor,
    reason: status.reason ?? `Weekly quota reserve active (${status.reservePercent}% reserved)`,
    autoRetry: status.action === 'queue',
  };
}

export type AntigravitySessionQuotaBudgetPolicy = {
  /** Maximum percentage of Gemini weekly quota this session may consume (0 disables the cap). */
  budgetPercent: number;
};

export type AntigravitySessionQuotaBudgetState = {
  budgetPercent: number;
  usedPercent: number;
  resetAt: number | null;
  lastBeforeRemainingPercent: number | null;
  updatedAt: number;
};

export function parseAntigravitySessionQuotaBudgetPolicy(raw: unknown): AntigravitySessionQuotaBudgetPolicy | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const record = raw as Record<string, unknown>;
  const keys = Object.keys(record);
  if (keys.some(k => k !== 'budgetPercent')) return undefined;
  const val = record.budgetPercent;
  if (typeof val !== 'number' || !Number.isInteger(val) || val < 0 || val > 100) return undefined;
  return { budgetPercent: val };
}

export function extractGeminiWeeklyQuota(
  usage: AntigravityUsage | undefined,
): { remainingPercent: number; resetAt: number | null } | undefined {
  if (!usage?.groups?.length) return undefined;
  const geminiGroups = usage.groups.filter(g => /gemini/i.test(g.name));
  const candidates: Array<{ remainingPercent: number; resetAt: number | null }> = [];
  for (const group of geminiGroups) {
    for (const bucket of group.windows) {
      if (bucket.window.trim().toLowerCase() !== 'weekly') continue;
      candidates.push({
        remainingPercent: roundOneDecimal(bucket.remainingFraction * 100),
        resetAt: bucket.resetAt,
      });
    }
  }
  if (!candidates.length) return undefined;
  candidates.sort((a, b) => a.remainingPercent - b.remainingPercent);
  return candidates[0];
}

/** Minimum forward jump in resetAt (10 min) treated as a new quota window, ignoring API clock jitter. */
export const ANTIGRAVITY_QUOTA_RESET_JITTER_TOLERANCE_MS = 10 * 60 * 1_000;

export function isNewQuotaResetWindow(
  prevResetAt: number | null | undefined,
  nextResetAt: number | null | undefined,
  now?: number,
): boolean {
  if (prevResetAt === null || prevResetAt === undefined) return false;
  if (nextResetAt !== null && nextResetAt !== undefined) {
    return nextResetAt - prevResetAt >= ANTIGRAVITY_QUOTA_RESET_JITTER_TOLERANCE_MS;
  }
  return now !== undefined && now >= prevResetAt;
}

export function recordSessionQuotaDelta(
  state: AntigravitySessionQuotaBudgetState,
  beforeRemainingPercent: number | null,
  afterRemainingPercent: number,
  resetAt: number | null,
  now = Date.now(),
): AntigravitySessionQuotaBudgetState {
  const windowReset = isNewQuotaResetWindow(state.resetAt, resetAt, now)
    || (state.resetAt !== null && now >= state.resetAt);
  const baseUsed = windowReset ? 0 : state.usedPercent;
  const delta = !windowReset && beforeRemainingPercent !== null
    ? Math.max(0, roundOneDecimal(beforeRemainingPercent - afterRemainingPercent))
    : 0;
  return {
    ...state,
    usedPercent: roundOneDecimal(Math.min(100, baseUsed + delta)),
    resetAt: resetAt ?? (windowReset ? null : state.resetAt),
    lastBeforeRemainingPercent: null,
    updatedAt: now,
  };
}

export function evaluateAntigravitySessionQuotaBudget(
  state: AntigravitySessionQuotaBudgetState,
  now = Date.now(),
): { blocked: boolean; remainingBudgetPercent: number; waitState?: AntigravityQuotaWaitState } {
  if (state.budgetPercent <= 0) {
    return { blocked: false, remainingBudgetPercent: 100 };
  }
  const windowElapsed = state.resetAt !== null && now >= state.resetAt;
  const effectiveUsed = windowElapsed ? 0 : state.usedPercent;
  const remaining = roundOneDecimal(Math.max(0, state.budgetPercent - effectiveUsed));
  if (effectiveUsed < state.budgetPercent) {
    return { blocked: false, remainingBudgetPercent: remaining };
  }
  const detectedAt = Number.isFinite(state.updatedAt) && state.updatedAt > 0
    ? Math.min(state.updatedAt, now)
    : now;
  const hourMs = 60 * 60 * 1000;
  const retryAt = state.resetAt && state.resetAt > now
    ? state.resetAt
    : Math.max(detectedAt + hourMs, Math.ceil(now / hourMs) * hourMs);
  return {
    blocked: true,
    remainingBudgetPercent: 0,
    waitState: {
      kind: 'weekly_reserve',
      retryAt,
      retryAfterMs: Math.max(1_000, retryAt - detectedAt),
      detectedAt,
      reason: `Session weekly quota budget reached (${effectiveUsed}% / ${state.budgetPercent}%) · queued until weekly reset`,
      autoRetry: true,
    },
  };
}
