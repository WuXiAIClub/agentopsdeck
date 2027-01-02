import assert from 'node:assert/strict';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { Hono } from 'hono';
import { computeNotebookEtag, mergeNotebookText3Way } from '@agentopsdeck/shared';
import { FederationAuditLog } from './audit.js';
import { FederationNotebookMountStore, FederationNotebookStore } from './notebooks.js';
import { NotebookChangeBus, createNotebookPeerHandlers } from './notebook-handlers.js';
import { registerNotebookMemberRoutes } from './notebook-member-http.js';
import { createPublicationHandler } from './peer-service.js';
import { Invitations, type Recipient } from './invitations.js';
import { ReadAuthority } from './read-authority.js';
import type { ReadTarget } from './read-authority.js';

const PEER: Recipient = {
  binding: { nodeId: 'node_11111111-1111-4111-8111-111111111111', hubId: 'hub-b', bindingId: 'bind-1' },
  actor: { issuer: 'hub-b', subject: 'alice' },
};

test('mergeNotebookText3Way auto-merges disjoint paragraphs and reports divergent edits', () => {
  const base = 'Intro\n\nSection A\n\nSection B\n\nFooter';
  assert.deepEqual(mergeNotebookText3Way(base, base, base), { merged: base, conflict: false, conflicts: [] });

  const local = 'Intro\n\nSection A updated\n\nSection B\n\nFooter';
  const remote = 'Intro\n\nSection A\n\nSection B updated\n\nFooter';
  const merged = mergeNotebookText3Way(base, local, remote);
  assert.equal(merged.conflict, false);
  assert.equal(merged.merged, 'Intro\n\nSection A updated\n\nSection B updated\n\nFooter');

  const localConflict = 'Intro\n\nSection A mine\n\nSection B\n\nFooter';
  const remoteConflict = 'Intro\n\nSection A theirs\n\nSection B\n\nFooter';
  const conflicted = mergeNotebookText3Way(base, localConflict, remoteConflict);
  assert.equal(conflicted.conflict, true);
  assert.equal(conflicted.conflicts.length, 1);
  assert.equal(conflicted.conflicts[0]?.local, 'Section A mine');
  assert.equal(conflicted.conflicts[0]?.remote, 'Section A theirs');

  const e1 = computeNotebookEtag({ hotRevision: 1, coldRevision: 0, scope: 'read', policyVersion: 1, title: 'Notes' });
  const e2 = computeNotebookEtag({ hotRevision: 2, coldRevision: 0, scope: 'read', policyVersion: 1, title: 'Notes' });
  assert.notEqual(e1, e2);
  assert.equal(e1.length, 24);
});

test('FederationNotebookStore & MountStore enforce CAS policy updates, retirement, and isolation', () => {
  const db = new DatabaseSync(':memory:');
  try {
    const store = new FederationNotebookStore(db);
    const mounts = new FederationNotebookMountStore(db, 'hub-b');
    const grant = store.offer(PEER, {
      kind: 'hub',
      targetId: 'default',
      ownerUserId: 'owner',
      title: 'Shared Spec',
      scope: 'read',
      includeArchive: false,
      until: Date.now() + 3_600_000,
    });
    assert.equal(store.pending(PEER).length, 1);
    assert.equal(store.resolve(PEER, grant.id), undefined, 'pending grant cannot resolve before accept');

    const accepted = store.accept(grant.id, PEER);
    assert.ok(accepted);
    assert.equal(accepted.scope, 'read');
    assert.equal(store.setPolicy(PEER.binding, grant.id, 99, { scope: 'edit' }), 'conflict');
    const upgraded = store.setPolicy(PEER.binding, grant.id, 1, { scope: 'edit', includeArchive: true });
    assert.ok(upgraded && upgraded !== 'conflict');
    assert.equal(upgraded.policyVersion, 2);
    assert.equal(upgraded.scope, 'edit');
    assert.equal(upgraded.includeArchive, true);

    const mountId = mounts.attach(PEER.actor, PEER.binding, grant.id, accepted.alias);
    assert.equal(mounts.sources(PEER.actor, mountId).length, 1);
    assert.equal(mounts.leave(PEER.actor, mountId), 1);
    assert.equal(mounts.sources(PEER.actor, mountId).length, 0);
    assert.throws(() => mounts.attach(PEER.actor, PEER.binding, grant.id, accepted.alias), /Retired/);

    assert.equal(store.retire(PEER.binding, grant.id), true);
    assert.equal(store.resolve(PEER, grant.id), undefined);
  } finally {
    db.close();
  }
});

