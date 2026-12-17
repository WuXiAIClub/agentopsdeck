import test from 'node:test';
import assert from 'node:assert/strict';
import { JsonBodyTooLargeError, readBoundedJson } from './json-body-limit.js';

test('readBoundedJson parses valid bodies within limit and rejects oversized payloads (SEC-09)', async () => {
  const okReq = new Request('http://localhost/test', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ hello: 'world' }),
  });
  assert.deepEqual(await readBoundedJson(okReq, 64), { hello: 'world' });

  const bigReq = new Request('http://localhost/test', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ data: 'x'.repeat(200) }),
  });
  await assert.rejects(readBoundedJson(bigReq, 64), JsonBodyTooLargeError);
});
