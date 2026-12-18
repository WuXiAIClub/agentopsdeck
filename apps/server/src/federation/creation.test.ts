import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { CreationOffers, type CreationProfile } from './creation.js';

const node = 'node_00000000-0000-4000-8000-000000000001';
const alice = { binding: { nodeId: node, hubId: 'B', bindingId: 'pair' }, actor: { issuer: 'B', subject: 'alice' } };
const bob = { ...alice, actor: { ...alice.actor, subject: 'bob' } };

test('one-time creation pins recipient, profile generation and request across concurrent redemption', async t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  let calls = 0, now = 1;
  const profile: CreationProfile = { id: 'review', generation: 'a', create: async ({ commandId }) => {
    calls++;
    return { commandId, alias: 'new-session' };
  } };
  const open = (generation = 'a') => new CreationOffers(db, node, [{ ...profile, generation },
    { ...profile, id: 'second', create: async () => { throw Error('lost'); } }], () => true, () => now);
  const offers = open();
  assert.throws(() => offers.offer([alice, alice], 'review', 50));
  assert.throws(() => offers.offer([alice], 'personal', 50));
  const ids = offers.offer([alice, bob], 'review', 50);
  const id = ids[0]!;
  assert.equal(await offers.redeem(bob, id, 'one'), undefined);
  assert.equal(await open('b').redeem(alice, id, 'one'), undefined);
  const first = offers.redeem(alice, id, 'one');
  assert.deepEqual(await offers.redeem(alice, id, 'one'), { state: 'unknown' });
  assert.deepEqual(await first, { state: 'created', alias: 'new-session' });
  assert.deepEqual(await open().redeem(alice, id, 'one'), await first);
  assert.equal(await offers.redeem(alice, id, 'two'), undefined);
  assert.equal(calls, 1);
  assert.deepEqual(offers.inventory().offers.map(o => [o.subject, o.outcome]), [['bob', 'unused'], ['alice', 'created']]);
  assert.equal(open('b').inventory().offers[0]?.status, 'unavailable');
  assert.ok(offers.revoke(ids[1]!));
  assert.equal(offers.inventory().offers[0]?.status, 'revoked');
  assert.equal(await offers.redeem(bob, ids[1]!, 'two'), undefined);
  const lost = offers.offer([alice], 'second', 50)[0]!;
  assert.deepEqual(await offers.redeem(alice, lost, 'lost'), { state: 'unknown' });
  assert.deepEqual(await open().redeem(alice, lost, 'lost'), { state: 'unknown' });
  now = 50;
  assert.equal(offers.inventory().offers[0]?.outcome, 'unknown');
  assert.equal(offers.inventory().offers[0]?.status, 'expired');
  assert.equal(await offers.redeem(alice, id, 'one'), undefined);
});

test('owner inventory pages survive new offers and removal of a profile', t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const offers = new CreationOffers(db, node, [{ id: 'review', generation: 'one',
    create: async () => assert.fail() }], () => true, () => 1);
  const ids = Array.from({ length: 51 }, () => offers.offer([alice], 'review', 50)[0]!);
  const first = offers.inventory();
  assert.equal(first.offers.length, 50);
  assert.ok(first.next);
  offers.offer([alice], 'review', 50);
  const removed = new CreationOffers(db, node, [], () => true, () => 1);
  const last = removed.inventory(first.next);
  assert.equal(last.next, null);
  assert.deepEqual(last.offers.map(o => o.id), [ids[0]]);
  assert.equal(last.offers[0]?.status, 'unavailable');
  assert.ok(removed.revoke(ids[0]!));
  assert.equal(removed.inventory(first.next).offers[0]?.status, 'revoked');
});
