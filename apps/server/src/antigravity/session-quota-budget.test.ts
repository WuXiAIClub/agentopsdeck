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

    // Small resetAt timestamp jitter (+5s) must NOT falsely reset usedPercent.
    store.beginTurn('s1', makeUsage(74, 10, reset1 + 5_000), now + 2_500);
    store.finishTurn('s1', makeUsage(72, 10, reset1 + 8_000), now + 2_800);
    assert.equal(store.get('s1').usedPercent, 8);

    // Reload from disk and exceed budget.
    const reloaded = new AntigravitySessionQuotaBudgetStore(file);
    reloaded.beginTurn('s1', makeUsage(72, 10, reset1 + 8_000), now + 3000);
    reloaded.finishTurn('s1', makeUsage(69, 10, reset1 + 8_000), now + 4000);
    assert.equal(reloaded.get('s1').usedPercent, 11);

    const check = reloaded.checkBeforeSend('s1', now + 5000);
    assert.equal(check.blocked, true);
    assert.equal(check.waitState?.autoRetry, true);
    assert.equal(check.waitState?.retryAt, reset1 + 8_000);

    // Once the resetAt time passes, checkBeforeSend must unblock IMMEDIATELY (no deadlock).
    const postResetCheck = reloaded.checkBeforeSend('s1', reset1 + 10_000);
    assert.equal(postResetCheck.blocked, false);
    assert.equal(postResetCheck.remainingBudgetPercent, 10);

    // New weekly reset window clears accumulated usage on beginTurn.
    reloaded.beginTurn('s1', makeUsage(100, 100, reset2), reset1 + 11_000);
    assert.equal(reloaded.get('s1').usedPercent, 0);
    assert.equal(reloaded.checkBeforeSend('s1', reset1 + 12_000).blocked, false);

    // Sessions without a configured budget should not write noise into the store.
    reloaded.beginTurn('untracked', makeUsage(90, 90, reset2), reset1 + 12_500);
    reloaded.finishTurn('untracked', makeUsage(85, 90, reset2), reset1 + 13_000);
    assert.equal(reloaded.get('untracked').usedPercent, 0);

    // clearPendingTurn clears stale lastBeforeRemainingPercent cleanly
    reloaded.beginTurn('s1', makeUsage(90, 90, reset2), reset1 + 14_000);
    assert.equal(reloaded.get('s1').lastBeforeRemainingPercent, 90);
    reloaded.clearPendingTurn('s1', reset1 + 14_500);
    assert.equal(reloaded.get('s1').lastBeforeRemainingPercent, null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Antigravity session budget key normalization and Gemini model gating + ReDoS-safe deliverable regex', async () => {
  const { normalizeAntigravityBudgetSessionKey } = await import('./session-quota-budget.js');
  const { encodeHubSessionId } = await import('../hub/session-id.js');
  const { deliverableArtifactReferences, isAntigravityGeminiModel } = await import('@agentopsdeck/shared');

  assert.equal(normalizeAntigravityBudgetSessionKey('antigravity:s1'), 'antigravity:s1');
  assert.equal(normalizeAntigravityBudgetSessionKey(encodeHubSessionId('local', 'antigravity:s2')), 'antigravity:s2');
  assert.equal(normalizeAntigravityBudgetSessionKey('codex:s1'), undefined);
  assert.equal(normalizeAntigravityBudgetSessionKey(''), undefined);

  assert.equal(isAntigravityGeminiModel(undefined), true);
  assert.equal(isAntigravityGeminiModel('gemini-4-neon-high'), true);
  assert.equal(isAntigravityGeminiModel('claude-sonnet-4-5'), false);
  assert.equal(isAntigravityGeminiModel('gpt-5.4'), false);

  // Pathological repeated `=` inside fenced code block must remain linear-time (ReDoS fixed)
  const pathological = '```\n' + '/a='.repeat(20_000) + '\n```';
  const t0 = performance.now();
  const refs = deliverableArtifactReferences(pathological);
  assert.deepEqual(refs, []);
  assert.ok(performance.now() - t0 < 500, 'deliverableArtifactReferences must not exhibit quadratic ReDoS');
});
