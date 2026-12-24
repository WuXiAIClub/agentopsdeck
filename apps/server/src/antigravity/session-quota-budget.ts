import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import {
  evaluateAntigravitySessionQuotaBudget,
  extractGeminiWeeklyQuota,
  parseAntigravitySessionQuotaBudgetPolicy,
  recordSessionQuotaDelta,
  type AntigravitySessionQuotaBudgetState,
  type AntigravityUsage,
} from '@agentopsdeck/shared';

type PersistedBudgets = Record<string, AntigravitySessionQuotaBudgetState>;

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

  constructor(private readonly filePath?: string) {
    if (filePath) this.load();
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
    writeFileSync(this.filePath, JSON.stringify(obj, null, 2) + '\n', 'utf8');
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
    return next;
  }

  checkBeforeSend(sessionKey: string, now = Date.now()) {
    const state = this.get(sessionKey);
    return evaluateAntigravitySessionQuotaBudget(state, now);
  }

  beginTurn(sessionKey: string, usageBefore: AntigravityUsage | undefined, now = Date.now()) {
    const snap = extractGeminiWeeklyQuota(usageBefore);
    const prev = this.get(sessionKey);
    const windowReset = snap?.resetAt !== null && snap?.resetAt !== undefined && prev.resetAt !== null && snap.resetAt > prev.resetAt;
    const next: AntigravitySessionQuotaBudgetState = {
      ...prev,
      usedPercent: windowReset ? 0 : prev.usedPercent,
      resetAt: snap?.resetAt ?? prev.resetAt,
      lastBeforeRemainingPercent: snap?.remainingPercent ?? null,
      updatedAt: now,
    };
    this.states.set(sessionKey, next);
    this.save();
    return next;
  }

  finishTurn(sessionKey: string, usageAfter: AntigravityUsage | undefined, now = Date.now()) {
    const snap = extractGeminiWeeklyQuota(usageAfter);
    if (!snap) return this.get(sessionKey);
    const prev = this.get(sessionKey);
    const next = recordSessionQuotaDelta(prev, prev.lastBeforeRemainingPercent, snap.remainingPercent, snap.resetAt, now);
    this.states.set(sessionKey, next);
    this.save();
    return next;
  }
}
