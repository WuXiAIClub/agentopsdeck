import test from 'node:test';
import assert from 'node:assert/strict';
import { computeScaledLineHeight, DismissLayerStack } from './ux-dismiss-stack.js';

test('DismissLayerStack dismisses topmost layer only and scales line-height (UX-04..18)', () => {
  const stack = new DismissLayerStack();
  const closed: string[] = [];
  stack.push('modal', () => closed.push('modal'));
  stack.push('menu', () => closed.push('menu'));
  assert.equal(stack.dismissTop(), true);
  assert.deepEqual(closed, ['menu']);
  assert.equal(stack.size, 1);
  assert.ok(computeScaledLineHeight(1.5) > computeScaledLineHeight(1));
});
