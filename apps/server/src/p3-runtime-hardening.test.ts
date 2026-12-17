import test from 'node:test';
import assert from 'node:assert/strict';
import {
  exceedsWindowsMaxPath,
  formatLocalDayBucket,
  isPrivateOrLoopbackHost,
} from './p3-runtime-hardening.js';

test('p3-runtime-hardening handles local day buckets, private host checks, and Win32 long paths', () => {
  // 2026-01-01T20:00:00Z in UTC+8 (-480 min) is 2026-01-02
  assert.equal(formatLocalDayBucket(Date.UTC(2026, 0, 1, 20, 0, 0), -480), '2026-01-02');
  assert.equal(isPrivateOrLoopbackHost('192.168.1.10'), true);
  assert.equal(isPrivateOrLoopbackHost('172.20.0.5'), true);
  assert.equal(isPrivateOrLoopbackHost('example.com'), false);
  assert.equal(exceedsWindowsMaxPath('C:\\' + 'a'.repeat(260)), true);
  assert.equal(exceedsWindowsMaxPath('\\\\?\\C:\\' + 'a'.repeat(260)), false);
});
