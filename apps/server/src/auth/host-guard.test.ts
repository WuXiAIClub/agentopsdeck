import assert from 'node:assert/strict';
import test from 'node:test';
import { allowedHostNames, hostGuardedFetch } from './host-guard.js';

test('open mode refuses a rebinding Host before any route runs', async () => {
  let calls = 0;
  const guarded = hostGuardedFetch(
    () => { calls += 1; return new Response('ok'); },
    allowedHostNames({ allowedOrigins: [], allowedHosts: [] }),
    true,
  );
  const res = await guarded(new Request('http://rebind.example:8890/api/hub/v1/me'));
  assert.equal(res.status, 421);
  assert.deepEqual(await res.json(), { error: 'untrusted_host' });
  assert.equal(calls, 0);
});

test('loopback names and *.localhost pass', async () => {
  let calls = 0;
  const guarded = hostGuardedFetch(
    () => { calls += 1; return new Response('ok'); },
    allowedHostNames({ allowedOrigins: [], allowedHosts: [] }),
    true,
  );
  for (const url of [
    'http://127.0.0.1:8890/api/health',
    'http://localhost:8890/api/health',
    'http://[::1]:8890/api/health',
    'http://app.localhost:8890/api/health',
  ]) {
    const res = await guarded(new Request(url));
    assert.equal(res.status, 200);
  }
  assert.equal(calls, 4);
});

test('public base URL and AOD_ALLOWED_HOSTS pass while other hosts do not', async () => {
  const guarded = hostGuardedFetch(
    () => new Response('ok'),
    allowedHostNames({
      publicBaseUrl: 'https://deck.example.com',
      allowedOrigins: [],
      allowedHosts: ['10.10.10.85'],
    }),
    true,
  );
  assert.equal((await guarded(new Request('http://deck.example.com/api/health'))).status, 200);
  assert.equal((await guarded(new Request('http://10.10.10.85:8890/api/health'))).status, 200);
  assert.equal((await guarded(new Request('http://evil.example/api/health'))).status, 421);
});

test('keyed mode without AOD_ALLOWED_HOSTS does not enforce host guard', async () => {
  const guarded = hostGuardedFetch(
    () => new Response('ok'),
    allowedHostNames({ allowedOrigins: [], allowedHosts: [] }),
    false,
  );
  assert.equal((await guarded(new Request('http://anything.example/api/health'))).status, 200);
});
