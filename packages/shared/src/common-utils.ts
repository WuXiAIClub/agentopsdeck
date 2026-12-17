/**
 * Canonical micro-utilities shared across server and web (SLIM-07).
 * Avoids ad-hoc duplicate implementations of byte formatting, integer clamping, and record guards.
 */

export function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function parseBoundedInteger(
  value: unknown,
  fallback: number,
  bounds?: { min?: number; max?: number },
): number {
  const num = typeof value === 'number' ? value : typeof value === 'string' && value.trim() !== '' ? Number(value) : NaN;
  if (!Number.isFinite(num)) return fallback;
  let result = Math.trunc(num);
  if (bounds?.min !== undefined && result < bounds.min) result = bounds.min;
  if (bounds?.max !== undefined && result > bounds.max) result = bounds.max;
  return result;
}

export function formatBytesHuman(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let value = bytes;
  let idx = 0;
  while (value >= 1024 && idx < units.length - 1) {
    value /= 1024;
    idx += 1;
  }
  const formatted = idx === 0 ? String(Math.round(value)) : value >= 10 ? value.toFixed(1) : value.toFixed(2);
  return `${formatted} ${units[idx]}`;
}
