import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { appendFile, mkdir, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import {
  computeAntigravityBurnSummary,
  computeWeightedTokens,
  type AntigravityBurnSummary,
  type AntigravityUsage,
  type QuotaBurnSample,
} from '@agentopsdeck/shared';

const MAX_SAMPLES = 20_000;
const RETENTION_MS = 30 * 24 * 60 * 60_000;
const DEFAULT_SAMPLE_INTERVAL_MS = 15 * 60_000;
const TURN_FOLLOWUP_DELAY_MS = 60_000;

function extractWindow(usage: AntigravityUsage, kind: '5h' | 'weekly'): { pct: number | null; resetAt: number | null } {
  for (const group of usage.groups) {
    for (const win of group.windows) {
      if (win.window === kind) {
        const pct = Math.max(0, Math.min(100, Math.round(win.remainingFraction * 1000) / 10));
        return { pct, resetAt: win.resetAt };
      }
    }
  }
  return { pct: null, resetAt: null };
}

/**
 * Lightweight append-only JSONL tracker for Antigravity quota burn-rate samples.
 * Runs independently of weekly quota reserve policies and compacts atomically
 * past 30 days / 20,000 rows without touching Connector SQLite write locks.
 */
export class AntigravityBurnRateTracker {
  private readonly filePath: string;
  private readonly nowFn: () => number;
  private samples: QuotaBurnSample[] = [];
  private pendingTurns = 0;
  private pendingWeightedTokens = 0;
  private sampleTimer: ReturnType<typeof setInterval> | undefined;
  private followupTimer: ReturnType<typeof setTimeout> | undefined;
  private closed = false;
  private loaded = false;

  constructor(options: { homeDirectory: string; now?: () => number }) {
    this.filePath = join(options.homeDirectory, 'data', 'quota-burn-samples.jsonl');
    this.nowFn = options.now ?? Date.now;
  }

  private ensureLoaded() {
    if (this.loaded) return;
    this.loaded = true;
    if (!existsSync(this.filePath)) return;
    try {
      const cutoff = this.nowFn() - RETENTION_MS;
      const lines = readFileSync(this.filePath, 'utf8').split('\n');
      const loaded: QuotaBurnSample[] = [];
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        try {
          const parsed = JSON.parse(trimmed) as Partial<QuotaBurnSample>;
          if (typeof parsed.ts === 'number' && parsed.ts >= cutoff) {
            loaded.push({
              ts: parsed.ts,
              window5hPct: typeof parsed.window5hPct === 'number' ? parsed.window5hPct : null,
              windowWeeklyPct: typeof parsed.windowWeeklyPct === 'number' ? parsed.windowWeeklyPct : null,
              resetAt5h: typeof parsed.resetAt5h === 'number' ? parsed.resetAt5h : null,
              resetAtWeekly: typeof parsed.resetAtWeekly === 'number' ? parsed.resetAtWeekly : null,
              turns: typeof parsed.turns === 'number' ? parsed.turns : 0,
              weightedTokens: typeof parsed.weightedTokens === 'number' ? parsed.weightedTokens : 0,
            });
          }
        } catch { /* skip malformed JSONL row */ }
      }
      this.samples = loaded.slice(-MAX_SAMPLES);
    } catch { /* start fresh */ }
  }

  recordTurnUsage(usage: { inputTokens?: number; outputTokens?: number; cacheReadTokens?: number }) {
    this.pendingTurns += 1;
    this.pendingWeightedTokens += computeWeightedTokens(
      usage.inputTokens ?? 0,
      usage.outputTokens ?? 0,
      usage.cacheReadTokens ?? 0,
    );
  }

  getSummary(): AntigravityBurnSummary {
    this.ensureLoaded();
    return computeAntigravityBurnSummary(this.samples, this.nowFn());
  }

  async recordUsageSample(usage: AntigravityUsage): Promise<AntigravityBurnSummary> {
    this.ensureLoaded();
    const w5 = extractWindow(usage, '5h');
    const ww = extractWindow(usage, 'weekly');
    const sample: QuotaBurnSample = {
      ts: usage.sampledAt || this.nowFn(),
      window5hPct: w5.pct,
      windowWeeklyPct: ww.pct,
      resetAt5h: w5.resetAt,
      resetAtWeekly: ww.resetAt,
      turns: this.pendingTurns,
      weightedTokens: this.pendingWeightedTokens,
    };
    this.pendingTurns = 0;
    this.pendingWeightedTokens = 0;
    this.samples.push(sample);

    const cutoff = this.nowFn() - RETENTION_MS;
    const needsCompact = this.samples.length > MAX_SAMPLES || (this.samples[0] !== undefined && this.samples[0].ts < cutoff);
    await mkdir(dirname(this.filePath), { recursive: true, mode: 0o700 });
    if (needsCompact) {
      this.samples = this.samples.filter(s => s.ts >= cutoff).slice(-MAX_SAMPLES);
      const temp = join(dirname(this.filePath), `.quota-burn.${randomUUID()}.tmp`);
      try {
        const content = this.samples.map(s => JSON.stringify(s)).join('\n') + (this.samples.length ? '\n' : '');
        await writeFile(temp, content, { encoding: 'utf8', mode: 0o600 });
        await rename(temp, this.filePath);
      } catch (error) {
        await rm(temp, { force: true }).catch(() => undefined);
        throw error;
      }
    } else {
      await appendFile(this.filePath, `${JSON.stringify(sample)}\n`, { encoding: 'utf8', mode: 0o600 });
    }
    return computeAntigravityBurnSummary(this.samples, this.nowFn());
  }

  notifyTurnFinished(readUsage: () => Promise<AntigravityUsage>) {
    if (this.closed || this.followupTimer) return;
    this.followupTimer = setTimeout(() => {
      this.followupTimer = undefined;
      if (this.closed) return;
      void readUsage().then(u => this.recordUsageSample(u)).catch(() => undefined);
    }, TURN_FOLLOWUP_DELAY_MS);
    this.followupTimer.unref?.();
  }

  startBackgroundSampling(readUsage: () => Promise<AntigravityUsage>, intervalMs = DEFAULT_SAMPLE_INTERVAL_MS) {
    if (this.sampleTimer || this.closed) return;
    this.sampleTimer = setInterval(() => {
      if (this.closed) return;
      void readUsage().then(u => this.recordUsageSample(u)).catch(() => undefined);
    }, intervalMs);
    this.sampleTimer.unref?.();
  }

  close() {
    this.closed = true;
    if (this.sampleTimer) clearInterval(this.sampleTimer);
    if (this.followupTimer) clearTimeout(this.followupTimer);
    this.sampleTimer = undefined;
    this.followupTimer = undefined;
  }
}
