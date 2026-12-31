import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { AsyncHubMemberRequests } from '../hub/async-member-request.js';
import type { AsyncHubMemberOwner } from '../hub/async-member-owner.js';
import { memberHttp } from './member-http.js';
import { readHttp } from './read-http.js';
import { MountStore } from './mount-store.js';
import { ReadAuthority } from './read-authority.js';
import { bindingKey, principalKey } from './foundation.js';

test('only the paired account can accept and a changed account prevents attachment', async t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const mounts = new MountStore(db, 'B');
  const actor = { issuer: 'B', subject: 'alice' };
  const binding = { hubId: 'B', bindingId: 'pair', nodeId: 'node_00000000-0000-4000-8000-000000000001' };
  const id = '00000000-0000-4000-8000-000000000002';
  let user = 'bob', calls = 0;
  const scope = 'b'.repeat(64);
  const requests = new AsyncHubMemberRequests({ command: async () => ({
    principal: { userId: user, admin: false }, recoveryScope: scope,
  }) } as Pick<AsyncHubMemberOwner, 'command'>);
  t.after(() => requests.close());
  const app = memberHttp('B', requests, mounts, async () => assert.fail(), [{
    recipient: { binding, actor }, dispatch: async () => {
      if (++calls === 1) user = 'bob';
      return Response.json({ id, protocol: 1, alias: 'shared', actor: principalKey(actor),
        binding: bindingKey(binding), deadline: Date.now() + 60000 });
    },
  }]);
  const path = '/publishers/pair/invitations/' + id + '/accept';
  const accept = () => app.request(path, { method: 'POST', headers: { 'x-agentopsdeck-recovery-scope': scope } });
  assert.deepEqual(await (await app.request('/publishers')).json(), { publishers: [] });
  assert.equal((await accept()).status, 404);
  user = 'alice';
  assert.equal((await app.request(path, { method: 'POST' })).status, 409);
  assert.equal(calls, 0);
  assert.equal((await accept()).status, 401);
  assert.deepEqual(mounts.candidates(actor, ''), []);
  user = 'alice';
  assert.equal((await accept()).status, 200);
  assert.equal(mounts.candidates(actor, '').length, 1);
  const mount = mounts.candidates(actor)[0]!.mountId;
  const leave = () => app.request('/mounts/' + mount + '/leave', { method: 'POST',
    headers: { 'x-agentopsdeck-recovery-scope': scope } });
  user = 'bob';
  assert.deepEqual(await (await leave()).json(), { detached: 0 });
  user = 'alice';
  assert.deepEqual(await (await leave()).json(), { detached: 1 });
  assert.deepEqual(await (await leave()).json(), { detached: 0 });
  assert.equal(mounts.resolve(actor, mount), undefined);
  assert.notEqual((await accept()).status, 200);
});

test('member routes pin the original account through delivery and never read history for the directory', async t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const nodeId = 'node_00000000-0000-4000-8000-000000000001';
  const binding = { nodeId, hubId: 'B', bindingId: 'b' };
  const actor = { issuer: 'B', subject: 'alice' };
  const resource = { kind: 'session' as const, nodeId, alias: 'shared' };
  const owner = new ReadAuthority(db, nodeId, () => 1);
  owner.bind(binding);
  owner.apply({ binding, actor, resource, grantId: 'g' }, 0, 100, 200);
  const mounts = new MountStore(db, 'B');
  const id = mounts.attach(actor, binding, 'g', resource);
  let user = '';
  const requests = new AsyncHubMemberRequests({ command: async () => user ? {
    principal: { userId: user, admin: user === 'bob' }, recoveryScope: 'a'.repeat(64),
  } : null } as Pick<AsyncHubMemberOwner, 'command'>);
  t.after(() => requests.close());
  let reads = 0;
  const remote = readHttp(owner, async () => ({ binding, actor, resource, grantId: 'g' }),
    async () => assert.fail('directory must not read history'));
  const app = memberHttp('B', requests, mounts, async (_, path) => {
    if (path.endsWith('/access')) return remote.request(path);
    reads++;
    user = 'bob';
    return Response.json({ messages: [{ sequence: 1, role: 'user', text: 'private' }],
      cursor: 1, checkpoint: 'f'.repeat(64) });
  });
  const path = '/mounts/' + id + '/messages';
  assert.equal((await app.request('/mounts')).status, 401);
  user = 'bob';
  assert.deepEqual(await (await app.request('/mounts?subject=alice')).json(), { sessions: [] });
  assert.equal((await app.request(path)).status, 404);
  user = 'alice';
  assert.equal((await app.request('/mounts', { headers: { 'x-agentopsdeck-recovery-scope': 'stale' } })).status, 409);
  assert.deepEqual(await (await app.request('/mounts')).json(), { sessions: [{ mountId: id, readOnly: true }], cursor: id });
  assert.equal(reads, 0);
  const offline = mounts.attach(actor, binding, 'offline', { ...resource, alias: 'offline' });
  const mixed = memberHttp('B', requests, mounts, async (target, route) => {
    if (target.grantId === 'offline') throw new Error('offline');
    return remote.request(route);
  });
  const mixedPage = await (await mixed.request('/mounts')).json() as { sessions: unknown };
  assert.deepEqual(mixedPage.sessions, [{ mountId: id, readOnly: true }]);
  assert.ok(mounts.resolve(actor, offline), 'temporary outage does not retire the mount');
  mounts.detach(actor, binding, 'offline');
  const reply = await app.request(path);
  assert.equal(reads, 1);
  assert.equal(reply.status, 401);
  assert.equal(await reply.text(), '');
  user = 'alice';
  owner.revoke(binding, 'g');
  assert.deepEqual(await (await app.request('/mounts')).json(), { sessions: [], cursor: id });
});

