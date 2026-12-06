import test from 'node:test';
import assert from 'node:assert/strict';
import { Hono } from 'hono';
import { DatabaseSync } from 'node:sqlite';
import { encodeHubSessionId } from '../hub/session-id.js';
import { WorkspaceOrchestrationStore } from '../hub/workspace-orchestration.js';
import { registerHubOrchestrationRoutes } from './hub-workspace-orchestration.js';
import type { ConnectorClient, ConnectorClientResolver } from '../hub/connector-client.js';

function createApp() {
  const app = new Hono();
  const db = new DatabaseSync(':memory:');
  const store = new WorkspaceOrchestrationStore(db);
  const audit = {
    append: () => ({ id: 'a1', ts: Date.now(), event: 'api_authz' as const, outcome: 'success' as const }),
  };
  const routes = registerHubOrchestrationRoutes(app, {
    principal: c => {
      const userId = c.req.header('x-test-user') ?? 'user-1';
      return { userId, admin: true, method: 'key' as const };
    },
    audit,
    store,
  });
  return { app, db, store, routes };
}

test('hub orchestration routes CRUD groups, members, tasks, state, and events with user isolation', async () => {
  const { app, db, routes } = createApp();
  try {
    const createRes = await app.request('http://local/api/hub/v1/workspace/orchestrations', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-test-user': 'alice' },
      body: JSON.stringify({
        name: 'Release Orchestration',
        layoutId: 'layout-prod',
        members: [
          { sessionId: 'connA:mod', role: 'moderator', displayLabel: 'Moderator' },
          { sessionId: 'connB:worker1', role: 'worker', specialty: 'frontend' },
        ],
      }),
    });
    assert.equal(createRes.status, 201);
    const created = await createRes.json() as { group: { id: string; revision: number; policy: { dispatchMode: string; reportMode: string } } };
    assert.equal(created.group.policy.dispatchMode, 'auto');
    assert.equal(created.group.policy.reportMode, 'immediate');

    const bobGet = await app.request(`http://local/api/hub/v1/workspace/orchestrations/${created.group.id}`, {
      headers: { 'x-test-user': 'bob' },
    });
    assert.equal(bobGet.status, 404);

    const startRes = await app.request(`http://local/api/hub/v1/workspace/orchestrations/${created.group.id}/state`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-test-user': 'alice' },
      body: JSON.stringify({ action: 'start' }),
    });
    assert.equal(startRes.status, 200);
    const started = await startRes.json() as { group: { state: string } };
    assert.equal(started.group.state, 'running');

    const upsertRes = await app.request(`http://local/api/hub/v1/workspace/orchestrations/${created.group.id}/members`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', 'x-test-user': 'alice' },
      body: JSON.stringify({ sessionId: 'connC:rev1', role: 'reviewer', specialty: 'qa' }),
    });
    assert.equal(upsertRes.status, 200);
    const withRev = await upsertRes.json() as { group: { members: unknown[] } };
    assert.equal(withRev.group.members.length, 3);

    const taskRes = await app.request(`http://local/api/hub/v1/workspace/orchestrations/${created.group.id}/tasks`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-test-user': 'alice' },
      body: JSON.stringify({
        fromSessionId: 'connA:mod',
        toSessionId: 'connB:worker1',
        title: 'Build UI',
        prompt: 'Implement orchestration panel',
      }),
    });
    assert.equal(taskRes.status, 201);
    const taskBody = await taskRes.json() as { task: { id: string; status: string } };
    assert.equal(taskBody.task.status, 'pending');

    const patchTaskRes = await app.request(
      `http://local/api/hub/v1/workspace/orchestrations/${created.group.id}/tasks/${taskBody.task.id}`,
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', 'x-test-user': 'alice' },
        body: JSON.stringify({ status: 'completed', resultSummary: 'Panel implemented' }),
      },
    );
    assert.equal(patchTaskRes.status, 200);
    const patchedTask = await patchTaskRes.json() as { task: { status: string; resultSummary: string } };
    assert.equal(patchedTask.task.status, 'completed');
    assert.equal(patchedTask.task.resultSummary, 'Panel implemented');

    const eventsRes = await app.request(`http://local/api/hub/v1/workspace/orchestrations/${created.group.id}/events`, {
      headers: { 'x-test-user': 'alice' },
    });
    assert.equal(eventsRes.status, 200);
    const eventsBody = await eventsRes.json() as { events: { kind: string }[] };
    assert.ok(eventsBody.events.some(event => event.kind === 'task_completed'));

    const delMemberRes = await app.request(
      `http://local/api/hub/v1/workspace/orchestrations/${created.group.id}/members/${encodeURIComponent('connC:rev1')}`,
      { method: 'DELETE', headers: { 'x-test-user': 'alice' } },
    );
    assert.equal(delMemberRes.status, 200);

    const delGroupRes = await app.request(`http://local/api/hub/v1/workspace/orchestrations/${created.group.id}`, {
      method: 'DELETE',
      headers: { 'x-test-user': 'alice' },
    });
    assert.equal(delGroupRes.status, 200);
  } finally {
    await routes.close();
    db.close();
  }
});

