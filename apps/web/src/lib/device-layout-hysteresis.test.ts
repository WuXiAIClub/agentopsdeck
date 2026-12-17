import test from 'node:test';
import assert from 'node:assert/strict';
import { shouldUseMobileShell } from './device-layout.js';

test('shouldUseMobileShell supports manual override and breakpoint hysteresis (RWD-06)', () => {
  assert.equal(shouldUseMobileShell({ width: 1280, userAgent: 'Mozilla/5.0', override: 'mobile' }), true);
  assert.equal(shouldUseMobileShell({ width: 390, userAgent: 'iPhone', override: 'desktop' }), false);
  assert.equal(shouldUseMobileShell({ width: 710, userAgent: 'Mozilla/5.0', previousMobile: true }), true);
  assert.equal(shouldUseMobileShell({ width: 710, userAgent: 'Mozilla/5.0', previousMobile: false }), false);
  assert.equal(shouldUseMobileShell({ width: 640, userAgent: 'iPad', standalone: false }), true);
});