test('federation /proxy allows admin POST with body through bodyLimit and still blocks non-admins', async t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const mounts = new MountStore(db, 'B');
  const actor = { issuer: 'B', subject: 'owner' };
  const binding = { hubId: 'B', bindingId: 'pair-a', nodeId: 'node_00000000-0000-4000-8000-000000000001' };
  const scope = 'c'.repeat(64);
  let isAdmin = true;
  const requests = new AsyncHubMemberRequests({ command: async () => ({
    principal: { userId: 'owner', admin: isAdmin }, recoveryScope: scope,
  }) } as Pick<AsyncHubMemberOwner, 'command'>);
  t.after(() => requests.close());
  let forwarded = 0;
  const app = memberHttp('B', requests, mounts, async () => assert.fail(), [{
    recipient: { binding, actor },
    dispatch: async (_target, route, _signal, payload) => {
      assert.equal(route, '/hub-proxy');
      assert.equal((payload as { method: string }).method, 'POST');
      forwarded += 1;
      return Response.json({ ok: true });
    },
  }]);
  const url = '/proxy/pair-a/api/hub/v1/sessions/local%3Aabc/messages';
  const send = () => app.request(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-agentopsdeck-recovery-scope': scope },
    body: JSON.stringify({ message: 'hello' }),
  });
  const ok = await send();
  assert.equal(ok.status, 200);
  assert.deepEqual(await ok.json(), { ok: true });
  assert.equal(forwarded, 1);
  isAdmin = false;
  const denied = await send();
  assert.equal(denied.status, 403);
  assert.equal(forwarded, 1);
});

test('federation /proxy forwards conditional ETag/If-None-Match and returns empty 304', async t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const mounts = new MountStore(db, 'B');
  const actor = { issuer: 'B', subject: 'owner' };
  const binding = { hubId: 'B', bindingId: 'pair-etag', nodeId: 'node_00000000-0000-4000-8000-000000000001' };
  const scope = 'e'.repeat(64);
  const requests = new AsyncHubMemberRequests({ command: async () => ({
    principal: { userId: 'owner', admin: true }, recoveryScope: scope,
  }) } as Pick<AsyncHubMemberOwner, 'command'>);
  t.after(() => requests.close());
  const received: Array<{ ifNoneMatch?: string; historyDelta?: string }> = [];
  const app = memberHttp('B', requests, mounts, async () => assert.fail(), [{
    recipient: { binding, actor },
    dispatch: async (_target, route, _signal, payload) => {
      assert.equal(route, '/hub-proxy');
      const body = payload as { ifNoneMatch?: string; historyDelta?: string };
      received.push({
        ...(body.ifNoneMatch ? { ifNoneMatch: body.ifNoneMatch } : {}),
        ...(body.historyDelta ? { historyDelta: body.historyDelta } : {}),
      });
      if (!body.ifNoneMatch) {
        return new Response(JSON.stringify({ messages: [{ id: 'm1' }] }), {
          status: 200,
          headers: {
            'content-type': 'application/json',
            etag: '"hist-etag-1"',
            'x-agentopsdeck-history-meta': '{"sourceCursor":"c1"}',
          },
        });
      }
      return new Response(null, {
        status: 304,
        headers: {
          etag: '"hist-etag-1"',
          'x-agentopsdeck-history-meta': '{"sourceCursor":"c1"}',
        },
      });
    },
  }]);
  const url = '/proxy/pair-etag/api/hub/v1/sessions/local%3Aabc/messages?limit=200';
  const first = await app.request(url, { headers: { 'x-agentopsdeck-history-delta': '1' } });
  assert.equal(first.status, 200);
  assert.equal(first.headers.get('etag'), '"hist-etag-1"');
  assert.equal(first.headers.get('x-agentopsdeck-history-meta'), '{"sourceCursor":"c1"}');
  const second = await app.request(url, { headers: { 'if-none-match': '"hist-etag-1"', 'x-agentopsdeck-history-delta': '1' } });
  assert.equal(second.status, 304);
  assert.equal(second.headers.get('etag'), '"hist-etag-1"');
  assert.equal(second.headers.get('content-length'), null);
  assert.equal(await second.text(), '');
  assert.deepEqual(received, [
    { historyDelta: '1' },
    { ifNoneMatch: '"hist-etag-1"', historyDelta: '1' },
  ]);
});

