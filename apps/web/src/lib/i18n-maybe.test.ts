import assert from 'node:assert/strict';
import test from 'node:test';
import { isApiErrorCode } from '@agentopsdeck/shared';
import { formatMsg, translateMaybe } from './i18n.js';

test('translateMaybe returns empty string for nullish input and passes through unknown text', () => {
  assert.equal(translateMaybe(null), '');
  assert.equal(translateMaybe(undefined), '');
  assert.equal(translateMaybe('Untranslated server text', 'en'), 'Untranslated server text');
  assert.equal(formatMsg({ key: 'Try again' }, k => k), 'Try again');
});

test('isApiErrorCode validates known shared error codes', () => {
  assert.equal(isApiErrorCode('auth_scope_changed'), true);
  assert.equal(isApiErrorCode('update_already_running'), true);
  assert.equal(isApiErrorCode('unknown_code_xyz'), false);
  assert.equal(isApiErrorCode(123), false);
});
