import assert from 'node:assert/strict';
import test from 'node:test';
import { isImeComposing, isPlainEnter } from './ime.js';

test('isImeComposing detects standard isComposing and Safari keyCode 229', () => {
  assert.equal(isImeComposing({ key: 'Enter', keyCode: 229 }), true);
  assert.equal(isImeComposing({ key: 'Enter', nativeEvent: { isComposing: true } }), true);
  assert.equal(isImeComposing({ key: 'Enter', isComposing: true }), true);
  assert.equal(isImeComposing({ key: 'Enter', keyCode: 13 }), false);
});

test('isPlainEnter accepts unmodified Enter outside IME composition only', () => {
  assert.equal(isPlainEnter({ key: 'Enter', keyCode: 13 }), true);
  assert.equal(isPlainEnter({ key: 'Enter', keyCode: 229 }), false);
  assert.equal(isPlainEnter({ key: 'Enter', nativeEvent: { isComposing: true } }), false);
  assert.equal(isPlainEnter({ key: 'Enter', shiftKey: true }), false);
  assert.equal(isPlainEnter({ key: 'Enter', ctrlKey: true }), false);
  assert.equal(isPlainEnter({ key: 'Enter', metaKey: true }), false);
  assert.equal(isPlainEnter({ key: 'Escape' }), false);
});
