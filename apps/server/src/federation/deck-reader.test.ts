import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { DeckStore } from '../projection/deck-store.js';
import { PublishedSessions, deckReader } from './deck-reader.js';
import { ReadAuthority } from './read-authority.js';
import { readHttp } from './read-http.js';

test('DeckStore exports only settled conversation text and detects rewritten visible history', async t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const deck = new DeckStore();
  const nodeId = 'node_00000000-0000-4000-8000-000000000001';
  const binding = { nodeId, hubId: 'B', bindingId: 'b' };
  const target = { binding, actor: { issuer: 'B', subject: 'alice' }, grantId: 'grant',
    resource: { nodeId, alias: 'shared', kind: 'session' as const } };
  const owner = new ReadAuthority(db, nodeId, () => 1);
  owner.bind(binding);
  assert.ok(owner.apply(target, 0, 100, 200));
  const aliases = new PublishedSessions(db);
  const sessionKey = 'codex:original';
  aliases.publish(binding, 'shared', sessionKey);
  assert.throws(() => aliases.publish(binding, 'shared', 'codex:private'), /assigned/);
  assert.equal(aliases.resolve({ ...binding, hubId: 'C' }, 'shared'), undefined);
  for (const key of [sessionKey, 'codex:private'])
    deck.upsertSession({ sessionKey: key, agentId: 'codex', title: 'private title', status: 'idle' });
  const base = { sessionKey, role: 'user' as const, text: 'hidden', createdAt: 1 };
  deck.addMessage({ ...base, id: 'other', sessionKey: 'codex:private' });
  deck.addMessage({ ...base, id: 'tool', role: 'tool' });
  deck.addMessage({ ...base, id: 'draft', status: 'queued' });
  deck.addMessage({ ...base, id: 'attachment', media: [{ type: 'file', url: '/private', name: 'private' }] });
  deck.addMessage({ ...base, id: 'child', parentToolUseId: 'parent' });
  deck.addMessage({ ...base, id: 'note', role: 'assistant', phase: 'commentary' });
  deck.addMessage({ ...base, id: 'pending', role: 'assistant' });
  deck.addMessage({ ...base, id: 'user', text: 'hello', createdAt: 2 });
  let ready = false;
  const app = readHttp(owner, async () => target, deckReader(deck, aliases, () => ready));
  const path = '/sessions/grant/messages';
  assert.equal((await app.request(path)).status, 503);
  ready = true;
  const first = await (await app.request(path)).json() as { messages: unknown; checkpoint: string };
  assert.deepEqual(first.messages, [{ sequence: 1, role: 'user', text: 'hello' }]);
  const next = path + '?after=1&checkpoint=' + first.checkpoint;
  const waiting = app.request(next + '&wait=1');
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(deck.changes.waiting, 1);
  deck.addMessage({ ...base, id: 'other-2', sessionKey: 'codex:private' });
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(deck.changes.waiting, 1);
  deck.addMessage({ ...base, id: 'reply', text: 'world', createdAt: 3, role: 'assistant', phase: 'final_answer' });
  const page = await (await waiting).json() as { messages: unknown };
  assert.equal(deck.changes.waiting, 0);
  const abort = new AbortController();
  const interrupted = app.request(path + '?after=2&wait=1&checkpoint=' + (page as { checkpoint?: string }).checkpoint,
    { signal: abort.signal });
  await new Promise<void>(resolve => setImmediate(resolve));
  abort.abort();
  await interrupted;
  assert.equal(deck.changes.waiting, 0);
  assert.deepEqual(page.messages, [{ sequence: 2, role: 'assistant', text: 'world' }]);
  deck.addMessage({ ...base, id: 'user', text: 'revised', createdAt: 2 });
  assert.equal((await app.request(next)).status, 409);
  for (let i = 0; i < 49; i++)
    deck.addMessage({ ...base, id: 'more-' + i, text: 'same', createdAt: i + 4 });
  const full = await (await app.request(path)).json() as { messages: unknown[]; cursor: number; checkpoint: string };
  assert.equal(full.messages.length, 50);
  assert.equal(full.cursor, 50);
  const tail = await app.request(path + '?after=50&checkpoint=' + full.checkpoint);
  assert.deepEqual((await tail.json() as { messages: unknown }).messages,
    [{ sequence: 51, role: 'user', text: 'same' }]);
  owner.revoke(binding, 'grant');
  assert.equal((await app.request(next)).status, 404);
});
