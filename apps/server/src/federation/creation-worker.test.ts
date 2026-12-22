import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { creationWorker } from './creation-worker.js';
import { socketWorker, socketProfile, socketResponder } from './creation-socket.js';

test('created turns use a separate reply socket and never replay an unconfirmed outcome', async t => {
  const root = mkdtempSync(join(tmpdir(), 'aod-turn-'));
  const profile = { id: 'one', generation: 'v1', socket: join(root, 'worker.sock') };
  const responder = { ...profile, socket: join(root, 'agent.sock') };
  const db = new DatabaseSync(':memory:');
  let calls = 0;
  const agent = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const turn = JSON.parse(body);
    calls++;
    if (req.url !== '/reply' || turn.text === 'unknown') return res.destroy();
    res.end(JSON.stringify({ ...turn, text: 'answer' }));
  });
  const { server, drain } = creationWorker(db, profile.id, profile.generation, socketResponder(responder));
  t.after(async () => {
    await Promise.all([server,agent].map(s => new Promise<void>(resolve => s.close(() => resolve()))));
    await drain();
    db.close();
    rmSync(root, { recursive: true, force: true });
  });
  await Promise.all([[agent, responder.socket], [server, profile.socket]].map(([s, path]) =>
    new Promise<void>((resolve, reject) => {
      if (typeof s === 'string' || !s || typeof path !== 'string') throw Error('invalid fixture');
      s.once('error', reject);
      s.listen(path, resolve);
    })));
  const actorId = 'alice';
  const { alias } = await socketProfile(profile).create({ commandId: randomUUID(), actorId, source: 'team' });
  const worker = socketWorker(profile, alias);
  const turn = { actorId, commandId: randomUUID(), messageId: randomUUID(), text: 'hello' };
  assert.equal(await worker.accept(turn), turn.commandId);
  assert.equal(await worker.accept(turn), turn.commandId);
  assert.equal(calls, 1);
  const failed = { actorId, commandId: randomUUID(), messageId: randomUUID(), text: 'unknown' };
  await assert.rejects(worker.accept(failed));
  await assert.rejects(worker.accept(failed));
  await assert.rejects(worker.accept({ ...turn, commandId: randomUUID(), messageId: randomUUID() }));
  assert.equal(calls, 2);
  assert.deepEqual(db.prepare('SELECT text FROM isolated_messages ORDER BY sequence').all().map(row => row.text),
    ['hello', 'answer', 'unknown']);
});
