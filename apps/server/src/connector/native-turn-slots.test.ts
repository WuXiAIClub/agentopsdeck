import assert from 'node:assert/strict';
import test from 'node:test';
import { NativeTurnSlots, resolveNativeTurnSlotLimit } from './native-turn-slots.js';

test('NativeTurnSlots bounds active turns and wakes listeners on release', () => {
  const slots = new NativeTurnSlots(2);
  let wakes = 0;
  const off = slots.onRelease(() => { wakes += 1; });

  assert.equal(slots.tryAcquire(), true);
  assert.equal(slots.tryAcquire(), true);
  assert.equal(slots.tryAcquire(), false);
  assert.deepEqual(slots.snapshot(), { active: 2, limit: 2 });

  slots.release();
  assert.equal(wakes, 1);
  assert.equal(slots.tryAcquire(), true);

  off();
  slots.release();
  assert.equal(wakes, 1);
});

test('NativeTurnSlots with limit=0 is unlimited and resolveNativeTurnSlotLimit validates env', () => {
  const unlimited = new NativeTurnSlots(0);
  for (let i = 0; i < 20; i += 1) assert.equal(unlimited.tryAcquire(), true);
  assert.equal(resolveNativeTurnSlotLimit({ AOD_NATIVE_MAX_CONCURRENT_TURNS: '0' }), 0);
  assert.equal(resolveNativeTurnSlotLimit({ AOD_NATIVE_MAX_CONCURRENT_TURNS: '4' }), 4);
  assert.ok(resolveNativeTurnSlotLimit({ AOD_NATIVE_MAX_CONCURRENT_TURNS: 'bad' }) >= 2);
});
