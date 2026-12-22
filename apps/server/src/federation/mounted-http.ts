import { Hono } from 'hono';
import { bindingKey, type Principal } from './foundation.js';
import type { MountStore } from './mount-store.js';
import type { ReadTarget } from './read-authority.js';
import type { ConversationRow } from './read-http.js';

const digest = /^[a-f0-9]{64}$/;

async function page(response: Response, after: number) {
  const reader = response.body?.getReader();
  if (!reader) throw new Error('Missing page');
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > 4 * 1024 * 1024) throw new Error('Oversized page');
      chunks.push(value);
    }
  } finally { await reader.cancel(); }
  const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  if (!Array.isArray(body?.messages) || body.messages.length > 50
    || typeof body.checkpoint !== 'string' || !digest.test(body.checkpoint)) throw new Error('Invalid page');
  const messages: ConversationRow[] = [];
  let cursor = after;
  for (const { sequence, role, text } of body.messages) {
    if (!Number.isSafeInteger(sequence) || sequence !== ++cursor || (role !== 'user' && role !== 'assistant')
      || typeof text !== 'string' || Buffer.byteLength(text) > 65536) throw new Error('Invalid message');
    messages.push({ sequence, role, text });
  }
  if (body.cursor !== cursor) throw new Error('Invalid cursor');
  return { messages, cursor, checkpoint: body.checkpoint as string };
}

// The transport selects a pinned Connector and validates its identity. Browser
// requests supply only a local mount ID and a pagination position.
export function mountedHttp(store: MountStore, authenticate: (req: Request) => Promise<Principal | undefined>,
  dispatch: (target: ReadTarget, path: string, signal: AbortSignal) => Promise<Response>) {
  const app = new Hono();
  app.onError((_error, c) => c.body(null, 502));
  app.get('/mounts/:id/messages', async c => {
    c.header('Cache-Control', 'private, no-store');
    const actor = await authenticate(c.req.raw);
    const id = c.req.param('id');
    if (!actor || !/^[a-f0-9-]{36}$/.test(id)) return c.notFound();
    const raw = c.req.query('after') ?? '0';
    const after = Number(raw);
    const checkpoint = c.req.query('checkpoint');
    if (!Number.isSafeInteger(after) || String(after) !== raw || after < 0
      || (after > 0 && !digest.test(checkpoint ?? ''))) return c.body(null, 400);
    const signal = AbortSignal.any([c.req.raw.signal, AbortSignal.timeout(5000)]);
    let hadError = false;
    for (const target of store.sources(actor, id)) {
      signal.throwIfAborted();
      const path = '/sessions/' + target.grantId + '/messages' + (after ? '?after=' + raw + '&checkpoint=' + checkpoint : '');
      const wait = c.req.query('wait') === '1' && digest.test(checkpoint ?? '');
      const live = path + (after ? '' : '?after=0&checkpoint=' + checkpoint) + '&wait=1';
      let response: Response;
      try {
        response = await dispatch(target, wait ? live : path, signal);
        if (wait && response.status === 404) {
          await response.body?.cancel();
          response = await dispatch(target, path, signal);
        }
      } catch {
        hadError = true;
        continue;
      }
      if (response.redirected || response.status !== 200) {
        await response.body?.cancel();
        if (response.redirected) { hadError = true; continue; }
        if (response.status === 404) continue;
        if (response.status === 409) return c.json({ reset: true }, 409);
        hadError = true;
        continue;
      }
      const result = await page(response, after);
      signal.throwIfAborted();
      if (!store.sources(actor, id).some(s => s.grantId === target.grantId
        && bindingKey(s.binding) === bindingKey(target.binding))) return c.notFound();
      return c.json(result);
    }
    return hadError ? c.body(null, 502) : c.notFound();
  });
  return app;
}
