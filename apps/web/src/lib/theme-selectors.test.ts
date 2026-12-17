import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import test from 'node:test';

function collectCss(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) collectCss(full, out);
    else if (entry.isFile() && entry.name.endsWith('.css')) out.push(full);
  }
  return out;
}

test('web stylesheets use data-color-mode rather than dead data-theme or .dark selectors', () => {
  const srcRoot = resolve(process.cwd(), 'src');
  const files = collectCss(srcRoot);
  assert.ok(files.length > 0);
  for (const file of files) {
    const css = readFileSync(file, 'utf8');
    assert.doesNotMatch(css, /data-themes*=/, `Dead data-theme selector in ${file}`);
    assert.doesNotMatch(css, /(?:^|[},\n])\s*\.dark\s+/, `Dead .dark selector in ${file}`);
  }
});
