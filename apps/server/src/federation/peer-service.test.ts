import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { randomUUID } from 'node:crypto';
import { startFederation } from './runtime.js';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { publicationServer, renewShares } from './peer-service.js';
import { peerDispatch } from './peer-transport.js';
import { memberHttp } from './member-http.js';
import { AsyncHubMemberRequests } from '../hub/async-member-request.js';
import type { AsyncHubMemberOwner } from '../hub/async-member-owner.js';
import { Participation } from './participation.js';
import { Submissions } from './submissions.js';
import { CreationOffers } from './creation.js';
import { TurnQueue } from '../commands/turn-queue.js';
import { Invitations } from './invitations.js';
import { ReadAuthority } from './read-authority.js';
import { MountStore } from './mount-store.js';
import { receiverHttp } from './invitation-http.js';
import { mountedHttp } from './mounted-http.js';
import { PublishedSessions, deckReader } from './deck-reader.js';
import { DeckStore } from '../projection/deck-store.js';

test('standalone connector reconciles independent Hub offers without resurrecting retired IDs', t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const invites = new Invitations(db, () => 100);
  const nodeId = 'node_00000000-0000-4000-8000-000000000001';
  const [a,b] = ['A','B'].map((hubId,i) => ({
    id: '00000000-0000-4000-8000-00000000000' + i, alias: 'shared', expires: 200,
    peer: { binding: { nodeId, hubId, bindingId: hubId }, actor: { issuer: hubId, subject: 'alice' } }
  }));
  invites.reconcile([a!, b!]);
  assert.ok(invites.accept(a!.id, a!.peer));
  assert.equal(invites.accept(a!.id, b!.peer), undefined);
  invites.reconcile([b!]);
  assert.throws(() => invites.reconcile([a!, b!]));
  assert.equal(invites.accept(a!.id, a!.peer), undefined);
  assert.ok(invites.accept(b!.id, b!.peer));
});

test('publisher renews live shares only, bounded by approval and revocation', t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  let now = 1000;
  const nodeId = 'node_00000000-0000-4000-8000-000000000001';
  const binding = { nodeId, hubId: 'B', bindingId: 'pair' };
  const peer = { binding, actor: { issuer: 'B', subject: 'alice' } };
  const owner = new ReadAuthority(db, nodeId, () => now);
  const invites = new Invitations(db, () => now);
  owner.bind(binding);
  const expires = 500000;
  const issue = () => {
    const target = invites.accept(invites.offer(peer, 'alias', expires), peer)!;
    assert.ok(owner.apply(target, 0, 301000, expires));
    return target;
  };
  const live = issue(), revoked = issue(), expired = issue();
  owner.revoke(binding, revoked.grantId);
  now = 210000;
  renewShares(peer, owner, invites, id => id === expired.grantId ? undefined : expires, now);
  assert.deepEqual(owner.current(live), { revision: 2, deadline: expires });
  assert.equal(owner.current(revoked), undefined);
  assert.equal(owner.current(expired), undefined);
  now = expires;
  renewShares(peer, owner, invites, () => expires, now);
  assert.equal(owner.current(live), undefined);
});

test('standalone publisher serves two independent Hub mounts and retires just one across restart', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'aod-pairs-'));
  const host = '127.0.0.1';
  const socket = createServer();
  await new Promise<void>(resolve => socket.listen(0, host, resolve));
  const addr = socket.address();
  assert.ok(addr && typeof addr !== 'string');
  const port = addr.port;
  await new Promise<void>(resolve => socket.close(() => resolve()));
  const nodeId = 'node_00000000-0000-4000-8000-000000000001';
  const deck = new DeckStore();
  const sessionKey = 'codex:shared';
  deck.upsertSession({ sessionKey, agentId: 'codex', title: 'private', status: 'idle' });
  deck.addMessage({ sessionKey, role: 'user', text: 'first', id: '1', createdAt: 1 });
  function identity(name: string) {
    const key = join(dir, name + '.key'), cert = join(dir, name + '.crt');
    execFileSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256',
      '-nodes', '-days', '1', '-subj', '/CN=' + name, '-addext', 'subjectAltName=IP:127.0.0.1',
      '-keyout', key, '-out', cert], { stdio: 'ignore' });
    return { key, cert };
  }
  const publisher = identity('connector');
  const hubs = ['alpha','beta'].map(hubId => ({ hubId, ...identity(hubId), id: randomUUID() }));
  const ca = join(dir, 'clients.pem');
  writeFileSync(ca, Buffer.concat(hubs.map(h => readFileSync(h.cert))));
  const expires = Date.now() + 120000;
  const services: Awaited<ReturnType<typeof startFederation>>[] = [];
  t.after(async () => {
    await Promise.all(services.map(s => s.close()));
    rmSync(dir, { recursive: true, force: true });
  });
  async function start(active: typeof hubs) {
    const file = join(dir, 'publisher.json');
    writeFileSync(file, JSON.stringify({ publication: { ...publisher, ca, host, port,
      recipients: hubs.map(h => ({ hubId: h.hubId, bindingId: h.hubId, subject: 'alice',
        certificate: h.cert, sessions: { chat: sessionKey } })),
      offers: active.map(h => ({ id: h.id, binding: h.hubId, alias: 'chat', expires })) } }));
    const service = await startFederation({ file, database: join(dir, 'publisher.sqlite'),
      exportEnabled: true, importEnabled: false }, nodeId,
      { standalone: true, deck, nodeId, connectionId: nodeId, ready: () => true });
    services.push(service);
    return service;
  }
  const server = await start(hubs);
  const views = await Promise.all(hubs.map(async h => {
    const file = join(dir, h.hubId + '.json');
    writeFileSync(file, JSON.stringify({ imports: [{ key: h.key, cert: h.cert, ca: publisher.cert,
      certificate: publisher.cert, origin: 'https://' + host + ':' + addr.port,
      nodeId, subject: 'alice', bindingId: h.hubId }] }));
    const service = await startFederation({ file, database: ':memory:', exportEnabled: false,
      importEnabled: true }, h.hubId);
    services.push(service);
    const { recipient, dispatch } = service.peers[0]!;
    const accept = receiverHttp(service.mounts, async () => recipient, dispatch);
    const reply = await accept.request('/invitations/' + h.id + '/accept', { method: 'POST' });
    assert.equal(reply.status, 200);
    const { mountId } = await reply.json() as { mountId: string };
    const view = mountedHttp(service.mounts, async () => recipient.actor, dispatch);
    return () => view.request('/mounts/' + mountId + '/messages');
  }));
  for (const read of views) assert.match(await (await read()).text(), /first/);
  await server.close();
  await start(hubs.slice(1));
  deck.addMessage({ sessionKey, role: 'user', text: 'second', id: '2', createdAt: 2 });
  assert.equal((await views[0]!()).status, 404);
  assert.match(await (await views[1]!()).text(), /second/);
});

