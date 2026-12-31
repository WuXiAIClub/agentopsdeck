import { createHash } from 'node:crypto';
import type { Context } from 'hono';

function normalizeTag(tag: string): string {
  const trimmed = tag.trim();
  return trimmed.startsWith('W/') ? trimmed.slice(2).trim() : trimmed;
}

export function matchesIfNoneMatch(header: string | undefined, etag: string): boolean {
  if (!header) return false;
  const target = normalizeTag(etag);
  for (const part of header.split(',')) {
    const candidate = part.trim();
    if (candidate === '*' || normalizeTag(candidate) === target) return true;
  }
  return false;
}

export function computeJsonEtag(serialized: string): string {
  return `"${createHash('sha256').update(serialized).digest('hex').slice(0, 32)}"`;
}

/**
 * Respond with JSON + strong SHA-256 ETag, returning 304 Not Modified with no
 * body when the caller's `If-None-Match` matches. Leaves `Cache-Control` as set
 * by route middleware (`no-store`) so shared caches never persist private data.
 */
export function conditionalJson(c: Context, payload: unknown): Response {
  const serialized = JSON.stringify(payload);
  const etag = computeJsonEtag(serialized);
  c.header('ETag', etag);
  if (matchesIfNoneMatch(c.req.header('if-none-match'), etag)) {
    return c.body(null, 304);
  }
  return c.body(serialized, 200, { 'Content-Type': 'application/json; charset=utf-8' });
}
