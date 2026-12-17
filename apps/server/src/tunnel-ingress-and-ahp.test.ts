import test from 'node:test';
import assert from 'node:assert/strict';
import { TunnelSubjectRateLimiter } from './tunnel-ingress-policy.js';
import { negotiateAhpVersion } from './ahp-protocol-negotiation.js';

test('TunnelSubjectRateLimiter enforces per-subject limits and requires client subject', () => {
  const limiter = new TunnelSubjectRateLimiter({ maxRequestsPerMinute: 2, requireClientSubject: true });
  assert.equal(limiter.allow('').allowed, false);
  assert.equal(limiter.allow('client-a', 1000).allowed, true);
  assert.equal(limiter.allow('client-a', 1500).allowed, true);
  assert.equal(limiter.allow('client-a', 2000).allowed, false);
  assert.equal(limiter.allow('client-a', 62_000).allowed, true);
});

test('negotiateAhpVersion selects highest mutually supported AHP version', () => {
  assert.deepEqual(negotiateAhpVersion(['1.0', '2026-03']).version, '2026-03');
  assert.deepEqual(negotiateAhpVersion(['0.9']).negotiated, false);
});