test('mutual TLS binds an invitation and conversation to one receiving principal', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'aod-tls-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  function fixture(name: string) {
    const key = join(dir, name + '.key'), cert = join(dir, name + '.crt');
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
      '-subj', '/CN=' + name, '-addext', 'subjectAltName=IP:127.0.0.1', '-keyout', key, '-out', cert], { stdio: 'ignore' });
    return { cert: readFileSync(cert), key: readFileSync(key) };
  }
  const a = fixture('publisher'), b = fixture('receiver');
  const db = new DatabaseSync(':memory:'), local = new DatabaseSync(':memory:');
  t.after(() => { db.close(); local.close(); });
  const nodeId = 'node_00000000-0000-4000-8000-000000000001';
  const binding = { nodeId, hubId: 'B', bindingId: 'pair' };
  const recipient = { binding, actor: { issuer: 'B', subject: 'alice' } };
  const owner = new ReadAuthority(db, nodeId);
  owner.bind(binding);
  const deck = new DeckStore();
  const sessionKey = 'codex:test';
  deck.upsertSession({ sessionKey, agentId: 'codex', title: 'private', status: 'idle' });
  deck.addMessage({ sessionKey, role: 'user', text: 'visible', id: 'one', createdAt: 1 });
  const published = new PublishedSessions(db);
  published.publish(binding, 'alias', sessionKey);
  const invitations = new Invitations(db);
  const until = Date.now() + 60000;
  const id = invitations.offer(recipient, 'alias', until);
  const policy = new Participation(db, nodeId, () => 'fixture');
  const queue = new TurnQueue(db, undefined, undefined, undefined, undefined, undefined, undefined, undefined, policy.verifyDispatch);
  const submissions = new Submissions(db, queue, policy, () => ({ runtime: 'fixture', sessionKey }));
  let creations = 0;
  const creation = new CreationOffers(db, nodeId, [{ id: 'isolated', generation: 'test',
    read: async () => ({ rows: [], checkpoint: 'a'.repeat(64) }),
    create: async ({ commandId }) => { creations++; return { commandId, alias: 'fresh' }; },
  }], () => true);
  const server = publicationServer({ ...a, ca: b.cert }, [{ recipient, certificate: b.cert }],
    owner, invitations, key => key === id ? until : creation.access(recipient, key)?.expires,
    deckReader(deck, published, () => true), undefined, submissions, creation);
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  t.after(() => new Promise<void>(resolve => server.close(() => resolve())));
  const addr = server.address();
  assert.ok(addr && typeof addr !== 'string');
  const origin = 'https://127.0.0.1:' + addr.port;
  const client = { ...b, ca: a.cert };
  const dispatch = peerDispatch(origin, client, { recipient, certificate: a.cert });
  const path = '/invitations/' + id + '/accept';
  const signal = AbortSignal.timeout(5000);
  await assert.rejects(peerDispatch(origin, client, { recipient, certificate: b.cert })(recipient, path, signal));
  await assert.rejects(dispatch({ ...recipient, actor: { issuer: 'B', subject: 'bob' } }, path, signal));
  const mounts = new MountStore(local, 'B');
  const accept = receiverHttp(mounts, async () => recipient, dispatch);
  const reply = await accept.request(path, { method: 'POST' });
  assert.equal(reply.status, 200);
  const { mountId } = await reply.json() as { mountId: string };
  const view = mountedHttp(mounts, async () => recipient.actor, dispatch);
  const history = '/mounts/' + mountId + '/messages';
  const response = await view.request(history);
  assert.equal(response.status, 200);
  assert.deepEqual((await response.json() as { messages: unknown }).messages, [{ sequence: 1, role: 'user', text: 'visible' }]);
  const submit = '/sessions/' + id + '/submit';
  const message = { requestId: '00000000-0000-4000-8000-000000000001', version: 1, text: 'hello' };
  const send = () => dispatch(recipient, submit, signal, message);
  assert.equal((await send()).status, 404);
  const target = owner.resolve(binding, recipient.actor, id);
  assert.ok(target);
  assert.ok(policy.set(target, 0, true));
  const scope = 'a'.repeat(64);
  const requests = new AsyncHubMemberRequests({ command: async () => ({
    principal: { userId: 'alice', admin: false }, recoveryScope: scope,
  }) } as Pick<AsyncHubMemberOwner, 'command'>);
  t.after(() => requests.close());
  const app = memberHttp('B', requests, mounts, dispatch, [{ recipient, dispatch }]);
  const root = '/mounts/' + mountId;
  const offer = creation.offer([recipient], 'isolated', until)[0]!;
  const redeem = () => app.request('/publishers/pair/creation/' + offer + '/' + message.requestId,
    { method: 'POST', headers: { 'x-agentopsdeck-recovery-scope': scope } });
  const created = await (await redeem()).json() as { state: string; mountId: string };
  assert.equal(created.state, 'created');
  assert.ok(created.mountId && created.mountId !== mountId);
  assert.deepEqual(await (await redeem()).json(), created);
  assert.equal((await redeem()).status, 200);
  assert.equal(creations, 1);
  creation.revoke(offer);
  assert.equal((await redeem()).status, 404);
  const permission = { grant: id, source: 'pair', version: 1 };
  assert.deepEqual(await (await app.request(root + '/participation')).json(), permission);
  const post = (source: string, hint = scope) => app.request(root + '/submit', {
    method: 'POST', headers: { 'x-agentopsdeck-recovery-scope': hint, 'content-type': 'application/json' },
    body: JSON.stringify({ ...permission, ...message, source }),
  });
  assert.equal((await post('other')).status, 404);
  assert.equal((await post('pair', 'wrong')).status, 409);
  assert.equal((await post('pair')).status, 202);
  const receipt = root + '/receipts/pair/' + id + '/' + message.requestId;
  assert.deepEqual(await (await app.request(receipt)).json(), { state: 'queued' });
  assert.equal((await app.request(receipt.replace('/pair/', '/other/'))).status, 404);
  const invalid = { ...message, actor: 'bob' };
  assert.equal((await dispatch(recipient, submit, signal, invalid)).status, 400);
  const accepted = await send();
  assert.equal(accepted.status, 202);
  assert.deepEqual(await accepted.json(), await (await send()).json());
  assert.equal((await dispatch(recipient, submit, signal, { ...message, text: 'changed' })).status, 409);
  assert.equal(queue.maintenanceCount(), 1);
  assert.equal(await submissions.dispatchHead({ runtime: 'fixture', sessionKey }, {
    generation: 'replacement', accept: async () => assert.fail('wrong worker'),
  }), 'blocked');
  assert.ok(policy.set(target, 1, false));
  assert.equal((await app.request(receipt)).status, 404);
  assert.equal((await post('pair')).status, 404);
  assert.deepEqual(await (await app.request(root + '/participation')).json(), { version: 0 });
  assert.equal((await send()).status, 404);
  owner.revoke(binding, id);
  assert.equal((await view.request(history)).status, 404);
});

