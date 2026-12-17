import assert from 'node:assert/strict';
import test from 'node:test';
import { apiErrorTranslationKey } from './api-error-text.js';

test('apiErrorTranslationKey maps known shared API error codes to catalog keys', () => {
  assert.equal(apiErrorTranslationKey('auth_scope_changed'), 'Authenticated account or Hub changed; reload before continuing');
  assert.equal(apiErrorTranslationKey('unauthorized'), 'Unauthorized');
  assert.equal(apiErrorTranslationKey('unknown_xyz'), undefined);
  assert.equal(apiErrorTranslationKey(null), undefined);
});
