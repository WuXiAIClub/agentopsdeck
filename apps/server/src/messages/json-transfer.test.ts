import assert from 'node:assert/strict';
import test from 'node:test';
import { brotliDecompressSync, gunzipSync } from 'node:zlib';
import { Hono } from 'hono';
import { jsonTransfer } from './json-transfer.js';

function makeApp() {
  const app = new Hono();
  app.use('/api/*', jsonTransfer);
  const largePayload = { items: Array.from({ length: 80 }, (_, i) => ({ id: `s-${i}`, title: 'AgentOpsDeck session summary payload' })) };
  app.get('/api/hub/v1/sessions/state', c => c.json(largePayload));
  app.get('/api/hub/v1/federation/mounts/:mount/snapshot', c => c.json(largePayload));
  app.get('/api/hub/v1/federation/mounts/:mount/stream', c => new Response('event: status\ndata: {}\n\n', {
    headers: { 'content-type': 'text/event-stream; charset=utf-8' },
  }));
  app.get('/api/auth/status', c => c.json(largePayload));
  app.get('/api/connector/v1/sessions/state', c => c.json(largePayload));
  return { app, largePayload };
}

test('compresses federation snapshot JSON with brotli and never compresses SSE stream', async () => {
  const { app, largePayload } = makeApp();
  const mountId = 'db65182a-e01e-4969-b948-21f5ee2a4e11';
  const res = await app.request(`/api/hub/v1/federation/mounts/${mountId}/snapshot`, { headers: { 'accept-encoding': 'gzip, deflate, br' } });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-encoding'), 'br');
  assert.match(res.headers.get('vary') ?? '', /Accept-Encoding/i);
  const raw = Buffer.from(await res.arrayBuffer());
  assert.ok(raw.length < JSON.stringify(largePayload).length / 4);
  assert.deepEqual(JSON.parse(brotliDecompressSync(raw).toString('utf8')), largePayload);

  const sseRes = await app.request(`/api/hub/v1/federation/mounts/${mountId}/stream`, { headers: { 'accept-encoding': 'gzip, deflate, br' } });
  assert.equal(sseRes.status, 200);
  assert.equal(sseRes.headers.get('content-encoding'), null);
});

test('compresses allowlisted Hub JSON GET responses with gzip and sets Vary: Accept-Encoding', async () => {
  const { app, largePayload } = makeApp();
  const res = await app.request('/api/hub/v1/sessions/state', { headers: { 'accept-encoding': 'gzip' } });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-encoding'), 'gzip');
  assert.match(res.headers.get('vary') ?? '', /Accept-Encoding/i);
  const decoded = JSON.parse(gunzipSync(Buffer.from(await res.arrayBuffer())).toString('utf8'));
  assert.deepEqual(decoded, largePayload);
});

test('never compresses auth or connector routes and honors AOD_HTTP_COMPRESSION=0', async () => {
  const { app } = makeApp();
  const authRes = await app.request('/api/auth/status', { headers: { 'accept-encoding': 'gzip' } });
  assert.equal(authRes.headers.get('content-encoding'), null);

  const connRes = await app.request('/api/connector/v1/sessions/state', { headers: { 'accept-encoding': 'gzip' } });
  assert.equal(connRes.headers.get('content-encoding'), null);

  const prev = process.env.AOD_HTTP_COMPRESSION;
  process.env.AOD_HTTP_COMPRESSION = '0';
  try {
    const disabled = await app.request('/api/hub/v1/sessions/state', { headers: { 'accept-encoding': 'gzip' } });
    assert.equal(disabled.headers.get('content-encoding'), null);
  } finally {
    if (prev === undefined) delete process.env.AOD_HTTP_COMPRESSION;
    else process.env.AOD_HTTP_COMPRESSION = prev;
  }
});
