/**
 * Responsive geometry clamping, coarse-pointer target sizing, and keyboard offset helpers
 * (RWD-07, RWD-08, RWD-09, RWD-10, RWD-11, RWD-12, RWD-13, RWD-14).
 */

export interface WindowRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export function clampWindowRectToSurface(
  rect: WindowRect,
  surface: { width: number; height: number },
  minWidth = 280,
  minHeight = 200,
): WindowRect {
  const width = Math.min(surface.width, Math.max(Math.min(minWidth, surface.width), rect.width));
  const height = Math.min(surface.height, Math.max(Math.min(minHeight, surface.height), rect.height));
  const x = Math.max(0, Math.min(rect.x, Math.max(0, surface.width - width)));
  const y = Math.max(0, Math.min(rect.y, Math.max(0, surface.height - height)));
  return { x, y, width, height };
}

export function minHitTargetPx(coarsePointer: boolean): number {
  return coarsePointer ? 44 : 28;
}

export function computeKeyboardInsetPx(innerHeight: number, visualViewportHeight: number): number {
  return Math.max(0, Math.round(innerHeight - visualViewportHeight));
}
