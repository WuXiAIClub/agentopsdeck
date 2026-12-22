import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { federationOptions, negotiate } from './foundation.js';
import { MountStore } from './mount-store.js';

const binding = { hubId: 'receiver', nodeId: 'node_00000000-0000-4000-8000-000000000001', bindingId: 'one' };
const actor = { issuer: 'local', subject: 'member' };
const session = { kind: 'session', nodeId: binding.nodeId, alias: 'opaque' } as const;

test('opt-in requires both flags and a compatible read-only offer', () => {
  const offer = { protocol: 1, sessionRead: true, revocation: true, durableEvents: false };
  const env = { AOD_FEDERATION_IMPORT_ENABLED: 'true' };
  const local = federationOptions({ ...env, AOD_FEDERATION_ENABLED: 'true' });
  assert.equal(negotiate(federationOptions(), 'import', offer), undefined);
  assert.equal(negotiate(federationOptions(env), 'import', offer), undefined);
  assert.equal(negotiate(local, 'export', offer), undefined);
  for (const bad of [undefined, {}, { ...offer, protocol: 2 }, { ...offer, revocation: false }, Object.create(offer)])
    assert.equal(negotiate(local, 'import', bad), undefined);
  assert.deepEqual(negotiate(local, 'import', { ...offer, sessionSend: true }), offer);
});

test('mounts deduplicate by resource and isolate users, issuing authorities and receiving Hubs', t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const store = new MountStore(db, binding.hubId);
  const id = store.attach(actor, binding, 'a', session);
  assert.equal(store.attach(actor, binding, 'a', session), id);
  assert.throws(() => store.attach(actor, binding, 'a', { ...session, alias: 'other' }), /Conflicting/);
  assert.equal(db.prepare('SELECT count(*) AS n FROM federation_mounts').get()?.n, 1);
  assert.throws(() => store.attach(actor, { ...binding, hubId: 'other' }, 'a', session), /Wrong/);
  assert.throws(() => store.attach(actor, binding, 'a', { ...session, nodeId: 'other' }), /Wrong/);
  for (const peer of [{ ...actor, issuer: 'other' }, { ...actor, subject: 'other' }]) {
    assert.equal(store.resolve(peer, id), undefined);
    assert.notEqual(store.attach(peer, binding, 'a', session), id);
  }
  assert.equal(new MountStore(db, 'other').resolve(actor, id), undefined);
});

test('retired sources cannot return, independent grants retain layout identity', t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const store = new MountStore(db, binding.hubId);
  const id = store.attach(actor, binding, 'first', session);
  assert.equal(store.attach(actor, binding, 'second', session), id);
  assert.ok(store.detach(actor, binding, 'first'));
  assert.equal(store.detach(actor, binding, 'first'), false);
  assert.deepEqual(store.resolve(actor, id)?.resource, session);
  store.detach(actor, binding, 'second');
  store.detach(actor, binding, 'late');
  const restored = new MountStore(db, binding.hubId);
  assert.equal(restored.resolve(actor, id), undefined);
  for (const source of ['first', 'second', 'late'])
    assert.throws(() => restored.attach(actor, binding, source, session), /Retired/);
  assert.equal(restored.attach(actor, binding, 'fresh', session), id);
});
