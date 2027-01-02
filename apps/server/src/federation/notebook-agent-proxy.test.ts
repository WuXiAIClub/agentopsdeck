import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { Hono } from 'hono';
import { FederationNotebookMountStore } from './notebooks.js';
import { registerNotebookMemberRoutes } from './notebook-member-http.js';
import {
  FEDERATED_NOTEBOOK_RESOURCE_PREFIX,
  parseFederatedNotebookResourceId,
  proxyFederatedNotebookAgentRead,
  proxyFederatedNotebookAgentWrite,
} from './notebook-agent-proxy.js';
import type { Recipient } from './invitations.js';

const PEER: Recipient = {
  binding: { nodeId: 'node_11111111-1111-4111-8111-111111111111', hubId: 'hub-b', bindingId: 'pair-b' },
  actor: { issuer: 'hub-b', subject: 'alice' },
};

test('parseFederatedNotebookResourceId validates federated-notebook:<uuid>', () => {
  const id = '11111111-2222-4333-8444-555555555555';
  assert.equal(parseFederatedNotebookResourceId(`${FEDERATED_NOTEBOOK_RESOURCE_PREFIX}${id}`), id);
  assert.equal(parseFederatedNotebookResourceId('default'), undefined);
  assert.equal(parseFederatedNotebookResourceId('federated-notebook:not-a-uuid'), undefined);
});

test('proxyFederatedNotebookAgentRead/Write enforce archive gate, revision CAS, and edit scope', async () => {
  const db = new DatabaseSync(':memory:');
  try {
    const mounts = new FederationNotebookMountStore(db, 'hub-b');
    const grantId = '22222222-3333-4444-8555-666666666666';
    const mountId = mounts.attach(PEER.actor, PEER.binding, grantId, 'alias-note');
    const resourceId = `${FEDERATED_NOTEBOOK_RESOURCE_PREFIX}${mountId}`;
    let includeArchive = false;
    let scope: 'read' | 'edit' = 'read';
    let text = 'Hello federated world';

    const deps = {
      mounts,
      dispatch: async (_target: unknown, path: string, _signal: AbortSignal, submission?: Record<string, unknown>) => {
        if (path.includes('/snapshot')) {
          return Response.json({
            resourceId: 'nb-1',
            text,
            revision: 3,
            updatedAt: 100,
            ...(includeArchive ? { archiveText: 'Cold archive', archiveRevision: 1 } : {}),
            scope,
            includeArchive,
            policyVersion: 1,
            etag: '0123456789abcdef01234567',
          });
        }
        if (path.includes('/save') && submission) {
          if (scope !== 'edit') return Response.json({ error: 'read_only' }, { status: 403 });
          text = String(submission.text);
          return Response.json({ snapshot: { text, revision: 4 } });
        }
        if (path.includes('/search')) {
          return Response.json({
            matches: [
              { section: 'hot', line: 1, snippet: 'Hello federated world' },
              { section: 'archive', line: 1, snippet: 'Cold archive' },
            ],
          });
        }
        return new Response(null, { status: 404 });
      },
    };
    const sig = new AbortController().signal;

    const hot = await proxyFederatedNotebookAgentRead(deps, PEER.actor, resourceId, new URLSearchParams('area=hot&start=0&limit=5'), sig);
    assert.equal(hot.status, 200);
    assert.equal(hot.body.text, 'Hello');

    const stale = await proxyFederatedNotebookAgentRead(deps, PEER.actor, resourceId, new URLSearchParams('area=hot&revision=2'), sig);
    assert.equal(stale.status, 409);

    const coldDenied = await proxyFederatedNotebookAgentRead(deps, PEER.actor, resourceId, new URLSearchParams('area=cold'), sig);
    assert.equal(coldDenied.status, 403);

    const writeDenied = await proxyFederatedNotebookAgentWrite(deps, PEER.actor, resourceId, { text: 'X', expectedRevision: 3, policyVersion: 1 }, sig);
    assert.equal(writeDenied.status, 403);

    includeArchive = true;
    scope = 'edit';
    const coldOk = await proxyFederatedNotebookAgentRead(deps, PEER.actor, resourceId, new URLSearchParams('area=cold'), sig);
    assert.equal(coldOk.status, 200);
    assert.equal(coldOk.body.text, 'Cold archive');

    const search = await proxyFederatedNotebookAgentRead(deps, PEER.actor, resourceId, new URLSearchParams('area=hot&q=Hello'), sig);
    assert.equal(search.status, 200);
    assert.equal((search.body.results as unknown[]).length, 1);

    const writeOk = await proxyFederatedNotebookAgentWrite(deps, PEER.actor, resourceId, { text: 'Updated', expectedRevision: 3, policyVersion: 1 }, sig);
    assert.equal(writeOk.status, 200);
    assert.equal(text, 'Updated');

    // Verify the live HTTP member routes wire proxyFederatedNotebookAgentRead/Write end-to-end.
    const app = new Hono();
    registerNotebookMemberRoutes(app, {
      getActor: () => PEER.actor,
      check: async () => undefined,
      notebookMounts: mounts,
      dispatch: deps.dispatch,
      peers: [],
    });
    const httpRead = await app.request(`/notebook-mounts/${mountId}/agent?area=hot&start=0&limit=7`);
    assert.equal(httpRead.status, 200);
    const httpReadBody = await httpRead.json() as { text: string; area: string };
    assert.equal(httpReadBody.text, 'Updated');
    assert.equal(httpReadBody.area, 'hot');

    const httpWrite = await app.request(`/notebook-mounts/${mountId}/agent`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'Via HTTP', expectedRevision: 3, policyVersion: 1 }),
    });
    assert.equal(httpWrite.status, 200);
    assert.equal(text, 'Via HTTP');
  } finally {
    db.close();
  }
});
