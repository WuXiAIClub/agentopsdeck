import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { describe, it } from 'node:test';
import { Hono } from 'hono';
import { ChangeSignal } from '../utils/change-signal.js';
import type { ConnectorMachineAuthority } from './machine-authority.js';
import { createLocalTerminalAccessController, defaultLocalShellTarget } from './local-terminal-access.js';
import { registerConnectorTerminals } from './terminals-http.js';

function mockAuthority(tokenId: string, scopes: ('sessions:read' | 'terminals:use')[] = ['sessions:read']): ConnectorMachineAuthority {
  const changes = new ChangeSignal();
  const principal = { tokenId, label: tokenId, scopes };
  return {
    changes,
    authenticate: async () => principal,
    requireScope: async (_req, scope) => (scopes.includes(scope as 'sessions:read') ? principal : undefined),
    hasScope: async (id, scope) => id === tokenId && scopes.includes(scope as 'sessions:read'),
  };
}

describe('local terminal access controller', () => {
  it('enables and disables local:daily terminal access at runtime and persists to disk', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'aod-local-term-'));
    const stateFile = join(dir, 'local-terminal-access.json');
    try {
      const controller = createLocalTerminalAccessController({ terminalTargets: [], terminalLocalAccess: false }, stateFile);
      assert.equal(controller.enabled, false);
      assert.equal(controller.resolveTargets().length, 0);

      const app = new Hono();
      const wrapped = controller.wrapAuthority(mockAuthority('local:daily', ['sessions:read']));
      const routes = registerConnectorTerminals(app, wrapped, () => controller.resolveTargets());
      try {
        const denied = await app.request('/api/connector/v1/terminals/targets');
        assert.equal(denied.status, 403);

        const enabledStatus = controller.setEnabled(true);
        assert.equal(enabledStatus.enabled, true);
        assert.equal(enabledStatus.hasLocalTarget, true);

        const allowed = await app.request('/api/connector/v1/terminals/targets');
        assert.equal(allowed.status, 200);
        const body = await allowed.json() as { targets: { id: string; kind: string }[] };
        assert.equal(body.targets.length, 1);
        assert.equal(body.targets[0]?.id, 'local-shell');
        assert.equal(body.targets[0]?.kind, 'local');

        // Persisted state is restored in a new controller instance
        const reloaded = createLocalTerminalAccessController({ terminalTargets: [], terminalLocalAccess: false }, stateFile);
        assert.equal(reloaded.enabled, true);

        // Disabling revokes local:daily immediately
        controller.setEnabled(false);
        const revoked = await app.request('/api/connector/v1/terminals/targets');
        assert.equal(revoked.status, 403);
      } finally {
        await routes.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('never grants terminals:use to non-local tokens even when enabled', async () => {
    const controller = createLocalTerminalAccessController({ terminalTargets: [], terminalLocalAccess: false });
    controller.setEnabled(true);
    const wrapped = controller.wrapAuthority(mockAuthority('remote-token-1', ['sessions:read']));
    assert.equal(await wrapped.hasScope('remote-token-1', 'terminals:use'), false);
    assert.equal(await wrapped.requireScope(new Request('http://local/test'), 'terminals:use'), undefined);
  });

  it('resolves Windows PowerShell/pwsh/cmd and Path casing cleanly on win32', () => {
    const pwsh = defaultLocalShellTarget({
      platform: 'win32',
      env: { Path: 'C:\\Windows\\System32;C:\\Tools', ProgramFiles: 'C:\\Program Files', SystemRoot: 'C:\\Windows' },
      home: 'C:\\Users\\dev',
      cwd: 'C:\\Projects\\app',
      exists: candidate => candidate === 'C:\\Program Files\\PowerShell\\7\\pwsh.exe',
    });
    assert.equal(pwsh.executable, 'C:\\Program Files\\PowerShell\\7\\pwsh.exe');
    assert.deepEqual(pwsh.args, ['-NoLogo']);
    assert.equal(pwsh.path, 'C:\\Windows\\System32;C:\\Tools');
    assert.equal(pwsh.cwd, 'C:\\Projects\\app');

    const winPs = defaultLocalShellTarget({
      platform: 'win32',
      env: { Path: 'C:\\Windows\\System32', SystemRoot: 'C:\\Windows' },
      home: 'C:\\Users\\dev',
      cwd: 'relative',
      exists: candidate => candidate === 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
    });
    assert.equal(winPs.executable, 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe');
    assert.deepEqual(winPs.args, ['-NoLogo']);
    assert.equal(winPs.cwd, 'C:\\Users\\dev');

    const cmd = defaultLocalShellTarget({
      platform: 'win32',
      env: { ComSpec: 'C:\\Windows\\System32\\cmd.exe', SystemRoot: 'C:\\Windows' },
      home: 'C:\\Users\\dev',
      cwd: 'C:\\Users\\dev',
      exists: candidate => candidate === 'C:\\Windows\\System32\\cmd.exe',
    });
    assert.equal(cmd.executable, 'C:\\Windows\\System32\\cmd.exe');
    assert.deepEqual(cmd.args, []);
  });
});
