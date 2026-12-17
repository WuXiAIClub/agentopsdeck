import test from 'node:test';
import assert from 'node:assert/strict';
import { clampWindowRectToSurface, computeKeyboardInsetPx, minHitTargetPx } from './rwd-geometry.js';

test('rwd-geometry clamps rects to smaller surfaces and computes touch/keyboard metrics (RWD-07..14)', () => {
  const clamped = clampWindowRectToSurface({ x: 900, y: 700, width: 800, height: 600 }, { width: 640, height: 480 });
  assert.deepEqual(clamped, { x: 0, y: 0, width: 640, height: 480 });
  assert.equal(minHitTargetPx(true), 44);
  assert.equal(computeKeyboardInsetPx(844, 520), 324);
});
