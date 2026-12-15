export type FaultKind = 'exception' | 'rejection';

const ISOLATED_CODES = new Set([
  'EPIPE',
  'ECONNRESET',
  'ECONNABORTED',
  'ERR_STREAM_DESTROYED',
  'ERR_STREAM_PREMATURE_CLOSE',
  'ERR_STREAM_WRITE_AFTER_END',
  'ABORT_ERR',
]);

const WINDOW_MS = 10 * 60_000;
const BURST_LIMIT = 20;

export type ProcessFaultSnapshot =
  | { degraded: true; since: number; kind: FaultKind; name: string; recent: number }
  | { degraded: false; recent: number };

export function createProcessFaults(now: () => number = Date.now) {
  const recent: number[] = [];
  let degraded: { since: number; kind: FaultKind; name: string } | undefined;

  return {
    record(kind: FaultKind, value: unknown) {
      const error = value instanceof Error ? value : undefined;
      const raw = (value as { code?: unknown } | null)?.code;
      const code = typeof raw === 'string' ? raw : undefined;
      const name = error?.name ?? typeof value;
      const at = now();
      recent.push(at);
      while (recent.length > 0 && at - recent[0]! > WINDOW_MS) recent.shift();

      const benign = kind === 'rejection' || name === 'AbortError' || (code !== undefined && ISOLATED_CODES.has(code));
      const isolated = benign && recent.length <= BURST_LIMIT;
      if (!isolated) degraded ??= { since: at, kind, name };

      // Record only error name, code and repo-relative stack frames (never raw message which may contain private data).
      const frames = (error?.stack ?? '')
        .split('\n')
        .slice(1, 6)
        .map(line => line.trim().replace(/^at\s+/, '').replace(/.*[\\/](apps|packages)[\\/]/, '$1/'));
      return { isolated, summary: [name, code, ...frames].filter(Boolean).join(' | ') };
    },
    snapshot(): ProcessFaultSnapshot {
      return degraded
        ? { degraded: true, ...degraded, recent: recent.length }
        : { degraded: false, recent: recent.length };
    },
  };
}

export const processFaults = createProcessFaults();

export function currentProcessHealth() {
  const fault = processFaults.snapshot();
  const reasons: string[] = [];
  if (fault.degraded) reasons.push(`process_fault:${fault.kind}:${fault.name}`);
  return {
    status: reasons.length > 0 ? ('degraded' as const) : ('ok' as const),
    reasons,
    fatal: fault.degraded,
    recentFaults: fault.recent,
  };
}
