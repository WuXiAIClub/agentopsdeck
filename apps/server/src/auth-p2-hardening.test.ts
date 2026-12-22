import test from 'node:test';
import assert from 'node:assert/strict';
import {
  digestSessionToken,
  evaluateConnectorEndpointTransport,
  normalizeRateLimitSubject,
  SessionRevocationEpoch,
  shouldSetSecureCookie,
} from './auth-p2-hardening.js';

test('auth P2 hardening helpers (AUTH-07/08/09/10/12)', () => {
  assert.equal(normalizeRateLimitSubject('2001:db8:abcd:0012:1:2:3:4'), '2001:0db8:abcd:0012::/64');
  assert.equal(normalizeRateLimitSubject('10.0.0.5'), '10.0.0.5');
  assert.notEqual(digestSessionToken('secret'), 'secret');
  assert.equal(evaluateConnectorEndpointTransport('https://hub.example.com').secure, true);
  assert.equal(evaluateConnectorEndpointTransport('http://10.0.0.2:8080').secure, false);
  assert.equal(shouldSetSecureCookie('https://aod.example.com', false), true);
  const revoker = new SessionRevocationEpoch();
  revoker.revokeAllDevices(1000);
  assert.equal(revoker.isSessionValid(999), false);
  assert.equal(revoker.isSessionValid(1000), true);
});
