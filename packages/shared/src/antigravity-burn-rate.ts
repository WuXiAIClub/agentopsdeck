export type QuotaBurnRating = 'good_time' | 'normal' | 'fast_burn' | 'low_quota' | 'calibrating';

export type QuotaBurnSample = {
  ts: number;
  window5hPct: number | null;
  windowWeeklyPct: number | null;
  resetAt5h: number | null;
  resetAtWeekly: number | null;
  turns: number;
  weightedTokens: number;
};

export type QuotaBurnHourlyBucket = {
  hour: number;
  avgMultiplier: number | null;
  samples: number;
};

export type AntigravityBurnSummary = {
  rating: QuotaBurnRating;
  calibrated: boolean;
  confidence: 'low' | 'medium' | 'high';
  burnMultiplier: number | null;
  headroomDeltaPct: number | null;
  externalActivityDetected: boolean;
  sampleCount: number;
  activeBlockCount: number;
  hourlyBuckets: QuotaBurnHourlyBucket[];
};

const MAX_INTERVAL_GAP_MS = 45 * 60_000;
const RECENT_WINDOW_MS = 2 * 60 * 60_000;
const MIN_LOCAL_WORK_TOKENS = 5_000;
const EXTERNAL_DROP_THRESHOLD_PCT = 0.5;
const BLOCK_MIN_TOKENS = 25_000;
const BLOCK_MIN_DROP_PCT = 1.0;
const CALIBRATION_MIN_BLOCKS = 6;
const WEEK_MS = 7 * 24 * 60 * 60_000;

export function computeWeightedTokens(
  inputTokens: number,
  outputTokens: number,
  cacheReadTokens = 0,
): number {
  const inp = Number.isFinite(inputTokens) && inputTokens > 0 ? inputTokens : 0;
  const out = Number.isFinite(outputTokens) && outputTokens > 0 ? outputTokens : 0;
  const cache = Number.isFinite(cacheReadTokens) && cacheReadTokens > 0 ? cacheReadTokens : 0;
  return Math.round(inp + out * 3 + cache * 0.25);
}

