import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { appendFile, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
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
const SUMMARY_CACHE_TTL_MS = 30_000;

function matchesModelGroup(groupName: string, model: string | undefined): boolean {
  if (!model) return false;
  const g = groupName.toLowerCase();
  const m = model.toLowerCase();
  if (m.includes('claude') && g.includes('claude')) return true;
  if (m.includes('gemini') && g.includes('gemini')) return true;
  if ((m.includes('gpt') || m.includes('codex')) && (g.includes('gpt') || g.includes('openai'))) return true;
  return false;
}

function extractWindow(
  usage: AntigravityUsage,
  kind: '5h' | 'weekly',
  preferredModel?: string,
): { pct: number | null; resetAt: number | null } {
  const candidates: Array<{ groupName: string; pct: number; resetAt: number | null }> = [];
  for (const group of usage.groups) {
    for (const win of group.windows) {
      if (win.window === kind) {
        const pct = Math.max(0, Math.min(100, Math.round(win.remainingFraction * 1000) / 10));
        candidates.push({ groupName: group.name, pct, resetAt: win.resetAt });
      }
    }
  }
  if (!candidates.length) return { pct: null, resetAt: null };
  // Prefer the group corresponding to the latest active model, falling back to the
  // lowest remaining quota group so active depletion & low_quota are never masked.
  const preferred = preferredModel
    ? candidates.find(c => matchesModelGroup(c.groupName, preferredModel))
    : undefined;
  if (preferred) return { pct: preferred.pct, resetAt: preferred.resetAt };
  let lowest = candidates[0]!;
  for (let i = 1; i < candidates.length; i++) {
    if (candidates[i]!.pct < lowest.pct) lowest = candidates[i]!;
  }
  return { pct: lowest.pct, resetAt: lowest.resetAt };
}

function parseJsonlSamples(raw: string, cutoff: number): QuotaBurnSample[] {
  const loaded: QuotaBurnSample[] = [];
  for (const line of raw.split('\n')) {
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
  return loaded.slice(-MAX_SAMPLES);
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
  private lastTurnModel: string | undefined;
  private sampleTimer: ReturnType<typeof setInterval> | undefined;
  private followupTimer: ReturnType<typeof setTimeout> | undefined;
  private writeChain: Promise<void> = Promise.resolve();
  private summaryCache: { computedAt: number; version: number; value: AntigravityBurnSummary } | undefined;
  private sampleVersion = 0;
  private closed = false;
  private loaded = false;

  constructor(options: { homeDirectory: string; now?: () => number }) {
    this.filePath = join(options.homeDirectory, 'data', 'quota-burn-samples.jsonl');
    this.nowFn = options.now ?? Date.now;
  }

  private ensureLoadedSync() {
    if (this.loaded) return;
    this.loaded = true;
    if (!existsSync(this.filePath)) return;
    try {
      const cutoff = this.nowFn() - RETENTION_MS;
      this.samples = parseJsonlSamples(readFileSync(this.filePath, 'utf8'), cutoff);
      this.sampleVersion += 1;
    } catch { /* start fresh */ }
  }

  async loadAsync(): Promise<void> {
    if (this.loaded) return;
    try {
      const raw = await readFile(this.filePath, 'utf8');
      if (!this.loaded) {
        const cutoff = this.nowFn() - RETENTION_MS;
        this.samples = parseJsonlSamples(raw, cutoff);
        this.loaded = true;
        this.sampleVersion += 1;
      }
    } catch {
      this.loaded = true;
    }
  }

  recordTurnUsage(usage: { inputTokens?: number; outputTokens?: number; cacheReadTokens?: number; model?: string }) {
    this.pendingTurns += 1;
    this.pendingWeightedTokens += computeWeightedTokens(
      usage.inputTokens ?? 0,
      usage.outputTokens ?? 0,
      usage.cacheReadTokens ?? 0,
    );
    if (usage.model) this.lastTurnModel = usage.model;
  }

  getSummary(): AntigravityBurnSummary {
    this.ensureLoadedSync();
    const now = this.nowFn();
    if (
      this.summaryCache
      && this.summaryCache.version === this.sampleVersion
      && now - this.summaryCache.computedAt < SUMMARY_CACHE_TTL_MS
    ) {
      return this.summaryCache.value;
    }
    const value = computeAntigravityBurnSummary(this.samples, now);
    this.summaryCache = { computedAt: now, version: this.sampleVersion, value };
    return value;
  }

  recordUsageSample(usage: AntigravityUsage): Promise<AntigravityBurnSummary> {
    const run = async (): Promise<AntigravityBurnSummary> => {
      await this.loadAsync();
      const w5 = extractWindow(usage, '5h', this.lastTurnModel);
      const ww = extractWindow(usage, 'weekly', this.lastTurnModel);
      const turns = this.pendingTurns;
      const weightedTokens = this.pendingWeightedTokens;
      const sample: QuotaBurnSample = {
        ts: usage.sampledAt || this.nowFn(),
        window5hPct: w5.pct,
        windowWeeklyPct: ww.pct,
        resetAt5h: w5.resetAt,
        resetAtWeekly: ww.resetAt,
        turns,
        weightedTokens,
      };

      const cutoff = this.nowFn() - RETENTION_MS;
      const nextSamples = [...this.samples, sample];
      const needsCompact = nextSamples.length > MAX_SAMPLES || (nextSamples[0] !== undefined && nextSamples[0].ts < cutoff);
      await mkdir(dirname(this.filePath), { recursive: true, mode: 0o700 });
      if (needsCompact) {
        const compacted = nextSamples.filter(s => s.ts >= cutoff).slice(-MAX_SAMPLES);
        const temp = join(dirname(this.filePath), `.quota-burn.${randomUUID()}.tmp`);
        try {
          const content = compacted.map(s => JSON.stringify(s)).join('\n') + (compacted.length ? '\n' : '');
          await writeFile(temp, content, { encoding: 'utf8', mode: 0o600 });
          await rename(temp, this.filePath);
        } catch (error) {
          await rm(temp, { force: true }).catch(() => undefined);
          throw error;
        }
        this.samples = compacted;
      } else {
        await appendFile(this.filePath, `${JSON.stringify(sample)}\n`, { encoding: 'utf8', mode: 0o600 });
        this.samples = nextSamples;
      }
      // Subtract only the deltas persisted in this write so concurrent turns are preserved.
      this.pendingTurns = Math.max(0, this.pendingTurns - turns);
      this.pendingWeightedTokens = Math.max(0, this.pendingWeightedTokens - weightedTokens);
      this.sampleVersion += 1;
      const summary = computeAntigravityBurnSummary(this.samples, this.nowFn());
      this.summaryCache = { computedAt: this.nowFn(), version: this.sampleVersion, value: summary };
      return summary;
    };
    const next = this.writeChain.catch(() => undefined).then(run);
    this.writeChain = next.then(() => undefined, () => undefined);
    return next;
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
    void this.loadAsync().catch(() => undefined);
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
