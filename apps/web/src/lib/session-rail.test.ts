import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import test from 'node:test';
import { parseSessionRailPreference, sessionRailWidth, navigationRailWidth, maxSessionRailWidth } from './session-rail.js';

test('rail preference accepts only versioned finite geometry and explicit booleans', () => {
  for (const raw of [null, '{', 'null', '[]', '{"version":2,"width":300}', '{"width":300}']) assert.deepEqual(parseSessionRailPreference(raw), { version: 1 });
  assert.deepEqual(parseSessionRailPreference('{"version":1,"width":"300","collapsed":"false"}'), { version: 1 });
  assert.deepEqual(parseSessionRailPreference('{"version":1,"width":327.8,"collapsed":false,"text":"discard"}'), { version: 1, width: 328, collapsed: false });
  assert.equal(parseSessionRailPreference('{"version":1,"width":1e999}').width, undefined);
  assert.equal(parseSessionRailPreference('{"version":1,"width":-1}').width, 160);
  assert.equal(parseSessionRailPreference('{"version":1,"width":50000}').width, 480);
  assert.equal(parseSessionRailPreference('{"version":1,"navigationCollapsed":true}').navigationCollapsed, true);
  assert.equal(parseSessionRailPreference('{"version":1,"navigationCollapsed":"true"}').navigationCollapsed, undefined);
});
test('rail clamps to viewport without changing stored preferred width', () => {
  const preferred = parseSessionRailPreference('{"version":1,"width":480,"collapsed":true}');
  assert.equal(sessionRailWidth(preferred.width, 800), 384);
  assert.equal(sessionRailWidth(preferred.width, 1440), 480);
  assert.equal(preferred.width, 480);
  for (const viewport of [700, 800, 1100, 1440, 1920]) {
    assert.ok(viewport - navigationRailWidth(viewport) - maxSessionRailWidth(viewport) >= 360);
    assert.ok(sessionRailWidth(-10, viewport) >= 160);
    assert.ok(sessionRailWidth(Infinity, viewport) <= maxSessionRailWidth(viewport));
  }
  assert.equal(sessionRailWidth(undefined, 1600), 290);
  assert.equal(sessionRailWidth(undefined, 1100), 201);
});

test('navigation rail stays compact on HiDPI small-screen laptop viewports', () => {
  assert.equal(navigationRailWidth(1920, 1080), 64);
  assert.equal(navigationRailWidth(1536, 960), 64);
  assert.equal(navigationRailWidth(1440, 960), 58);
  assert.equal(navigationRailWidth(1536, 864), 52);
  assert.equal(navigationRailWidth(1440, 820), 52);
  assert.equal(navigationRailWidth(1280, 720), 52);
  assert.equal(navigationRailWidth(1024, 960), 56);
  assert.equal(navigationRailWidth(640, 900), 52);
});

test('compact HiDPI laptop CSS overrides appear after base styles in styles.css and token pill CSS', () => {
  const styles = readFileSync(resolve(process.cwd(), 'src/styles.css'), 'utf8');
  const hidpiIdx = styles.indexOf('Compact High-DPI Laptop Optimizations');
  const watermarkIdx = styles.indexOf('.session-watermark-banner {');
  const glassIdx = styles.indexOf('.settings-glass-panel {');
  assert.ok(hidpiIdx > 0, 'Compact High-DPI Laptop Optimizations block should exist in styles.css');
  assert.ok(hidpiIdx > watermarkIdx, 'HiDPI compact overrides must cascade after .session-watermark-banner base rules');
  assert.ok(hidpiIdx > glassIdx, 'HiDPI compact overrides must cascade after .settings-glass-panel base rules');
  assert.match(styles.slice(hidpiIdx), /@media \(min-width: 768px\) and \(max-height: 780px\)/);
  assert.match(styles.slice(hidpiIdx), /@container sessionpane \(max-width: 680px\)/);
  assert.match(styles.slice(hidpiIdx), /@media \(min-resolution: 1\.5dppx\)/);

  const tokenPillCss = readFileSync(resolve(process.cwd(), 'src/components/SessionContextTokenPill.css'), 'utf8');
  assert.match(tokenPillCss, /@media \(min-width: 768px\) and \(max-width: 1536px\)/);
  assert.match(tokenPillCss, /@container sessionpane \(max-width: 460px\)/);
});