export function median(values: readonly number[]): number {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

export function mad(values: readonly number[], med?: number): number {
  if (!values.length) return 0;
  const center = med ?? median(values);
  return median(values.map(v => Math.abs(v - center)));
}

function isResetBetween(prev: QuotaBurnSample, curr: QuotaBurnSample): boolean {
  if (prev.resetAt5h !== null && curr.resetAt5h !== null && Math.abs(curr.resetAt5h - prev.resetAt5h) > 60_000) {
    return true;
  }
  if (prev.resetAtWeekly !== null && curr.resetAtWeekly !== null && Math.abs(curr.resetAtWeekly - prev.resetAtWeekly) > 60_000) {
    return true;
  }
  if (prev.window5hPct !== null && curr.window5hPct !== null && curr.window5hPct - prev.window5hPct > 2) {
    return true;
  }
  if (prev.windowWeeklyPct !== null && curr.windowWeeklyPct !== null && curr.windowWeeklyPct - prev.windowWeeklyPct > 2) {
    return true;
  }
  return false;
}

type WorkBlock = {
  endTs: number;
  hour: number;
  dropPct: number;
  weightedTokens: number;
  ratePctPer100k: number;
};

/**
 * Pure burn-rate analyzer operating on chronological quota samples.
 * Filters downtime gaps & window resets, isolates external/idle drops,
 * coalesces quantized drops into work blocks, and builds a median+MAD baseline.
 */
export function computeAntigravityBurnSummary(
  samples: readonly QuotaBurnSample[],
  now = Date.now(),
): AntigravityBurnSummary {
  const ordered = [...samples]
    .filter(s => Number.isFinite(s.ts) && s.ts > 0)
    .sort((a, b) => a.ts - b.ts);

  let externalActivityDetected = false;
  const blocks: WorkBlock[] = [];
  let accTokens = 0;
  let accDrop = 0;
  let accTurns = 0;

  for (let i = 1; i < ordered.length; i++) {
    const prev = ordered[i - 1]!;
    const curr = ordered[i]!;
    const gap = curr.ts - prev.ts;
    if (gap <= 0 || gap > MAX_INTERVAL_GAP_MS || isResetBetween(prev, curr)) {
      accTokens = 0;
      accDrop = 0;
      accTurns = 0;
      continue;
    }

    const drop5h = prev.window5hPct !== null && curr.window5hPct !== null
      ? Math.max(0, prev.window5hPct - curr.window5hPct)
      : 0;
    const dropWeekly = prev.windowWeeklyPct !== null && curr.windowWeeklyPct !== null
      ? Math.max(0, prev.windowWeeklyPct - curr.windowWeeklyPct)
      : 0;
    // Prefer 5h drop for high-resolution rate; fall back to weekly if 5h missing.
    const dropPct = prev.window5hPct !== null && curr.window5hPct !== null ? drop5h : dropWeekly;

    if ((curr.turns === 0 || curr.weightedTokens < MIN_LOCAL_WORK_TOKENS) && dropPct >= EXTERNAL_DROP_THRESHOLD_PCT) {
      externalActivityDetected = true;
      continue;
    }

    if (curr.weightedTokens > 0 || dropPct > 0) {
      accTokens += curr.weightedTokens;
      accDrop += dropPct;
      accTurns += curr.turns;
      if (accTurns > 0 && (accTokens >= BLOCK_MIN_TOKENS || accDrop >= BLOCK_MIN_DROP_PCT) && accTokens >= MIN_LOCAL_WORK_TOKENS) {
        const ratePctPer100k = (accDrop / accTokens) * 100_000;
        if (Number.isFinite(ratePctPer100k) && ratePctPer100k >= 0) {
          blocks.push({
            endTs: curr.ts,
            hour: new Date(curr.ts).getHours(),
            dropPct: accDrop,
            weightedTokens: accTokens,
            ratePctPer100k,
          });
        }
        accTokens = 0;
        accDrop = 0;
        accTurns = 0;
      }
    }
  }

  const latest = ordered[ordered.length - 1];
  let headroomDeltaPct: number | null = null;
  if (latest?.windowWeeklyPct !== null && latest?.windowWeeklyPct !== undefined && latest.resetAtWeekly !== null) {
    const timeRemainingRatio = Math.max(0, Math.min(1, (latest.resetAtWeekly - latest.ts) / WEEK_MS));
    const expectedRemainingPct = timeRemainingRatio * 100;
    headroomDeltaPct = Math.round((latest.windowWeeklyPct - expectedRemainingPct) * 10) / 10;
  }

  const rates = blocks.map(b => b.ratePctPer100k);
  const baseline = median(rates);
  const dispersion = mad(rates, baseline);
  const calibrated = blocks.length >= CALIBRATION_MIN_BLOCKS && baseline > 0;

  let burnMultiplier: number | null = null;
  if (calibrated) {
    const recent = blocks.filter(b => now - b.endTs <= RECENT_WINDOW_MS);
    const sampleRates = recent.length > 0 ? recent.map(b => b.ratePctPer100k) : rates.slice(-2);
    if (sampleRates.length > 0) {
      burnMultiplier = Math.round((median(sampleRates) / baseline) * 100) / 100;
    }
  }

  const hourlyBuckets: QuotaBurnHourlyBucket[] = Array.from({ length: 24 }, (_, hour) => {
    const hourBlocks = blocks.filter(b => b.hour === hour);
    if (!hourBlocks.length || !calibrated) {
      return { hour, avgMultiplier: null, samples: hourBlocks.length };
    }
    const avg = median(hourBlocks.map(b => b.ratePctPer100k)) / baseline;
    return { hour, avgMultiplier: Math.round(avg * 100) / 100, samples: hourBlocks.length };
  });

  const lowRemaining = Math.min(
    latest?.window5hPct ?? 100,
    latest?.windowWeeklyPct ?? 100,
  );

  let rating: QuotaBurnRating;
  if (lowRemaining <= 15) {
    rating = 'low_quota';
  } else if (!calibrated) {
    rating = headroomDeltaPct !== null && headroomDeltaPct >= 8 ? 'good_time' : 'calibrating';
  } else if (burnMultiplier !== null && burnMultiplier >= 1.35) {
    rating = 'fast_burn';
  } else if ((burnMultiplier !== null && burnMultiplier <= 0.85) || (headroomDeltaPct !== null && headroomDeltaPct >= 8)) {
    rating = 'good_time';
  } else {
    rating = 'normal';
  }

  const confidence: AntigravityBurnSummary['confidence'] = !calibrated
    ? 'low'
    : blocks.length >= 20 && dispersion <= baseline * 0.4
      ? 'high'
      : 'medium';

  return {
    rating,
    calibrated,
    confidence,
    burnMultiplier,
    headroomDeltaPct,
    externalActivityDetected,
    sampleCount: ordered.length,
    activeBlockCount: blocks.length,
    hourlyBuckets,
  };
}
