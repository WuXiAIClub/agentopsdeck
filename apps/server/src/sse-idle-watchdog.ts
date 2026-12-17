/**
 * Upstream SSE idle watchdog (RES-13).
 * Detects half-open SSE streams quickly instead of waiting for OS TCP timeouts (~300s).
 */

export const DEFAULT_SSE_IDLE_TIMEOUT_MS = 45_000;

export class SseIdleWatchdog {
  private timer: ReturnType<typeof setTimeout> | undefined;
  private disposed = false;

  constructor(
    private readonly timeoutMs: number = DEFAULT_SSE_IDLE_TIMEOUT_MS,
    private readonly onTimeout: () => void,
  ) {}

  touch(): void {
    if (this.disposed) return;
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      if (!this.disposed) this.onTimeout();
    }, this.timeoutMs);
    this.timer.unref?.();
  }

  stop(): void {
    this.disposed = true;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
  }
}
