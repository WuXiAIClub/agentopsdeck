import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import {
  COMPOSER_GROWTH_HYSTERESIS_PX,
  computeComposerResizeStep,
  resolveShrinkMeasuredHeight,
} from './composer-autosize.js';

test('computeComposerResizeStep never shrinks the live textarea while typing forward or on subpixel wobble', () => {
  // Single-line typing with 1-2px CJK/IME/DPR scrollHeight wobble stays a strict noop
  assert.deepEqual(
    computeComposerResizeStep({
      text: '你好世界',
      prevTextLength: 3,
      hasMedia: false,
      minH: 60,
      maxH: 96,
      currentHeight: 60,
      scrollHeight: 60 + COMPOSER_GROWTH_HYSTERESIS_PX,
    }),
    { action: 'noop', overflowY: 'hidden' },
  );

  // Multi-line typing inside an already-expanded composer never shrinks to minH to probe
  assert.deepEqual(
    computeComposerResizeStep({
      text: 'line 1\nline 2\nmore',
      prevTextLength: 17,
      hasMedia: false,
      minH: 60,
      maxH: 96,
      currentHeight: 82,
      scrollHeight: 83,
    }),
    { action: 'noop', overflowY: 'hidden' },
  );

  // Crossing into a new line grows directly without any shrink probe
  assert.deepEqual(
    computeComposerResizeStep({
      text: 'line 1\nline 2\nline 3',
      prevTextLength: 19,
      hasMedia: false,
      minH: 60,
      maxH: 96,
      currentHeight: 74,
      scrollHeight: 90,
    }),
    { action: 'set', height: 90, overflowY: 'hidden' },
  );

  // Reaching maxH clamps height and enables vertical scrolling without shrinking
  assert.deepEqual(
    computeComposerResizeStep({
      text: 'a\nb\nc\nd\ne\nf',
      prevTextLength: 10,
      hasMedia: false,
      minH: 60,
      maxH: 96,
      currentHeight: 96,
      scrollHeight: 140,
    }),
    { action: 'noop', overflowY: 'auto' },
  );
});

test('computeComposerResizeStep only probes shrinking when deleting above minH and absorbs subpixel jitter', () => {
  assert.deepEqual(
    computeComposerResizeStep({
      text: 'short',
      prevTextLength: 20,
      hasMedia: false,
      minH: 60,
      maxH: 96,
      currentHeight: 60,
      scrollHeight: 60,
    }),
    { action: 'noop', overflowY: 'hidden' },
  );

  assert.deepEqual(
    computeComposerResizeStep({
      text: 'short',
      prevTextLength: 20,
      hasMedia: false,
      minH: 60,
      maxH: 96,
      currentHeight: 84,
      scrollHeight: 84,
    }),
    { action: 'measure-shrink' },
  );

  // Clearing text resets directly to minH
  assert.deepEqual(
    computeComposerResizeStep({
      text: '',
      prevTextLength: 10,
      hasMedia: false,
      minH: 60,
      maxH: 96,
      currentHeight: 84,
      scrollHeight: 60,
    }),
    { action: 'set', height: 60, overflowY: 'hidden' },
  );

  // Shrink hysteresis keeps current height if delta is within 2px
  assert.deepEqual(
    resolveShrinkMeasuredHeight({
      measuredScrollHeight: 82,
      minH: 60,
      maxH: 96,
      currentHeight: 84,
    }),
    { height: 84, overflowY: 'hidden' },
  );

  // Genuine line removal shrinks cleanly
  assert.deepEqual(
    resolveShrinkMeasuredHeight({
      measuredScrollHeight: 60,
      minH: 60,
      maxH: 96,
      currentHeight: 84,
    }),
    { height: 60, overflowY: 'hidden' },
  );
});

test('useMessageHistory memoizes loadOlderNow and DesktopComposerDock prevents charCount wrapping', () => {
  const historySrc = readFileSync('src/lib/use-message-history.ts', 'utf8');
  assert.match(historySrc, /const loadOlderNow = useCallback\(\(\) => loadOlderRef\.current\(true\), \[\]\);/);

  const dockSrc = readFileSync('src/components/DesktopComposerDock.tsx', 'utf8');
  assert.match(dockSrc, /block truncate tabular-nums/);

  const mainSrc = readFileSync('src/main.tsx', 'utf8');
  assert.match(mainSrc, /applyComposerAutoResize\(/);
});