test('federation /proxy forwards safe download filename, length, and approval headers', async t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const mounts = new MountStore(db, 'B');
  const actor = { issuer: 'B', subject: 'owner' };
  const binding = { hubId: 'B', bindingId: 'pair-dl', nodeId: 'node_00000000-0000-4000-8000-000000000001' };
  const scope = 'd'.repeat(64);
  const requests = new AsyncHubMemberRequests({ command: async () => ({
    principal: { userId: 'owner', admin: true }, recoveryScope: scope,
  }) } as Pick<AsyncHubMemberOwner, 'command'>);
  t.after(() => requests.close());
  const app = memberHttp('B', requests, mounts, async () => assert.fail(), [{
    recipient: { binding, actor },
    dispatch: async () => new Response(new Uint8Array([1, 2, 3, 4]), {
      status: 200,
      headers: {
        'content-type': 'application/vnd.android.package-archive',
        'content-disposition': 'attachment; filename="demo-app-debug.apk"',
        'content-length': '4',
        'x-agentopsdeck-artifact-approval': 'available',
      },
    }),
  }]);
  const res = await app.request('/proxy/pair-dl/api/hub/v1/sessions/local%3Aabc/messages/m1/media/' + 'a'.repeat(64));
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-disposition'), 'attachment; filename="demo-app-debug.apk"');
  assert.equal(res.headers.get('content-length'), '4');
  assert.equal(res.headers.get('x-agentopsdeck-artifact-approval'), 'available');
  assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(res.headers.get('content-security-policy'), 'sandbox');
});

test('federation memberHttp enforces admin on pairing/imports & bundle, sandboxes PDF/resource HTML, and handles colon bindings', async t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const mounts = new MountStore(db, 'B');
  const nodeId = 'node_00000000-0000-4000-8000-000000000001';
  const actor = { issuer: 'B', subject: 'alice' };
  const binding = { hubId: 'B', bindingId: 'hub:pair', nodeId };
  const mountId = mounts.attach(actor, binding, '00000000-0000-4000-8000-000000000009', { kind: 'session', nodeId, alias: 's' });
  const scope = 'e'.repeat(64);
  let isAdmin = false;
  const requests = new AsyncHubMemberRequests({ command: async () => ({
    principal: { userId: 'alice', admin: isAdmin }, recoveryScope: scope,
  }) } as Pick<AsyncHubMemberOwner, 'command'>);
  t.after(() => requests.close());
  let seenProxyPath = '';
  const app = memberHttp('B', requests, mounts, async () => assert.fail(), [{
    recipient: { binding, actor },
    dispatch: async (_target, route, _signal, payload) => {
      if (route === '/hub-proxy') {
        seenProxyPath = String((payload as { path: string }).path);
        return new Response(new Uint8Array([37, 80, 68, 70]), { status: 200, headers: { 'content-type': 'application/pdf' } });
      }
      return new Response('<script>alert(1)</script>', { status: 200, headers: { 'content-type': 'text/html' } });
    },
  }], undefined, undefined, {
    canAddImport: () => true,
    clientCertificatePem: () => 'CLIENT-CERT-PEM',
    addImport: () => ({ binding: 'x', nodeId, origin: 'https://peer.example.com' }),
    removeImport: () => true,
  });

  // Non-admin cannot read clientCertificatePem or mutate /pairing/imports
  const bundleNonAdmin = await (await app.request('/pairing/bundle')).json() as { clientCertificatePem?: string };
  assert.equal(bundleNonAdmin.clientCertificatePem, undefined);
  assert.equal((await app.request('/pairing/imports', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-agentopsdeck-recovery-scope': scope },
    body: JSON.stringify({ bindingId: 'x', nodeId, origin: 'https://peer.example.com', transport: 'https-signed' }),
  })).status, 403);
  assert.equal((await app.request('/pairing/imports/x', {
    method: 'DELETE',
    headers: { 'x-agentopsdeck-recovery-scope': scope },
  })).status, 403);

  // /mounts/:mount/resource/:kind downgrades text/html to attachment + sandbox + nosniff
  const xssRes = await app.request(`/mounts/${mountId}/resource/files`);
  assert.equal(xssRes.status, 200);
  assert.equal(xssRes.headers.get('content-type'), 'application/octet-stream');
  assert.equal(xssRes.headers.get('content-security-policy'), 'sandbox');
  assert.equal(xssRes.headers.get('x-content-type-options'), 'nosniff');

  // Admin receives clientCertificatePem, colon binding strips cleanly, and PDF gets CSP sandbox
  isAdmin = true;
  const bundleAdmin = await (await app.request('/pairing/bundle')).json() as { clientCertificatePem?: string };
  assert.equal(bundleAdmin.clientCertificatePem, 'CLIENT-CERT-PEM');
  const pdfRes = await app.request('/proxy/hub:pair/api/hub/v1/sessions/local%3A1/messages/m1/media/' + 'b'.repeat(64));
  assert.equal(pdfRes.status, 200);
  assert.equal(seenProxyPath, '/api/hub/v1/sessions/local%3A1/messages/m1/media/' + 'b'.repeat(64));
  assert.equal(pdfRes.headers.get('content-security-policy'), 'sandbox');
  assert.equal(pdfRes.headers.get('x-content-type-options'), 'nosniff');
});
