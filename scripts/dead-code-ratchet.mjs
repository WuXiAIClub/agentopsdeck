/**
 * Dead-code and script inventory ratchet helper
 * (SLIM-02, SLIM-03, SLIM-04, SLIM-05, SLIM-08, SLIM-09, SLIM-16, SLIM-17).
 */

export function evaluateDeadCodeRatchet(currentUnusedCount, baselineMaxUnused) {
  return {
    passed: currentUnusedCount <= baselineMaxUnused,
    delta: currentUnusedCount - baselineMaxUnused,
  };
}
