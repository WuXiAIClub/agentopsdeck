import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, mkdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { collectConnectorRuntimeCapabilities, collectConnectorWorkspaceRoots } from './capabilities-metadata.js';
import { claudeToolPolicy } from '../claude/tool-policy.js';
import { copilotToolPolicy } from '../copilot/tool-policy.js';

test('collectConnectorWorkspaceRoots and collectConnectorRuntimeCapabilities report authorized roots without private homes', () => {
  const roots = collectConnectorWorkspaceRoots({
    fileBrowserRoots: { repoA: '/tmp/repo-a' },
    fileBrowserLocalWrite: true,
    codex: { enabled: true, defaultCwd: '/tmp/codex-ws' } as never,
    claude: { workspace: '/tmp/claude-ws', homeDirectory: '/tmp/claude-home', authorizedWorkspaceRoots: ['/tmp/repo-a', '/tmp/companion'], toolPolicy: 'workspace-edit' } as never,
    copilot: { workspace: '/tmp/copilot-ws', homeDirectory: '/tmp/copilot-home', toolPolicy: 'workspace-read' } as never,
    antigravity: { workspace: '/tmp/agy-ws', homeDirectory: '/tmp/agy-home', permissionMode: 'allow' } as never,
  });

  const paths = roots.map(r => r.path);
  assert.ok(paths.includes('/tmp/repo-a'));
  assert.ok(paths.includes('/tmp/companion'));
  assert.ok(paths.includes('/tmp/claude-ws'));
  assert.ok(paths.includes('/tmp/copilot-ws'));
  assert.ok(paths.includes('/tmp/agy-ws'));
  // Private HOME paths must never be exported
  assert.ok(!paths.some(p => p.includes('-home')));

  const caps = collectConnectorRuntimeCapabilities({
    codex: true,
    claude: true,
    copilot: true,
    antigravity: true,
    hermes: true,
    openclaw: true,
  });
  assert.equal(caps.codex?.upstreamTools, 'dynamic_tools');
  assert.equal(caps['claude-code']?.multiRoot, 'native');
  assert.equal(caps['claude-code']?.customCwd, true);
  assert.equal(caps.ghcp?.customCwd, true);
  assert.equal(caps.antigravity?.upstreamTools, 'mcp');
  assert.equal(caps.hermes?.upstreamTools, 'directive_fallback');
});

test('claudeToolPolicy and copilotToolPolicy allow sessionCwd and companionDirectories while blocking escapes and protected segments', async () => {
  const root = mkdtempSync(join(tmpdir(), 'aod-multiroot-policy-'));
  const realRoot = realpathSync(root);
  const defaultWs = join(realRoot, 'default-ws');
  const sessionWs = join(realRoot, 'slot-main');
  const companionWs = join(realRoot, 'slot-shared');
  const outsideDir = join(realRoot, 'outside');
  mkdirSync(defaultWs, { recursive: true });
  mkdirSync(sessionWs, { recursive: true });
  mkdirSync(companionWs, { recursive: true });
  mkdirSync(outsideDir, { recursive: true });
  mkdirSync(join(companionWs, '.git'), { recursive: true });

  const mainFile = join(sessionWs, 'app.ts');
  const compFile = join(companionWs, 'shared.ts');
  const gitFile = join(companionWs, '.git', 'config');
  const outsideFile = join(outsideDir, 'secret.txt');
  const escapeLink = join(companionWs, 'escape.txt');
  writeFileSync(mainFile, 'export const a = 1;\n');
  writeFileSync(compFile, 'export const b = 2;\n');
  writeFileSync(gitFile, '[core]\n');
  writeFileSync(outsideFile, 'secret\n');
  symlinkSync(outsideFile, escapeLink);

  try {
    const claude = claudeToolPolicy(
      { workspace: defaultWs, toolPolicy: 'workspace-edit' } as never,
      () => true,
      false,
      [],
      { sessionCwd: sessionWs, companionDirectories: [companionWs] },
    );
    const allowMain = await claude.canUseTool('Read', { file_path: mainFile });
    assert.equal(allowMain.behavior, 'allow');
    const allowCompanion = await claude.canUseTool('Read', { file_path: compFile });
    assert.equal(allowCompanion.behavior, 'allow');
    const denyOutside = await claude.canUseTool('Read', { file_path: outsideFile });
    assert.equal(denyOutside.behavior, 'deny');
    const denyGit = await claude.canUseTool('Read', { file_path: gitFile });
    assert.equal(denyGit.behavior, 'deny');
    const denySymlink = await claude.canUseTool('Read', { file_path: escapeLink });
    assert.equal(denySymlink.behavior, 'deny');

    const copilot = copilotToolPolicy(
      { workspace: defaultWs, toolPolicy: 'workspace-edit' },
      () => true,
      undefined,
      [],
      undefined,
      { sessionCwd: sessionWs, companionDirectories: [companionWs] },
    );
    const cpMain = await copilot.onPreToolUse({ sessionId: 's1', toolName: 'view', toolArgs: { path: mainFile } }, { sessionId: 's1' });
    assert.equal(cpMain.permissionDecision, 'ask');
    const cpComp = await copilot.onPreToolUse({ sessionId: 's1', toolName: 'view', toolArgs: { path: compFile } }, { sessionId: 's1' });
    assert.equal(cpComp.permissionDecision, 'ask');
    const cpOut = await copilot.onPreToolUse({ sessionId: 's1', toolName: 'view', toolArgs: { path: outsideFile } }, { sessionId: 's1' });
    assert.equal(cpOut.permissionDecision, 'deny');
    const cpLink = await copilot.onPreToolUse({ sessionId: 's1', toolName: 'view', toolArgs: { path: escapeLink } }, { sessionId: 's1' });
    assert.equal(cpLink.permissionDecision, 'deny');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
