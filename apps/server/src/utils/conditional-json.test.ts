import assert from 'node:assert/strict';
import test from 'node:test';
import { Hono } from 'hono';
import { computeJsonEtag, conditionalJson, matchesIfNoneMatch } from './conditional-json.js';

test('matchesIfNoneMatch handles quoted, weak, wildcard, and comma-separated tags', () => {
  const etag = computeJsonEtag('{"ok":true}');
  assert.equal(matchesIfNoneMatch(undefined, etag), false);
  assert.equal(matchesIfNoneMatch(etag, etag), true);
  assert.equal(matchesIfNoneMatch(`W/${etag}`, etag), true);
  assert.equal(matchesIfNoneMatch(`"other", ${etag}`, etag), true);
  assert.equal(matchesIfNoneMatch('*', etag), true);
  assert.equal(matchesIfNoneMatch('"different"', etag), false);
});

test('conditionalJson returns 200 with ETag and 304 with empty body on matching If-None-Match', async () => {
  const app = new Hono();
  let items = [{ id: 1 }];
  app.use('*', async (c, next) => {
    c.header('Cache-Control', 'no-store');
    await next();
  });
  app.get('/items', c => conditionalJson(c, { items }));

  const first = await app.request('http://local/items');
  assert.equal(first.status, 200);
  assert.equal(first.headers.get('cache-control'), 'no-store');
  const etag = first.headers.get('etag');
  assert.ok(etag && /^"[a-f0-9]{32}"$/.test(etag));
  assert.deepEqual(await first.json(), { items: [{ id: 1 }] });

  const unchanged = await app.request('http://local/items', { headers: { 'if-none-match': etag } });
  assert.equal(unchanged.status, 304);
  assert.equal(unchanged.headers.get('etag'), etag);
  assert.equal(await unchanged.text(), '');

  items = [{ id: 1 }, { id: 2 }];
  const changed = await app.request('http://local/items', { headers: { 'if-none-match': etag } });
  assert.equal(changed.status, 200);
  assert.notEqual(changed.headers.get('etag'), etag);
  assert.deepEqual(await changed.json(), { items: [{ id: 1 }, { id: 2 }] });
});
