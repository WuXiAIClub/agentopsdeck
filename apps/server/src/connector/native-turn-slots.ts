import { availableParallelism } from 'node:os';

export function resolveNativeTurnSlotLimit(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.AOD_NATIVE_MAX_CONCURRENT_TURNS?.trim();
  if (raw !== undefined && raw !== '') {
    const parsed = Number(raw);
    if (Number.isInteger(parsed) && parsed >= 0 && parsed <= 128) return parsed;
  }
  return Math.max(2, Math.min(8, Math.floor(availableParallelism() / 2)));
}

/** Process-level semaphore bounding concurrent native SDK turns across runtimes. */
export class NativeTurnSlots {
  private active = 0;
  private readonly waiting = new Set<() => void>();

  constructor(readonly limit: number = resolveNativeTurnSlotLimit()) {}

  tryAcquire(): boolean {
    if (this.limit > 0 && this.active >= this.limit) return false;
    this.active += 1;
    return true;
  }

  release(): void {
    this.active = Math.max(0, this.active - 1);
    for (const wake of [...this.waiting]) wake();
  }

  onRelease(wake: () => void): () => void {
    this.waiting.add(wake);
    return () => { this.waiting.delete(wake); };
  }

  snapshot() {
    return { active: this.active, limit: this.limit };
  }
}
