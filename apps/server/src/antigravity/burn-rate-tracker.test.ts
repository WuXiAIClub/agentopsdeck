import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { computeAntigravityBurnSummary, computeWeightedTokens, type QuotaBurnSample } from '@agentopsdeck/shared';
import { AntigravityBurnRateTracker } from './burn-rate-tracker.js';

const HOUR = 3_600_000;
const BASE_TS = Date.UTC(2027, 0, 1, 10, 0, 0);

test('computeAntigravityBurnSummary calibrates after 6 blocks and isolates external drops', () => {
  const samples: QuotaBurnSample[] = [];
  let pct5h = 100;
  let pctW = 90;
  for (let i = 0; i < 8; i++) {
    samples.push({
      ts: BASE_TS + i * 10 * 60_000,
      window5hPct: pct5h,
      windowWeeklyPct: pctW,
      resetAt5h: BASE_TS + 5 * HOUR,
      resetAtWeekly: BASE_TS + 5 * 24 * HOUR,
      turns: i === 0 ? 0 : 2,
      weightedTokens: i === 0 ? 0 : 50_000,
    });
    pct5h -= 2;
    pctW -= 0.4;
  }
  // Inject idle/external drop (0 turns, >=0.5% drop).
  samples.push({
    ts: BASE_TS + 8 * 10 * 60_000,
    window5hPct: pct5h - 3,
    windowWeeklyPct: pctW,
    resetAt5h: BASE_TS + 5 * HOUR,
    resetAtWeekly: BASE_TS + 5 * 24 * HOUR,
    turns: 0,
    weightedTokens: 0,
  });

  const summary = computeAntigravityBurnSummary(samples, BASE_TS + 8 * 10 * 60_000);
  assert.equal(summary.calibrated, true);
  assert.equal(summary.externalActivityDetected, true);
  assert.equal(summary.burnMultiplier, 1);
  assert.equal(summary.hourlyBuckets.length, 24);
  assert.equal(computeWeightedTokens(10_000, 1_000, 4_000), 14_000);
});

test('computeAntigravityBurnSummary flags fast_burn and low_quota accurately', () => {
  const samples: QuotaBurnSample[] = [];
  let pct = 100;
  // 7 baseline blocks 5 hours ago (outside the 2h recent window).
  const baselineStart = BASE_TS - 5 * HOUR;
  for (let i = 0; i < 8; i++) {
    samples.push({
      ts: baselineStart + i * 10 * 60_000,
      window5hPct: pct,
      windowWeeklyPct: 60,
      resetAt5h: BASE_TS + 5 * HOUR,
      resetAtWeekly: BASE_TS + 4 * 24 * HOUR,
      turns: 1,
      weightedTokens: 40_000,
    });
    pct -= 2;
  }
  // Recent heavy burn block inside the last 2h window.
  samples.push({
    ts: BASE_TS - 20 * 60_000,
    window5hPct: pct,
    windowWeeklyPct: 60,
    resetAt5h: BASE_TS + 5 * HOUR,
    resetAtWeekly: BASE_TS + 4 * 24 * HOUR,
    turns: 1,
    weightedTokens: 40_000,
  });
  samples.push({
    ts: BASE_TS - 10 * 60_000,
    window5hPct: pct - 8,
    windowWeeklyPct: 60,
    resetAt5h: BASE_TS + 5 * HOUR,
    resetAtWeekly: BASE_TS + 4 * 24 * HOUR,
    turns: 1,
    weightedTokens: 40_000,
  });

  const fast = computeAntigravityBurnSummary(samples, BASE_TS);
  assert.equal(fast.calibrated, true);
  assert.ok(fast.burnMultiplier !== null && fast.burnMultiplier >= 1.35);
  assert.equal(fast.rating, 'fast_burn');

  const low = computeAntigravityBurnSummary([{
    ts: BASE_TS,
    window5hPct: 10,
    windowWeeklyPct: 50,
    resetAt5h: BASE_TS + 2 * HOUR,
    resetAtWeekly: BASE_TS + 4 * 24 * HOUR,
    turns: 0,
    weightedTokens: 0,
  }], BASE_TS);
  assert.equal(low.rating, 'low_quota');
});

test('AntigravityBurnRateTracker persists JSONL samples and ignores corrupt rows', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'aod-burn-tracker-'));
  try {
    const dataDir = join(dir, 'data');
    const { mkdirSync } = await import('node:fs');
    mkdirSync(dataDir, { recursive: true });
    writeFileSync(join(dataDir, 'quota-burn-samples.jsonl'), '{corrupt-line\n', 'utf8');

    const tracker = new AntigravityBurnRateTracker({ homeDirectory: dir, now: () => BASE_TS + 1000 });
    tracker.recordTurnUsage({ inputTokens: 10_000, outputTokens: 2_000, cacheReadTokens: 4_000 });
    const s1 = await tracker.recordUsageSample({
      sampledAt: BASE_TS,
      groups: [{
        name: 'Gemini Models',
        windows: [
          { id: '5h', window: '5h', remainingFraction: 0.9, resetAt: BASE_TS + 5 * HOUR },
          { id: 'weekly', window: 'weekly', remainingFraction: 0.8, resetAt: BASE_TS + 5 * 24 * HOUR },
        ],
      }],
    });
    assert.equal(s1.sampleCount, 1);

    const reloaded = new AntigravityBurnRateTracker({ homeDirectory: dir, now: () => BASE_TS + 2000 });
    assert.equal(reloaded.getSummary().sampleCount, 1);

    // Concurrent recordUsageSample writes serialize cleanly and prefer the active model's group.
    tracker.recordTurnUsage({ inputTokens: 15_000, outputTokens: 2_000, model: 'claude-opus-4-6' });
    const [r1, r2] = await Promise.all([
      tracker.recordUsageSample({
        sampledAt: BASE_TS + 5 * 60_000,
        groups: [
          { name: 'Gemini Models', windows: [{ id: '5h', window: '5h', remainingFraction: 1.0, resetAt: BASE_TS + 5 * HOUR }] },
          { name: 'Claude Models', windows: [{ id: '5h', window: '5h', remainingFraction: 0.72, resetAt: BASE_TS + 5 * HOUR }] },
        ],
      }),
      tracker.recordUsageSample({
        sampledAt: BASE_TS + 10 * 60_000,
        groups: [
          { name: 'Gemini Models', windows: [{ id: '5h', window: '5h', remainingFraction: 1.0, resetAt: BASE_TS + 5 * HOUR }] },
          { name: 'Claude Models', windows: [{ id: '5h', window: '5h', remainingFraction: 0.70, resetAt: BASE_TS + 5 * HOUR }] },
        ],
      }),
    ]);
    assert.equal(r1.sampleCount, 2);
    assert.equal(r2.sampleCount, 3);
    tracker.close();
    reloaded.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
