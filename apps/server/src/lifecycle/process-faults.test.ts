import assert from 'node:assert/strict';
import test from 'node:test';
import { createProcessFaults } from './process-faults.js';

test('isolates benign stream errors and rejections up to burst limit, then degrades', () => {
  let now = 1_000;
  const faults = createProcessFaults(() => now);
  const epipe = Object.assign(new Error('secret-user-payload'), { code: 'EPIPE' });

  const first = faults.record('exception', epipe);
  assert.equal(first.isolated, true);
  assert.equal(first.summary.includes('secret-user-payload'), false);
  assert.match(first.summary, /EPIPE/);
  assert.equal(faults.snapshot().degraded, false);

  for (let i = 0; i < 19; i += 1) {
    assert.equal(faults.record('rejection', new Error('transient')).isolated, true);
  }
  assert.equal(faults.snapshot().degraded, false);

  // 21st fault within window exceeds BURST_LIMIT (20) and marks process degraded
  const burst = faults.record('rejection', new Error('burst'));
  assert.equal(burst.isolated, false);
  const snap = faults.snapshot();
  assert.equal(snap.degraded, true);
  assert.equal(snap.recent, 21);
});

test('marks process degraded immediately on unclassified uncaughtException', () => {
  const faults = createProcessFaults(() => 5_000);
  const rec = faults.record('exception', new TypeError('private-token-123'));
  assert.equal(rec.isolated, false);
  assert.equal(rec.summary.includes('private-token-123'), false);
  assert.match(rec.summary, /TypeError/);
  const snap = faults.snapshot();
  assert.equal(snap.degraded, true);
  if (snap.degraded) {
    assert.equal(snap.kind, 'exception');
    assert.equal(snap.name, 'TypeError');
  }
});
