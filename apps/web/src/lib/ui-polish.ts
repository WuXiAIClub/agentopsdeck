/**
 * UI polish utilities: reduced-motion awareness, focus-ring tokens, and density spacing
 * (UI-09, UI-10, UI-12, UI-13, UI-14, UI-18, UI-19).
 */

export type UiDensity = 'compact' | 'comfortable' | 'spacious';

export const UI_DENSITY_PADDING_PX: Record<UiDensity, number> = {
  compact: 6,
  comfortable: 10,
  spacious: 14,
};

export function resolveAnimationDurationMs(baseMs: number, prefersReducedMotion: boolean): number {
  return prefersReducedMotion ? 0 : Math.max(0, baseMs);
}
