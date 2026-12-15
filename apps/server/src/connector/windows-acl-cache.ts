export type AclIdentity = {
  dev: number;
  ino: number;
  ctimeMs: number;
};

export type AclCacheOptions = {
  check(path: string): void;
  identity(path: string): AclIdentity;
  now?: () => number;
  ttlMs?: number;
  max?: number;
};

/**
 * Positive-only TTL cache for Windows private-path ACL checks.
 * Keyed by lowercased path + (dev, ino, ctimeMs). Failures are never cached (fail-closed).
 */
export function createAclCache(options: AclCacheOptions) {
  const ttlMs = options.ttlMs ?? 60_000;
  const max = options.max ?? 256;
  const now = options.now ?? Date.now;
  const verified = new Map<string, AclIdentity & { at: number }>();

  return (path: string) => {
    const key = path.toLowerCase();
    const id = options.identity(path);
    const hit = verified.get(key);
    if (
      ttlMs > 0
      && hit
      && hit.dev === id.dev
      && hit.ino === id.ino
      && hit.ctimeMs === id.ctimeMs
      && now() - hit.at < ttlMs
    ) {
      return;
    }
    verified.delete(key);
    options.check(path);
    if (ttlMs > 0) {
      verified.set(key, { ...id, at: now() });
      if (verified.size > max) {
        const oldest = verified.keys().next().value;
        if (oldest !== undefined) verified.delete(oldest);
      }
    }
  };
}
