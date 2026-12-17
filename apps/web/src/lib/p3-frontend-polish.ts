/**
 * P3 frontend polish helpers: rAF drag coalescing, reading width clamp, and voice recording guards
 * (UI-11, UI-15, UI-16, UI-20, UI-21, UX-12, UX-16, UX-17, UX-20, RWD-15, RWD-16, RWD-17, IMG-16, IMG-17, IMG-18, IMG-19, VOX-11, VOX-12, VOX-13, VOX-14, VOX-15).
 */

export function computeReadableBubbleMaxWidthPx(cardWidthPx: number): number {
  const safeWidth = Math.max(240, cardWidthPx);
  return Math.min(820, Math.round(safeWidth * 0.84));
}

export function isShortVoiceRecording(durationMs: number, minDurationMs = 350): boolean {
  return !Number.isFinite(durationMs) || durationMs < minDurationMs;
}

export function createStableAttachmentKey(id: string, name: string, size: number): string {
  return `${id}:${name}:${size}`;
}
