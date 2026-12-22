import assert from 'node:assert/strict';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { PublishedSessions } from './deck-reader.js';
import { isolatedExecution } from './isolated-execution.js';
import { ReadAuthority } from './read-authority.js';

test('a slow turn does not stall another session; queued work rechecks revocation', async t => {
  const db = new DatabaseSync(':memory:');
  const nodeId = 'node_00000000-0000-4000-8000-000000000001';
  const binding = { nodeId, hubId: 'B', bindingId: 'pair' };
  const owner = new ReadAuthority(db, nodeId);
  owner.bind(binding);
  const aliases = new PublishedSessions(db);
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const calls: string[] = [];
  const scheduler = isolatedExecution(nodeId, key => ({
    generation: 'one',
    async accept(message) {
      calls.push(message.text);
      if (key === 'codex:slow') await gate;
      return message.commandId;
    },
  }))(db, aliases, () => true);
  t.after(async () => { release(); await scheduler.close(); db.close(); });
  function share(alias: string) {
    const target = { binding, actor: { issuer: 'B', subject: 'alice' }, grantId: alias,
      resource: { nodeId, kind: 'session' as const, alias } };
    aliases.publish(binding, alias, 'codex:' + alias);
    assert.ok(owner.apply(target, 0, Date.now() + 60000, Date.now() + 120000));
    assert.ok(scheduler.policy.set(target, 0, true));
    return target;
  }
  const slow = share('slow'), fast = share('fast');
  scheduler.start();
  await scheduler.submissions.send(slow, 1, 'one', 'one');
  await new Promise<void>(resolve => setImmediate(resolve));
  await scheduler.submissions.send(slow, 1, 'two', 'two');
  const other = { ...slow, grantId: 'independent' };
  assert.ok(owner.apply(other, 0, Date.now() + 60000, Date.now() + 120000));
  assert.ok(scheduler.policy.set(other, 0, true));
  await scheduler.submissions.send(other, 1, 'four', 'four');
  await scheduler.submissions.send(fast, 1, 'three', 'three');
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.deepEqual(calls, ['one', 'three']);
  assert.ok(scheduler.policy.set(slow, 1, false));
  release();
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.deepEqual(calls, ['one', 'three', 'four']);
  assert.equal(db.prepare('SELECT count(*) AS n FROM federation_blocked_receipts').get()?.n, 1);
  assert.equal(scheduler.submissions.receipt(other, 'four')?.state, 'accepted');
});

test('isolated scheduler drains admitted work in order and persists worker acknowledgements', async t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const nodeId = 'node_00000000-0000-4000-8000-000000000001';
  const binding = { nodeId, hubId: 'B', bindingId: 'pair' };
  const target = { binding, actor: { issuer: 'B', subject: 'alice' }, grantId: 'grant',
    resource: { nodeId, kind: 'session' as const, alias: 'shared' } };
  const aliases = new PublishedSessions(db);
  aliases.publish(binding, 'shared', 'codex:isolated');
  const owner = new ReadAuthority(db, nodeId);
  owner.bind(binding);
  assert.ok(owner.apply(target, 0, Date.now() + 60000, Date.now() + 120000));
  const messages: string[] = [];
  const factory = isolatedExecution(nodeId, key => key === 'codex:isolated' ? {
    generation: 'one',
    budget: { payer: 'team', turnsPerDay: 3 },
    accept: async message => {
      messages.push(message.text);
      return message.commandId;
    },
  } : undefined);
  const scheduler = factory(db, aliases, () => true);
  assert.ok(scheduler.policy.set(target, 0, true));
  for (const text of ['first', 'second']) await scheduler.submissions.send(target, 1, text, text);
  assert.equal(scheduler.submissions.receipt(target, 'first')?.state, 'queued');
  scheduler.start();
  await new Promise<void>(resolve => setImmediate(resolve));
  await scheduler.submissions.send(target, 1, 'third', 'third');
  await new Promise<void>(resolve => setImmediate(resolve));
  await scheduler.close();
  assert.deepEqual(messages, ['first', 'second', 'third']);
  const reopened = factory(db, aliases, () => true);
  assert.equal(reopened.submissions.budget(target)?.remaining, 0);
  assert.ok(await reopened.submissions.send(target, 1, 'third', 'third'));
  await assert.rejects(reopened.submissions.send(target, 1, 'fourth', 'fourth'), /Daily turn limit/);
  assert.equal(reopened.submissions.receipt(target, 'fourth'), undefined);
  assert.equal(reopened.submissions.receipt(target, 'third')?.state, 'accepted');
  assert.ok(reopened.policy.set(target, 1, false));
  assert.equal(reopened.submissions.receipt(target, 'third'), undefined);
  await reopened.close();
});
