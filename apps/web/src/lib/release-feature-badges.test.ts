import assert from 'node:assert/strict';
import test from 'node:test';
import {
  CONTEXT_MENU_RELEASE_FEATURES,
  isNewContextMenuFeature,
  isRecentReleaseVersion,
  parseSemver,
} from './release-feature-badges.js';

test('parseSemver parses valid semver strings with optional v prefix and prerelease', () => {
  assert.deepEqual(parseSemver('1.0.3'), { major: 1, minor: 0, patch: 3 });
  assert.deepEqual(parseSemver('v1.2.4-rc.1'), { major: 1, minor: 2, patch: 4 });
  assert.equal(parseSemver('invalid'), null);
});

test('isRecentReleaseVersion highlights only features from the latest 1-2 releases', () => {
  assert.equal(isRecentReleaseVersion('1.0.3', '1.0.3', 2), true);
  assert.equal(isRecentReleaseVersion('1.0.2', '1.0.3', 2), true);
  assert.equal(isRecentReleaseVersion('1.0.1', '1.0.3', 2), false);
  assert.equal(isRecentReleaseVersion('1.0.0', '1.0.3', 2), false);

  assert.equal(isRecentReleaseVersion('1.0.2', '1.0.4', 2), false);
  assert.equal(isRecentReleaseVersion('1.0.3', '1.0.4', 2), true);
  assert.equal(isRecentReleaseVersion('1.0.3', '1.0.5', 2), false);

  assert.equal(isRecentReleaseVersion('1.0.4', '1.0.3', 2), false);

  assert.equal(isRecentReleaseVersion('1.0.3', '1.1.0', 2), true);
  assert.equal(isRecentReleaseVersion('1.0.3', '1.1.1', 2), false);
});

test('isNewContextMenuFeature uses the feature registry cleanly', () => {
  assert.equal(isNewContextMenuFeature('moderator-control-center', '1.0.3'), true);
  assert.equal(isNewContextMenuFeature('multi-session-switcher', '1.0.3'), true);
  assert.equal(isNewContextMenuFeature('multi-session-switcher', '1.0.4'), false);
  assert.equal(isNewContextMenuFeature('moderator-control-center', '1.0.5'), false);
  assert.ok(Object.keys(CONTEXT_MENU_RELEASE_FEATURES).length >= 5);
});
