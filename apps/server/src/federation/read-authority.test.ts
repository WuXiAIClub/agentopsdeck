import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { Participation } from './participation.js';
import { Submissions } from './submissions.js';
import { TurnQueue, TurnAuthorizationError } from '../commands/turn-queue.js';
import { principalKey } from './foundation.js';
import { MAX_LEASE_MS, ReadAuthority, type ReadTarget } from './read-authority.js';
import { federationOptions } from './foundation.js';
import { acceptsRevision, openExport, openImport } from './read-link.js';

const nodeId = 'node_00000000-0000-4000-8000-000000000001';
const target: ReadTarget = {
  binding: { nodeId, hubId: 'B', bindingId: 'b1' }, actor: { issuer: 'B', subject: 'alice' },
  resource: { nodeId, kind: 'session', alias: 's1' }, grantId: 'g1',
};

const offer = { protocol: 1, sessionRead: true, revocation: true, durableEvents: true };

test('concurrent retries share admission, independent senders and repeated text keep distinct positions', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'submissions-'));
  const file = join(dir, 'queue.sqlite');
  let db = new DatabaseSync(file);
  t.after(() => { db.close(); rmSync(dir, { recursive: true }); });
  const clock = () => 10;
  const reads = new ReadAuthority(db, nodeId, clock);
  const other = { ...target, actor: { issuer: 'B', subject: 'bob' }, grantId: 'g2' };
  const policy = () => new Participation(db, nodeId, () => 'sandbox', clock);
  reads.bind(target.binding);
  for (const user of [target, other]) {
    assert.ok(reads.apply(user, 0, 100, 500));
    assert.ok(policy().set(user, 0, true));
  }
  const open = () => {
    const owner = policy();
    const queue = new TurnQueue(db, undefined, undefined, undefined, undefined, undefined,
      async (_, write) => { await Promise.resolve(); await write(); }, undefined, owner.verifyDispatch);
    const service = new Submissions(db, queue, owner, () => ({ runtime: 'fixture', sessionKey: 'local' }));
    return { queue, service };
  };
  const { queue, service } = open();
  const send = () => service.send(target, 1, 'request', 'hello');
  const [first, second] = await Promise.all([send(), send()]);
  assert.deepEqual(first, second);
  assert.notEqual(first.commandId, first.messageId);
  await assert.rejects(service.send(target, 1, 'request', 'changed'), /conflict/);
  const bob = await service.send(other, 1, 'request', 'hello');
  const again = await service.send(target, 1, 'new', 'hello');
  assert.ok(BigInt(first.sequence) < BigInt(bob.sequence) && BigInt(bob.sequence) < BigInt(again.sequence));
  assert.equal(queue.maintenanceCount(), 3);
  const route = { runtime: 'fixture', sessionKey: 'local' };
  const delivered: string[] = [];
  const worker = { generation: 'sandbox', accept: async (message: { commandId: string }) => {
    delivered.push(message.commandId);
    return message.commandId === first.commandId ? message.commandId : 'wrong';
  } };
  assert.deepEqual(await Promise.all([service.dispatchHead(route, worker), service.dispatchHead(route, worker)]),
    ['accepted', 'idle']);
  assert.deepEqual(await send(), first);
  assert.equal(await service.dispatchHead(route, worker), 'unknown');
  assert.equal(await service.dispatchHead(route, worker), 'idle');
  assert.deepEqual(delivered, [first.commandId, bob.commandId]);
  db.close();
  db = new DatabaseSync(file);
  const restarted = open();
  assert.deepEqual(await restarted.service.send(target, 1, 'request', 'hello'), first);
  assert.equal(restarted.queue.maintenanceCount(), 2);
  assert.equal(await restarted.service.dispatchHead(route, worker), 'idle');
  assert.equal(restarted.queue.list('fixture')[0]?.state, 'outcome_unknown');
  assert.ok(policy().set(target, 1, false));
  await assert.rejects(restarted.service.send(target, 1, 'request', 'hello'), TurnAuthorizationError);
});

