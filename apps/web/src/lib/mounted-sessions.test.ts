import assert from 'node:assert/strict';
import test from 'node:test';
import { mountedSessions } from './mounted-sessions.js';

const id = '00000000-0000-4000-8000-000000000001';
const signal = new AbortController().signal;
const entry = { mountId: id, readOnly: true };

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
