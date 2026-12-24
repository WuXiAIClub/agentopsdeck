import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import {
  evaluateAntigravitySessionQuotaBudget,
  extractGeminiWeeklyQuota,
  isNewQuotaResetWindow,
  parseAntigravitySessionQuotaBudgetPolicy,
  recordSessionQuotaDelta,
  type AntigravitySessionQuotaBudgetState,
  type AntigravityUsage,
} from '@agentopsdeck/shared';

type PersistedBudgets = Record<string, AntigravitySessionQuotaBudgetState>;

export function antigravitySessionQuotaBudgetFilePath(config: { homeDirectory: string }): string {
  return join(config.homeDirectory, 'data', 'session-quota-budgets.json');
}

export function isValidAntigravitySessionKey(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 512 && !/[\x00-\x1f]/.test(value);
}

function defaultState(now = Date.now()): AntigravitySessionQuotaBudgetState {
  return {
    budgetPercent: 0,
    usedPercent: 0,
    resetAt: null,
    lastBeforeRemainingPercent: null,
    updatedAt: now,
  };
}

/**
 * Persists per-session Gemini weekly quota budgets and tracks delta usage
 * sampled before and after each Antigravity turn.
 */
export class AntigravitySessionQuotaBudgetStore {
  private readonly states = new Map<string, AntigravitySessionQuotaBudgetState>();
  private readonly listeners = new Set<(sessionKey: string, state: AntigravitySessionQuotaBudgetState) => void>();

  constructor(private readonly filePath?: string) {
    if (filePath) this.load();
  }

  subscribe(listener: (sessionKey: string, state: AntigravitySessionQuotaBudgetState) => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  private notify(sessionKey: string, state: AntigravitySessionQuotaBudgetState) {
    for (const listener of this.listeners) {
      try { listener(sessionKey, state); } catch { /* ignore observer errors */ }
    }
  }

  private load() {
    if (!this.filePath) return;
    try {
      const raw = JSON.parse(readFileSync(this.filePath, 'utf8')) as PersistedBudgets;
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return;
      for (const [key, value] of Object.entries(raw)) {
        if (!value || typeof value !== 'object') continue;
        this.states.set(key, {
          budgetPercent: typeof value.budgetPercent === 'number' ? value.budgetPercent : 0,
          usedPercent: typeof value.usedPercent === 'number' ? value.usedPercent : 0,
          resetAt: typeof value.resetAt === 'number' ? value.resetAt : null,
          lastBeforeRemainingPercent: typeof value.lastBeforeRemainingPercent === 'number' ? value.lastBeforeRemainingPercent : null,
          updatedAt: typeof value.updatedAt === 'number' ? value.updatedAt : Date.now(),
        });
      }
    } catch {
      // Missing or unreadable file starts empty.
    }
  }

  private save() {
    if (!this.filePath) return;
    mkdirSync(dirname(this.filePath), { recursive: true });
    const obj: PersistedBudgets = {};
    for (const [key, state] of this.states.entries()) obj[key] = state;
    const tmp = `${this.filePath}.${process.pid}.${Date.now()}.tmp`;
    writeFileSync(tmp, JSON.stringify(obj, null, 2) + '\n', 'utf8');
    renameSync(tmp, this.filePath);
  }

  get(sessionKey: string): AntigravitySessionQuotaBudgetState {
    return this.states.get(sessionKey) ?? defaultState();
  }

  setBudget(sessionKey: string, rawPolicy: unknown, now = Date.now()): AntigravitySessionQuotaBudgetState {
    const policy = parseAntigravitySessionQuotaBudgetPolicy(rawPolicy);
    if (!policy) throw new Error('Invalid session quota budget policy');
    const prev = this.get(sessionKey);
    const next: AntigravitySessionQuotaBudgetState = {
      ...prev,
      budgetPercent: policy.budgetPercent,
      updatedAt: now,
    };
    this.states.set(sessionKey, next);
    this.save();
    this.notify(sessionKey, next);
    return next;
  }

  checkBeforeSend(sessionKey: string, now = Date.now()) {
    const state = this.get(sessionKey);
    return evaluateAntigravitySessionQuotaBudget(state, now);
  }

  beginTurn(sessionKey: string, usageBefore: AntigravityUsage | undefined, now = Date.now()) {
    const existing = this.states.get(sessionKey);
    if (!existing || existing.budgetPercent <= 0) {
      return existing ?? defaultState(now);
    }
    const snap = extractGeminiWeeklyQuota(usageBefore);
    const windowReset = isNewQuotaResetWindow(existing.resetAt, snap?.resetAt, now)
      || (existing.resetAt !== null && now >= existing.resetAt);
    const next: AntigravitySessionQuotaBudgetState = {
      ...existing,
      usedPercent: windowReset ? 0 : existing.usedPercent,
      resetAt: snap?.resetAt ?? (windowReset ? null : existing.resetAt),
      lastBeforeRemainingPercent: snap?.remainingPercent ?? null,
      updatedAt: now,
    };
    this.states.set(sessionKey, next);
    this.save();
    return next;
  }

  finishTurn(sessionKey: string, usageAfter: AntigravityUsage | undefined, now = Date.now()) {
    const existing = this.states.get(sessionKey);
    if (!existing || existing.budgetPercent <= 0) {
      return existing ?? defaultState(now);
    }
    const snap = extractGeminiWeeklyQuota(usageAfter);
    if (!snap) return existing;
    const next = recordSessionQuotaDelta(existing, existing.lastBeforeRemainingPercent, snap.remainingPercent, snap.resetAt, now);
    this.states.set(sessionKey, next);
    this.save();
    this.notify(sessionKey, next);
    return next;
  }
}
