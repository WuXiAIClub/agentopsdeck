export const GEMINI_QUOTA_GROUP_NAME = 'Gemini Models';
export const LOW_QUOTA_THRESHOLD = 0.2;

export function resolveQuotaSampleGroupIndex(groups: readonly { name: string }[]): number {
  if (!groups.length) return -1;
  const geminiIndex = groups.findIndex(group => group.name === GEMINI_QUOTA_GROUP_NAME);
  return geminiIndex >= 0 ? geminiIndex : 0;
}

export function isLowQuotaFraction(remainingFraction: number): boolean {
  return remainingFraction <= LOW_QUOTA_THRESHOLD;
}

export function isEmptyQuotaFraction(remainingFraction: number): boolean {
  return remainingFraction <= 0;
}

export function formatQuotaResetRelative(
  resetAt: number,
  now: number,
  t: (key: string, params?: Record<string, string | number>) => string,
): string {
  const remainingMs = resetAt - now;
  if (!Number.isFinite(remainingMs) || remainingMs <= 0) {
    return t('Resetting soon');
  }
  if (remainingMs < 60_000) {
    return t('In less than 1 min');
  }
  const totalMinutes = Math.round(remainingMs / 60_000);
  if (totalMinutes < 60) {
    return t('In {minutes}m', { minutes: Math.max(1, totalMinutes) });
  }
  if (totalMinutes < 24 * 60) {
    const hours = Math.floor(totalMinutes / 60);
    const minutes = totalMinutes % 60;
    return minutes > 0
      ? t('In {hours}h {minutes}m', { hours, minutes })
      : t('In {hours}h', { hours });
  }
  const totalHours = Math.round(remainingMs / 3_600_000);
  const days = Math.floor(totalHours / 24);
  const hours = totalHours % 24;
  return hours > 0
    ? t('In {days}d {hours}h', { days, hours })
    : t('In {days}d', { days });
}
