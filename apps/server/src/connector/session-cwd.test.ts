import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { resolveSafeRequestedCwd, validRequestedCwdSyntax } from './session-cwd.js';

test('validRequestedCwdSyntax allows absolute paths and rejects relative, traversal, and control chars', () => {
  assert.equal(validRequestedCwdSyntax('/tmp/repo'), true);
  assert.equal(validRequestedCwdSyntax('/Users/dev/project-1'), true);
  assert.equal(validRequestedCwdSyntax('relative/path'), false);
  assert.equal(validRequestedCwdSyntax('/tmp/../etc'), false);
  assert.equal(validRequestedCwdSyntax('/tmp/bad\0dir'), false);
  assert.equal(validRequestedCwdSyntax(''), false);
  assert.equal(validRequestedCwdSyntax('/' + 'a'.repeat(1030)), false);
});

test('resolveSafeRequestedCwd blocks protected directories, enforces workspace bounds, and falls back safely', () => {
  const root = mkdtempSync(join(tmpdir(), 'aod-cwd-'));
  const home = join(root, 'home');
  const workspace = join(root, 'workspace');
  const project = join(root, 'project');
  const sub = join(workspace, 'sub');
  const secretChild = join(home, 'nested');
  mkdirSync(home, { recursive: true });
  mkdirSync(workspace, { recursive: true });
  mkdirSync(project, { recursive: true });
  mkdirSync(sub, { recursive: true });
  mkdirSync(secretChild, { recursive: true });
  try {
    assert.equal(resolveSafeRequestedCwd(undefined, workspace, [home]), workspace);
    assert.equal(resolveSafeRequestedCwd(project, workspace, [home]), project);
    assert.equal(resolveSafeRequestedCwd(home, workspace, [home]), workspace);
    assert.throws(() => resolveSafeRequestedCwd(home, workspace, [home], { strict: true }));
    assert.throws(() => resolveSafeRequestedCwd(secretChild, workspace, [home], { strict: true }));
    assert.throws(() => resolveSafeRequestedCwd(join(root, 'missing'), workspace, [home], { strict: true }));
    assert.equal(resolveSafeRequestedCwd(sub, workspace, [home], { mustBeWithin: workspace }), sub);
    assert.throws(() => resolveSafeRequestedCwd(project, workspace, [home], { strict: true, mustBeWithin: workspace }));
    if (process.platform === 'darwin' || process.platform === 'win32') {
      const upperHome = home.toUpperCase();
      assert.throws(() => resolveSafeRequestedCwd(home, workspace, [upperHome], { strict: true }));
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
