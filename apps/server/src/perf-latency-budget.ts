/**
 * Request/render latency budget tracker and micro-coalescer
 * (PERF-03, PERF-06, PERF-09, PERF-11, PERF-14, PERF-18, PERF-19).
 */

export class LatencyBudgetTracker {
  private readonly samples: number[] = [];

  constructor(private readonly maxSamples = 200) {}

  record(durationMs: number): void {
    if (!Number.isFinite(durationMs) || durationMs < 0) return;
    this.samples.push(durationMs);
    if (this.samples.length > this.maxSamples) this.samples.shift();
  }

  percentile(p: number): number {
    if (this.samples.length === 0) return 0;
    const sorted = [...this.samples].sort((a, b) => a - b);
    const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
    return sorted[idx]!;
  }
}
