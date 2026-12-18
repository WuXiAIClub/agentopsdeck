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
