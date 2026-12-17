import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import test from 'node:test';

test('UI regression guards: dark input ink token, Markdown line-height, and lightbox z-index', () => {
  const styles = readFileSync(resolve(process.cwd(), 'src/styles.css'), 'utf8');
  assert.ok(styles.includes('--aod-input-ink: #f8fafc'));
  assert.ok(styles.includes('z-index: 9000;'));

  const messages = readFileSync(resolve(process.cwd(), 'src/components/messages.tsx'), 'utf8');
  assert.equal(messages.includes('[&_*]:leading-[1.25]'), false);
});
