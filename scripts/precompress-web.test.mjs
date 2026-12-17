import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { brotliDecompressSync, gunzipSync } from 'node:zlib';
import { precompressDirectory } from './precompress-web.mjs';

test('precompressDirectory skips tiny files and writes round-trip valid .br and .gz assets', () => {
  const dir = mkdtempSync(join(tmpdir(), 'aod-precompress-'));
  try {
    writeFileSync(join(dir, 'tiny.js'), 'export const x = 1;');
    const big = 'export const payload = ' + JSON.stringify('hello world '.repeat(200)) + ';';
    writeFileSync(join(dir, 'app.js'), big);

    const summary = precompressDirectory(dir);
    assert.equal(summary.processed, 1);
    assert.equal(summary.written, 2);
    assert.equal(existsSync(join(dir, 'tiny.js.br')), false);
    assert.equal(brotliDecompressSync(readFileSync(join(dir, 'app.js.br'))).toString('utf8'), big);
    assert.equal(gunzipSync(readFileSync(join(dir, 'app.js.gz'))).toString('utf8'), big);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
