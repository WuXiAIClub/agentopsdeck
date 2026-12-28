import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { deliverableArtifactReferences, parseDeliverableArtifactPath } from '@agentopsdeck/shared';
import { artifactCandidateMedia, sourceApprovalTarget } from './source-preview.js';
import { SourceApprovals } from './source-approval.js';

test('parseDeliverableArtifactPath and deliverableArtifactReferences extract safe deliverable paths including fenced adb commands', () => {
  assert.equal(parseDeliverableArtifactPath('/workspace/demo-app/demo-app-debug.apk')?.name, 'demo-app-debug.apk');
  assert.equal(parseDeliverableArtifactPath('file:///workspace/demo-app/demo-app-debug.apk')?.path, '/workspace/demo-app/demo-app-debug.apk');
  assert.equal(parseDeliverableArtifactPath('https://example.test/app.apk'), undefined);
  assert.equal(parseDeliverableArtifactPath('/workspace/demo/../etc/passwd.zip'), undefined);
  assert.equal(parseDeliverableArtifactPath('/workspace/repos/app.ts'), undefined);

  const refs = deliverableArtifactReferences([
    'Build complete: `/workspace/demo-app/app-debug.apk`',
    '```bash',
    'adb install -r /workspace/demo-app/demo-app-debug.apk',
    '```',
  ].join('\n'));
  assert.deepEqual(
    refs.map(r => r.name),
    ['app-debug.apk', 'demo-app-debug.apk'],
  );
});

test('artifactCandidateMedia skips already-bridged artifacts and sensitive paths', () => {
  const media = artifactCandidateMedia({
    id: 'm1',
    sessionKey: 'local:test',
    role: 'assistant',
    text: 'Files: `/tmp/out/demo-app-debug.apk` `/tmp/out/already.zip` `/tmp/out/secret-token.zip`',
    media: [{ type: 'file', name: 'already.zip', url: '/api/artifacts/' + 'a'.repeat(32) }],
    createdAt: 1,
  });
  assert.deepEqual(media.map(m => m.name), ['demo-app-debug.apk']);
  assert.equal(media[0]?.artifactReference?.path, '/tmp/out/demo-app-debug.apk');
  assert.equal(media[0]?.mimeType, 'application/vnd.android.package-archive');
});

test('sourceApprovalTarget kind=artifact allows admin exact-file approval and blocks non-admin, symlinks, and sensitive names', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'aod-artifact-approval-'));
  try {
    const apk = path.join(root, 'demo-app-debug.apk');
    const link = path.join(root, 'alias.apk');
    const secret = path.join(root, 'credentials-backup.zip');
    await writeFile(apk, Buffer.from('PK\x03\x04apk-bytes'));
    await symlink(apk, link);
    await writeFile(secret, Buffer.from('PK\x03\x04secret'));

    const noop = () => {};
    assert.equal(await sourceApprovalTarget({ path: apk }, { roots: [], allowAdminExactFile: false, kind: 'artifact' }, noop), undefined);
    assert.equal(await sourceApprovalTarget({ path: link }, { roots: [], allowAdminExactFile: true, kind: 'artifact' }, noop), undefined);
    assert.equal(await sourceApprovalTarget({ path: secret }, { roots: [], allowAdminExactFile: true, kind: 'artifact' }, noop), undefined);

    const target = await sourceApprovalTarget({ path: apk }, { roots: [], allowAdminExactFile: true, kind: 'artifact' }, noop);
    assert.ok(target);
    assert.equal(target.exactFile, true);
    assert.equal(target.file, apk);

    const approvals = new SourceApprovals(() => {});
    const ok = await approvals.approve('tok1', 'sess1', { path: apk }, { roots: [], allowAdminExactFile: true, kind: 'artifact' }, noop);
    assert.equal(ok, true);
    const resolved = await approvals.resolve('tok1', 'sess1', { path: apk }, { roots: [], allowAdminExactFile: true, kind: 'artifact' }, noop);
    assert.equal(resolved?.file, apk);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
