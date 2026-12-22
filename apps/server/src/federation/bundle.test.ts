import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Hono } from 'hono';
import { registerWebBundle } from '../web-bundle.js';

test('shared session entry is shown only for a ready service', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'aod-sharing-bundle-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  writeFileSync(join(directory, 'index.html'), '<html><head></head><body></body></html>');
  for (const importReady of [true, false]) {
    const app = new Hono();
    registerWebBundle(app, directory, { importReady });
    const html = await (await app.request('/')).text();
    assert.equal(html.includes('name="aod-federation-import" content="enabled"'), importReady);
  }
});
