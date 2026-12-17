import test from 'node:test';
import assert from 'node:assert/strict';
import { isWireErrorEnvelope, type WirePaginatedResponse } from './wire-contracts.js';

test('isWireErrorEnvelope validates structured wire error payloads', () => {
  assert.equal(isWireErrorEnvelope({ error: 'not_found', code: 'E404' }), true);
  assert.equal(isWireErrorEnvelope({ error: '' }), false);
  assert.equal(isWireErrorEnvelope(null), false);
  assert.equal(isWireErrorEnvelope('error'), false);
});

test('WirePaginatedResponse type compiles cleanly', () => {
  const res: WirePaginatedResponse<{ id: string }> = {
    items: [{ id: 'a' }],
    page: { total: 1, offset: 0, limit: 20, hasMore: false },
  };
  assert.equal(res.items.length, 1);
  assert.equal(res.page.hasMore, false);
});
