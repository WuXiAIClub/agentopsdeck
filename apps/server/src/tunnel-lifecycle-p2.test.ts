import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeTunnelPublicUrl, tunnelReconnectDelayMs } from './tunnel-lifecycle-p2.js';

test('tunnel-lifecycle-p2 normalizes HTTPS origins and caps reconnect backoff (TUN-03..08)', () => {
  assert.equal(normalizeTunnelPublicUrl('https://demo.trycloudflare.com/path'), 'https://demo.trycloudflare.com');
  assert.equal(normalizeTunnelPublicUrl('http://insecure.example.com'), undefined);
  assert.equal(tunnelReconnectDelayMs(0), 1000);
  assert.equal(tunnelReconnectDelayMs(10), 60_000);
});
