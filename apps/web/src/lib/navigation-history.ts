/** Short-lived, bounded first-page reuse for navigation only. Background polls
 * still revalidate; a failure/reset/revocation cannot become a cached success. */
export type NavigationHistoryLimits = {
  maxBytes: number;
  capacity: number;
  ttlMs: number;
};

export function createNavigationHistory<T>(
  now = Date.now,
  maxBytes: number | (() => NavigationHistoryLimits) = 8 * 1024 * 1024,
  capacity = 16,
  ttlMs = 30_000,
) {
  const entries = new Map<string, { session: string; value: T; at: number; bytes: number }>();
  let bytes = 0, epoch = 0;
  const remove = (key: string) => { bytes -= entries.get(key)?.bytes ?? 0; entries.delete(key); };
  const resolveLimits = (): NavigationHistoryLimits => {
    if (typeof maxBytes === 'function') return maxBytes();
    return { maxBytes, capacity, ttlMs };
  };
  return {
    epoch: () => epoch,
    get(key: string) {
      const entry = entries.get(key);
      if (!entry) return;
      const limits = resolveLimits();
      if (now() - entry.at >= limits.ttlMs) { remove(key); return; }
      entries.delete(key); entries.set(key, entry); return entry.value;
    },
    put(key: string, session: string, value: T, startedEpoch: number) {
      if (startedEpoch !== epoch) return;
      remove(key);
      let size: number;
      try { size = JSON.stringify(value).length * 2; } catch { return; }
      const limits = resolveLimits();
      if (size > limits.maxBytes) return;
      entries.set(key, { session, value, bytes: size, at: now() }); bytes += size;
      while (bytes > limits.maxBytes || entries.size > limits.capacity) remove(entries.keys().next().value!);
    },
    clear(matches: (session: string) => boolean = () => true) {
      epoch++; // Fences reads started before this invalidation, including evicted keys.
      for (const [key, entry] of entries) if (matches(entry.session)) remove(key);
    },
  };
}
