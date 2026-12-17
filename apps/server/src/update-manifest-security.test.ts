import test from 'node:test';
import assert from 'node:assert/strict';
import { isAllowedUpdateManifestUrl, isSafeArchiveEntryPath } from './update-manifest-security.js';

test('update manifest security checks (SEC-08)', () => {
  assert.equal(isAllowedUpdateManifestUrl('https://releases.example.com/manifest.json'), true);
  assert.equal(isAllowedUpdateManifestUrl('http://releases.example.com/manifest.json'), false);
  assert.equal(isSafeArchiveEntryPath('bin/aod.js'), true);
  assert.equal(isSafeArchiveEntryPath('C:\\Windows\\system32\\evil.dll'), false);
  assert.equal(isSafeArchiveEntryPath('../escape'), false);
});
