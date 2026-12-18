// Coalesce only concurrent reads. Never retain a completed page or share a write.
export function mountedReads<T>() {
  type Entry = { controller: AbortController; result: Promise<T>; count: number };
  const pending = new Map<string, Entry>();
  return (key: string, signal: AbortSignal, fetch: (signal: AbortSignal) => Promise<T>) => {
    signal.throwIfAborted();
    let current = pending.get(key);
    if (!current) {
      const controller = new AbortController();
      const result = Promise.resolve().then(() => {
        controller.signal.throwIfAborted();
        return fetch(controller.signal);
      }).finally(() => {
        if (pending.get(key)?.controller === controller) pending.delete(key);
      });
      current = { controller, result, count: 0 };
      pending.set(key, current);
    }
    const entry = current;
    entry.count++;
    return new Promise<T>((resolve, reject) => {
      let released = false;
      function release() {
        if (released) return;
        released = true;
        signal.removeEventListener('abort', cancel);
        if (--entry.count === 0 && pending.get(key) === entry) {
          pending.delete(key);
          entry.controller.abort();
        }
      }
      function cancel() { release(); reject(signal.reason); }
      signal.addEventListener('abort', cancel, { once: true });
      entry.result.then(value => { release(); resolve(value); }, error => { release(); reject(error); });
    });
  };
}
