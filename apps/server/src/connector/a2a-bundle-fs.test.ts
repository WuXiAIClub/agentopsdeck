import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { link, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { Hono } from 'hono';
import {
  A2ABundleError,
  exportBundleArchive,
  importBundleArchive,
  verifySafeBundleTarget,
} from './a2a-bundle-fs.js';
import { registerConnectorA2ABundleRoutes } from './a2a-bundles-http.js';
import type { ConnectorFileAuthority } from './file-authority.js';

function createMockAuthority(tokens: Record<string, { tokenId: string; scopes: string[] }>): ConnectorFileAuthority {
  const getActor = (request: Request) => {
    const auth = request.headers.get('authorization') ?? '';
    const token = auth.startsWith('Bearer ') ? auth.slice(7) : '';
    return tokens[token] ?? null;
  };
  return {
    authenticate(request: Request) {
      return getActor(request);
    },
    requireScope(request: Request, scope: string) {
      const actor = getActor(request);
      if (!actor || !actor.scopes.includes(scope)) return null;
      return actor;
    },
    hasScope(tokenId: string, scope: string) {
      const entry = Object.values(tokens).find(item => item.tokenId === tokenId);
      return Boolean(entry && entry.scopes.includes(scope));
    },
  } as unknown as ConnectorFileAuthority;
}

describe('a2a-bundle-fs', () => {
  let tmpRoot: string;
  let srcRoot: string;
  let dstRoot: string;

  beforeEach(async () => {
    tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'aod-bundle-test-'));
    srcRoot = path.join(tmpRoot, 'src');
    dstRoot = path.join(tmpRoot, 'dst');
    await mkdir(srcRoot, { recursive: true });
    await mkdir(dstRoot, { recursive: true });
  });

  afterEach(async () => {
    await rm(tmpRoot, { recursive: true, force: true });
  });

  it('round-trips files and recursive folders in staging and slot_overlay modes', async () => {
    await mkdir(path.join(srcRoot, 'pkg', 'sub'), { recursive: true });
    await writeFile(path.join(srcRoot, 'hello.txt'), 'hello world', 'utf8');
    await writeFile(path.join(srcRoot, 'pkg', 'a.ts'), 'export const a = 1;\n', 'utf8');
    await writeFile(path.join(srcRoot, 'pkg', 'sub', 'b.json'), '{"ok":true}', 'utf8');

    const exported = await exportBundleArchive(srcRoot, ['hello.txt', 'pkg']);
    assert.equal(exported.fileCount, 3);
    assert.equal(exported.bundleSha256, createHash('sha256').update(exported.archive).digest('hex'));

    const staged = await importBundleArchive(exported.archive, dstRoot, {
      landing: 'staging',
      bundleId: 'b-test-1',
      expectedBundleSha256: exported.bundleSha256,
    });
    assert.equal(staged.landing, 'staging');
    assert.equal(staged.fileCount, 3);
    assert.equal(await readFile(path.join(staged.landingRoot, 'hello.txt'), 'utf8'), 'hello world');
    assert.equal(await readFile(path.join(staged.landingRoot, 'pkg', 'sub', 'b.json'), 'utf8'), '{"ok":true}');

    const overlaid = await importBundleArchive(exported.archive, dstRoot, {
      landing: 'slot_overlay',
      expectedBundleSha256: exported.bundleSha256,
    });
    assert.equal(overlaid.landing, 'slot_overlay');
    assert.equal(overlaid.fileCount, 3);
    assert.equal(await readFile(path.join(dstRoot, 'pkg', 'a.ts'), 'utf8'), 'export const a = 1;\n');
  });

  it('excludes .git and node_modules inside exported folders', async () => {
    await mkdir(path.join(srcRoot, 'app', '.git'), { recursive: true });
    await mkdir(path.join(srcRoot, 'app', 'node_modules', 'dep'), { recursive: true });
    await writeFile(path.join(srcRoot, 'app', 'index.ts'), 'console.log(1);\n', 'utf8');
    await writeFile(path.join(srcRoot, 'app', '.git', 'HEAD'), 'ref: refs/heads/main\n', 'utf8');
    await writeFile(path.join(srcRoot, 'app', 'node_modules', 'dep', 'index.js'), 'module.exports = {};', 'utf8');

    const exported = await exportBundleArchive(srcRoot, ['app']);
    assert.equal(exported.fileCount, 1);
    assert.equal(exported.entries[0]?.relativePosix, 'app/index.ts');
  });

  it('rejects Zip-Slip traversal, backslashes, control chars, and protected segments', async () => {
    for (const bad of ['../escape.txt', 'a/../b.txt', '/abs/path', 'a\\b.txt', 'a\x00b.txt', '']) {
      await assert.rejects(
        () => verifySafeBundleTarget(dstRoot, bad),
        (err: unknown) => err instanceof A2ABundleError && err.status === 400,
      );
    }

    for (const protectedPath of ['.git/config', 'pkg/node_modules/x.js', '.aod-a2a/meta.json', '.claude/settings.json']) {
      await assert.rejects(
        () => verifySafeBundleTarget(dstRoot, protectedPath),
        (err: unknown) => err instanceof A2ABundleError && err.status === 403 && err.code === 'protected_bundle_path',
      );
    }
  });

  it('rejects intermediate symlink directories, final symlink targets, and hardlinked files', async () => {
    const outsideDir = path.join(tmpRoot, 'outside');
    await mkdir(outsideDir, { recursive: true });
    const outsideFile = path.join(outsideDir, 'secret.txt');
    await writeFile(outsideFile, 'secret', 'utf8');

    await symlink(outsideDir, path.join(dstRoot, 'symdir'));
    await assert.rejects(
      () => verifySafeBundleTarget(dstRoot, 'symdir/file.txt'),
      (err: unknown) => err instanceof A2ABundleError && err.status === 403 && err.code === 'symlink_rejected',
    );

    await symlink(outsideFile, path.join(dstRoot, 'symfile.txt'));
    await assert.rejects(
      () => verifySafeBundleTarget(dstRoot, 'symfile.txt'),
      (err: unknown) => err instanceof A2ABundleError && err.status === 403 && err.code === 'unsafe_existing_target',
    );

    const original = path.join(dstRoot, 'orig.txt');
    const hardlink = path.join(dstRoot, 'hard.txt');
    await writeFile(original, 'data', 'utf8');
    await link(original, hardlink);
    await assert.rejects(
      () => verifySafeBundleTarget(dstRoot, 'hard.txt'),
      (err: unknown) => err instanceof A2ABundleError && err.status === 403 && err.code === 'unsafe_existing_target',
    );
  });

  it('rejects bundle SHA-256 tamper and slot_overlay dirty conflicts', async () => {
    await writeFile(path.join(srcRoot, 'doc.txt'), 'clean', 'utf8');
    const exported = await exportBundleArchive(srcRoot, ['doc.txt']);

    await assert.rejects(
      () => importBundleArchive(exported.archive, dstRoot, { expectedBundleSha256: '0'.repeat(64) }),
      (err: unknown) => err instanceof A2ABundleError && err.status === 400 && err.code === 'bundle_sha256_mismatch',
    );

    await writeFile(path.join(dstRoot, 'doc.txt'), 'dirty', 'utf8');
    await assert.rejects(
      () => importBundleArchive(exported.archive, dstRoot, { landing: 'slot_overlay' }),
      (err: unknown) => err instanceof A2ABundleError && err.status === 409 && err.code === 'slot_overlay_conflict',
    );
  });

  it('enforces byte and file count limits', async () => {
    await writeFile(path.join(srcRoot, 'f1.txt'), '123456', 'utf8');
    await writeFile(path.join(srcRoot, 'f2.txt'), 'abcdef', 'utf8');

    await assert.rejects(
      () => exportBundleArchive(srcRoot, ['f1.txt', 'f2.txt'], { maxFiles: 1 }),
      (err: unknown) => err instanceof A2ABundleError && err.status === 413 && err.code === 'bundle_file_limit_exceeded',
    );

    await assert.rejects(
      () => exportBundleArchive(srcRoot, ['f1.txt', 'f2.txt'], { maxBytes: 8 }),
      (err: unknown) => err instanceof A2ABundleError && err.status === 413 && err.code === 'bundle_byte_limit_exceeded',
    );
  });

  it('serves HTTP export and import routes with scope and root checks', async () => {
    await writeFile(path.join(srcRoot, 'note.md'), '# hi\n', 'utf8');
    const app = new Hono();
    const authority = createMockAuthority({
      'read-token': { tokenId: 't-read', scopes: ['files:read'] },
      'rw-token': { tokenId: 't-rw', scopes: ['files:read', 'files:write'] },
    });

    registerConnectorA2ABundleRoutes(app, {
      tokens: authority,
      authorizedRoots: () => [srcRoot, dstRoot],
      stagingBaseDir: path.join(tmpRoot, 'staging'),
    });

    // Unauthenticated
    const unauth = await app.request('http://localhost/api/connector/v1/a2a/bundles/export', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ slotPath: srcRoot, relativePaths: ['note.md'] }),
    });
    assert.equal(unauth.status, 401);

    // Unauthorized slotPath
    const outside = path.join(tmpRoot, 'outside-root');
    await mkdir(outside, { recursive: true });
    const forbiddenRoot = await app.request('http://localhost/api/connector/v1/a2a/bundles/export', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer read-token' },
      body: JSON.stringify({ slotPath: outside, relativePaths: ['note.md'] }),
    });
    assert.equal(forbiddenRoot.status, 403);

    // Export success
    const exportRes = await app.request('http://localhost/api/connector/v1/a2a/bundles/export', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer read-token' },
      body: JSON.stringify({ slotPath: srcRoot, relativePaths: ['note.md'] }),
    });
    assert.equal(exportRes.status, 200);
    assert.equal(exportRes.headers.get('content-type'), 'application/gzip');
    const bundleSha = exportRes.headers.get('x-aod-bundle-sha256') ?? '';
    assert.match(bundleSha, /^[0-9a-f]{64}$/);
    const archiveBytes = await exportRes.arrayBuffer();

    // Import forbidden for read-only token
    const readOnlyImport = await app.request('http://localhost/api/connector/v1/a2a/bundles/import', {
      method: 'POST',
      headers: {
        authorization: 'Bearer read-token',
        'x-aod-slot-path': dstRoot,
        'x-aod-bundle-sha256': bundleSha,
      },
      body: archiveBytes,
    });
    assert.equal(readOnlyImport.status, 403);

    // Import success for rw token
    const importRes = await app.request('http://localhost/api/connector/v1/a2a/bundles/import', {
      method: 'POST',
      headers: {
        authorization: 'Bearer rw-token',
        'x-aod-slot-path': dstRoot,
        'x-aod-bundle-landing': 'staging',
        'x-aod-bundle-id': 'http-b1',
        'x-aod-bundle-sha256': bundleSha,
      },
      body: archiveBytes,
    });
    assert.equal(importRes.status, 200);
    const json = (await importRes.json()) as { fileCount: number; landingRoot: string };
    assert.equal(json.fileCount, 1);
    assert.equal(await readFile(path.join(json.landingRoot, 'note.md'), 'utf8'), '# hi\n');
  });
});
