export type AntigravityQuotaWaitState = {
  kind?: 'rate_limit' | 'weekly_reserve';
  retryAt: number;
  retryAfterMs: number;
  detectedAt: number;
  reason: string;
  rawDuration?: string;
  autoRetry: boolean;
};

const MIN_QUOTA_WAIT_MS = 1_000;
const MAX_QUOTA_WAIT_MS = 48 * 60 * 60 * 1_000;
const MAX_QUOTA_TEXT_LEN = 4_096;
const MAX_DURATION_INPUT_LEN = 128;

const QUOTA_SIGNALS = [
  'quota reached',
  'individual quota',
  'rate limit',
  'rate limited',
  'usage limit',
  'limit reached',
  'too many requests',
] as const;

const DURATION_PREFIXES = [
  'resets in ',
  'reset in ',
  'retry in ',
  'retry after ',
  'try again in ',
  'available in ',
] as const;

const UNIT_MULTIPLIERS: ReadonlyArray<readonly [string, number]> = [
  ['days', 86_400_000],
  ['day', 86_400_000],
  ['d', 86_400_000],
  ['hours', 3_600_000],
  ['hour', 3_600_000],
  ['hrs', 3_600_000],
  ['hr', 3_600_000],
  ['h', 3_600_000],
  ['minutes', 60_000],
  ['minute', 60_000],
  ['mins', 60_000],
  ['min', 60_000],
  ['m', 60_000],
  ['seconds', 1_000],
  ['second', 1_000],
  ['secs', 1_000],
  ['sec', 1_000],
  ['s', 1_000],
];

function isAsciiDigit(code: number): boolean {
  return code >= 48 && code <= 57;
}

function isAsciiLetter(code: number): boolean {
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
}

function isWhitespace(code: number): boolean {
  return code === 32 || code === 9 || code === 10 || code === 13 || code === 12 || code === 11;
}

function collapseWhitespaceLower(input: string): string {
  const out: string[] = [];
  let pendingSpace = false;
  for (let i = 0; i < input.length; i += 1) {
    const code = input.charCodeAt(i);
    if (isWhitespace(code)) {
      if (out.length > 0) pendingSpace = true;
    } else {
      if (pendingSpace) {
        out.push(' ');
        pendingSpace = false;
      }
      out.push(input[i]!.toLowerCase());
    }
  }
  return out.join('');
}

function scanDurationPrefix(input: string): { totalMs: number; rawDuration: string } | undefined {
  const bounded = input.slice(0, MAX_DURATION_INPUT_LEN);
  let i = 0;
  let totalMs = 0;
  let firstStart = -1;
  let lastEnd = -1;

  while (i < bounded.length) {
    while (i < bounded.length && isWhitespace(bounded.charCodeAt(i))) i += 1;
    const numStart = i;
    while (i < bounded.length && isAsciiDigit(bounded.charCodeAt(i))) i += 1;
    if (i === numStart) break;
    const amount = Number(bounded.slice(numStart, i));
    if (!Number.isFinite(amount) || amount < 0) break;

    while (i < bounded.length && isWhitespace(bounded.charCodeAt(i))) i += 1;
    const unitStart = i;
    while (i < bounded.length && isAsciiLetter(bounded.charCodeAt(i))) i += 1;
    if (i === unitStart) break;

    const unitToken = bounded.slice(unitStart, i).toLowerCase();
    const matchedUnit = UNIT_MULTIPLIERS.find(([unit]) => unit === unitToken);
    if (!matchedUnit) break;

    totalMs += amount * matchedUnit[1];
    if (firstStart === -1) firstStart = numStart;
    lastEnd = i;
  }

  if (firstStart === -1 || lastEnd <= firstStart || totalMs <= 0) return undefined;
  return {
    totalMs: Math.max(MIN_QUOTA_WAIT_MS, Math.min(MAX_QUOTA_WAIT_MS, Math.round(totalMs))),
    rawDuration: bounded.slice(firstStart, lastEnd).trim(),
  };
}

export function parseQuotaDurationMs(raw: string): number | undefined {
  if (!raw || typeof raw !== 'string') return undefined;
  return scanDurationPrefix(raw)?.totalMs;
}

/** Parses Antigravity quota-reached notices such as:
 * "⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 3h9m53s."
 */
export function parseAntigravityQuotaWait(
  text: string | undefined,
  now = Date.now(),
): AntigravityQuotaWaitState | undefined {
  if (!text || typeof text !== 'string') return undefined;
  const normalized = collapseWhitespaceLower(text.slice(0, MAX_QUOTA_TEXT_LEN));
  if (!QUOTA_SIGNALS.some(signal => normalized.includes(signal))) return undefined;

  let earliestIndex = -1;
  let matchedPrefixLen = 0;
  for (const prefix of DURATION_PREFIXES) {
    const idx = normalized.indexOf(prefix);
    if (idx !== -1 && (earliestIndex === -1 || idx < earliestIndex)) {
      earliestIndex = idx;
      matchedPrefixLen = prefix.length;
    }
  }
  if (earliestIndex === -1) return undefined;

  const scanned = scanDurationPrefix(normalized.slice(earliestIndex + matchedPrefixLen));
  if (!scanned) return undefined;

  const detectedAt = Number.isSafeInteger(now) && now >= 0 ? now : Date.now();
  return {
    retryAt: detectedAt + scanned.totalMs,
    retryAfterMs: scanned.totalMs,
    detectedAt,
    reason: `Individual quota reached · resets in ${scanned.rawDuration}`,
    rawDuration: scanned.rawDuration,
    autoRetry: true,
  };
}

export function formatQuotaCountdown(remainingMs: number): string {
  const safe = Math.max(0, Math.ceil(remainingMs / 1_000));
  const days = Math.floor(safe / 86_400);
  const hours = Math.floor((safe % 86_400) / 3_600);
  const minutes = Math.floor((safe % 3_600) / 60);
  const seconds = safe % 60;
  const pad = (n: number) => String(n).padStart(2, '0');
  if (days > 0) return `${days}d ${hours}h ${pad(minutes)}m`;
  if (hours > 0) return `${hours}h ${pad(minutes)}m ${pad(seconds)}s`;
  if (minutes > 0) return `${minutes}m ${pad(seconds)}s`;
  return `${seconds}s`;
}
