import { Hono } from 'hono';
import type { ReadAuthority, ReadTarget } from './read-authority.js';
import { acceptsRevision } from './read-link.js';

// The projection supplies only finalized, shareable conversation text, ordered by
// stable per-resource sequence. No raw journal, tools or attachments on this route.
export type ConversationRow = {
  sequence: number; role: 'user' | 'assistant'; text: string;
};
export type ConversationReader = (target: ReadTarget, after: number, limit: number,
  signal: AbortSignal, checkpoint?: string, wait?: boolean) => Promise<readonly ConversationRow[] |
    { rows: readonly ConversationRow[]; checkpoint: string } | 'reset'>;

export function readHttp(owner: ReadAuthority,
  authenticate: (request: Request) => Promise<ReadTarget | undefined>, read: ConversationReader) {
  const app = new Hono();
  app.onError((_error, c) => c.body(null, 503));
  app.use('*', async (c, next) => {
    c.header('Cache-Control', 'private, no-store');
    await next();
  });
  app.get('/sessions/:grant/access', async c => {
    const target = await authenticate(c.req.raw);
    if (!target || target.grantId !== c.req.param('grant') || !owner.current(target)) return c.notFound();
    return c.body(null, 204);
  });
  app.get('/sessions/:grant/messages', async c => {
    const target = await authenticate(c.req.raw);
    if (!target || target.grantId !== c.req.param('grant')) return c.notFound();
    const lease = owner.current(target);
    if (!lease) return c.notFound();
    const raw = c.req.query('after') ?? '0';
    const after = Number(raw);
    if (!/^(0|[1-9][0-9]*)$/.test(raw) || !Number.isSafeInteger(after)) return c.body(null, 400);
    const result = await read(target, after, 50, c.req.raw.signal, c.req.query('checkpoint'), c.req.query('wait') === '1');
    if (!acceptsRevision(owner, target, lease.revision)) return c.notFound();
    if (result === 'reset') return c.json({ reset: true }, 409);
    const rows = 'rows' in result ? result.rows : result;
    if (rows.length > 50) return c.body(null, 503);
    let cursor = after;
    const messages: ConversationRow[] = [];
    for (const { sequence, role, text } of rows) {
      if (!Number.isSafeInteger(sequence) || sequence <= cursor || typeof text !== 'string'
        || Buffer.byteLength(text) > 65536 || (role !== 'user' && role !== 'assistant')) return c.body(null, 503);
      messages.push({ sequence, role, text });
      cursor = sequence;
    }
    if ('checkpoint' in result) return c.json({ messages, cursor, checkpoint: result.checkpoint });
    return c.json({ messages, cursor });
  });
  return app;
}
