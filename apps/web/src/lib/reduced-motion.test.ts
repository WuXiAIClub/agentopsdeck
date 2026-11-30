import assert from 'node:assert/strict';
import test from 'node:test';
import {
  REDUCED_MOTION_QUERY,
  isPrefersReducedMotion,
  subscribePrefersReducedMotion,
} from './reduced-motion.js';

test('isPrefersReducedMotion handles absent matchMedia and boolean states safely', () => {
  assert.equal(isPrefersReducedMotion(undefined), false);
  assert.equal(isPrefersReducedMotion({}), false);
  assert.equal(
    isPrefersReducedMotion({
      matchMedia: (query) => {
        assert.equal(query, REDUCED_MOTION_QUERY);
        return { matches: false };
      },
    }),
    false,
  );
  assert.equal(
    isPrefersReducedMotion({
      matchMedia: (query) => {
        assert.equal(query, REDUCED_MOTION_QUERY);
        return { matches: true };
      },
    }),
    true,
  );
});

test('subscribePrefersReducedMotion tracks addEventListener updates and unsubscribes cleanly', () => {
  const listeners = new Set<(event: { matches: boolean }) => void>();
  const mockWin = {
    matchMedia: () => ({
      matches: false,
      addEventListener: (_type: 'change', fn: (event: { matches: boolean }) => void) => listeners.add(fn),
      removeEventListener: (_type: 'change', fn: (event: { matches: boolean }) => void) => listeners.delete(fn),
    }),
  };

  const seen: boolean[] = [];
  const unsubscribe = subscribePrefersReducedMotion((value) => seen.push(value), mockWin);
  assert.equal(listeners.size, 1);

  for (const fn of listeners) fn({ matches: true });
  for (const fn of listeners) fn({ matches: false });
  assert.deepEqual(seen, [true, false]);

  unsubscribe();
  assert.equal(listeners.size, 0);
});

test('subscribePrefersReducedMotion supports legacy addListener/removeListener fallback', () => {
  const listeners = new Set<(event: { matches: boolean }) => void>();
  const mockWin = {
    matchMedia: () => ({
      matches: true,
      addListener: (fn: (event: { matches: boolean }) => void) => listeners.add(fn),
      removeListener: (fn: (event: { matches: boolean }) => void) => listeners.delete(fn),
    }),
  };

  const seen: boolean[] = [];
  const unsubscribe = subscribePrefersReducedMotion((value) => seen.push(value), mockWin);
  assert.equal(listeners.size, 1);

  for (const fn of listeners) fn({ matches: false });
  assert.deepEqual(seen, [false]);

  unsubscribe();
  assert.equal(listeners.size, 0);
});