test('federation mTLS negotiates brotli compression and streams delta SSE events through memberHttp', async t => {
  const { request: httpsRequest } = await import('node:https');
  const { brotliDecompressSync } = await import('node:zlib');
  const dir = mkdtempSync(join(tmpdir(), 'aod-sse-br-'));
  const host = '127.0.0.1';
  const probe = createServer();
  await new Promise<void>(resolve => probe.listen(0, host, resolve));
  const addr = probe.address();
  assert.ok(addr && typeof addr !== 'string');
  const port = addr.port;
  await new Promise<void>(resolve => probe.close(() => resolve()));

  function makeCert(name: string) {
    const key = join(dir, name + '.key'), cert = join(dir, name + '.crt');
    execFileSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256',
      '-nodes', '-days', '1', '-subj', '/CN=' + name, '-addext', 'subjectAltName=IP:127.0.0.1',
      '-keyout', key, '-out', cert], { stdio: 'ignore' });
    return { key, cert };
  }
  const pubCert = makeCert('pub');
  const subCert = makeCert('sub');
  const nodeId = 'node_00000000-0000-4000-8000-0000000000aa';
  const hubB = 'hub-b';
  const inviteId = randomUUID();
  const expires = Date.now() + 120_000;
  const sessionKey = 'codex:stream-demo';
  const deck = new DeckStore();
  deck.upsertSession({ sessionKey, agentId: 'codex', title: 'Stream Demo', status: 'idle' });
  const padding = 'Federated transcript compression payload. '.repeat(60);
  deck.addMessage({ sessionKey, role: 'user', text: 'first ' + padding, id: 'm1', createdAt: 1 });
  deck.addMessage({ sessionKey, role: 'assistant', text: 'reply ' + padding, id: 'm2', createdAt: 2 });

  const pubFile = join(dir, 'pub.json');
  writeFileSync(pubFile, JSON.stringify({
    publication: {
      ...pubCert, ca: subCert.cert, host, port,
      recipients: [{ hubId: hubB, bindingId: 'pair', subject: 'alice', certificate: subCert.cert, sessions: { chat: sessionKey } }],
      offers: [{ id: inviteId, binding: 'pair', alias: 'chat', expires }],
    },
  }));
  const subFile = join(dir, 'sub.json');
  writeFileSync(subFile, JSON.stringify({
    imports: [{
      ...subCert, ca: pubCert.cert, certificate: pubCert.cert,
      origin: `https://${host}:${port}`, nodeId, subject: 'alice', bindingId: 'pair',
    }],
  }));

  const mediaBytes = new Uint8Array(Buffer.from('synthetic-image-bytes'));
  const pubService = await startFederation({ file: pubFile, database: join(dir, 'pub.sqlite'), exportEnabled: true, importEnabled: false }, nodeId,
    {
      standalone: true,
      deck,
      nodeId,
      connectionId: nodeId,
      ready: () => true,
      nativeBridge: {
        sendMessage: async () => 'unused',
        fetchMedia: async () => ({ contentType: 'image/png', bytes: mediaBytes }),
      },
    });
  const subService = await startFederation({ file: subFile, database: ':memory:', exportEnabled: false, importEnabled: true }, hubB);
  const scope = 'b'.repeat(64);
  const requests = new AsyncHubMemberRequests({
    command: async () => ({ principal: { userId: 'alice', admin: false }, recoveryScope: scope }),
  } as Pick<AsyncHubMemberOwner, 'command'>);
  t.after(async () => {
    requests.close();
    await subService.close();
    await pubService.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const { recipient, dispatch } = subService.peers[0]!;
  const app = memberHttp(hubB, requests, subService.mounts, subService.dispatch, subService.peers);
  const acceptRes = await app.request(`/publishers/pair/invitations/${inviteId}/accept`, {
    method: 'POST', headers: { 'x-agentopsdeck-recovery-scope': scope },
  });
  assert.equal(acceptRes.status, 200);
  const { mountId } = await acceptRes.json() as { mountId: string };

  // Raw wire check: publisher serves Brotli for large snapshot JSON.
  const rawWire = await new Promise<{ encoding: string | undefined; bytes: Buffer; decoded: { etag: string; messages: unknown[] } }>((resolve, reject) => {
    const req = httpsRequest(`https://${host}:${port}/sessions/${inviteId}/snapshot`, {
      cert: readFileSync(subCert.cert), key: readFileSync(subCert.key), ca: readFileSync(pubCert.cert),
      headers: { 'accept-encoding': 'br, gzip' },
    }, res => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => {
        const bytes = Buffer.concat(chunks);
        const enc = typeof res.headers['content-encoding'] === 'string' ? res.headers['content-encoding'] : undefined;
        const plain = enc === 'br' ? brotliDecompressSync(bytes) : bytes;
        resolve({ encoding: enc, bytes, decoded: JSON.parse(plain.toString('utf8')) });
      });
    });
    req.on('error', reject);
    req.end();
  });
  assert.equal(rawWire.encoding, 'br');
  assert.ok(rawWire.bytes.length < 1000);
  assert.equal(rawWire.decoded.messages.length, 2);

  // peerDispatch transparently decodes Brotli and includes piggybacked participation.
  const snapRes = await app.request(`/mounts/${mountId}/snapshot`);
  assert.equal(snapRes.status, 200);
  const snap = await snapRes.json() as { etag: string; messages: Array<{ id: string; sessionKey: string }>; participation: unknown };
  assert.equal(snap.etag, rawWire.decoded.etag);
  assert.equal(snap.messages.length, 2);
  assert.equal(snap.participation, null);

  // Media returns strong content ETag and 304 Not Modified on matching If-None-Match.
  const resourceId = 'a'.repeat(64);
  const mediaRes1 = await app.request(`/mounts/${mountId}/media/m1/${resourceId}`);
  assert.equal(mediaRes1.status, 200);
  assert.equal(mediaRes1.headers.get('cache-control'), 'private, max-age=300, must-revalidate');
  const mediaEtag = mediaRes1.headers.get('etag');
  assert.ok(mediaEtag && /^"[a-f0-9]{32}"$/.test(mediaEtag));
  assert.deepEqual(new Uint8Array(await mediaRes1.arrayBuffer()), mediaBytes);
  const mediaRes2 = await app.request(`/mounts/${mountId}/media/m1/${resourceId}`, { headers: { 'if-none-match': mediaEtag } });
  assert.equal(mediaRes2.status, 304);
  assert.equal(mediaRes2.headers.get('etag'), mediaEtag);
  assert.equal((await mediaRes2.arrayBuffer()).byteLength, 0);

  // Mismatched since triggers reset event and closes.
  const resetRes = await app.request(`/mounts/${mountId}/stream?since=${'0'.repeat(24)}`);
  assert.equal(resetRes.status, 200);
  assert.match(await resetRes.text(), /event: reset/);

  // Matching since receives status, then delta with ONLY the new message (sessionKey rewritten).
  const streamAc = new AbortController();
  const streamRes = await app.request(`/mounts/${mountId}/stream?since=${snap.etag}`, { signal: streamAc.signal });
  assert.equal(streamRes.status, 200);
  assert.match(streamRes.headers.get('content-type') ?? '', /^text\/event-stream/i);
  const reader = streamRes.body!.getReader();
  const decoder = new TextDecoder();
  const readEvents = async (target: number) => {
    let buf = '';
    const events: Array<{ event: string; data: Record<string, unknown> }> = [];
    while (events.length < target) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      let idx: number;
      while ((idx = buf.indexOf('\n\n')) !== -1) {
        const block = buf.slice(0, idx);
        buf = buf.slice(idx + 2);
        if (!block || block.startsWith(':')) continue;
        let event = 'message';
        let data = '';
        for (const line of block.split('\n')) {
          if (line.startsWith('event:')) event = line.slice(6).trim();
          else if (line.startsWith('data:')) data += line.slice(5).trimStart();
        }
        events.push({ event, data: JSON.parse(data || '{}') as Record<string, unknown> });
      }
    }
    return events;
  };
  const first = await readEvents(1);
  assert.equal(first[0]?.event, 'status');
  assert.equal(first[0]?.data.etag, snap.etag);
  assert.equal(first[0]?.data.participation, null);

  deck.addMessage({ sessionKey, role: 'user', text: 'third live delta', id: 'm3', createdAt: 3 });
  const next = await readEvents(1);
  assert.equal(next[0]?.event, 'delta');
  assert.equal(next[0]?.data.baseEtag, snap.etag);
  assert.equal(next[0]?.data.unchangedCount, 2);
  const upsert = next[0]?.data.upsert as Array<{ id: string; text: string; sessionKey: string }>;
  assert.equal(upsert.length, 1);
  assert.equal(upsert[0]?.id, 'm3');
  assert.equal(upsert[0]?.sessionKey, `federated:${mountId}`);
  assert.equal(upsert[0]?.text, 'third live delta');
  assert.ok(dispatch);
  assert.ok(recipient);
  streamAc.abort();
  await reader.cancel().catch(() => undefined);
});

