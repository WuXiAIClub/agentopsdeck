import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import test from 'node:test';

test('design system tokens and z-index contract are defined for light and dark modes', () => {
  const tokens = readFileSync(resolve(process.cwd(), 'src/styles/tokens.css'), 'utf8');
  for (const name of [
    '--aod-surface', '--aod-ink', '--aod-ink-muted', '--aod-border', '--aod-accent',
    '--aod-status-ok-fg', '--aod-status-warn-fg', '--aod-status-err-fg', '--aod-status-info-fg',
    '--z-base', '--z-sticky', '--z-dropdown', '--z-overlay', '--z-modal', '--z-toast', '--z-lightbox',
    '--text:', '--text-muted:', '--border:', '--surface-subtle:',
  ]) {
    assert.ok(tokens.includes(name), `Missing token ${name}`);
  }
  assert.ok(tokens.includes(':root[data-color-mode="dark"]'));
});
