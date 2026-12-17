import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { publicationServer, renewShares } from './peer-service.js';
import { peerDispatch } from './peer-transport.js';
import { Participation } from './participation.js';
import { Submissions } from './submissions.js';
import { TurnQueue } from '../commands/turn-queue.js';
import { Invitations } from './invitations.js';
import { ReadAuthority } from './read-authority.js';
import { MountStore } from './mount-store.js';
import { receiverHttp } from './invitation-http.js';
import { mountedHttp } from './mounted-http.js';
import { PublishedSessions, deckReader } from './deck-reader.js';
import { DeckStore } from '../projection/deck-store.js';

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
  const server = publicationServer({ ...a, ca: b.cert }, [{ recipient, certificate: b.cert }],
    owner, invitations, key => key === id ? until : undefined, deckReader(deck, published, () => true), undefined, submissions);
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
  const message = { requestId: 'one', version: 1, text: 'hello' };
  const send = () => dispatch(recipient, submit, signal, message);
  assert.equal((await send()).status, 404);
  const target = owner.resolve(binding, recipient.actor, id);
  assert.ok(target);
  assert.ok(policy.set(target, 0, true));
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
  assert.equal((await send()).status, 404);
  owner.revoke(binding, id);
  assert.equal((await view.request(history)).status, 404);
});