test('startAsyncFederation close() immediately ends active SSE stream without hanging', async t => {
  const { startAsyncFederation } = await import('./async-federation-owner.js');
  const dir = mkdtempSync(join(tmpdir(), 'aod-sse-close-'));
  const host = '127.0.0.1';
  const probe = createServer();
  await new Promise<void>(resolve => probe.listen(0, host, resolve));
  const addr = probe.address();
  assert.ok(addr && typeof addr !== 'string');
  const port = addr.port;
  await new Promise<void>(resolve => probe.close(() => resolve()));
  function makeCert(name: string) {
    const key = join(dir, name + '.key'), cert = join(dir, name + '.crt');
    execFileSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256',
      '-nodes', '-days', '1', '-subj', '/CN=' + name, '-addext', 'subjectAltName=IP:127.0.0.1',
      '-keyout', key, '-out', cert], { stdio: 'ignore' });
    return { key, cert };
  }
  const pubCert = makeCert('pub');
  const subCert = makeCert('sub');
  const nodeId = 'node_00000000-0000-4000-8000-0000000000bb';
  const hubB = 'hub-b';
  const inviteId = randomUUID();
  const expires = Date.now() + 120_000;
  const sessionKey = 'codex:close-demo';
  const deck = new DeckStore();
  deck.upsertSession({ sessionKey, agentId: 'codex', title: 'Close Demo', status: 'idle' });
  deck.addMessage({ sessionKey, role: 'user', text: 'hello', id: 'm1', createdAt: 1 });
  const pubFile = join(dir, 'pub.json');
  writeFileSync(pubFile, JSON.stringify({
    publication: {
      ...pubCert, ca: subCert.cert, host, port,
      recipients: [{ hubId: hubB, bindingId: 'pair', subject: 'alice', certificate: subCert.cert, sessions: { chat: sessionKey } }],
      offers: [{ id: inviteId, binding: 'pair', alias: 'chat', expires }],
    },
  }));
  const subFile = join(dir, 'sub.json');
  writeFileSync(subFile, JSON.stringify({
    imports: [{
      ...subCert, ca: pubCert.cert, certificate: pubCert.cert,
      origin: `https://${host}:${port}`, nodeId, subject: 'alice', bindingId: 'pair',
    }],
  }));
  const pubService = await startFederation({ file: pubFile, database: join(dir, 'pub.sqlite'), exportEnabled: true, importEnabled: false }, nodeId,
    { standalone: true, deck, nodeId, connectionId: nodeId, ready: () => true });
  const asyncSub = await startAsyncFederation({ file: subFile, database: join(dir, 'sub.sqlite'), exportEnabled: false, importEnabled: true }, hubB);
  const scope = 'c'.repeat(64);
  const requests = new AsyncHubMemberRequests({
    command: async () => ({ principal: { userId: 'alice', admin: false }, recoveryScope: scope }),
  } as Pick<AsyncHubMemberOwner, 'command'>);
  t.after(async () => {
    requests.close();
    await asyncSub.close();
    await pubService.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const router = asyncSub.createMemberRouter(requests);
  const acceptRes = await router.request(`/publishers/pair/invitations/${inviteId}/accept`, {
    method: 'POST', headers: { 'x-agentopsdeck-recovery-scope': scope },
  });
  assert.equal(acceptRes.status, 200);
  const { mountId } = await acceptRes.json() as { mountId: string };
  const snap = await (await router.request(`/mounts/${mountId}/snapshot`)).json() as { etag: string };
  const streamRes = await router.request(`/mounts/${mountId}/stream?since=${snap.etag}`);
  assert.equal(streamRes.status, 200);
  const reader = streamRes.body!.getReader();
  const first = await reader.read();
  assert.equal(first.done, false);
  const started = Date.now();
  await asyncSub.close();
  const tail = await reader.read();
  assert.equal(tail.done, true);
  assert.ok(Date.now() - started < 3000);
});

