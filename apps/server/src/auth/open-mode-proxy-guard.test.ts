import assert from 'node:assert/strict';
import test from 'node:test';
import { Hono } from 'hono';
import { openModeProxyGuard } from './open-mode-proxy-guard.js';

function makeApp(accessKey: string | undefined) {
  const app = new Hono();
  app.use('/api/*', openModeProxyGuard(accessKey));
  app.get('/api/auth/status', c => c.json({ ok: true }));
  app.get('/api/connector/v1/health', c => c.json({ ok: true }));
  return app;
}

test('open mode refuses forwarded requests to Hub/Auth APIs with 403', async () => {
  const app = makeApp(undefined);
  const blocked = await app.request('/api/auth/status', { headers: { 'x-forwarded-for': '203.0.113.10' } });
  assert.equal(blocked.status, 403);
  assert.match((await blocked.json() as { error: string }).error, /AOD_ACCESS_KEY/);

  const direct = await app.request('/api/auth/status');
  assert.equal(direct.status, 200);

  // Connector APIs retain their own Bearer auth and stay reachable through tunnels
  const connector = await app.request('/api/connector/v1/health', { headers: { 'cf-ray': 'abc123' } });
  assert.equal(connector.status, 200);
});

test('keyed mode allows forwarded requests through to normal auth', async () => {
  const app = makeApp('secret-key');
  const res = await app.request('/api/auth/status', { headers: { 'x-forwarded-for': '203.0.113.10' } });
  assert.equal(res.status, 200);
});
