import assert from 'node:assert/strict';
import test from 'node:test';
import { mountedSessions } from './mounted-sessions.js';
import { mountedReads } from './mounted-reads.js';

test('concurrent panes share only in-flight reads; cancelling one keeps its sibling alive', async () => {
  const read = mountedReads<number>();
  let count = 0;
  const fetch = async (signal: AbortSignal) => { signal.throwIfAborted(); return ++count; };
  const first = new AbortController();
  const second = new AbortController();
  const a = read('alice:mount', first.signal, fetch);
  const b = read('alice:mount', second.signal, fetch);
  first.abort();
  await assert.rejects(a);
  assert.equal(await b, 1);
  assert.equal(await read('alice:mount', second.signal, fetch), 2);
  assert.deepEqual(await Promise.all(['alice','bob'].map(user => read(user, second.signal, fetch))), [3,4]);
});

const id = '00000000-0000-4000-8000-000000000001';
const signal = new AbortController().signal;
const entry = { mountId: id, readOnly: true };

test('creation batch, inventory, revocation and recovery are bound to the signed-in account', async () => {
  const second = '00000000-0000-4000-8000-000000000002';
  let epoch = 1;
  const writes: string[] = [];
  const client = mountedSessions(async path => path.endsWith('/profiles') ? { profiles: ['review'] } :
    { offers: [{ id, profile: 'review', binding: 'alice', subject: 'a', hub: 'B', expires: 123,
      status: 'active', outcome: 'unused' }], next: 12 }, () => epoch, true, async (path, _, body) => {
      writes.push(path);
      if (path.endsWith('/offers')) {
        assert.deepEqual(body, { bindings: ['alice', 'bob'], profile: 'review', hours: 24 });
        return { offers: [id, second] };
      }
      if (path.includes('/retire/')) return { revoked: true };
      return writes.length === 2 ? { state: 'unknown' } : { state: 'created', mountId: second };
    });
  assert.equal((await client.creationPage(0, signal)).offers[0]?.subject, 'a');
  await assert.rejects(client.creationPage(12, signal));
  await assert.rejects(client.issueCreation(['alice', 'alice'], 'review', 24, signal));
  await assert.rejects(client.issueCreation(['alice'], 'review', 168, signal));
  assert.equal(await client.issueCreation(['alice', 'bob'], 'review', 24, signal), 2);
  assert.equal(await client.redeemCreation('team', id, signal), undefined);
  assert.equal(await client.redeemCreation('team', id, signal), second);
  assert.equal(writes[1], writes[2]);
  assert.ok(writes[1]?.endsWith('/creation/' + id + '/' + id));
  await client.revokeCreation(id, signal);
  epoch++;
  await assert.rejects(client.redeemCreation('team', id, signal));
  assert.equal(writes.length, 4);
});

test('writer pins route, version and account across retries', async () => {
  let epoch = 1;
  const sent: unknown[] = [];
  const client = mountedSessions(async () => ({ source: 'pair', grant: id, version: 3 }), () => epoch, true,
    async (path, _, body) => {
      assert.equal(path, '/api/hub/v1/federation/mounts/' + id + '/submit');
      sent.push(body);
      if (sent.length === 1) throw new Error('lost receipt');
      return { commandId: id, messageId: id };
    });
  const writer = await client.writer(id, signal);
  assert.ok(writer);
  await assert.rejects(writer.submit('hello', id, signal));
  await writer.submit('hello', id, signal);
  assert.deepEqual(sent[0], { source: 'pair', grant: id, version: 3, text: 'hello', requestId: id });
  assert.deepEqual(sent[1], sent[0]);
  epoch++;
  await assert.rejects(writer.submit('hello', id, signal));
  assert.equal(sent.length, 2);
});

test('delivery checks use the selected source and never replay a write', async () => {
  let epoch = 1;
  let state = 'accepted';
  const client = mountedSessions(async path => {
    if (path.endsWith('/participation')) return { source: 'pair', grant: id, version: 1 };
    assert.equal(path, '/api/hub/v1/federation/mounts/' + id + '/receipts/pair/' + id + '/' + id);
    return { state };
  }, () => epoch, true);
  const writer = await client.writer(id, signal);
  assert.ok(writer);
  for (state of ['queued', 'dispatching', 'accepted', 'blocked', 'outcome_unknown'])
    assert.equal(await writer.receipt(id, signal), state);
  state = 'unexpected';
  await assert.rejects(writer.receipt(id, signal));
  epoch++;
  await assert.rejects(writer.receipt(id, signal));
});