test('HTTPS application-layer signed peer transport works through TLS-terminating proxy with replay and integrity protection', async t => {
  const { createServer: createHttpsServer } = await import('node:https');
  const { Hono } = await import('hono');
  const { httpsSignedDispatch, isFederatedPeerRequest, PEER_RELAY_PREFIX, signPeerRequest } = await import('./peer-transport.js');
  const { isAllowedHubProxyPath } = await import('./runtime.js');
  const dir = mkdtempSync(join(tmpdir(), 'aod-https-signed-'));
  const host = '127.0.0.1';
  function makeCert(name: string) {
    const key = join(dir, name + '.key'), cert = join(dir, name + '.crt');
    execFileSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256',
      '-nodes', '-days', '1', '-subj', '/CN=' + name, '-addext', 'subjectAltName=IP:127.0.0.1',
      '-keyout', key, '-out', cert], { stdio: 'ignore' });
    return { key, cert };
  }
  const edgeCert = makeCert('edge-proxy');
  const pubCert = makeCert('pub-id');
  const subCert = makeCert('sub-id');
  const nodeId = 'node_00000000-0000-4000-8000-0000000000cc';
  const hubB = 'hub-b';
  const inviteId = randomUUID();
  const expires = Date.now() + 120_000;
  const sessionKey = 'codex:relay-demo';
  const deck = new DeckStore();
  deck.upsertSession({ sessionKey, agentId: 'codex', title: 'Relay Demo', status: 'idle' });
  deck.addMessage({ sessionKey, role: 'user', text: 'relay hello ' + 'x'.repeat(1500), id: 'm1', createdAt: 1 });
  const mediaBytes = new Uint8Array(Buffer.from('relay-png-bytes'));

  const probe = createServer();
  await new Promise<void>(resolve => probe.listen(0, host, resolve));
  const mTlsPort = (probe.address() as { port: number }).port;
  await new Promise<void>(resolve => probe.close(() => resolve()));

  const pubFile = join(dir, 'pub.json');
  writeFileSync(pubFile, JSON.stringify({
    publication: {
      ...pubCert, ca: subCert.cert, host, port: mTlsPort,
      recipients: [{ hubId: hubB, bindingId: 'cf-pair', subject: 'alice', certificate: subCert.cert, sessions: { chat: sessionKey } }],
      offers: [{ id: inviteId, binding: 'cf-pair', alias: 'chat', expires }],
    },
  }));

  const pubService = await startFederation(
    { file: pubFile, database: join(dir, 'pub.sqlite'), exportEnabled: true, importEnabled: false },
    nodeId,
    {
      standalone: true,
      deck,
      nodeId,
      connectionId: nodeId,
      ready: () => true,
      nativeBridge: {
        sendMessage: async () => 'unused',
        fetchMedia: async () => ({ contentType: 'image/png', bytes: mediaBytes }),
      },
    },
    { relayOrigin: 'https://aodclaw.example.com' },
  );

  // Simulate Cloudflare L7 TLS termination: NO requestCert, different edge certificate!
  const edgeApp = new Hono();
  edgeApp.all(`${PEER_RELAY_PREFIX}/*`, c => pubService.handleSignedPeer!(c.req.raw));
  const edgeServer = createHttpsServer({ key: readFileSync(edgeCert.key), cert: readFileSync(edgeCert.cert) }, (req, res) => {
    void (async () => {
      const chunks: Buffer[] = [];
      for await (const ch of req) chunks.push(ch as Buffer);
      const body = chunks.length ? Buffer.concat(chunks) : undefined;
      const webReq = new Request(`https://127.0.0.1:${edgePort}${req.url}`, {
        method: req.method!,
        headers: req.headers as Record<string, string>,
        ...(body && req.method !== 'GET' && req.method !== 'HEAD' ? { body } : {}),
      });
      const out = await edgeApp.fetch(webReq);
      res.writeHead(out.status, Object.fromEntries(out.headers.entries()));
      if (out.body) {
        const reader = out.body.getReader();
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          res.write(value);
        }
      }
      res.end();
    })();
  });
  await new Promise<void>(resolve => edgeServer.listen(0, host, resolve));
  const edgePort = (edgeServer.address() as { port: number }).port;
  const edgeOrigin = `https://127.0.0.1:${edgePort}`;

  t.after(async () => {
    edgeServer.closeAllConnections();
    await new Promise<void>(resolve => edgeServer.close(() => resolve()));
    await pubService.close();
    rmSync(dir, { recursive: true, force: true });
  });

  // Security invariants
  assert.equal(isFederatedPeerRequest(new Request(`https://x${PEER_RELAY_PREFIX}/invitations/pending`)), true);
  assert.equal(isFederatedPeerRequest(new Request('https://x/api/hub/v1/sessions/state')), false);
  assert.equal(isAllowedHubProxyPath(`${PEER_RELAY_PREFIX}/invitations/pending`), false);
  assert.equal(isAllowedHubProxyPath('/api/%61uth/login'), false);
  assert.equal(isAllowedHubProxyPath('/api/hub/v1/%74okens'), false);
  assert.equal(isAllowedHubProxyPath('/api/hub/v1/%252e%252e/auth/login'), false);
  assert.equal(isAllowedHubProxyPath('/api/AUTH/login'), false);
  assert.equal(isAllowedHubProxyPath('/api/sessions/test/messages'), true);
  assert.equal(pubService.management?.pairingBundle?.().relayOrigin, 'https://aodclaw.example.com');

  const subIdentity = { cert: readFileSync(subCert.cert), key: readFileSync(subCert.key), ca: readFileSync(pubCert.cert) };
  const recipient = { binding: { nodeId, hubId: hubB, bindingId: 'cf-pair' }, actor: { issuer: hubB, subject: 'alice' } };
  const dispatch = httpsSignedDispatch(edgeOrigin, subIdentity, recipient, { extraCa: readFileSync(edgeCert.cert) });
  const signal = AbortSignal.timeout(8000);

  // Accept + snapshot (with Brotli!) + unchanged + SSE status/delta + media ETag 304
  const acceptRes = await dispatch(recipient, `/invitations/${inviteId}/accept`, signal);
  assert.equal(acceptRes.status, 200);

  const snapRes = await dispatch(recipient, `/sessions/${inviteId}/snapshot`, signal);
  assert.equal(snapRes.status, 200);
  const snap = await snapRes.json() as { etag: string; messages: Array<{ id: string }> };
  assert.equal(snap.messages.length, 1);

  const unchangedRes = await dispatch(recipient, `/sessions/${inviteId}/snapshot?since=${snap.etag}`, signal);
  assert.equal(unchangedRes.status, 200);
  assert.equal(((await unchangedRes.json()) as { unchanged: boolean }).unchanged, true);

  const resourceId = 'b'.repeat(64);
  const m1 = await dispatch(recipient, `/sessions/${inviteId}/media/m1/${resourceId}`, signal);
  assert.equal(m1.status, 200);
  const mEtag = m1.headers.get('etag');
  assert.ok(mEtag && /^"[a-f0-9]{32}"$/.test(mEtag));
  const m2 = await dispatch(recipient, `/sessions/${inviteId}/media/m1/${resourceId}?etag=${mEtag.replaceAll('"', '')}`, signal);
  assert.equal(m2.status, 304);

  const streamAc = new AbortController();
  const streamRes = await dispatch(recipient, `/sessions/${inviteId}/stream?since=${snap.etag}`, streamAc.signal);
  assert.equal(streamRes.status, 200);
  const sReader = streamRes.body!.getReader();
  const firstChunk = new TextDecoder().decode((await sReader.read()).value);
  assert.match(firstChunk, /event: status/);
  deck.addMessage({ sessionKey, role: 'assistant', text: 'relay delta reply', id: 'm2', createdAt: 2 });
  const deltaChunk = new TextDecoder().decode((await sReader.read()).value);
  assert.match(deltaChunk, /event: delta/);
  assert.match(deltaChunk, /relay delta reply/);
  streamAc.abort();
  await sReader.cancel().catch(() => undefined);

  // Replay, tampered path, and unknown key are rejected!
  const signedHeaders = signPeerRequest(subIdentity, 'GET', '/invitations/pending', Buffer.alloc(0));
  const goodOnce = await pubService.handleSignedPeer!(new Request(`https://peer.local${PEER_RELAY_PREFIX}/invitations/pending`, { headers: signedHeaders }));
  assert.equal(goodOnce.status, 200);
  const replay = await pubService.handleSignedPeer!(new Request(`https://peer.local${PEER_RELAY_PREFIX}/invitations/pending`, { headers: signedHeaders }));
  assert.equal(replay.status, 401);
  const wrongPath = await pubService.handleSignedPeer!(new Request(`https://peer.local${PEER_RELAY_PREFIX}/layouts`, { headers: signedHeaders }));
  assert.equal(wrongPath.status, 403);
  const unknownHeaders = signPeerRequest({ cert: readFileSync(edgeCert.cert), key: readFileSync(edgeCert.key) }, 'GET', '/invitations/pending', Buffer.alloc(0));
  const unknown = await pubService.handleSignedPeer!(new Request(`https://peer.local${PEER_RELAY_PREFIX}/invitations/pending`, { headers: unknownHeaders }));
  assert.equal(unknown.status, 403);
  const expiredHeaders = signPeerRequest(subIdentity, 'GET', '/invitations/pending', Buffer.alloc(0), Date.now() - 300_000);
  const expired = await pubService.handleSignedPeer!(new Request(`https://peer.local${PEER_RELAY_PREFIX}/invitations/pending`, { headers: expiredHeaders }));
  assert.equal(expired.status, 401);
});

