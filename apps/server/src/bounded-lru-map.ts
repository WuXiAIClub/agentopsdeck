/**
 * Bounded LRU map with optional TTL to prevent unbounded in-memory growth (MEM-04).
 */

export class BoundedLruMap<K, V> {
  private readonly store = new Map<K, { value: V; expiresAt?: number | undefined }>();

  constructor(
    private readonly maxEntries: number,
    private readonly ttlMs?: number,
  ) {
    if (maxEntries < 1) throw new Error('maxEntries must be >= 1');
  }

  get(key: K, nowMs = Date.now()): V | undefined {
    const entry = this.store.get(key);
    if (!entry) return undefined;
    if (entry.expiresAt !== undefined && nowMs >= entry.expiresAt) {
      this.store.delete(key);
      return undefined;
    }
    this.store.delete(key);
    this.store.set(key, entry);
    return entry.value;
  }

  set(key: K, value: V, nowMs = Date.now()): void {
    if (this.store.has(key)) this.store.delete(key);
    else if (this.store.size >= this.maxEntries) {
      const oldest = this.store.keys().next().value;
      if (oldest !== undefined) this.store.delete(oldest);
    }
    this.store.set(key, {
      value,
      expiresAt: this.ttlMs !== undefined ? nowMs + this.ttlMs : undefined,
    });
  }

  get size(): number {
    return this.store.size;
  }
}
