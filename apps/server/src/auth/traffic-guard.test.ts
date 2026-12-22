import assert from 'node:assert/strict';
import test from 'node:test';
import { Hono } from 'hono';
import { TrafficGuard } from './traffic-guard.js';
import { authRequestSource } from './request-source.js';
import { registerApplicationAuthorization } from './application-authorization.js';
import { AuthAuditLog } from './security.js';
import { normalizeRateLimitSubject } from '../auth-p2-hardening.js';

test('TrafficGuard enforces sliding-window rate limits and recovers after window expires', () => {
  let now = 10_000;
  const guard = new TrafficGuard({
    name: 'test-rate',
    maxRequestsPerWindow: 3,
    requestWindowMs: 10_000,
    maxFailures: 5,
    failureWindowMs: 60_000,
    banDurationsMs: [60_000],
    now: () => now,
  });

  assert.deepEqual(guard.check('203.0.113.10'), { allowed: true });
  assert.deepEqual(guard.check('203.0.113.10'), { allowed: true });
  assert.deepEqual(guard.check('203.0.113.10'), { allowed: true });
  const blocked = guard.check('203.0.113.10');
  assert.equal(blocked.allowed, false);
  if (!blocked.allowed) {
    assert.equal(blocked.reason, 'rate_limited');
    assert.equal(blocked.retryAfterSeconds, 10);
  }
  // Independent IP is unaffected.
  assert.deepEqual(guard.check('203.0.113.11'), { allowed: true });

  now += 10_001;
  assert.deepEqual(guard.check('203.0.113.10'), { allowed: true });
});

test('TrafficGuard escalates temporary bans on repeated failures and resets strikes after clean period', () => {
  let now = 1_000;
  const bans: Array<{ strike: number; durationMs: number; reason?: string }> = [];
  const guard = new TrafficGuard({
    name: 'test-ban',
    maxRequestsPerWindow: 100,
    requestWindowMs: 60_000,
    maxFailures: 3,
    failureWindowMs: 30_000,
    banDurationsMs: [60_000, 300_000, 900_000],
    strikeResetMs: 1_800_000,
    now: () => now,
    onBan: event => bans.push({ strike: event.strike, durationMs: event.durationMs, ...(event.reason ? { reason: event.reason } : {}) }),
  });

  assert.equal(guard.recordFailure('198.51.100.5', 'bad_key').banned, false);
  assert.equal(guard.recordFailure('198.51.100.5', 'bad_key').banned, false);
  // A valid request resets the failure streak before ban threshold.
  guard.recordSuccess('198.51.100.5');
  assert.equal(guard.recordFailure('198.51.100.5', 'bad_key').banned, false);
  assert.equal(guard.recordFailure('198.51.100.5', 'bad_key').banned, false);
  const firstBan = guard.recordFailure('198.51.100.5', 'bad_key');
  assert.equal(firstBan.banned, true);
  assert.equal(firstBan.strike, 1);
  assert.equal(firstBan.retryAfterSeconds, 60);

  // Success must never lift an active ban.
  guard.recordSuccess('198.51.100.5');
  const blocked = guard.check('198.51.100.5');
  assert.equal(blocked.allowed, false);
  if (!blocked.allowed) assert.equal(blocked.reason, 'banned');

  // After first ban expires, another burst escalates to strike 2 (300s).
  now += 61_000;
  guard.recordFailure('198.51.100.5');
  guard.recordFailure('198.51.100.5');
  const secondBan = guard.recordFailure('198.51.100.5');
  assert.equal(secondBan.strike, 2);
  assert.equal(secondBan.retryAfterSeconds, 300);

  // After clean strikeResetMs window, escalation resets to strike 1.
  now += 2_000_000;
  guard.recordFailure('198.51.100.5');
  guard.recordFailure('198.51.100.5');
  const resetBan = guard.recordFailure('198.51.100.5');
  assert.equal(resetBan.strike, 1);
  assert.equal(resetBan.retryAfterSeconds, 60);
  assert.equal(bans.length, 3);
  assert.equal(bans[0]?.reason, 'bad_key');
});

