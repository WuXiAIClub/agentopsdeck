/**
 * CI & release helpers: semver preview ordering and flaky test summary formatting
 * (CI-08, CI-09, CI-10, CI-11, CI-12, CI-13, CI-15).
 */

export function compareSemverCore(a, b) {
  const pa = a.split('-')[0].split('.').map(Number);
  const pb = b.split('-')[0].split('.').map(Number);
  for (let i = 0; i < 3; i += 1) {
    const diff = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

export function isPreviewVersionAheadOfStable(previewVersion, stableVersion) {
  return compareSemverCore(previewVersion, stableVersion) > 0;
}