test('tunnel hardening: per-peer nonce isolation, pre-auth body skip, hub-proxy compression, bounded body, and SSE idle watchdog', async t => {
  const { createServer: createHttpsServer } = await import('node:https');
  const {
    createPeerRouteRegistry,
    createPeerSignatureVerifier,
    handleSignedPeerHttp,
    httpsSignedDispatch,
    PEER_RELAY_PREFIX,
    readBoundedPeerBody,
    signPeerRequest,
  } = await import('./peer-transport.js');
  const dir = mkdtempSync(join(tmpdir(), 'aod-tunnel-hardening-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  function makeCert(name: string) {
    const key = join(dir, name + '.key'), cert = join(dir, name + '.crt');
    execFileSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256',
      '-nodes', '-days', '1', '-subj', '/CN=' + name, '-addext', 'subjectAltName=IP:127.0.0.1',
      '-keyout', key, '-out', cert], { stdio: 'ignore' });
    return { key: readFileSync(key), cert: readFileSync(cert) };
  }
  const peerA = makeCert('peer-a');
  const peerB = makeCert('peer-b');
  const edge = makeCert('edge-idle');
  const nodeId = 'node_00000000-0000-4000-8000-0000000000dd';
  const recA = { binding: { nodeId, hubId: 'hub-a', bindingId: 'pair-a' }, actor: { issuer: 'hub-a', subject: 'alice' } };
  const recB = { binding: { nodeId, hubId: 'hub-b', bindingId: 'pair-b' }, actor: { issuer: 'hub-b', subject: 'bob' } };
  const registry = createPeerRouteRegistry([
    { recipient: recA, certificate: peerA.cert },
    { recipient: recB, certificate: peerB.cert },
  ]);
  const verifier = createPeerSignatureVerifier(registry, { maxNoncesPerPeer: 2, maxNonces: 10 });

  // 1. Per-peer nonce isolation & 429 saturation
  const h1 = signPeerRequest(peerA, 'GET', '/invitations/pending', Buffer.alloc(0));
  const h2 = signPeerRequest(peerA, 'GET', '/invitations/pending', Buffer.alloc(0));
  const h3 = signPeerRequest(peerA, 'GET', '/invitations/pending', Buffer.alloc(0));
  const hb = signPeerRequest(peerB, 'GET', '/invitations/pending', Buffer.alloc(0));
  assert.equal(verifier({ method: 'GET', path: '/invitations/pending', headers: new Headers(h1), body: Buffer.alloc(0) }).ok, true);
  assert.equal(verifier({ method: 'GET', path: '/invitations/pending', headers: new Headers(h2), body: Buffer.alloc(0) }).ok, true);
  const sat = verifier({ method: 'GET', path: '/invitations/pending', headers: new Headers(h3), body: Buffer.alloc(0) });
  assert.equal(sat.ok, false);
  assert.equal(sat.status, 429);
  assert.equal(verifier({ method: 'GET', path: '/invitations/pending', headers: new Headers(hb), body: Buffer.alloc(0) }).ok, true);
  const replayA = verifier({ method: 'GET', path: '/invitations/pending', headers: new Headers(h1), body: Buffer.alloc(0) });
  assert.equal(replayA.ok, false);
  assert.equal(replayA.status, 401);

  // 2. Unauthenticated POST is rejected BEFORE consuming body stream
  const unauthReq = new Request(`https://peer.local${PEER_RELAY_PREFIX}/hub-proxy`, {
    method: 'POST',
    body: JSON.stringify({ method: 'GET', path: '/api/hub/v1/sessions/state' }),
    headers: { 'content-type': 'application/json' },
  });
  let readerRequested = false;
  const origArrayBuffer = unauthReq.arrayBuffer.bind(unauthReq);
  unauthReq.arrayBuffer = async () => { readerRequested = true; return origArrayBuffer(); };
  const unauthRes = await handleSignedPeerHttp(unauthReq, verifier, () => Response.json({ ok: true }));
  assert.equal(unauthRes.status, 401);
  assert.equal(unauthReq.bodyUsed, false);
  assert.equal(readerRequested, false);

  // 3. Bounded body rejects oversized streaming payload with 413
  const bigReq = new Request('https://peer.local/test', {
    method: 'POST',
    body: Buffer.alloc(2048, 0x61),
  });
  const bigRes = await readBoundedPeerBody(bigReq, 1024, 2000);
  assert.deepEqual(bigRes, { ok: false, status: 413 });

  // 4. POST /hub-proxy compresses large JSON responses with Brotli
  const proxyPayload = Buffer.from(JSON.stringify({ method: 'GET', path: '/api/hub/v1/sessions/state' }));
  const proxyHeaders = {
    'content-type': 'application/json',
    'accept-encoding': 'br, gzip',
    ...signPeerRequest(peerB, 'POST', '/hub-proxy', proxyPayload),
  };
  const largeJson = { items: Array.from({ length: 120 }, (_, i) => ({ id: i, text: 'hello tunnel compression '.repeat(3) })) };
  const proxyRes = await handleSignedPeerHttp(
    new Request(`https://peer.local${PEER_RELAY_PREFIX}/hub-proxy`, { method: 'POST', headers: proxyHeaders, body: proxyPayload }),
    verifier,
    () => Response.json(largeJson),
  );
  assert.equal(proxyRes.status, 200);
  assert.equal(proxyRes.headers.get('content-encoding'), 'br');
  assert.ok(Number(proxyRes.headers.get('vary')?.toLowerCase().includes('accept-encoding')));

  // 5. SSE idle watchdog aborts silently stalled streams instead of hanging forever
  const silentServer = createHttpsServer({ key: edge.key, cert: edge.cert }, (_req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
    res.flushHeaders();
    // Intentionally send nothing else (simulates blackholed CF/NAT TCP connection).
  });
  await new Promise<void>(resolve => silentServer.listen(0, '127.0.0.1', resolve));
  const silentPort = (silentServer.address() as { port: number }).port;
  t.after(() => new Promise<void>(resolve => { silentServer.closeAllConnections(); silentServer.close(() => resolve()); }));
  const dispatch = httpsSignedDispatch(`https://127.0.0.1:${silentPort}`, peerB, recB, { extraCa: edge.cert, sseIdleTimeoutMs: 120 });
  t.after(() => dispatch.destroy?.());
  const sseRes = await dispatch(recB, `/sessions/${randomUUID()}/stream`, new AbortController().signal);
  assert.equal(sseRes.status, 200);
  const reader = sseRes.body!.getReader();
  await assert.rejects(reader.read(), /SSE idle timeout/);

  // 6. End-to-end createPeerRouter() POST /hub-proxy through worker IPC returns 200 + br
  const { Hono } = await import('hono');
  const { startAsyncFederation } = await import('./async-federation-owner.js');
  const { DeckStore } = await import('../projection/deck-store.js');
  const pubCfg = join(dir, 'pub-ipc.json');
  const probe = createServer();
  await new Promise<void>(resolve => probe.listen(0, '127.0.0.1', resolve));
  const mTlsPort = (probe.address() as { port: number }).port;
  await new Promise<void>(resolve => probe.close(() => resolve()));
  const peerBFile = join(dir, 'peer-b.crt');
  const edgeCertFile = join(dir, 'edge-idle.crt');
  const edgeKeyFile = join(dir, 'edge-idle.key');
  writeFileSync(pubCfg, JSON.stringify({
    publication: {
      cert: edgeCertFile, key: edgeKeyFile, ca: peerBFile, host: '127.0.0.1', port: mTlsPort,
      recipients: [{ hubId: 'hub-b', bindingId: 'pair-b', subject: 'bob', certificate: peerBFile, sessions: {}, allowFullProxy: true }],
      offers: [],
    },
  }));
  const deck = new DeckStore();
  const asyncPub = await startAsyncFederation(
    { file: pubCfg, database: join(dir, 'pub-ipc.sqlite'), exportEnabled: true, importEnabled: false },
    nodeId,
    { standalone: true, deck, nodeId, connectionId: nodeId, ready: () => true },
    { withMemberHttp: false, hubProxy: async () => ({ status: 200, contentType: 'application/json', body: Buffer.from(JSON.stringify(largeJson)) }) },
  );
  t.after(() => asyncPub.close());
  const hostApp = new Hono();
  hostApp.route(PEER_RELAY_PREFIX, asyncPub.createPeerRouter());
  const ipcProxyPayload = Buffer.from(JSON.stringify({ method: 'GET', path: '/api/hub/v1/sessions/state' }));
  const ipcRes = await hostApp.request(`https://peer.local${PEER_RELAY_PREFIX}/hub-proxy`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'accept-encoding': 'br, gzip',
      ...signPeerRequest(peerB, 'POST', '/hub-proxy', ipcProxyPayload),
    },
    body: ipcProxyPayload,
  });
  assert.equal(ipcRes.status, 200);
  assert.equal(ipcRes.headers.get('content-encoding'), 'br');
  assert.equal(ipcRes.headers.get('content-length'), null);

  // 7. Conditional history headers survive worker IPC + signed HTTP on both 200 and 304
  await asyncPub.close();
  const seenProxyInputs: Array<{ ifNoneMatch?: string | undefined; historyDelta?: string | undefined }> = [];
  const condPub = await startAsyncFederation(
    { file: pubCfg, database: join(dir, 'pub-cond.sqlite'), exportEnabled: true, importEnabled: false },
    nodeId,
    { standalone: true, deck, nodeId, connectionId: nodeId, ready: () => true },
    {
      withMemberHttp: false,
      hubProxy: async input => {
        seenProxyInputs.push({ ifNoneMatch: input.ifNoneMatch, historyDelta: input.historyDelta });
        const meta = '{"updatedAt":123,"sourceCursor":null}';
        if (input.ifNoneMatch === 'W/"history-abc"') {
          return { status: 304, contentType: 'application/json', body: new Uint8Array(0), headers: { etag: 'W/"history-abc"', 'x-agentopsdeck-history-meta': meta } };
        }
        return {
          status: 200,
          contentType: 'application/json',
          body: Buffer.from('{"messages":[]}'),
          headers: { etag: 'W/"history-abc"', 'x-agentopsdeck-history-meta': meta, 'x-agentopsdeck-history-delta': '1' },
        };
      },
    },
  );
  t.after(() => condPub.close());
  const condApp = new Hono();
  condApp.route(PEER_RELAY_PREFIX, condPub.createPeerRouter());
  const firstCondPayload = Buffer.from(JSON.stringify({ method: 'GET', path: '/api/hub/v1/sessions/s1/messages?limit=200', historyDelta: '1' }));
  const firstCondRes = await condApp.request(`https://peer.local${PEER_RELAY_PREFIX}/hub-proxy`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...signPeerRequest(peerB, 'POST', '/hub-proxy', firstCondPayload) },
    body: firstCondPayload,
  });
  assert.equal(firstCondRes.status, 200);
  assert.equal(firstCondRes.headers.get('etag'), 'W/"history-abc"');
  assert.equal(firstCondRes.headers.get('x-agentopsdeck-history-meta'), '{"updatedAt":123,"sourceCursor":null}');
  assert.equal(firstCondRes.headers.get('x-agentopsdeck-history-delta'), '1');
  const secondCondPayload = Buffer.from(JSON.stringify({ method: 'GET', path: '/api/hub/v1/sessions/s1/messages?limit=200', ifNoneMatch: 'W/"history-abc"', historyDelta: '1' }));
  const secondCondRes = await condApp.request(`https://peer.local${PEER_RELAY_PREFIX}/hub-proxy`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...signPeerRequest(peerB, 'POST', '/hub-proxy', secondCondPayload) },
    body: secondCondPayload,
  });
  assert.equal(secondCondRes.status, 304);
  assert.equal(secondCondRes.headers.get('etag'), 'W/"history-abc"');
  assert.equal(secondCondRes.headers.get('x-agentopsdeck-history-meta'), '{"updatedAt":123,"sourceCursor":null}');
  assert.deepEqual(seenProxyInputs, [
    { ifNoneMatch: undefined, historyDelta: '1' },
    { ifNoneMatch: 'W/"history-abc"', historyDelta: '1' },
  ]);
});

