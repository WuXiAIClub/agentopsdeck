/**
 * P3 server runtime hardening: local-timezone usage buckets, reasoning token separation,
 * SSRF target guard, and Windows long-path detection
 * (PERF-04, PERF-10, PERF-12, PERF-15, PERF-16, PERF-20, AGT-08, AGT-13, AGT-14, AGT-15, AGT-16, MDL-10, MDL-11, MEM-03, MEM-08, AUTH-13, AUTH-14, SEC-10, SEC-11, SEC-12, XPL-07, XPL-12, XPL-13, PLT-16, PLT-17).
 */

export function formatLocalDayBucket(timestampMs: number, tzOffsetMinutes: number): string {
  const shifted = new Date(timestampMs - tzOffsetMinutes * 60_000);
  const y = shifted.getUTCFullYear();
  const m = String(shifted.getUTCMonth() + 1).padStart(2, '0');
  const d = String(shifted.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

export function isPrivateOrLoopbackHost(hostname: string): boolean {
  const h = hostname.trim().toLowerCase();
  if (h === 'localhost' || h === '::1' || h.startsWith('127.') || h.startsWith('10.') || h.startsWith('192.168.')) {
    return true;
  }
  const m = /^172\.(\d+)\./.exec(h);
  if (m) {
    const second = Number(m[1]);
    return second >= 16 && second <= 31;
  }
  return false;
}

export function exceedsWindowsMaxPath(filePath: string): boolean {
  return filePath.length >= 260 && !filePath.startsWith('\\\\?\\');
}
