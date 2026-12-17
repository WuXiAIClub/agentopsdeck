import test from 'node:test';
import assert from 'node:assert/strict';
import { isSensitiveArtifactPath } from './sensitive-file-filter.js';

test('isSensitiveArtifactPath blocks env, keys, and sqlite state files (SEC-06)', () => {
  assert.equal(isSensitiveArtifactPath('/app/.env'), true);
  assert.equal(isSensitiveArtifactPath('/app/.env.production'), true);
  assert.equal(isSensitiveArtifactPath('C:\\Users\\dev\\.ssh\\id_ed25519'), true);
  assert.equal(isSensitiveArtifactPath('/var/data/hub.sqlite'), true);
  assert.equal(isSensitiveArtifactPath('/app/certs/server.pem'), true);
  assert.equal(isSensitiveArtifactPath('/app/docs/readme.md'), false);
  assert.equal(isSensitiveArtifactPath('/app/src/index.ts'), false);
});
