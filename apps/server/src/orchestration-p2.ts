/**
 * Multi-agent orchestration concurrency slot and fan-out budget helpers
 * (ORC-09, ORC-10, ORC-11, ORC-12, ORC-13, ORC-16, ORC-17, ORC-19).
 */

export class OrchestrationSlotPool {
  private readonly active = new Set<string>();

  constructor(private readonly maxConcurrent: number = 4) {}

  acquire(taskId: string): boolean {
    if (this.active.has(taskId)) return true;
    if (this.active.size >= this.maxConcurrent) return false;
    this.active.add(taskId);
    return true;
  }

  release(taskId: string): void {
    this.active.delete(taskId);
  }

  get available(): number {
    return Math.max(0, this.maxConcurrent - this.active.size);
  }
}
