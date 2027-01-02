import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { Hono } from 'hono';
import type { ChatMessage } from '@agentopsdeck/shared';
import { registerConnectorA2ABundleRoutes } from '../connector/a2a-bundles-http.js';
import type { ConnectorFileAuthority } from '../connector/file-authority.js';
import { A2A_TOKEN_RE } from '../tools/a2a-worker-bridge.js';
import { ConnectorClient, type ConnectorClientResolver } from './connector-client.js';
import { AsyncHubA2AStore } from './hub-a2a-store.js';
import { createHubA2ARuntime } from './hub-a2a-runtime.js';
import { AsyncHubProjectsStore } from './hub-projects.js';
import { HubStore } from './hub-store.js';
import { encodeHubSessionId } from './session-id.js';

function createTempHubStore() {
  const dir = mkdtempSync(join(tmpdir(), 'aod-hub-a2a-runtime-'));
  const store = new HubStore(join(dir, 'hub.sqlite'), '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef');
  return {
    store,
    cleanup() {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

test('grant lifecycle: issue, resolve, wrong epoch, revoke, and connection authority bump', () => {
  const { store, cleanup } = createTempHubStore();
  try {
    const connId = 'local-1';
    store.ensureLocalConnection({
      id: connId,
      label: 'Local',
      connectorUrl: 'http://127.0.0.1:0',
      environmentId: 'env-local',
      environmentLabel: 'Local',
      status: 'enabled',
    });
    const parentHubSessionId = encodeHubSessionId(connId, 'codex:parent-1');
    const resolver: ConnectorClientResolver = () => {
      throw new Error('Connector client should not be called during grant tests');
    };
    const runtime = createHubA2ARuntime({ hubStore: store, connectorClient: resolver });
    try {
      const issued = runtime.issueGrant({
        ownerUserId: 'default',
        parentHubSessionId,
        parentTurnId: 'turn-1',
        ttlMs: 60_000,
      });

      assert.match(issued.token, A2A_TOKEN_RE);
      assert.equal(issued.authorityEpoch, store.connectionAuthority(connId, 'default'));

      const resolved = runtime.resolveGrant(issued.token, issued.authorityEpoch);
      assert.ok(resolved);
      assert.equal(resolved.ownerUserId, 'default');
      assert.equal(resolved.parentHubSessionId, parentHubSessionId);
      assert.equal(resolved.parentTurnId, 'turn-1');
      assert.equal(resolved.authorityEpoch, issued.authorityEpoch);

      // Wrong epoch fails
      assert.equal(runtime.resolveGrant(issued.token, issued.authorityEpoch + 1), undefined);

      // Invalid token format fails
      assert.equal(runtime.resolveGrant('invalid', issued.authorityEpoch), undefined);

      // Revoke removes grant
      assert.equal(runtime.revokeGrant(issued.token), true);
      assert.equal(runtime.resolveGrant(issued.token, issued.authorityEpoch), undefined);
      assert.equal(runtime.revokeGrant(issued.token), false);

      // Bumping connection authority invalidates previously issued grant
      const issued2 = runtime.issueGrant({
        ownerUserId: 'default',
        parentHubSessionId,
        ttlMs: 60_000,
      });
      assert.ok(runtime.resolveGrant(issued2.token, issued2.authorityEpoch));

      store.upsertConnection({
        id: connId,
        ownerUserId: 'default',
        kind: 'local',
        label: 'Local',
        connectorUrl: 'http://127.0.0.1:0',
        environmentId: 'env-local',
        environmentLabel: 'Local',
        status: 'disabled',
        capabilities: ['sessions', 'messages', 'events', 'media'],
      }, { preserveCredential: true });
      assert.equal(runtime.resolveGrant(issued2.token, issued2.authorityEpoch), undefined);
    } finally {
      runtime.close();
    }
  } finally {
    cleanup();
  }
});

test('coordinator.executeHandover reads transcript, creates session with cwd, sends markdown, and binds child session', async () => {
  const { store, cleanup } = createTempHubStore();
  try {
    const connId = 'local-2';
    store.ensureLocalConnection({
      id: connId,
      label: 'Local',
      connectorUrl: 'http://127.0.0.1:0',
      environmentId: 'env-local',
      environmentLabel: 'Local',
      status: 'enabled',
    });
    const sourceHubSessionId = encodeHubSessionId(connId, 'codex:source-session');
    const project = store.projects.createProject('default', {
      slug: 'demo-project',
      name: 'Demo Project',
      defaultEnvId: 'env-local',
      defaultSlotId: 'repo',
      slots: [{ slotId: 'repo', label: 'Repo', isPrimary: true }],
      environments: [{
        envId: 'env-local',
        connectionId: connId,
        label: 'Local Dev',
        platform: 'darwin',
        roleTag: 'dev',
        defaultRuntime: 'claude-code',
        allowedRuntimes: ['codex', 'claude-code'],
        maxPermissionTier: 'workspace-auto',
        slotPaths: { repo: '/workspace/demo' },
      }],
    });
    store.projects.bindSession('default', sourceHubSessionId, {
      projectId: project.projectId,
      envId: 'env-local',
      primarySlotId: 'repo',
      sessionKind: 'standard',
    });

    const calls: Array<{ kind: string; path?: string; body?: unknown }> = [];
    const transcriptMessages: ChatMessage[] = [
      { id: 'm1', sessionKey: sourceHubSessionId, role: 'user', text: 'Please inspect the auth module.', createdAt: 1_700_000_000_000 },
      { id: 'm2', sessionKey: sourceHubSessionId, role: 'assistant', text: 'I found the token validation logic in src/auth.ts.', createdAt: 1_700_000_001_000 },
    ];

    const mockClient = {
      async messages(sessionKey: string, limit?: string) {
        calls.push({ kind: 'messages', path: `${sessionKey}?limit=${limit ?? ''}` });
        return {
          messages: transcriptMessages,
          totalCount: transcriptMessages.length,
          hiddenCount: 0,
          updatedAt: 1_700_000_002_000,
        };
      },
      async jsonResponse<T>(path: string, init?: RequestInit) {
        const parsed = typeof init?.body === 'string' ? JSON.parse(init.body) : init?.body;
        calls.push({ kind: 'jsonResponse', path, body: parsed });
        if (path.endsWith('/sessions')) {
          return { status: 201, body: { key: 'claude-code:child-session-1' } as T };
        }
        if (path.endsWith('/messages')) {
          return { status: 200, body: { runId: 'run-42', status: 'started' } as T };
        }
        throw new Error(`Unexpected path: ${path}`);
      },
    } as unknown as ConnectorClient;

    const runtime = createHubA2ARuntime({
      hubStore: store,
      connectorClient: () => mockClient,
    });
    try {
      const authorityEpoch = store.connectionAuthority(connId, 'default') ?? 1;
      const result = await runtime.coordinator.executeHandover({
        ownerUserId: 'default',
        authorityEpoch,
        sourceHubSessionId,
        targetRuntime: 'claude-code',
        targetEnvId: 'env-local',
        slotId: 'repo',
        goal: 'Finish refactoring auth.ts',
      });

      assert.equal(result.status, 'handed_over');
      if (result.status !== 'handed_over') throw new Error('expected handed_over');

      const expectedChildHubSessionId = encodeHubSessionId(connId, 'claude-code:child-session-1');
      assert.equal(result.childHubSessionId, expectedChildHubSessionId);

      // Verify messages -> createSession -> sendMessage sequence
      assert.equal(calls.length, 3);
      assert.equal(calls[0]!.kind, 'messages');
      assert.equal(calls[0]!.path, 'codex:source-session?limit=200');

      assert.equal(calls[1]!.kind, 'jsonResponse');
      assert.equal(calls[1]!.path, '/agents/claude-code/sessions');
      assert.equal((calls[1]!.body as { cwd?: string }).cwd, '/workspace/demo');

      assert.equal(calls[2]!.kind, 'jsonResponse');
      assert.equal(calls[2]!.path, `/sessions/${encodeURIComponent('claude-code:child-session-1')}/messages`);
      const sentMessage = (calls[2]!.body as { message?: string }).message ?? '';
      assert.match(sentMessage, /Please inspect the auth module\./);
      assert.match(sentMessage, /Finish refactoring auth\.ts/);

      // Verify hub_session_project_bindings updated for child and linked to source
      const bindings = store.projects.listSessionBindings('default', { projectId: project.projectId });
      const childBinding = bindings.find(b => b.hubSessionId === expectedChildHubSessionId);
      assert.ok(childBinding);
      assert.equal(childBinding.projectId, project.projectId);
      assert.equal(childBinding.envId, 'env-local');
      assert.equal(childBinding.primarySlotId, 'repo');
      assert.equal(childBinding.handedOverFrom, sourceHubSessionId);

      const sourceBinding = bindings.find(b => b.hubSessionId === sourceHubSessionId);
      assert.ok(sourceBinding);
      assert.equal(sourceBinding.handedOverTo, expectedChildHubSessionId);
    } finally {
      runtime.close();
    }
  } finally {
    cleanup();
  }
});

test('active child turn watcher observes waiting_approval and settles inline subagent on completion', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'aod-a2a-async-stores-'));
  try {
    const projectsStore = new AsyncHubProjectsStore(join(dir, 'projects.json'));
    const a2aStore = new AsyncHubA2AStore(
      join(dir, 'a2a.json'),
      Date.now,
      (u, s) => projectsStore.getSessionBinding(u, s)?.parentHubSessionId,
    );

    const parentId = encodeHubSessionId('conn-mac', 'antigravity:parent-1');
    const project = projectsStore.createProject('default', {
      slug: 'cross-env',
      name: 'Cross Env',
      defaultEnvId: 'mac',
      defaultSlotId: 'main',
      slots: [{ slotId: 'main', label: 'Main', isPrimary: true }],
      environments: [
        { envId: 'mac', connectionId: 'conn-mac', label: 'Mac', platform: 'darwin', slotPaths: { main: '/Users/dev/app' } },
        { envId: 'win', connectionId: 'conn-win', label: 'Win', platform: 'win32', slotPaths: { main: 'D:\\dev\\app' } },
      ],
    });
    projectsStore.bindSession('default', parentId, {
      projectId: project.projectId,
      envId: 'mac',
      primarySlotId: 'main',
      sessionKind: 'standard',
    });

    let childRunState: 'running' | 'waiting' | 'idle' = 'running';
    const childMessages: ChatMessage[] = [];

    const mockClient = {
      async messages() {
        return { messages: [...childMessages], totalCount: childMessages.length, hiddenCount: 0, updatedAt: Date.now() };
      },
      async jsonResponse<T>(path: string, init?: RequestInit) {
        if (path === '/agents/codex/sessions') {
          return { status: 201, body: { key: 'codex:win-child-1' } as T };
        }
        if (path.endsWith('/messages') && init?.method === 'POST') {
          const parsed = typeof init.body === 'string' ? JSON.parse(init.body) : {};
          childMessages.push({ id: 'u1', sessionKey: 'codex:win-child-1', role: 'user', text: parsed.message ?? '', createdAt: Date.now() });
          return { status: 200, body: { runId: 'turn-win-1', status: 'started' } as T };
        }
        if (path === `/sessions/${encodeURIComponent('codex:win-child-1')}`) {
          return { status: 200, body: { session: { runState: childRunState } } as T };
        }
        throw new Error(`Unexpected path: ${path}`);
      },
    } as unknown as ConnectorClient;

    const runtime = createHubA2ARuntime({
      a2aStore,
      projectsStore,
      connectorClient: () => mockClient,
      pollIntervalMs: 0, // deterministic manual polling in test
    });

    try {
      const delegatePromise = runtime.coordinator.delegateTask({
        ownerUserId: 'default',
        authorityEpoch: 1,
        parentHubSessionId: parentId,
        parentToolCallId: 'tool-call-99',
        mode: 'subagent',
        targetRuntime: 'codex',
        targetEnvId: 'win',
        role: 'Windows Debugger',
        goal: 'Inspect /Users/dev/app/src/launcher.ts on Windows',
        wait: true,
      });

      // Allow dispatch microtasks to complete
      await new Promise(r => setTimeout(r, 20));

      // 1. Child enters waiting (approval needed) -> observation marks attentionRequired
      childRunState = 'waiting';
      await runtime.pollActiveTasksOnce();
      const obsWaiting = a2aStore.readObservationsByToolCallId('default', parentId).get('tool-call-99');
      assert.equal(obsWaiting?.agents[0]?.attentionRequired, true);

      // 2. Child finishes with Windows path -> automatically translated back to Mac path & settles inline!
      childRunState = 'idle';
      childMessages.push({
        id: 'a1',
        sessionKey: 'codex:win-child-1',
        role: 'assistant',
        text: 'Fixed issue in D:\\dev\\app\\src\\launcher.ts successfully.',
        createdAt: Date.now(),
      });
      const settledCount = await runtime.pollActiveTasksOnce();
      assert.equal(settledCount, 1);

      const res = await delegatePromise;
      assert.equal(res.status, 'completed');
      if (res.status === 'completed') {
        assert.match(res.summary, /\/Users\/dev\/app\/src\/launcher\.ts/);
      }

      // 3. Reload snapshot stores from disk & verify parent archive cascade cleans ephemeral children
      const reloadedProjects = new AsyncHubProjectsStore(join(dir, 'projects.json'));
      const childHubId = encodeHubSessionId('conn-win', 'codex:win-child-1');
      assert.equal(reloadedProjects.getSessionBinding('default', childHubId)?.sessionKind, 'ephemeral_subagent');
      const cleaned = reloadedProjects.deleteEphemeralChildrenForParent('default', parentId);
      assert.deepEqual(cleaned, [childHubId]);
      assert.equal(reloadedProjects.getSessionBinding('default', childHubId), undefined);
    } finally {
      runtime.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('real binary gzip bundle relay between source and target Connector A2A bundle endpoints', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'aod-a2a-real-bundle-relay-'));
  try {
    const srcRoot = join(dir, 'src-slot');
    const dstRoot = join(dir, 'dst-slot');
    mkdirSync(join(srcRoot, 'pkg'), { recursive: true });
    mkdirSync(dstRoot, { recursive: true });
    writeFileSync(join(srcRoot, 'pkg', 'artifact.txt'), 'binary-bundle-ok\n', 'utf8');

    const allowAllTokens: ConnectorFileAuthority = {
      authenticate: () => ({ tokenId: 'tok-1', label: 'test', scopes: ['files:read', 'files:write'] }),
      requireScope: () => ({ tokenId: 'tok-1', label: 'test', scopes: ['files:read', 'files:write'] }),
      hasScope: () => true,
    };

    const connectorApp = new Hono();
    connectorApp.use('*', async (c, next) => {
      await next();
      c.res.headers.set('x-agentopsdeck-connector-protocol', '1');
    });
    registerConnectorA2ABundleRoutes(connectorApp, {
      tokens: allowAllTokens,
      authorizedRoots: () => [srcRoot, dstRoot],
    });

    const realClient = new ConnectorClient(
      'http://connector.example.invalid',
      'tok-secret',
      req => connectorApp.fetch(req),
    );

    const projectsStore = new AsyncHubProjectsStore();
    const a2aStore = new AsyncHubA2AStore();
    const parentId = encodeHubSessionId('conn-src', 'antigravity:p1');
    const project = projectsStore.createProject('default', {
      slug: 'bundle-proj',
      name: 'Bundle Proj',
      defaultEnvId: 'src',
      defaultSlotId: 'main',
      slots: [{ slotId: 'main', label: 'Main', isPrimary: true }],
      environments: [
        { envId: 'src', connectionId: 'conn-src', label: 'Src', platform: 'darwin', slotPaths: { main: srcRoot } },
        { envId: 'dst', connectionId: 'conn-dst', label: 'Dst', platform: 'linux', slotPaths: { main: dstRoot } },
      ],
    });
    projectsStore.bindSession('default', parentId, {
      projectId: project.projectId,
      envId: 'src',
      primarySlotId: 'main',
      sessionKind: 'standard',
    });

    // Attach minimal session creation/send endpoints onto connectorApp for delegateTask
    connectorApp.post('/api/connector/v1/agents/codex/sessions', c => c.json({ key: 'codex:bundle-child' }, 201));
    connectorApp.post('/api/connector/v1/sessions/:key/messages', c => c.json({ runId: 'r1', status: 'started' }, 200));

    const runtime = createHubA2ARuntime({
      a2aStore,
      projectsStore,
      connectorClient: () => realClient,
      pollIntervalMs: 0,
    });

    try {
      const res = await runtime.coordinator.delegateTask({
        ownerUserId: 'default',
        authorityEpoch: 1,
        parentHubSessionId: parentId,
        mode: 'subagent',
        targetRuntime: 'codex',
        targetEnvId: 'dst',
        role: 'Bundle Receiver',
        goal: 'Verify transferred bundle',
        transferPaths: ['pkg/artifact.txt'],
        wait: false,
      });

      assert.equal(res.status, 'running_async');
      // Verify file landed inside dstRoot/.aod-a2a-staging/<bundleId>/pkg/artifact.txt
      const inboxRoot = join(dstRoot, '.aod-a2a-staging', `bundle-${res.taskId}`, 'pkg', 'artifact.txt');
      assert.equal(existsSync(inboxRoot), true);
      assert.equal(readFileSync(inboxRoot, 'utf8'), 'binary-bundle-ok\n');
    } finally {
      runtime.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
