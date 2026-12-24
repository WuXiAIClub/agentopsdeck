import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import type { AntigravityUsage } from '@agentopsdeck/shared';
import { AntigravitySessionQuotaBudgetStore } from './session-quota-budget.js';

function makeUsage(geminiPct: number, claudePct: number, resetAt: number): AntigravityUsage {
  return {
    sampledAt: Date.now(),
    groups: [
      {
        name: 'Gemini Models',
        windows: [{ window: 'weekly', remainingFraction: geminiPct / 100, resetAt }],
      },
      {
        name: 'Claude and GPT Models',
        windows: [{ window: 'weekly', remainingFraction: claudePct / 100, resetAt }],
      },
    ],
  } as AntigravityUsage;
}

test('AntigravitySessionQuotaBudgetStore tracks Gemini weekly deltas, persists, blocks when exceeded, and resets on new window', () => {
  const dir = mkdtempSync(join(tmpdir(), 'aod-session-quota-'));
  try {
    const file = join(dir, 'budgets.json');
    const now = 1_700_000_000_000;
    const reset1 = now + 3 * 24 * 60 * 60 * 1000;
    const reset2 = reset1 + 7 * 24 * 60 * 60 * 1000;

    const store = new AntigravitySessionQuotaBudgetStore(file);
    store.setBudget('s1', { budgetPercent: 10 }, now);

    // Claude drop must NOT affect Gemini session budget.
    store.beginTurn('s1', makeUsage(80, 90, reset1), now);
    store.finishTurn('s1', makeUsage(74, 10, reset1), now + 1000);
    assert.equal(store.get('s1').usedPercent, 6);
    assert.equal(store.checkBeforeSend('s1', now + 2000).blocked, false);

    // Reload from disk and exceed budget.
    const reloaded = new AntigravitySessionQuotaBudgetStore(file);
    reloaded.beginTurn('s1', makeUsage(74, 10, reset1), now + 3000);
    reloaded.finishTurn('s1', makeUsage(69, 10, reset1), now + 4000);
    assert.equal(reloaded.get('s1').usedPercent, 11);

    const check = reloaded.checkBeforeSend('s1', now + 5000);
    assert.equal(check.blocked, true);
    assert.equal(check.waitState?.autoRetry, true);
    assert.equal(check.waitState?.retryAt, reset1);

    // New weekly reset window clears accumulated usage.
    reloaded.beginTurn('s1', makeUsage(100, 100, reset2), reset1 + 1000);
    assert.equal(reloaded.get('s1').usedPercent, 0);
    assert.equal(reloaded.checkBeforeSend('s1', reset1 + 2000).blocked, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
