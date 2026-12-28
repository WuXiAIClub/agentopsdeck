import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  ANTIGRAVITY_WEEKLY_QUOTA_MIN_REMAINING_MS,
  evaluateAntigravitySessionQuotaBudget,
  evaluateAntigravityWeeklyQuotaGuard,
  parseAntigravityWeeklyQuotaGuardPolicy,
  resolveAntigravityQuotaGroupName,
  weeklyQuotaGuardToWaitState,
  type AntigravityUsage,
} from '@agentopsdeck/shared';
import type { AntigravityConfig } from './config.js';
import { AntigravityWeeklyQuotaGuard } from './quota-guard.js';
import { validConnectorSdkMessageInput } from '../connector/connector-sdk-message-domain.js';
import { AsyncSdkMessages } from '../connector/async-sdk-messages.js';

const HOUR_MS = 60 * 60 * 1_000;

function sampleUsage(now: number, opts: {
  geminiRemaining?: number;
  geminiResetInHours?: number | null;
  claudeRemaining?: number;
  claudeResetInHours?: number | null;
} = {}): AntigravityUsage {
  const geminiResetAt = opts.geminiResetInHours === null
    ? null
    : now + (opts.geminiResetInHours ?? 72) * HOUR_MS;
  const claudeResetAt = opts.claudeResetInHours === null
    ? null
    : now + (opts.claudeResetInHours ?? 72) * HOUR_MS;
  return {
    sampledAt: now,
    groups: [
      {
        name: 'Gemini Models',
        windows: [
          { id: 'g-5h', window: '5h', remainingFraction: 0.9, resetAt: now + 4 * HOUR_MS },
          { id: 'g-w', window: 'weekly', remainingFraction: opts.geminiRemaining ?? 0.2, resetAt: geminiResetAt },
        ],
      },
      {
        name: 'Claude and GPT models',
        windows: [
          { id: 'c-5h', window: '5h', remainingFraction: 0.95, resetAt: now + 4 * HOUR_MS },
          { id: 'c-w', window: 'weekly', remainingFraction: opts.claudeRemaining ?? 0.8, resetAt: claudeResetAt },
        ],
      },
    ],
  };
}

