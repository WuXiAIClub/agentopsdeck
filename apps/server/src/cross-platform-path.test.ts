import test from 'node:test';
import assert from 'node:assert/strict';
import { areSamePathIdentity, expandHomePrefix } from './cross-platform-path.js';

test('cross-platform path identity handles Windows/macOS case and slash differences (XPL-09)', () => {
  assert.equal(expandHomePrefix('~/repo', '/home/alice'), '/home/alice/repo');
  assert.equal(areSamePathIdentity('C:\\Users\\Dev\\App', 'c:/users/dev/app/', 'win32'), true);
  assert.equal(areSamePathIdentity('/Users/Dev/App', '/users/dev/app', 'darwin'), true);
  assert.equal(areSamePathIdentity('/home/Dev/App', '/home/dev/app', 'linux'), false);
});