test('end-to-end notebook peer + member HTTP enforces read/edit scopes, ETag 304, CAS 409, archive gate, and audit', async () => {
  const db = new DatabaseSync(':memory:');
  try {
    const store = new FederationNotebookStore(db);
    const mounts = new FederationNotebookMountStore(db, 'hub-b');
    const audit = new FederationAuditLog(db);
    const changeBus = new NotebookChangeBus();
    const hotDoc = { resourceId: 'default', text: 'Initial spec', revision: 1, updatedAt: 100 };
    const coldDoc = { resourceId: 'default', text: 'Archived v0', revision: 1, updatedAt: 90 };

    const notebookHandlers = createNotebookPeerHandlers({
      store,
      audit,
      changeBus,
      labelForBinding: () => 'Hub B',
      async hubProxy(input) {
        const isArchive = input.path.endsWith('/archive');
        const target = isArchive ? coldDoc : hotDoc;
        if (input.method === 'GET') {
          return { status: 200, contentType: 'application/json', body: new Uint8Array(Buffer.from(JSON.stringify(target))) };
        }
        if (input.method === 'PUT' && input.body) {
          const body = JSON.parse(Buffer.from(input.body).toString('utf8')) as { text: string; revision: number };
          if (body.revision !== target.revision) {
            return { status: 409, contentType: 'application/json', body: new Uint8Array(Buffer.from('{"error":"conflict"}')) };
          }
          target.text = body.text;
          target.revision++;
          target.updatedAt = Date.now();
          return { status: 200, contentType: 'application/json', body: new Uint8Array(Buffer.from(JSON.stringify(target))) };
        }
        return { status: 404, contentType: 'application/json', body: new Uint8Array() };
      },
    });

    const invites = new Invitations(db);
    const auth = new ReadAuthority(db, PEER.binding.nodeId);
    const grant = store.offer(PEER, {
      kind: 'hub',
      targetId: 'default',
      ownerUserId: 'owner',
      title: 'Team Notes',
      scope: 'read',
      includeArchive: false,
      until: Date.now() + 3_600_000,
    });

    // Call notebook handlers directly via a local test dispatch harness matching peer-service contract.
    const pub = createPublicationHandler([], auth, invites, () => undefined, {
      read: async () => undefined,
    } as never, undefined, undefined, undefined, undefined, () => true, { notebookHandlers });
    assert.ok(pub);

    const app = new Hono();
    const dispatch = async (_target: ReadTarget, path: string, signal: AbortSignal, submission?: Record<string, unknown>) => {
      const url = `https://peer.local${path}`;
      const method = submission || path.endsWith('/accept') ? 'POST' : 'GET';
      const req = new Request(url, {
        method,
        ...(submission ? { headers: { 'content-type': 'application/json' }, body: JSON.stringify(submission) } : {}),
        signal,
      });
      if (path === '/notebook-invitations/pending') {
        return Response.json({ invitations: notebookHandlers.pending(PEER) });
      }
      const acceptMatch = /^\/notebook-invitations\/([a-f0-9-]+)\/accept$/.exec(path);
      if (acceptMatch) {
        const res = notebookHandlers.accept(PEER, acceptMatch[1]!);
        return res ? Response.json(res) : new Response(null, { status: 404 });
      }
      const metaMatch = /^\/notebooks\/([a-f0-9-]+)\/meta$/.exec(path);
      if (metaMatch) {
        const res = notebookHandlers.meta(PEER, metaMatch[1]!);
        return res ? Response.json(res) : new Response(null, { status: 404 });
      }
      const snapMatch = /^\/notebooks\/([a-f0-9-]+)\/snapshot(?:\?since=([a-f0-9]+))?$/.exec(path);
      if (snapMatch) {
        const res = await notebookHandlers.snapshot(PEER, snapMatch[1]!, snapMatch[2], req.signal);
        if (res.status === 304) return new Response(null, { status: 304, headers: { etag: res.etag } });
        if (res.status === 200) return Response.json(res.snapshot, { headers: { etag: res.snapshot.etag } });
        return new Response(null, { status: res.status });
      }
      const archMatch = /^\/notebooks\/([a-f0-9-]+)\/archive$/.exec(path);
      if (archMatch) {
        const res = await notebookHandlers.archive(PEER, archMatch[1]!, req.signal);
        return res.status === 200 ? Response.json(res) : new Response(null, { status: res.status });
      }
      const saveMatch = /^\/notebooks\/([a-f0-9-]+)\/save$/.exec(path);
      if (saveMatch) {
        const d = (submission ?? {}) as { expectedRevision: number; text: string; policyVersion: number };
        const res = await notebookHandlers.save(PEER, saveMatch[1]!, d, req.signal);
        if (res.status === 200 || res.status === 409) return Response.json(res, { status: res.status });
        return new Response(null, { status: res.status });
      }
      return new Response(null, { status: 404 });
    };

    registerNotebookMemberRoutes(app, {
      getActor: () => PEER.actor,
      check: async () => undefined,
      notebookMounts: mounts,
      dispatch,
      peers: [{ recipient: PEER, dispatch: dispatch as never, label: 'Hub B' }],
    });

    const invRes = await app.request('/notebook-mounts/invitations');
    assert.equal(invRes.status, 200);
    assert.equal((await invRes.json()).invitations.length, 1);

    const accRes = await app.request('/notebook-mounts/accept', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ publisher: PEER.binding.bindingId, id: grant.id }),
    });
    assert.equal(accRes.status, 201);
    const { mountId } = await accRes.json() as { mountId: string };

    const snap1 = await app.request(`/notebook-mounts/${mountId}/snapshot`);
    assert.equal(snap1.status, 200);
    const snapJson = await snap1.json() as { text: string; etag: string; revision: number };
    assert.equal(snapJson.text, 'Initial spec');

    const snap304 = await app.request(`/notebook-mounts/${mountId}/snapshot?since=${snapJson.etag}`);
    assert.equal(snap304.status, 304);

    // Read-only grant rejects edits and archive reads.
    const denyWrite = await app.request(`/notebook-mounts/${mountId}`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ expectedRevision: 1, text: 'hacked', policyVersion: 1 }),
    });
    assert.equal(denyWrite.status, 403);
    assert.equal((await app.request(`/notebook-mounts/${mountId}/archive`)).status, 403);

    // Upgrade to edit + includeArchive.
    const upgraded = store.setPolicy(PEER.binding, grant.id, 1, { scope: 'edit', includeArchive: true });
    assert.ok(upgraded && upgraded !== 'conflict');

    // Stale policyVersion triggers 409 conflict with current snapshot.
    const stalePolicy = await app.request(`/notebook-mounts/${mountId}`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ expectedRevision: 1, text: 'stale', policyVersion: 1 }),
    });
    assert.equal(stalePolicy.status, 409);

    // Valid edit succeeds and records audit.
    const editOk = await app.request(`/notebook-mounts/${mountId}`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ expectedRevision: 1, text: 'Updated spec', policyVersion: 2 }),
    });
    assert.equal(editOk.status, 200);
    assert.equal(hotDoc.text, 'Updated spec');
    assert.equal((await app.request(`/notebook-mounts/${mountId}/archive`)).status, 200);

    const events = audit.recent({ limit: 10 });
    assert.ok(events.some(e => e.event === 'notebook_grant'));
    assert.ok(events.some(e => e.event === 'notebook_write'));

    // Revoke immediately blocks subsequent reads.
    assert.equal(store.retire(PEER.binding, grant.id), true);
    assert.equal((await app.request(`/notebook-mounts/${mountId}/snapshot`)).status, 404);
  } finally {
    db.close();
  }
});