test('hub orchestration routes dispatch and report tasks across connectors', async () => {
  const app = new Hono();
  const db = new DatabaseSync(':memory:');
  const store = new WorkspaceOrchestrationStore(db);
  const sent: Array<{ connectionId: string; path: string; body: Record<string, unknown> }> = [];
  const connectorClient = ((connectionId: string) => ({
    jsonResponse: async (path: string, init?: RequestInit) => {
      const method = init?.method ?? 'GET';
      if (method === 'GET') {
        return { status: 200, body: { messages: [] } };
      }
      sent.push({
        connectionId,
        path,
        body: typeof init?.body === 'string' ? JSON.parse(init.body) as Record<string, unknown> : {},
      });
      return { status: 200, body: { messageId: `m-${sent.length}` } };
    },
  }) as unknown as ConnectorClient) as unknown as ConnectorClientResolver;
  const routes = registerHubOrchestrationRoutes(app, {
    principal: c => ({ userId: c.req.header('x-test-user') ?? 'alice', admin: true, method: 'key' as const }),
    audit: { append: () => ({ id: 'a1', ts: Date.now(), event: 'api_authz' as const, outcome: 'success' as const }) },
    store,
    connectorClient,
  });
  try {
    const modId = encodeHubSessionId('conn-mod', 'codex:lead');
    const workerId = encodeHubSessionId('conn-worker', 'antigravity:fe');
    const createRes = await app.request('http://local/api/hub/v1/workspace/orchestrations', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-test-user': 'alice' },
      body: JSON.stringify({
        name: 'Route Engine Test',
        policy: { dispatchMode: 'manual', reportMode: 'immediate', autoInjectRoleContext: false },
        members: [
          { sessionId: modId, role: 'moderator' },
          { sessionId: workerId, role: 'worker' },
        ],
      }),
    });
    assert.equal(createRes.status, 201);
    const { group } = await createRes.json() as { group: { id: string } };

    await app.request(`http://local/api/hub/v1/workspace/orchestrations/${group.id}/state`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-test-user': 'alice' },
      body: JSON.stringify({ action: 'start' }),
    });

    const taskRes = await app.request(`http://local/api/hub/v1/workspace/orchestrations/${group.id}/tasks`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-test-user': 'alice' },
      body: JSON.stringify({
        fromSessionId: modId,
        toSessionId: workerId,
        title: 'Manual task',
        prompt: 'Verify manual dispatch endpoint',
      }),
    });
    assert.equal(taskRes.status, 201);
    const { task, delivered } = await taskRes.json() as { task: { id: string; status: string }; delivered: boolean };
    assert.equal(delivered, false);
    assert.equal(task.status, 'pending');

    const dispatchRes = await app.request(
      `http://local/api/hub/v1/workspace/orchestrations/${group.id}/tasks/${task.id}/dispatch`,
      { method: 'POST', headers: { 'x-test-user': 'alice' } },
    );
    assert.equal(dispatchRes.status, 200);
    const dispatchBody = await dispatchRes.json() as { delivered: boolean; task: { status: string } };
    assert.equal(dispatchBody.delivered, true);
    assert.equal(dispatchBody.task.status, 'dispatched');
    assert.equal(sent.length, 1);
    assert.equal(sent[0]!.connectionId, 'conn-worker');

    const reportRes = await app.request(
      `http://local/api/hub/v1/workspace/orchestrations/${group.id}/tasks/${task.id}/report`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-test-user': 'alice' },
        body: JSON.stringify({ status: 'completed', summary: 'All done' }),
      },
    );
    assert.equal(reportRes.status, 200);
    const reportBody = await reportRes.json() as { deliveredReport: boolean; reportedTaskIds: string[] };
    assert.equal(reportBody.deliveredReport, true);
    assert.deepEqual(reportBody.reportedTaskIds, [task.id]);
    assert.equal(sent.length, 2);
    assert.equal(sent[1]!.connectionId, 'conn-mod');
  } finally {
    await routes.close();
    db.close();
  }
});
