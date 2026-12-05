type CacheBudget = {
  rootPrefix: string;
  maxSessions: number;
  maxBytes: number;
  protectedKeys?: ReadonlySet<string> | undefined;
};

/** Inspect current storage on every write, including other-tab edits. Only
 * decode message payloads when eviction actually needs their cachedAt ordering.
 * No persistent metadata index, new storage keys, or delayed writes. */
export function enforceCacheStorageBudget(store: Storage, budget: CacheBudget): void {
  try {
    const keys: string[] = [];
    for (let i = 0; i < store.length; i += 1) {
      const key = store.key(i);
      if (key?.startsWith(budget.rootPrefix)) keys.push(key);
    }
    const messages: Array<{ key: string; raw: string; bytes: number; cachedAt: number; protected: boolean }> = [];
    let totalBytes = 0;
    for (const key of keys) {
      const raw = store.getItem(key) ?? '';
      const bytes = (key.length + raw.length) * 2;
      totalBytes += bytes;
      if (/\.messages\.[^.]+$/.test(key)) {
        messages.push({ key, raw, bytes, cachedAt: 0, protected: Boolean(budget.protectedKeys?.has(key)) });
      }
    }
    if (messages.length <= budget.maxSessions && totalBytes <= budget.maxBytes) return;
    for (const entry of messages) {
      try {
        const cachedAt = JSON.parse(entry.raw)?.cachedAt;
        entry.cachedAt = typeof cachedAt === 'number' && Number.isFinite(cachedAt) ? cachedAt : 0;
      } catch { /* corrupt entries sort first */ }
    }
    const byEvictionOrder = (
      a: { protected: boolean; cachedAt: number },
      b: { protected: boolean; cachedAt: number },
    ) => {
      if (a.protected !== b.protected) return a.protected ? 1 : -1;
      return a.cachedAt - b.cachedAt;
    };
    if (messages.length > budget.maxSessions) {
      const overflow = [...messages].sort(byEvictionOrder)
        .slice(0, messages.length - budget.maxSessions);
      for (const entry of overflow) {
        try { store.removeItem(entry.key); totalBytes -= entry.bytes; } catch { /* best effort */ }
      }
    }
    if (totalBytes > budget.maxBytes) {
      const remaining = messages.filter(entry => store.getItem(entry.key) !== null)
        .sort(byEvictionOrder);
      for (const entry of remaining) {
        if (totalBytes <= budget.maxBytes) break;
        try { store.removeItem(entry.key); totalBytes -= entry.bytes; } catch { /* best effort */ }
      }
    }
  } catch { /* storage can become unavailable between calls */ }
}
