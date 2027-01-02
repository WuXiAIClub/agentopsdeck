import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { Hono } from 'hono';
import { HubProjectsStore } from '../hub/hub-projects.js';
import { isHubProjectRoute, registerHubProjectRoutes } from './hub-workspace-projects.js';

function createTestApp() {
  const db = new DatabaseSync(':memory:');
  const store = new HubProjectsStore(db);
  const app = new Hono();
  const routes = registerHubProjectRoutes(app, {
    store,
    principal: c => {
      const userId = c.req.header('x-test-user') ?? 'user-a';
      return { userId, sessionId: `auth-${userId}`, scopes: ['admin'] } as never;
    },
    audit: { append() {} } as never,
  });
  return { db, store, app, routes };
}

test('isHubProjectRoute matches project and session binding routes', () => {
  assert.equal(isHubProjectRoute('GET', '/api/hub/v1/projects'), true);
  assert.equal(isHubProjectRoute('POST', '/api/hub/v1/projects/proj_1/translate-path'), true);
  assert.equal(isHubProjectRoute('GET', '/api/hub/v1/sessions/s1/project-binding'), true);
  assert.equal(isHubProjectRoute('POST', '/api/hub/v1/sessions/s1/promote-subagent'), true);
  assert.equal(isHubProjectRoute('GET', '/api/hub/v1/other'), false);
});

test('HTTP CRUD, slot/env routes, file roots, cross-OS translate-path, and session bindings', async () => {
  const { db, app, routes } = createTestApp();
  try {
    // Create project
    const createRes = await app.request('/api/hub/v1/projects', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        slug: 'cross-os',
        name: 'Cross OS Project',
        slots: [{ slotId: 'main', label: 'Main', isPrimary: true }],
        environments: [
          {
            envId: 'mac',
            connectionId: 'conn-mac',
            label: 'Mac',
            platform: 'darwin',
            slotPaths: { main: '/Users/dev/repo' },
          },
          {
            envId: 'win',
            connectionId: 'conn-win',
            label: 'Windows',
            platform: 'win32',
            slotPaths: { main: 'C:\\Users\\dev\\repo' },
          },
        ],
      }),
    });
    assert.equal(createRes.status, 201);
    const { project } = await createRes.json() as { project: { projectId: string; revision: number } };

    // Owner isolation
    const foreignGet = await app.request(`/api/hub/v1/projects/${project.projectId}`, {
      headers: { 'x-test-user': 'user-b' },
    });
    assert.equal(foreignGet.status, 404);

    // List & patch
    const listRes = await app.request('/api/hub/v1/projects');
    assert.equal(listRes.status, 200);
    assert.equal(((await listRes.json()) as { projects: unknown[] }).projects.length, 1);

    const patchRes = await app.request(`/api/hub/v1/projects/${project.projectId}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Cross OS Renamed', expectedRevision: project.revision }),
    });
    assert.equal(patchRes.status, 200);

    // Upsert slot & env
    const slotRes = await app.request(`/api/hub/v1/projects/${project.projectId}/slots/shared`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ label: 'Shared', readOnly: true }),
    });
    assert.equal(slotRes.status, 200);

    const envRes = await app.request(`/api/hub/v1/projects/${project.projectId}/environments/linux`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        connectionId: 'conn-linux',
        label: 'Linux',
        platform: 'linux',
        slotPaths: { main: '/home/dev/repo' },
      }),
    });
    assert.equal(envRes.status, 200);

    // File roots
    const rootsRes = await app.request(`/api/hub/v1/projects/${project.projectId}/files/roots`);
    assert.equal(rootsRes.status, 200);
    const rootsData = await rootsRes.json() as { roots: Array<{ envId: string; slotId: string; logicalUri: string }> };
    assert.equal(rootsData.roots.length, 3);

    // Cross-OS translate-path darwin -> win32
    const translateRes = await app.request(`/api/hub/v1/projects/${project.projectId}/translate-path`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        path: '/Users/dev/repo/src/index.ts',
        sourceEnvId: 'mac',
        targetEnvId: 'win',
      }),
    });
    assert.equal(translateRes.status, 200);
    const translated = await translateRes.json() as { uri: string; hostPath: string };
    assert.equal(translated.uri, 'project://main/src/index.ts');
    assert.equal(translated.hostPath, 'C:\\Users\\dev\\repo\\src\\index.ts');

    // Session binding PUT / GET / promote / DELETE
    const bindRes = await app.request('/api/hub/v1/sessions/hub-s1/project-binding', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        projectId: project.projectId,
        envId: 'mac',
        primarySlotId: 'main',
        sessionKind: 'ephemeral_subagent',
      }),
    });
    assert.equal(bindRes.status, 200);

    const getBindRes = await app.request('/api/hub/v1/sessions/hub-s1/project-binding');
    assert.equal(getBindRes.status, 200);
    const bindData = await getBindRes.json() as {
      binding: { sessionKind: string };
      workspace: { cwd: string };
    };
    assert.equal(bindData.binding.sessionKind, 'ephemeral_subagent');
    assert.equal(bindData.workspace.cwd, '/Users/dev/repo');

    const promoteRes = await app.request('/api/hub/v1/sessions/hub-s1/promote-subagent', { method: 'POST' });
    assert.equal(promoteRes.status, 200);
    assert.equal(((await promoteRes.json()) as { binding: { sessionKind: string } }).binding.sessionKind, 'promoted_subagent');

    const delBindRes = await app.request('/api/hub/v1/sessions/hub-s1/project-binding', { method: 'DELETE' });
    assert.equal(delBindRes.status, 200);

    // Delete project
    const delRes = await app.request(`/api/hub/v1/projects/${project.projectId}`, { method: 'DELETE' });
    assert.equal(delRes.status, 200);
  } finally {
    await routes.close();
    db.close();
  }
});