test('participation pins owner policy and isolation independently of read renewal', t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const clock = () => 10;
  const reads = new ReadAuthority(db, nodeId, clock);
  reads.bind(target.binding);
  assert.ok(reads.apply(target, 0, 100, 500));
  let environment: string | undefined;
  const policy = new Participation(db, nodeId, () => environment, clock);
  assert.equal(policy.set(target, 0, true), false);
  environment = 'sandbox-1';
  assert.equal(policy.permits(target, 1), false);
  assert.ok(policy.set(target, 0, true));
  assert.ok(reads.apply(target, 1, 200, 500));
  assert.ok(policy.permits(target, 1));
  environment = 'sandbox-2';
  assert.equal(policy.permits(target, 1), false);
  assert.ok(policy.set(target, 1, false));
  assert.equal(policy.set(target, 1, true), false);
  assert.ok(policy.set(target, 2, true));
  assert.equal(policy.permits(target, 1), false);
  assert.ok(policy.permits(target, 3));
  const queue = new TurnQueue(db);
  const check = policy.admission(target, 3, 'fixture', 's1');
  const turn = { id: 'cmd1', sessionKey: 's1', createdAt: 10, payload: { actorId: principalKey(target.actor) } };
  assert.throws(() => queue.enqueue('fixture', { ...turn, payload: { actorId: 'other' } }, check), TurnAuthorizationError);
  assert.throws(() => queue.enqueue('fixture', { ...turn, sessionKey: 's2' }, check), TurnAuthorizationError);
  assert.equal(queue.maintenanceCount(), 0);
  queue.enqueue('fixture', turn, check);
  reads.revoke(target.binding, target.grantId);
  assert.throws(() => queue.enqueue('fixture', { ...turn, id: 'cmd2' }, check), TurnAuthorizationError);
  assert.equal(queue.maintenanceCount(), 1);
  const restarted = new TurnQueue(db, undefined, undefined, undefined, undefined, undefined, undefined, undefined, policy.verifyDispatch);
  assert.equal(restarted.start('fixture', 's1', 'cmd1'), false);
  assert.equal(restarted.list('fixture')[0]?.state, 'blocked');
  assert.equal(policy.permits(target, 3), false);
});

test('participation survives reopen and rejects changed isolation without partial batch claim', t => {
  const dir = mkdtempSync(join(tmpdir(), 'participation-'));
  const file = join(dir, 'queue.sqlite');
  let db = new DatabaseSync(file);
  t.after(() => { db.close(); rmSync(dir, { recursive: true }); });
  const clock = () => 10;
  const reads = new ReadAuthority(db, nodeId, clock);
  reads.bind(target.binding);
  assert.ok(reads.apply(target, 0, 100, 500));
  let environment = 'first';
  const authority = () => new Participation(db, nodeId, () => environment, clock);
  const policy = authority();
  assert.ok(policy.set(target, 0, true));
  const queue = new TurnQueue(db);
  for (const id of ['a', 'b', 'c', 'd']) {
    const sessionKey = id === 'c' ? 'b' : id;
    queue.enqueue('fixture', { id, sessionKey, createdAt: 10, payload: { actorId: principalKey(target.actor) } },
      id === 'b' ? undefined : policy.admission(target, 1, 'fixture', sessionKey));
  }
  db.close();
  db = new DatabaseSync(file);
  const reopened = new TurnQueue(db, undefined, undefined, undefined, undefined, undefined, undefined, undefined, authority().verifyDispatch);
  assert.ok(reopened.start('fixture', 'a', 'a'));
  assert.equal(new TurnQueue(db).start('fixture', 'd', 'd'), false);
  environment = 'replacement';
  assert.equal(reopened.startBatch('fixture', 'b', ['b', 'c']), false);
  assert.deepEqual(reopened.list('fixture').map(row => row.state), ['dispatching', 'queued', 'blocked', 'blocked']);
  assert.ok(reopened.start('fixture', 'b', 'b'));
});
const enabled = federationOptions({ AOD_FEDERATION_ENABLED: 'true',
  AOD_FEDERATION_IMPORT_ENABLED: 'true', AOD_FEDERATION_EXPORT_ENABLED: 'true' });

test('disabled or unsupported Federation never opens storage', () => {
  const fail = () => assert.fail('opened storage');
  for (const [options, peer] of [[federationOptions(), offer], [enabled, undefined],
    [enabled, { ...offer, revocation: false }]] as const) {
    assert.equal(openExport(options, peer, fail, nodeId), undefined);
    assert.equal(openImport(options, peer, fail, 'B'), undefined);
  }
});

