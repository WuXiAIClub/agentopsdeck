import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import {
  clampPermissionTier,
  formatProjectTopologyContext,
  materializeLogicalProjectUri,
  toLogicalProjectUri,
  translateProjectPathBetweenEnvs,
  translateProjectPathsInText,
  validHostAbsolutePath,
  validProjectCreateInput,
  validProjectEnvironmentInput,
  validProjectPatchInput,
  validSessionProjectBindingInput,
} from './workspace-project.js';

test('toLogicalProjectUri handles darwin, linux, and win32 without host OS dependency', () => {
  const macSlots = {
    main: '/Users/dev/repos/app',
    backend: '/Users/dev/repos/app/backend',
  };
  // Longest-prefix slot match prevents nested slot misattribution
  assert.equal(
    toLogicalProjectUri('/Users/dev/repos/app/backend/src/Server.ts', 'darwin', macSlots),
    'project://backend/src/Server.ts',
  );
  assert.equal(
    toLogicalProjectUri('/Users/dev/repos/app/README.md', 'darwin', macSlots),
    'project://main/README.md',
  );
  assert.equal(
    toLogicalProjectUri('/users/dev/repos/app/backend/', 'darwin', macSlots),
    'project://backend',
  );

  // Linux is case-sensitive
  const linuxSlots = { repo: '/srv/Work/App' };
  assert.equal(toLogicalProjectUri('/srv/Work/App/lib/util.ts', 'linux', linuxSlots), 'project://repo/lib/util.ts');
  assert.equal(toLogicalProjectUri('/srv/work/app/lib/util.ts', 'linux', linuxSlots), undefined);

  // Windows handles drive letter case-insensitivity and backslash/slash normalization
  const winSlots = {
    main: 'C:\\Users\\Dev\\App',
    shared: 'D:\\Shared\\Libs',
  };
  assert.equal(
    toLogicalProjectUri('c:\\users\\dev\\app\\src\\Main.ts', 'win32', winSlots),
    'project://main/src/Main.ts',
  );
  assert.equal(
    toLogicalProjectUri('D:/Shared/Libs/pkg/index.ts', 'win32', winSlots),
    'project://shared/pkg/index.ts',
  );
  assert.equal(
    toLogicalProjectUri('C:\\Users\\Dev\\App', 'win32', winSlots),
    'project://main',
  );
  // Outside roots, traversal, or control chars are rejected
  assert.equal(toLogicalProjectUri('C:\\Windows\\System32', 'win32', winSlots), undefined);
  assert.equal(toLogicalProjectUri('/Users/dev/repos/app/../secret', 'darwin', macSlots), undefined);
  assert.equal(toLogicalProjectUri('relative/file.ts', 'linux', linuxSlots), undefined);
  assert.equal(toLogicalProjectUri('/srv/Work/App/bad\0file', 'linux', linuxSlots), undefined);
});

test('materializeLogicalProjectUri matches node:path.posix and node:path.win32 semantics and rejects traversal', () => {
  const macSlots = { main: '/Users/dev/repos/app' };
  const winSlots = { main: 'C:\\Users\\Dev\\App' };

  const macOut = materializeLogicalProjectUri('project://main/src/api/routes.ts', 'darwin', macSlots);
  assert.deepEqual(macOut, {
    slotId: 'main',
    hostPath: path.posix.join('/Users/dev/repos/app', 'src', 'api', 'routes.ts'),
    relativePosix: 'src/api/routes.ts',
  });

  const winOut = materializeLogicalProjectUri('project://main/src/api/routes.ts', 'win32', winSlots);
  assert.deepEqual(winOut, {
    slotId: 'main',
    hostPath: path.win32.join('C:\\Users\\Dev\\App', 'src', 'api', 'routes.ts'),
    relativePosix: 'src/api/routes.ts',
  });

  const winRoot = materializeLogicalProjectUri('project://main', 'win32', winSlots);
  assert.deepEqual(winRoot, {
    slotId: 'main',
    hostPath: 'C:\\Users\\Dev\\App',
    relativePosix: '',
  });

  // Traversal, backslashes, invalid Windows chars, unknown slot, control chars rejected
  assert.equal(materializeLogicalProjectUri('project://main/../etc/passwd', 'linux', macSlots), undefined);
  assert.equal(materializeLogicalProjectUri('project://main/./file.ts', 'linux', macSlots), undefined);
  assert.equal(materializeLogicalProjectUri('project://main/a\\b.ts', 'win32', winSlots), undefined);
  assert.equal(materializeLogicalProjectUri('project://main/bad:name.ts', 'win32', winSlots), undefined);
  assert.equal(materializeLogicalProjectUri('project://unknown/file.ts', 'darwin', macSlots), undefined);
  assert.equal(materializeLogicalProjectUri('project://main/bad\0.ts', 'darwin', macSlots), undefined);
  assert.equal(materializeLogicalProjectUri('https://example.com/a', 'darwin', macSlots), undefined);
});