test('PR1 hardening: handleSignedPeerHttp 64MiB + passthrough headers + compression framing, scoped hub-proxy, and future nonce replay', async t => {
  const {
    createPeerRouteRegistry,
    createPeerSignatureVerifier,
    handleSignedPeerHttp,
    PEER_RELAY_PREFIX,
    signPeerRequest,
  } = await import('./peer-transport.js');
  const dir = mkdtempSync(join(tmpdir(), 'aod-fed-pr1-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  function makeCert(name: string) {
    const key = join(dir, name + '.key'), cert = join(dir, name + '.crt');
    execFileSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256',
      '-nodes', '-days', '1', '-subj', '/CN=' + name, '-addext', 'subjectAltName=IP:127.0.0.1',
      '-keyout', key, '-out', cert], { stdio: 'ignore' });
    return { key: readFileSync(key), cert: readFileSync(cert) };
  }
  const peerB = makeCert('peer-b-pr1');
  const nodeId = 'node_00000000-0000-4000-8000-0000000000b9';
  const recB = { binding: { nodeId, hubId: 'hub-b', bindingId: 'pair-b' }, actor: { issuer: 'hub-b', subject: 'bob' } };
  const registry = createPeerRouteRegistry([{ recipient: recB, certificate: peerB.cert }]);
  let fakeNow = 1_700_000_000_000;
  const verifier = createPeerSignatureVerifier(registry, { maxSkewMs: 120_000, now: () => fakeNow });

  // 1. Future-dated nonce stays blocked until ts + maxSkewMs + 30_000 (not merely now + maxSkewMs + 30_000)
  const futureTs = fakeNow + 100_000;
  const signed = signPeerRequest(peerB, 'GET', '/invitations/pending', Buffer.alloc(0), futureTs);
  assert.equal(verifier({ method: 'GET', path: '/invitations/pending', headers: new Headers(signed), body: Buffer.alloc(0) }).ok, true);
  // Advance past original now + 120_000 + 30_000, while still inside futureTs + 120_000!
  fakeNow = 1_700_000_000_000 + 160_000;
  const replay = verifier({ method: 'GET', path: '/invitations/pending', headers: new Headers(signed), body: Buffer.alloc(0) });
  assert.deepEqual(replay, { ok: false, status: 401 });

  // 2. handleSignedPeerHttp forwards passthrough headers and > 8MiB binary downloads on /hub-proxy
  const proxyPayload = Buffer.from(JSON.stringify({ method: 'GET', path: '/api/hub/v1/sessions/local%3As1/messages/m1/media/' + 'a'.repeat(64) }));
  const bigBin = new Uint8Array(9 * 1024 * 1024);
  bigBin[0] = 0x50;
  bigBin[1] = 0x4b;
  const dlHeaders = {
    'content-type': 'application/json',
    ...signPeerRequest(peerB, 'POST', '/hub-proxy', proxyPayload, fakeNow),
  };
  const dlRes = await handleSignedPeerHttp(
    new Request(`https://peer.local${PEER_RELAY_PREFIX}/hub-proxy`, { method: 'POST', headers: dlHeaders, body: proxyPayload }),
    verifier,
    () => new Response(bigBin, {
      status: 200,
      headers: {
        'content-type': 'application/vnd.android.package-archive',
        'content-disposition': 'attachment; filename="demo.apk"',
        'content-length': String(bigBin.byteLength),
        'x-agentopsdeck-artifact-approval': 'available',
      },
    }),
  );
  assert.equal(dlRes.status, 200);
  assert.equal(dlRes.headers.get('content-disposition'), 'attachment; filename="demo.apk"');
  assert.equal(dlRes.headers.get('x-agentopsdeck-artifact-approval'), 'available');
  assert.equal(dlRes.headers.get('content-length'), String(bigBin.byteLength));
  assert.equal((await dlRes.arrayBuffer()).byteLength, bigBin.byteLength);

  // 3. Compressed JSON response through handleSignedPeerHttp strips uncompressed Content-Length
  const jsonPayload = Buffer.from(JSON.stringify({ method: 'GET', path: '/api/hub/v1/sessions/state' }));
  const largeJsonBytes = Buffer.from(JSON.stringify({ items: Array.from({ length: 150 }, (_, i) => ({ i, text: 'compress me '.repeat(4) })) }));
  const compHeaders = {
    'content-type': 'application/json',
    'accept-encoding': 'br',
    ...signPeerRequest(peerB, 'POST', '/hub-proxy', jsonPayload, fakeNow),
  };
  const compRes = await handleSignedPeerHttp(
    new Request(`https://peer.local${PEER_RELAY_PREFIX}/hub-proxy`, { method: 'POST', headers: compHeaders, body: jsonPayload }),
    verifier,
    () => new Response(largeJsonBytes, {
      status: 200,
      headers: { 'content-type': 'application/json', 'content-length': String(largeJsonBytes.byteLength) },
    }),
  );
  assert.equal(compRes.status, 200);
  assert.equal(compRes.headers.get('content-encoding'), 'br');
  assert.equal(compRes.headers.get('content-length'), null);

  // 4. Default scoped hub-proxy allowlist blocks arbitrary routes and permits only granted session reads
  const { normalizeScopedHubProxyPath } = await import('./hub-proxy-path.js');
  const allowed = new Set(['local:s1', 'codex:s1']);
  assert.equal(normalizeScopedHubProxyPath('/api/files/read?path=/etc/passwd', 'GET', allowed), undefined);
  assert.equal(normalizeScopedHubProxyPath('/api/hub/v1/sessions/state', 'GET', allowed), undefined);
  assert.equal(normalizeScopedHubProxyPath('/api/hub/v1/sessions/local%3As2/messages/m1/media/' + 'a'.repeat(64), 'GET', allowed), undefined);
  assert.equal(normalizeScopedHubProxyPath('/api/hub/v1/sessions/local%3As1/messages/m1/media/' + 'a'.repeat(64) + '/approval', 'POST', allowed), undefined);
  assert.equal(
    normalizeScopedHubProxyPath('/api/hub/v1/sessions/local%3As1/messages/m1/media/' + 'a'.repeat(64), 'GET', allowed),
    '/api/hub/v1/sessions/local%3As1/messages/m1/media/' + 'a'.repeat(64),
  );
});