test('isolated Hub index cannot extend an expired lease even after Connector restart and clock rollback', t => {
  const dir = mkdtempSync(join(tmpdir(), 'aod-lease-'));
  const file = join(dir, 'connector.sqlite');
  let now = 10;
  let connector = new DatabaseSync(file);
  const hub = new DatabaseSync(join(dir, 'hub.sqlite'));
  t.after(() => { connector.close(); hub.close(); rmSync(dir, { recursive: true, force: true }); });
  const open = () => openExport(enabled, offer, () => connector, nodeId, () => now)!;
  let owner = open();
  const mounts = openImport(enabled, offer, () => hub, 'B')!;
  const { binding, actor, resource, grantId } = target;
  assert.ok(owner.bind(binding));
  assert.ok(owner.apply(target, 0, 20, 100));
  const id = mounts.attach(actor, binding, grantId, resource);
  assert.ok(acceptsRevision(owner, target, 1));
  assert.ok(owner.apply(target, 1, 30, 100));
  assert.equal(acceptsRevision(owner, target, 1), false);
  assert.ok(acceptsRevision(owner, target, 2));
  now = 30;
  assert.equal(acceptsRevision(owner, target, 2), false);
  connector.close();
  now = 15;
  connector = new DatabaseSync(file);
  owner = open();
  assert.ok(mounts.resolve(actor, id));
  assert.equal(acceptsRevision(owner, target, 2), false);
  assert.equal(owner.apply(target, 2, 40, 100), false);
  assert.ok(mounts.detach(actor, binding, grantId));
  assert.equal(mounts.resolve(actor, id), undefined);
});

test('read lease binds recipient and object, renews once per revision and stops at expiry', t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  let now = 100;
  const a = new ReadAuthority(db, nodeId, () => now);
  assert.equal(a.apply(target, 0, 200, 500), false);
  assert.ok(a.bind(target.binding));
  for (const deadline of [now, NaN, Infinity, 101.5, now + MAX_LEASE_MS + 1])
    assert.equal(a.apply(target, 0, deadline, 999999), false);
  assert.equal(a.apply(target, 1, 200, 500), false);
  assert.ok(a.apply(target, 0, 200, 500));
  for (const changed of [
    { actor: { ...target.actor, subject: 'bob' } }, { resource: { ...target.resource, alias: 's2' } },
    { actor: { ...target.actor, issuer: 'C' } }, { binding: { ...target.binding, hubId: 'C' } },
  ]) {
    const other = { ...target, ...changed };
    assert.equal(a.current(other), undefined);
    assert.equal(a.apply(other, 1, 300, 500), false);
  }
  assert.equal(a.apply(target, 1, 300, 501), false);
  assert.equal(a.apply(target, 1, 501, 500), false);
  assert.ok(a.apply(target, 1, 300, 500));
  assert.equal(a.apply(target, 1, 400, 500), false);
  now = 299;
  assert.deepEqual(a.current(target), { revision: 2, deadline: 300 });
  now = 300;
  assert.equal(a.current(target), undefined);
  assert.equal(a.apply(target, 2, 400, 500), false);
  now = 250;
  assert.equal(a.current(target), undefined);
});

test('retirement survives reopen and isolates independently bound Hubs', t => {
  const dir = mkdtempSync(join(tmpdir(), 'aod-fed-'));
  const file = join(dir, 'authority.sqlite');
  let db = new DatabaseSync(file);
  t.after(() => { db.close(); rmSync(dir, { recursive: true, force: true }); });
  const other = { ...target, binding: { ...target.binding, hubId: 'C' } };
  let a = new ReadAuthority(db, nodeId, () => 100);
  for (const item of [target, other]) {
    assert.ok(a.bind(item.binding));
    assert.ok(a.apply(item, 0, 200, 300));
  }
  assert.ok(a.retire(target.binding));
  assert.ok(a.revoke(other.binding, 'late'));
  db.close();
  db = new DatabaseSync(file);
  a = new ReadAuthority(db, nodeId, () => 110);
  assert.equal(a.bind(target.binding), false);
  assert.equal(a.current(target), undefined);
  assert.equal(a.apply(target, 1, 250, 300), false);
  assert.ok(a.current(other));
  assert.equal(a.apply({ ...other, grantId: 'late' }, 0, 200, 300), false);
  assert.ok(a.revoke(other.binding, other.grantId));
  assert.equal(a.current(other), undefined);
  assert.equal(a.apply(other, 1, 250, 300), false);
});