test('translateProjectPathBetweenEnvs and translateProjectPathsInText round-trip across macOS and Windows', () => {
  const macSlots = { main: '/opt/repos/aod', docs: '/opt/docs/aod' };
  const winSlots = { main: 'C:\\Work\\aod', docs: 'D:\\Docs\\aod' };

  const forward = translateProjectPathBetweenEnvs(
    '/opt/repos/aod/apps/server/src/index.ts',
    'darwin',
    macSlots,
    'win32',
    winSlots,
  );
  assert.deepEqual(forward, {
    uri: 'project://main/apps/server/src/index.ts',
    slotId: 'main',
    hostPath: 'C:\\Work\\aod\\apps\\server\\src\\index.ts',
    relativePosix: 'apps/server/src/index.ts',
  });

  const backward = translateProjectPathBetweenEnvs(
    'C:\\Work\\aod\\apps\\server\\src\\index.ts',
    'win32',
    winSlots,
    'darwin',
    macSlots,
  );
  assert.deepEqual(backward, {
    uri: 'project://main/apps/server/src/index.ts',
    slotId: 'main',
    hostPath: '/opt/repos/aod/apps/server/src/index.ts',
    relativePosix: 'apps/server/src/index.ts',
  });

  const translatedText = translateProjectPathsInText(
    'Checked C:\\Work\\aod\\src\\app.ts and project://docs/guide.md for issues.',
    'win32',
    winSlots,
    'darwin',
    macSlots,
  );
  assert.equal(
    translatedText,
    'Checked /opt/repos/aod/src/app.ts and /opt/docs/aod/guide.md for issues.',
  );
});

test('validators, permission clamping, and topology formatting enforce strict contracts', () => {
  assert.equal(clampPermissionTier('full-auto', 'workspace-auto'), 'workspace-auto');
  assert.equal(clampPermissionTier('read-only', 'full-auto'), 'read-only');
  assert.equal(clampPermissionTier('workspace-auto', 'read-only'), 'read-only');

  assert.equal(validHostAbsolutePath('/Users/dev/app', 'darwin'), true);
  assert.equal(validHostAbsolutePath('C:\\Work\\App', 'win32'), true);
  assert.equal(validHostAbsolutePath('C:relative\\path', 'win32'), false);
  assert.equal(validHostAbsolutePath('/Users/dev/../etc', 'linux'), false);

  assert.equal(validProjectEnvironmentInput({
    envId: 'win-debug',
    connectionId: 'conn_win',
    label: 'Windows Debug',
    platform: 'win32',
    roleTag: 'test',
    slotPaths: { main: 'C:\\Work\\App' },
    maxPermissionTier: 'workspace-auto',
  }), true);

  assert.equal(validProjectEnvironmentInput({
    envId: 'win-bad',
    connectionId: 'conn_win',
    label: 'Windows Bad Path',
    platform: 'win32',
    slotPaths: { main: '/unix/path/not/win32' },
  }), false);

  assert.equal(validProjectCreateInput({
    slug: 'agentopsdeck',
    name: 'AgentOpsDeck',
    slots: [{ slotId: 'main', label: 'Main Repo', isPrimary: true }],
    environments: [{
      envId: 'mac-dev',
      connectionId: 'local',
      label: 'MacBook',
      platform: 'darwin',
      slotPaths: { main: '/Users/dev/aod' },
    }],
  }), true);

  assert.equal(validProjectPatchInput({ name: 'Renamed', expectedRevision: 2 }), true);
  assert.equal(validProjectPatchInput({ expectedRevision: 0 }), false);
  assert.equal(validSessionProjectBindingInput({ projectId: 'proj_1', envId: 'mac-dev', sessionKind: 'ephemeral_subagent' }), true);
  assert.equal(validSessionProjectBindingInput({ sessionKind: 'invalid' as never }), false);

  const summary = formatProjectTopologyContext({
    projectId: 'proj_1',
    slug: 'aod',
    name: 'AgentOpsDeck',
    slots: [
      { projectId: 'proj_1', slotId: 'main', label: 'Main', isPrimary: true, readOnly: false, sortOrder: 0 },
      { projectId: 'proj_1', slotId: 'docs', label: 'Docs', isPrimary: false, readOnly: true, sortOrder: 1 },
    ],
    environments: [
      {
        projectId: 'proj_1', envId: 'mac-dev', connectionId: 'local', label: 'MacBook',
        platform: 'darwin', roleTag: 'dev', defaultRuntime: 'antigravity',
        allowedRuntimes: ['antigravity', 'codex'], slotPaths: { main: '/Users/dev/aod', docs: '/Users/dev/docs' },
        maxPermissionTier: 'workspace-auto', updatedAt: 1,
      },
      {
        projectId: 'proj_1', envId: 'win-test', connectionId: 'conn_win', label: 'Win Box',
        platform: 'win32', roleTag: 'test', defaultRuntime: 'codex',
        allowedRuntimes: ['codex'], slotPaths: { main: 'C:\\aod' },
        maxPermissionTier: 'workspace-auto', updatedAt: 1,
      },
    ],
  }, 'mac-dev', 'main');
  assert.match(summary, /AOD Virtual Project: AgentOpsDeck \(aod\)/);
  assert.match(summary, /project:\/\/main \(Main\) \[primary\]: \/Users\/dev\/aod/);
  assert.match(summary, /project:\/\/docs \(Docs\) \[read-only\]: \/Users\/dev\/docs/);
  assert.match(summary, /win-test \(Win Box, win32, role=test, runtimes=codex\)/);
});
