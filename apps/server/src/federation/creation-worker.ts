import { createHash, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import type { DatabaseSync } from 'node:sqlite';
import { identifier } from './foundation.js';

// Run inside a dedicated profile process, not in the personal Hub. This store
// owns new conversations only. Its append capability never crosses the socket.
type Turn = { alias: string; commandId: string; messageId: string; text: string };
export function creationWorker(db: DatabaseSync, profile: string, generation: string,
  respond?: (turn: Turn) => Promise<string>) {
  identifier(profile);
  identifier(generation);
  db.exec(`CREATE TABLE IF NOT EXISTS isolated_sessions(
      alias TEXT PRIMARY KEY, profile TEXT NOT NULL, generation TEXT NOT NULL,
      command TEXT UNIQUE NOT NULL, actor TEXT NOT NULL, source TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS isolated_turns(
      command TEXT PRIMARY KEY, message TEXT UNIQUE NOT NULL, alias TEXT NOT NULL,
      digest TEXT NOT NULL, state TEXT NOT NULL);
    CREATE UNIQUE INDEX IF NOT EXISTS isolated_inflight ON isolated_turns(alias) WHERE state!='done';
    CREATE TABLE IF NOT EXISTS isolated_messages(
      alias TEXT NOT NULL, sequence INTEGER NOT NULL, role TEXT NOT NULL, text TEXT NOT NULL,
      checkpoint TEXT NOT NULL, PRIMARY KEY(alias,sequence));`);
  const seed = (alias: string) => createHash('sha256').update(JSON.stringify([profile, generation, alias])).digest('hex');
  function current(alias: string) {
    return !!db.prepare('SELECT 1 FROM isolated_sessions WHERE alias=? AND profile=? AND generation=?')
      .get(identifier(alias), profile, generation);
  }
  function append(alias: string, role: 'user' | 'assistant', text: string) {
    if (!current(alias) || !['user', 'assistant'].includes(role) || typeof text !== 'string'
      || Buffer.byteLength(text) > 65536) throw Error('Invalid conversation row');
    const prev = db.prepare('SELECT sequence,checkpoint FROM isolated_messages WHERE alias=? ORDER BY sequence DESC LIMIT 1')
      .get(alias);
    const sequence = Number(prev?.sequence ?? 0) + 1;
    const checkpoint = createHash('sha256').update(JSON.stringify([prev?.checkpoint ?? seed(alias), sequence, role, text])).digest('hex');
    db.prepare('INSERT INTO isolated_messages VALUES(?,?,?,?,?)').run(alias, sequence, role, text, checkpoint);
  }
  const running = new Set<Promise<void>>();
  function transaction(write: () => void) {
    db.exec('BEGIN IMMEDIATE');
    try { write(); db.exec('COMMIT'); }
    catch (error) { db.exec('ROLLBACK'); throw error; }
  }
  function submit(turn: Turn, actor: string) {
    const { commandId, messageId, alias, text } = turn;
    if (!respond || !current(alias) || typeof actor !== 'string' || typeof text !== 'string'
      || !text.trim() || Buffer.byteLength(text) > 65536
      || ![commandId,messageId].every(id => typeof id === 'string' && /^[a-f0-9-]{36}$/.test(id))
      || !db.prepare('SELECT 1 FROM isolated_sessions WHERE alias=? AND actor=?').get(alias, actor)) return false;
    const digest = createHash('sha256').update(JSON.stringify([commandId,messageId,alias,text,actor])).digest('hex');
    const prior = db.prepare('SELECT digest,state FROM isolated_turns WHERE command=?').get(commandId);
    if (prior) return prior.digest === digest && prior.state === 'done';
    transaction(() => {
      db.prepare("INSERT INTO isolated_turns VALUES(?,?,?,?,'running')").run(commandId, messageId, alias, digest);
      append(alias, 'user', text);
    });
    const run = respond;
    const task = Promise.resolve().then(() => run(turn)).then(answer => transaction(() => {
      if (typeof answer !== 'string' || !answer.trim()) throw Error('Empty isolated reply');
      append(alias, 'assistant', answer);
      db.prepare("UPDATE isolated_turns SET state='done' WHERE command=?").run(commandId);
    })).catch(() => {
      db.prepare("UPDATE isolated_turns SET state='unknown' WHERE command=?").run(commandId);
    });
    running.add(task);
    void task.then(() => running.delete(task), () => running.delete(task));
    return task.then(() => db.prepare('SELECT state FROM isolated_turns WHERE command=?').get(commandId)?.state === 'done');
  }
  const server = createServer({ requestTimeout: 5000, headersTimeout: 5000 }, async (req, res) => {
    try {
      if (req.method !== 'POST' || !['/create', '/messages', ...(respond ? ['/submit'] : [])].includes(req.url ?? ''))
        return res.writeHead(404).end();
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const chunk of req) {
        if ((size += chunk.length) > (req.url === '/submit' ? 400000 : 8192)) return res.writeHead(413).end();
        chunks.push(chunk);
      }
      const data = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      if (data?.profile !== profile || data.generation !== generation) return res.writeHead(404).end();
      const reply = (value: object) => res.writeHead(200, { 'Content-Type': 'application/json' })
        .end(JSON.stringify({ profile, generation, ...value }));
      if (req.url === '/submit') {
        const { commandId, messageId, alias, text, actorId } = data;
        if (!await submit({ commandId, messageId, alias, text }, actorId)) return res.writeHead(409).end();
        return reply({ commandId, messageId, alias, accepted: true });
      }
      if (req.url === '/create') {
        const { actorId, source, commandId } = data;
        if (typeof actorId !== 'string' || typeof source !== 'string' || typeof commandId !== 'string'
          || !/^[a-f0-9-]{36}$/.test(commandId)) return res.writeHead(400).end();
        db.prepare('INSERT INTO isolated_sessions VALUES(?,?,?,?,?,?) ON CONFLICT(command) DO NOTHING')
          .run(randomUUID(), profile, generation, commandId, actorId, source);
        const row = db.prepare(`SELECT alias FROM isolated_sessions
          WHERE command=? AND profile=? AND generation=? AND actor=? AND source=?`)
          .get(commandId, profile, generation, actorId, source);
        if (!row) return res.writeHead(409).end();
        return reply({ commandId, alias: row.alias });
      }
      const { alias, after, limit, checkpoint } = data;
      if (!current(alias) || !Number.isSafeInteger(after) || after < 0
        || !Number.isInteger(limit) || limit < 1 || limit > 50) return res.writeHead(400).end();
      let cursor = after === 0 ? seed(alias)
        : db.prepare('SELECT checkpoint FROM isolated_messages WHERE alias=? AND sequence=?').get(alias, after)?.checkpoint;
      if (!cursor || ((after > 0 || checkpoint !== undefined) && checkpoint !== cursor)) return reply({ alias, reset: true });
      const rows = [];
      let bytes = 0;
      for (const row of db.prepare(`SELECT sequence,role,text,checkpoint FROM isolated_messages
        WHERE alias=? AND sequence>? ORDER BY sequence LIMIT ?`).iterate(alias, after, limit)) {
        const item = { sequence: row.sequence, role: row.role, text: row.text };
        if ((bytes += Buffer.byteLength(JSON.stringify(item))) > 3500000) break;
        rows.push(item);
        cursor = row.checkpoint;
      }
      return reply({ alias, rows, checkpoint: cursor });
    } catch { res.writeHead(400).end(); }
  });
  return { server, append, drain: () => Promise.allSettled([...running]) };
}
