import test from 'node:test';
import assert from 'node:assert/strict';
import { importWithRetry } from './lazy-with-retry.js';

test('importWithRetry succeeds after transient failures', async () => {
  let calls = 0;
  const result = await importWithRetry(
    async () => {
      calls += 1;
      if (calls < 3) throw new Error(`transient-${calls}`);
      return { ok: true };
    },
    { retries: 2, baseDelayMs: 1 },
  );
  assert.deepEqual(result, { ok: true });
  assert.equal(calls, 3);
});

test('importWithRetry rethrows when retries are exhausted', async () => {
  let calls = 0;
  await assert.rejects(
    importWithRetry(
      async () => {
        calls += 1;
        throw new Error('chunk-missing');
      },
      { retries: 1, baseDelayMs: 1 },
    ),
    /chunk-missing/,
  );
  assert.equal(calls, 2);
});
