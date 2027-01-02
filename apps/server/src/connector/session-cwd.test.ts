import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, mkdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  parseAuthorizedWorkspaceRoots,
  resolveSafeCompanionDirectories,
  resolveSafeRequestedCwd,
  validRequestedCwdSyntax,
} from './session-cwd.js';

test('validRequestedCwdSyntax allows absolute paths and rejects relative, traversal, and control chars', () => {
  assert.equal(validRequestedCwdSyntax('/tmp/repo'), true);
  assert.equal(validRequestedCwdSyntax('/Users/dev/project-1'), true);
  assert.equal(validRequestedCwdSyntax('relative/path'), false);
  assert.equal(validRequestedCwdSyntax('/tmp/../etc'), false);
  assert.equal(validRequestedCwdSyntax('/tmp/bad\0dir'), false);
  assert.equal(validRequestedCwdSyntax(''), false);
  assert.equal(validRequestedCwdSyntax('/' + 'a'.repeat(1030)), false);
});

test('resolveSafeRequestedCwd blocks protected directories, enforces single & multi-root bounds, and defeats symlinks', () => {
  const root = mkdtempSync(join(tmpdir(), 'aod-cwd-'));
  const realRoot = realpathSync(root);
  const home = join(realRoot, 'home');
  const workspace = join(realRoot, 'workspace');
  const rootB = join(realRoot, 'root-b');
  const project = join(realRoot, 'project');
  const outside = join(realRoot, 'outside');
  const sub = join(workspace, 'sub');
  const subB = join(rootB, 'backend');
  const secretChild = join(home, 'nested');
  const escapeLink = join(workspace, 'escape-link');
  const regularFile = join(workspace, 'file.txt');
  mkdirSync(home, { recursive: true });
  mkdirSync(workspace, { recursive: true });
  mkdirSync(rootB, { recursive: true });
  mkdirSync(project, { recursive: true });
  mkdirSync(outside, { recursive: true });
  mkdirSync(sub, { recursive: true });
  mkdirSync(subB, { recursive: true });
  mkdirSync(secretChild, { recursive: true });
  writeFileSync(regularFile, 'hello');
  symlinkSync(outside, escapeLink);
  try {
    assert.equal(resolveSafeRequestedCwd(undefined, workspace, [home]), workspace);
    assert.equal(resolveSafeRequestedCwd(project, workspace, [home]), project);
    assert.equal(resolveSafeRequestedCwd(home, workspace, [home]), workspace);
    assert.throws(() => resolveSafeRequestedCwd(home, workspace, [home], { strict: true }));
    assert.throws(() => resolveSafeRequestedCwd(secretChild, workspace, [home], { strict: true }));
    assert.throws(() => resolveSafeRequestedCwd(join(realRoot, 'missing'), workspace, [home], { strict: true }));
    assert.throws(() => resolveSafeRequestedCwd(regularFile, workspace, [home], { strict: true }));
    assert.equal(resolveSafeRequestedCwd(sub, workspace, [home], { mustBeWithin: workspace }), sub);
    assert.throws(() => resolveSafeRequestedCwd(project, workspace, [home], { strict: true, mustBeWithin: workspace }));

    // Multi-root allowlist (`mustBeWithinAny`)
    assert.equal(resolveSafeRequestedCwd(subB, workspace, [home], { strict: true, mustBeWithinAny: [workspace, rootB] }), subB);
    assert.equal(resolveSafeRequestedCwd(sub, workspace, [home], { strict: true, mustBeWithinAny: [workspace, rootB] }), sub);
    assert.throws(() => resolveSafeRequestedCwd(project, workspace, [home], { strict: true, mustBeWithinAny: [workspace, rootB] }));
    assert.throws(() => resolveSafeRequestedCwd(sub, workspace, [home], { strict: true, mustBeWithinAny: [] }));

    // Symlink inside workspace pointing outside authorized roots is blocked
    assert.throws(() => resolveSafeRequestedCwd(escapeLink, workspace, [home], { strict: true, mustBeWithinAny: [workspace, rootB] }));
    assert.equal(resolveSafeRequestedCwd(escapeLink, workspace, [home], { mustBeWithinAny: [workspace, rootB] }), workspace);

    // Companion directories deduplicate, enforce bounds, and reject blocked/escaped paths
    const companions = resolveSafeCompanionDirectories(
      [sub, subB, sub, escapeLink, home, project, join(realRoot, 'missing')],
      [home],
      { mustBeWithinAny: [workspace, rootB] },
    );
    assert.deepEqual(companions, [sub, subB]);
    assert.throws(() => resolveSafeCompanionDirectories([escapeLink], [home], { strict: true, mustBeWithinAny: [workspace] }));

    if (process.platform === 'darwin' || process.platform === 'win32') {
      const upperHome = home.toUpperCase();
      assert.throws(() => resolveSafeRequestedCwd(home, workspace, [upperHome], { strict: true }));
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('parseAuthorizedWorkspaceRoots supports CSV, JSON arrays, deduplication, and rejects traversal', () => {
  assert.deepEqual(
    parseAuthorizedWorkspaceRoots('["/tmp/a","/tmp/b"]', ['/tmp/a', '/tmp/c']),
    ['/tmp/a', '/tmp/b', '/tmp/c'],
  );
  assert.deepEqual(
    parseAuthorizedWorkspaceRoots('/tmp/x, /tmp/y'),
    ['/tmp/x', '/tmp/y'],
  );
  assert.throws(() => parseAuthorizedWorkspaceRoots('/tmp/../etc'));
  assert.throws(() => parseAuthorizedWorkspaceRoots('["relative/dir"]'));
});