test('peer-transport forwards request bodies for notebook save and direct creation on mTLS and signed HTTP', async t => {
  const {
    createPeerRouteRegistry,
    createPeerSignatureVerifier,
    handleSignedPeerHttp,
    PEER_RELAY_PREFIX,
    peerDispatch,
    peerPathExpectsBody,
    peerServer,
    signPeerRequest,
  } = await import('./peer-transport.js');
  const dir = mkdtempSync(join(tmpdir(), 'aod-peer-body-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  function makeCert(name: string) {
    const key = join(dir, name + '.key'), cert = join(dir, name + '.crt');
    execFileSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256',
      '-nodes', '-days', '1', '-subj', '/CN=' + name, '-addext', 'subjectAltName=IP:127.0.0.1',
      '-keyout', key, '-out', cert], { stdio: 'ignore' });
    return { key: readFileSync(key), cert: readFileSync(cert) };
  }
  const serverCert = makeCert('server');
  const clientCert = makeCert('client');
  const nodeId = 'node_00000000-0000-4000-8000-0000000000ee';
  const rec = { binding: { nodeId, hubId: 'hub-c', bindingId: 'pair-c' }, actor: { issuer: 'hub-c', subject: 'alice' } };
  const grantId = '11111111-1111-4111-8111-111111111111';
  const registry = createPeerRouteRegistry([{ recipient: rec, certificate: clientCert.cert }]);
  const verifier = createPeerSignatureVerifier(registry);

  for (const path of [
    `/notebooks/${grantId}/save`,
    `/notebooks/${grantId}/save-archive`,
    '/creation/direct',
  ]) {
    assert.equal(peerPathExpectsBody(path), true);
    const payload = Buffer.from(JSON.stringify({ path, ok: true, text: 'hello' }));
    const headers = { 'content-type': 'application/json', ...signPeerRequest(clientCert, 'POST', path, payload) };
    let received: unknown;
    const res = await handleSignedPeerHttp(
      new Request(`https://peer.local${PEER_RELAY_PREFIX}${path}`, { method: 'POST', headers, body: payload }),
      verifier,
      async (_peer, req) => {
        received = await req.json();
        return Response.json({ echoed: received });
      },
    );
    assert.equal(res.status, 200);
    assert.deepEqual(received, { path, ok: true, text: 'hello' });
  }

  // Also verify mTLS peerServer + peerDispatch round-trip.
  let mtlsBody: unknown;
  const srv = peerServer(
    { key: serverCert.key, cert: serverCert.cert, ca: clientCert.cert },
    registry,
    async (_peer, req) => {
      mtlsBody = await req.json();
      return Response.json({ echoed: mtlsBody });
    },
  );
  await new Promise<void>(resolve => srv.listen(0, '127.0.0.1', resolve));
  t.after(() => srv.close());
  const addr = srv.address() as { port: number };
  const client = peerDispatch(
    `https://127.0.0.1:${addr.port}`,
    { key: clientCert.key, cert: clientCert.cert, ca: serverCert.cert },
    { recipient: rec, certificate: serverCert.cert },
  );
  const mtlsRes = await client(rec, `/notebooks/${grantId}/save`, AbortSignal.timeout(5000), {
    expectedRevision: 1,
    text: 'mtls saved',
    policyVersion: 1,
  });
  assert.equal(mtlsRes.status, 200);
  assert.deepEqual(mtlsBody, { expectedRevision: 1, text: 'mtls saved', policyVersion: 1 });
});
