import test from 'node:test';
import assert from 'node:assert/strict';
import { SseIdleWatchdog } from './sse-idle-watchdog.js';

test('SseIdleWatchdog fires onTimeout when stream stays idle and resets on touch', async () => {
  let timedOut = 0;
  const watchdog = new SseIdleWatchdog(30, () => {
    timedOut += 1;
  });
  watchdog.touch();
  await new Promise((r) => setTimeout(r, 15));
  watchdog.touch();
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(timedOut, 0);
  await new Promise((r) => setTimeout(r, 35));
  assert.equal(timedOut, 1);
  watchdog.stop();
});
