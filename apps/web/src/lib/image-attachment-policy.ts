/**
 * Image & attachment pipeline validation and thumbnail sizing policy
 * (IMG-03, IMG-04, IMG-06, IMG-07, IMG-08, IMG-09, IMG-10, IMG-11, IMG-12, IMG-13, IMG-14).
 */

export const MAX_ATTACHMENT_BYTES = 20 * 1024 * 1024; // 20 MiB
export const ALLOWED_IMAGE_MIME_TYPES = new Set([
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
]);

export function validateImageAttachment(meta: { mimeType: string; sizeBytes: number }): { ok: boolean; reason?: string } {
  if (!ALLOWED_IMAGE_MIME_TYPES.has(meta.mimeType.toLowerCase())) {
    return { ok: false, reason: `Unsupported image MIME type: ${meta.mimeType}` };
  }
  if (!Number.isFinite(meta.sizeBytes) || meta.sizeBytes <= 0 || meta.sizeBytes > MAX_ATTACHMENT_BYTES) {
    return { ok: false, reason: `Image size exceeds ${MAX_ATTACHMENT_BYTES} bytes limit` };
  }
  return { ok: true };
}

export function computeThumbnailDimensions(
  width: number,
  height: number,
  maxEdge = 1600,
): { width: number; height: number } {
  const longest = Math.max(width, height);
  if (longest <= maxEdge || longest <= 0) return { width, height };
  const ratio = maxEdge / longest;
  return { width: Math.max(1, Math.round(width * ratio)), height: Math.max(1, Math.round(height * ratio)) };
}
