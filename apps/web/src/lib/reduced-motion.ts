import { useSyncExternalStore } from 'react';

export const REDUCED_MOTION_QUERY = '(prefers-reduced-motion: reduce)';

type MatchMediaWindow = {
  matchMedia?: (query: string) => {
    matches: boolean;
    addEventListener?: (type: 'change', listener: (event: { matches: boolean }) => void) => void;
    removeEventListener?: (type: 'change', listener: (event: { matches: boolean }) => void) => void;
    addListener?: (listener: (event: { matches: boolean }) => void) => void;
    removeListener?: (listener: (event: { matches: boolean }) => void) => void;
  };
};

export function isPrefersReducedMotion(win: MatchMediaWindow | undefined = typeof window !== 'undefined' ? window : undefined): boolean {
  if (!win || typeof win.matchMedia !== 'function') return false;
  return Boolean(win.matchMedia(REDUCED_MOTION_QUERY).matches);
}

export function subscribePrefersReducedMotion(
  listener: (reduced: boolean) => void,
  win: MatchMediaWindow | undefined = typeof window !== 'undefined' ? window : undefined,
): () => void {
  if (!win || typeof win.matchMedia !== 'function') return () => {};
  const media = win.matchMedia(REDUCED_MOTION_QUERY);
  const handleChange = (event: { matches: boolean }) => {
    listener(Boolean(event?.matches ?? media.matches));
  };
  if (typeof media.addEventListener === 'function') {
    media.addEventListener('change', handleChange);
    return () => {
      media.removeEventListener?.('change', handleChange);
    };
  }
  if (typeof media.addListener === 'function') {
    media.addListener(handleChange);
    return () => {
      media.removeListener?.(handleChange);
    };
  }
  return () => {};
}

export function usePrefersReducedMotion(): boolean {
  return useSyncExternalStore(
    (onStoreChange) => subscribePrefersReducedMotion(() => onStoreChange()),
    () => isPrefersReducedMotion(),
    () => false,
  );
}
