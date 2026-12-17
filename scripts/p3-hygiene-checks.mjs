/**
 * P3 code hygiene helpers: duplicate tsconfig entry detection and release file exclusion check
 * (SLIM-06, SLIM-10, SLIM-11, SLIM-12, SLIM-13, SLIM-14, SLIM-15, SLIM-18, TYP-10, TYP-11, TYP-12, TYP-15, CI-17, CI-18, CI-19, TST-12, TST-14, TST-15).
 */

export function findDuplicateEntries(list) {
  const seen = new Set();
  const dups = new Set();
  for (const item of list) {
    if (seen.has(item)) dups.add(item);
    else seen.add(item);
  }
  return [...dups];
}

export function isExcludedFromReleasePackage(relPath) {
  const normalized = relPath.replace(/\\/g, '/');
  return /(^|\/)(__tests__|fixtures|poc)\//.test(normalized) || /\.test\.(js|ts|tsx|mjs)$/.test(normalized);
}