test('TrafficGuard groups IPv6 /64 addresses and bounds bucket cardinality via overflow bucket', () => {
  const now = 5_000;
  const guard = new TrafficGuard({
    name: 'test-overflow',
    maxRequestsPerWindow: 2,
    requestWindowMs: 60_000,
    maxFailures: 2,
    failureWindowMs: 60_000,
    banDurationsMs: [60_000],
    maxBuckets: 2,
    now: () => now,
  });

  // Same IPv6 /64 shares a single bucket.
  assert.equal(guard.check('2001:db8:abcd:0001::1').allowed, true);
  assert.equal(guard.check('2001:db8:abcd:0001::2').allowed, true);
  assert.equal(guard.check('2001:db8:abcd:0001::3').allowed, false);

  // Ban an IPv4 source, then spray extra unseen IPs: active ban must persist and buckets stay bounded.
  guard.recordFailure('203.0.113.9');
  guard.recordFailure('203.0.113.9');
  assert.equal(guard.status().activeBans, 1);
  for (let i = 0; i < 20; i++) guard.check(`198.51.100.${i}`);
  assert.ok(guard.status().buckets <= 3);
  const stillBanned = guard.check('203.0.113.9');
  assert.equal(stillBanned.allowed, false);
  if (!stillBanned.allowed) assert.equal(stillBanned.reason, 'banned');
});

test('registerApplicationAuthorization enforces TrafficGuard bans on auth failures while keeping health endpoints exempt', async () => {
  const now = 1_000;
  const guard = new TrafficGuard({
    name: 'test-auth-hub',
    maxRequestsPerWindow: 50,
    requestWindowMs: 60_000,
    maxFailures: 2,
    failureWindowMs: 60_000,
    banDurationsMs: [120_000],
    now: () => now,
  });
  const app = new Hono();
  app.use('/api/*', authRequestSource());
  const authz = registerApplicationAuthorization(app, {
    hasHub: false,
    principal: () => undefined,
    authorize: req => req.headers.get('authorization') === 'Bearer valid',
    recordActivity: () => undefined,
    audit: new AuthAuditLog(),
    signedStream: () => false,
    allowedBrowserOrigin: () => true,
    trafficGuard: guard,
  });
  app.get('/api/health', c => c.json({ ok: true }));
  app.get('/api/data', c => c.json({ ok: true }));
  app.post('/api/auth/login', c => c.json({ error: 'unauthorized' }, 401));
  const env = { incoming: { socket: { remoteAddress: '203.0.113.77' } } };

  try {
    // Rotating User-Agent on /api/auth/login still triggers IP-based temp ban.
    assert.equal((await app.request('/api/auth/login', { method: 'POST', headers: { 'user-agent': 'ua-1' } }, env)).status, 401);
    assert.equal((await app.request('/api/auth/login', { method: 'POST', headers: { 'user-agent': 'ua-2' } }, env)).status, 401);
    const banned = await app.request('/api/data', { headers: { authorization: 'Bearer valid' } }, env);
    assert.equal(banned.status, 429);
    assert.equal(banned.headers.get('retry-after'), '120');
    const body = await banned.json() as { error: string; retryAfterSeconds: number };
    assert.equal(body.error, 'temporarily_banned');
    assert.equal(body.retryAfterSeconds, 120);

    // Health check stays available during ban.
    assert.equal((await app.request('/api/health', {}, env)).status, 200);
  } finally {
    await authz.close();
  }
});

test('normalizeRateLimitSubject expands compressed IPv6 addresses to exact /64 prefixes', () => {
  assert.equal(normalizeRateLimitSubject('2001:db8::1'), '2001:0db8:0000:0000::/64');
  assert.equal(normalizeRateLimitSubject('2001:db8::2'), '2001:0db8:0000:0000::/64');
  assert.notEqual(normalizeRateLimitSubject('2001:db8::1'), normalizeRateLimitSubject('2001:db8:1::1'));
});

test('TrafficGuard never bans the shared overflow bucket on failure bursts', () => {
  const guard = new TrafficGuard({
    name: 'test-overflow-no-ban',
    maxRequestsPerWindow: 50,
    requestWindowMs: 60_000,
    maxFailures: 2,
    failureWindowMs: 60_000,
    banDurationsMs: [60_000],
    maxBuckets: 1,
    now: () => 1_000,
  });
  guard.check('203.0.113.1');
  assert.equal(guard.recordFailure('198.51.100.1').banned, false);
  assert.equal(guard.recordFailure('198.51.100.2').banned, false);
  assert.equal(guard.check('198.51.100.3').allowed, true);
});
