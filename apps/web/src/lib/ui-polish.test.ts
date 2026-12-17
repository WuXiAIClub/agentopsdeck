import test from 'node:test';
import assert from 'node:assert/strict';
import { resolveAnimationDurationMs, UI_DENSITY_PADDING_PX } from './ui-polish.js';

test('ui-polish respects reduced motion and density spacing (UI-09..19)', () => {
  assert.equal(resolveAnimationDurationMs(220, true), 0);
  assert.equal(resolveAnimationDurationMs(220, false), 220);
  assert.equal(UI_DENSITY_PADDING_PX.comfortable, 10);
});
