/**
 * Deterministic test harness helpers (fixed clock & port-free assertion helpers)
 * (TST-04, TST-06, TST-08, TST-10, TST-11, TST-13).
 */

export function createDeterministicClock(startMs = 1_700_000_000_000) {
  let current = startMs;
  return {
    now: () => current,
    advance: (deltaMs) => {
      current += deltaMs;
      return current;
    },
  };
}
