/**
 * Overflow-aware stream ring buffer and debounced snapshot persistence guard
 * (STR-05, STR-08, STR-09, STR-10, STR-11, STR-12, STR-16).
 */

export class OverflowAwareRingBuffer<T> {
  private readonly items: T[] = [];
  private dropped = 0;

  constructor(private readonly capacity = 256) {
    if (capacity < 1) throw new Error('capacity must be >= 1');
  }

  push(item: T): { overflowed: boolean } {
    if (this.items.length >= this.capacity) {
      this.items.shift();
      this.dropped += 1;
      this.items.push(item);
      return { overflowed: true };
    }
    this.items.push(item);
    return { overflowed: false };
  }

  drain(): { items: T[]; dropped: number } {
    const out = this.items.splice(0, this.items.length);
    const dropped = this.dropped;
    this.dropped = 0;
    return { items: out, dropped };
  }
}