test('notebook handlers pass styled-markdown-v2, sanitize sender, support search, and push local updates on SSE', async () => {
  const db = new DatabaseSync(':memory:');
  try {
    const store = new FederationNotebookStore(db);
    const mounts = new FederationNotebookMountStore(db, PEER.binding.hubId);
    const audit = new FederationAuditLog(db);
    const changeBus = new NotebookChangeBus();
    const grant = store.offer(PEER, {
      kind: 'hub',
      targetId: 'default',
      ownerUserId: 'owner-1',
      title: 'Formatted Spec',
      scope: 'edit',
      includeArchive: false,
      until: Date.now() + 3_600_000,
    });
    assert.ok(store.accept(grant.id, PEER));

    const seenFormats: Array<string | undefined> = [];
    const seenSenders: Array<string | undefined> = [];
    let hotDoc = { resourceId: '["hub-notebook",1]', text: '<span data-agentopsdeck-note="v2;c=red">hello</span>', revision: 1, updatedAt: 100 };

    const handlers = createNotebookPeerHandlers({
      store,
      audit,
      changeBus,
      hubProxy: async (input) => {
        if (input.method === 'PUT') {
          seenFormats.push(input.notebookFormat);
          seenSenders.push(input.senderLabel);
          const body = JSON.parse(Buffer.from(input.body ?? new Uint8Array()).toString('utf8')) as { text: string; revision: number };
          if (body.revision !== hotDoc.revision) {
            return { status: 409, contentType: 'application/json', body: new Uint8Array(Buffer.from('{}')) };
          }
          hotDoc = { ...hotDoc, text: body.text, revision: hotDoc.revision + 1, updatedAt: 200 };
          return { status: 200, contentType: 'application/json', body: new Uint8Array(Buffer.from(JSON.stringify(hotDoc))) };
        }
        return { status: 200, contentType: 'application/json', body: new Uint8Array(Buffer.from(JSON.stringify(hotDoc))) };
      },
    });

    // Member route enforces check(), strips spoofed sender.label, and exposes /search.
    const app = new Hono();
    let checkCalls = 0;
    const mountId = mounts.attach(PEER.actor, PEER.binding, grant.id, grant.alias);
    registerNotebookMemberRoutes(app, {
      getActor: () => PEER.actor,
      check: async () => { checkCalls += 1; },
      notebookMounts: mounts,
      peers: [],
      dispatch: async (_target, path, signal, submission) => {
        if (path.includes('/search?q=')) {
          const q = new URL('https://peer.local' + path).searchParams.get('q') ?? '';
          const res = await handlers.search(PEER, grant.id, q, signal);
          return res.status === 200 ? Response.json({ matches: res.matches }) : new Response(null, { status: res.status });
        }
        if (path.endsWith('/save')) {
          const d = (submission ?? {}) as { expectedRevision: number; text: string; policyVersion: number; sender?: { label?: string } };
          const res = await handlers.save(PEER, grant.id, {
            expectedRevision: d.expectedRevision,
            text: d.text,
            policyVersion: d.policyVersion,
            senderLabel: d.sender?.label,
          }, signal);
          return res.status === 200 || res.status === 409 ? Response.json(res, { status: res.status }) : new Response(null, { status: res.status });
        }
        return new Response(null, { status: 404 });
      },
    });

    const saveRes = await app.request(`/notebook-mounts/${mountId}`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        expectedRevision: 1,
        text: '<span data-agentopsdeck-note="v2;c=blue">world</span>',
        policyVersion: 1,
        sender: { label: 'spoofed-attacker' },
      }),
    });
    assert.equal(saveRes.status, 200);
    assert.equal(checkCalls, 1);
    assert.deepEqual(seenFormats, ['styled-markdown-v2']);
    assert.deepEqual(seenSenders, ['alice']);

    const searchRes = await app.request(`/notebook-mounts/${mountId}/search?q=world`);
    assert.equal(searchRes.status, 200);
    const searchJson = await searchRes.json() as { matches: Array<{ section: string; line: number }> };
    assert.equal(searchJson.matches.length, 1);

    // Local publisher edit notifies SSE stream via targetKind + targetId, and cancel cleans up cleanly.
    const ac = new AbortController();
    const sse = await handlers.stream(PEER, grant.id, undefined, ac.signal);
    assert.ok(sse && sse.body);
    const reader = sse.body.getReader();
    const firstChunk = await reader.read();
    assert.equal(firstChunk.done, false);
    hotDoc = { ...hotDoc, text: 'Local owner update', revision: 3, updatedAt: 300 };
    changeBus.emit({ kind: 'update', targetKind: 'hub', targetId: 'default' });
    const pushed = await reader.read();
    assert.equal(pushed.done, false);
    assert.match(new TextDecoder().decode(pushed.value), /Local owner update/);
    await reader.cancel();
    ac.abort();
  } finally {
    db.close();
  }
});