function tempConfig(t: test.TestContext, overrides: Partial<AntigravityConfig> = {}): AntigravityConfig {
  const root = mkdtempSync(join(tmpdir(), 'aod-ag-quota-guard-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return {
    command: join(root, 'bin', 'agy'),
    homeDirectory: join(root, 'home'),
    workspace: join(root, 'workspace'),
    startupTimeoutMs: 30_000,
    ...overrides,
  };
}

test('parseAntigravityWeeklyQuotaGuardPolicy validates strict bounds and actions', () => {
  assert.deepEqual(parseAntigravityWeeklyQuotaGuardPolicy({ reservePercent: 0 }), { reservePercent: 0, action: 'queue' });
  assert.deepEqual(parseAntigravityWeeklyQuotaGuardPolicy({ reservePercent: 25, action: 'reject' }), { reservePercent: 25, action: 'reject' });
  assert.deepEqual(parseAntigravityWeeklyQuotaGuardPolicy({ reservePercent: 100, action: 'queue' }), { reservePercent: 100, action: 'queue' });

  for (const invalid of [
    null,
    '20',
    [],
    {},
    { reservePercent: -1, action: 'queue' },
    { reservePercent: 101, action: 'queue' },
    { reservePercent: 12.5, action: 'queue' },
    { reservePercent: 20, action: 'drop' },
    { reservePercent: 20, action: 'queue', extra: true },
  ]) {
    assert.equal(parseAntigravityWeeklyQuotaGuardPolicy(invalid), undefined);
  }
});

test('evaluateAntigravityWeeklyQuotaGuard triggers only when remaining <= reservePercent AND >24h remain', () => {
  const now = 1_800_000_000_000;
  const policy = { reservePercent: 20, action: 'queue' as const };

  // Disabled when reservePercent === 0
  const disabled = evaluateAntigravityWeeklyQuotaGuard(
    sampleUsage(now, { geminiRemaining: 0.05, geminiResetInHours: 72 }),
    { reservePercent: 0, action: 'queue' },
    now,
  );
  assert.equal(disabled.active, false);

  // Triggered when remaining === 20% (used 80%) and 48h remain (> 24h)
  const hit = evaluateAntigravityWeeklyQuotaGuard(
    sampleUsage(now, { geminiRemaining: 0.2, geminiResetInHours: 48 }),
    policy,
    now,
  );
  assert.equal(hit.active, true);
  assert.equal(hit.triggeredGroup, 'Gemini Models');
  assert.equal(hit.remainingPercent, 20);
  assert.equal(hit.usedPercent, 80);
  assert.equal(hit.resumeAt, now + 48 * HOUR_MS - ANTIGRAVITY_WEEKLY_QUOTA_MIN_REMAINING_MS);

  const wait = weeklyQuotaGuardToWaitState(hit, now);
  assert.ok(wait);
  assert.equal(wait.kind, 'weekly_reserve');
  assert.equal(wait.retryAt, hit.resumeAt);
  assert.equal(wait.autoRetry, true);

  // Does NOT trigger when remaining window is exactly 24h (must be strictly > 24h)
  const atBoundary = evaluateAntigravityWeeklyQuotaGuard(
    sampleUsage(now, { geminiRemaining: 0.1, geminiResetInHours: 24 }),
    policy,
    now,
  );
  assert.equal(atBoundary.active, false);

  // Does NOT trigger when remaining window is < 24h (e.g. 12h left)
  const under24h = evaluateAntigravityWeeklyQuotaGuard(
    sampleUsage(now, { geminiRemaining: 0.05, geminiResetInHours: 12 }),
    policy,
    now,
  );
  assert.equal(under24h.active, false);

  // Does NOT trigger when remaining quota is above reservePercent (e.g. 25% > 20%)
  const aboveReserve = evaluateAntigravityWeeklyQuotaGuard(
    sampleUsage(now, { geminiRemaining: 0.25, geminiResetInHours: 72 }),
    policy,
    now,
  );
  assert.equal(aboveReserve.active, false);

  // Fails open when resetAt is null
  const missingReset = evaluateAntigravityWeeklyQuotaGuard(
    sampleUsage(now, { geminiRemaining: 0.05, geminiResetInHours: null, claudeRemaining: 0.05, claudeResetInHours: null }),
    policy,
    now,
  );
  assert.equal(missingReset.active, false);
});

test('evaluateAntigravityWeeklyQuotaGuard matches model group and sets autoRetry=false for reject mode', () => {
  const now = 1_800_000_000_000;
  const usage = sampleUsage(now, { geminiRemaining: 0.15, geminiResetInHours: 60, claudeRemaining: 0.85, claudeResetInHours: 60 });

  assert.equal(resolveAntigravityQuotaGroupName('gemini-4-neon-high', ['Gemini Models', 'Claude and GPT models']), 'Gemini Models');
  assert.equal(resolveAntigravityQuotaGroupName('claude-sonnet-4', ['Gemini Models', 'Claude and GPT models']), 'Claude and GPT models');
  assert.equal(resolveAntigravityQuotaGroupName('default', ['Gemini Models', 'Claude and GPT models']), undefined);

  const geminiStatus = evaluateAntigravityWeeklyQuotaGuard(usage, { reservePercent: 20, action: 'reject' }, now, { model: 'gemini-4-neon-high' });
  assert.equal(geminiStatus.active, true);
  assert.equal(weeklyQuotaGuardToWaitState(geminiStatus, now)?.autoRetry, false);

  const claudeStatus = evaluateAntigravityWeeklyQuotaGuard(usage, { reservePercent: 20, action: 'reject' }, now, { model: 'claude-sonnet-4' });
  assert.equal(claudeStatus.active, false);
});

test('AntigravityWeeklyQuotaGuard persists policy, fires trip/lift transitions, and respects queue vs reject modes', async t => {
  const cfg = tempConfig(t, { weeklyQuotaReservePercent: 20, weeklyQuotaReserveAction: 'queue' });
  let now = 1_800_000_000_000;
  let usage = sampleUsage(now, { geminiRemaining: 0.18, geminiResetInHours: 48 });

  const guard = new AntigravityWeeklyQuotaGuard({
    config: cfg,
    readUsage: async () => usage,
    now: () => now,
    pollIntervalMs: 0,
  });
  t.after(() => guard.close());

  let trips = 0;
  let lifts = 0;
  guard.subscribe({
    onTrip: () => { trips += 1; },
    onLift: () => { lifts += 1; },
  });

  // In queue mode: pauses dispatch, does NOT reject input
  assert.equal((await guard.shouldPauseDispatch('gemini-4-neon-high')).active, true);
  assert.equal((await guard.shouldRejectInput('gemini-4-neon-high')).active, false);
  assert.equal(trips, 1);
  assert.equal(lifts, 0);
  assert.equal(guard.getQuotaWait('gemini-4-neon-high')?.kind, 'weekly_reserve');

  // Repeated getQuotaWait() reads as wall clock advances must remain byte-identical
  // so read-only directory/projection refreshes never trigger spurious event storms.
  const firstWait = guard.getQuotaWait('gemini-4-neon-high');
  now += 3_750;
  const secondWait = guard.getQuotaWait('gemini-4-neon-high');
  assert.deepEqual(secondWait, firstWait);

  // Per-session quota budget waitState must also remain stable across read timestamps.
  const budgetState = {
    budgetPercent: 10,
    usedPercent: 12,
    resetAt: now + 48 * HOUR_MS,
    lastBeforeRemainingPercent: null,
    updatedAt: now - 5_000,
  };
  const budgetWait1 = evaluateAntigravitySessionQuotaBudget(budgetState, now).waitState;
  const budgetWait2 = evaluateAntigravitySessionQuotaBudget(budgetState, now + 4_200).waitState;
  assert.ok(budgetWait1);
  assert.deepEqual(budgetWait2, budgetWait1);

  // Switch to reject mode and persist to disk
  const updated = await guard.updatePolicy({ reservePercent: 25, action: 'reject' });
  assert.equal(updated.policy.reservePercent, 25);
  assert.equal(updated.policy.action, 'reject');
  assert.equal((await guard.shouldRejectInput('gemini-4-neon-high')).active, true);
  assert.equal((await guard.shouldPauseDispatch('gemini-4-neon-high')).active, true);

  // Reloading from the same homeDirectory restores persisted policy
  const reloaded = new AntigravityWeeklyQuotaGuard({
    config: { ...cfg, weeklyQuotaReservePercent: 0, weeklyQuotaReserveAction: 'queue' },
    readUsage: async () => usage,
    now: () => now,
    pollIntervalMs: 0,
  });
  t.after(() => reloaded.close());
  assert.deepEqual(reloaded.getPolicy(), { reservePercent: 25, action: 'reject' });

  // Advance time so remaining weekly window drops to <= 24h -> guard lifts automatically
  now += 24 * HOUR_MS + 1_000;
  assert.equal((await guard.shouldPauseDispatch('gemini-4-neon-high')).active, false);
  assert.equal((await guard.shouldRejectInput('gemini-4-neon-high')).active, false);
  assert.equal(lifts, 1);
  assert.equal(guard.getQuotaWait('gemini-4-neon-high'), undefined);
});

test('AsyncSdkMessages attaches rejectFresh=quota_reserve when weekly quota guard rejects fresh input', async t => {
  const seen: Array<{ kind: string; input: Record<string, unknown> }> = [];
  const owner = {
    async command(kind: string, input: Record<string, unknown>) {
      seen.push({ kind, input });
      return {
        runtime: input.runtime,
        key: input.key,
        commandKey: input.commandKey,
        admitted: false,
        receipt: {
          id: 'rcpt-1',
          key: input.commandKey,
          state: 'rejected',
          createdAt: 1,
          updatedAt: 1,
          result: { status: 409, body: { error: 'Command rejected' } },
        },
        queue: { presence: 'absent' },
      };
    },
  };
  const baseInput = {
    runtime: 'antigravity' as const,
    key: 'antigravity:session-1',
    authorization: 'Bearer tok-1',
    commandKey: 'cmd-1',
    payloadJson: JSON.stringify({ message: 'hello' }),
  };
  assert.equal(validConnectorSdkMessageInput('sdkMessageSend', { ...baseInput, rejectFresh: 'quota_reserve' }), true);

  let admittedCalled = false;
  const messages = new AsyncSdkMessages(
    owner as never,
    () => { admittedCalled = true; },
    undefined,
    async (runtime) => (runtime === 'antigravity' ? 'quota_reserve' : undefined),
  );
  t.after(() => messages.close());

  const result = await messages.send(baseInput, { timeoutMs: 5_000 });
  assert.equal('error' in result, false);
  assert.equal(admittedCalled, false);
  assert.equal(seen.length, 1);
  assert.equal(seen[0]!.input.rejectFresh, 'quota_reserve');
});