test('search filters paired publisher and alias without reading history', async () => {
  const client = mountedSessions(async path => {
    assert.equal(path, '/api/hub/v1/federation/mounts');
    return { sessions: [{ ...entry, publisher: 'Studio', alias: 'Design' }], cursor: id };
  }, () => 1, true);
  assert.equal((await client.directory(signal, undefined, 'studio')).sessions.length, 1);
  assert.equal((await client.directory(signal, undefined, 'DESIGN')).sessions.length, 1);
  assert.equal((await client.directory(signal, undefined, 'other')).sessions.length, 0);
});

test('sharing actions are scoped, validate routes and never replay a failed write', async () => {
  const paths: string[] = [];
  let epoch = 0;
  const client = mountedSessions(async path => path.endsWith('/publishers') ? { publishers: ['team'] } :
    { hub: 'local', subject: 'default', recipients: [{ binding: 'team', hub: 'hub', subject: 'alice', aliases: ['design'], shares: [] }] },
    () => epoch, true, async path => {
      paths.push(path);
      if (path.endsWith('/accept')) return entry;
      if (path.includes('/revoke/')) throw Error('Unknown outcome');
      return { id };
    });
  assert.deepEqual((await client.settings(signal)).publishers, ['team']);
  await assert.rejects(client.offer('team', '..', 24, signal));
  await assert.rejects(client.accept('team', '../x', signal));
  assert.equal(await client.offer('team', 'design', 24, signal), id);
  assert.equal(await client.accept('team', id, signal), id);
  await assert.rejects(client.revoke('team', id, signal), /Unknown outcome/);
  epoch++;
  await assert.rejects(client.accept('team', id, signal), { name: 'AbortError' });
  assert.deepEqual(paths, ['/sharing/team/offer/design/24', '/publishers/team/invitations/' + id + '/accept',
    '/sharing/team/revoke/' + id].map(path => '/api/hub/v1/federation' + path));
});

test('disabled or stale views cannot fetch shared resources', async () => {
  let calls = 0;
  const client = mountedSessions(async () => { calls++; }, () => 0);
  assert.deepEqual((await client.directory(signal)).sessions, []);
  await assert.rejects(client.messages(id, signal));
  assert.equal(calls, 0);
  let epoch = 0;
  const stale = mountedSessions(async () => { epoch++; return { sessions: [] }; }, () => epoch, true);
  await assert.rejects(stale.directory(signal), { name: 'AbortError' });
  await assert.rejects(stale.messages(id, signal), { name: 'AbortError' });
  assert.equal(epoch, 1);
});

test('directory and transcript have independent validated read-only pages', async () => {
  const paths: string[] = [];
  const checkpoint = 'a'.repeat(64);
  const client = mountedSessions(async path => {
    paths.push(path);
    return path.endsWith('/mounts') ? { sessions: [{ ...entry, hidden: true }], cursor: id }
      : { messages: [{ sequence: 1, role: 'assistant', text: 'reply', hidden: true }], cursor: 1, checkpoint };
  }, () => 1, true);
  assert.deepEqual((await client.directory(signal)).sessions, [{ ...entry, kind: 'mounted' }]);
  assert.equal(paths.length, 1);
  const page = await client.messages(id, signal);
  assert.deepEqual(page.messages, [{ sequence: 1, role: 'assistant', text: 'reply' }]);
  await assert.rejects(client.messages(id, signal, page), /Invalid shared message/);
  await assert.rejects(client.messages('../private', signal));
  assert.equal(paths.length, 3);
});

test('invalid or repeated directory entries do not become personal sessions', async () => {
  for (const sessions of [[entry, entry], [{ ...entry, readOnly: false }], [{ mountId: 'local', readOnly: true }]]) {
    const client = mountedSessions(async () => ({ sessions, cursor: id }), () => 1, true);
    await assert.rejects(client.directory(signal));
  }
});
