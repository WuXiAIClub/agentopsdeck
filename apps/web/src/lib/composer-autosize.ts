export const COMPOSER_GROWTH_HYSTERESIS_PX = 2;

export type ComposerBounds = {
  minH: number;
  maxH: number;
};

export type ComposerResizeState = {
  bounds?: ComposerBounds | undefined;
  boundsKey?: string | undefined;
  prevTextLength: number;
  prevSessionKey?: string | undefined;
};

export type ComposerResizeDecision =
  | { action: 'noop'; overflowY: 'hidden' | 'auto' }
  | { action: 'set'; height: number; overflowY: 'hidden' | 'auto' }
  | { action: 'measure-shrink' };

export function computeComposerResizeStep(input: {
  text: string;
  prevTextLength: number;
  hasMedia: boolean;
  minH: number;
  maxH: number;
  currentHeight: number;
  scrollHeight: number;
}): ComposerResizeDecision {
  const { text, prevTextLength, hasMedia, minH, maxH, currentHeight, scrollHeight } = input;
  if (!text && !hasMedia) {
    if (Math.abs(currentHeight - minH) <= 0.5) {
      return { action: 'noop', overflowY: 'hidden' };
    }
    return { action: 'set', height: minH, overflowY: 'hidden' };
  }

  const effectiveCurrent = currentHeight > 0 ? Math.round(currentHeight) : minH;
  const needsScroll = scrollHeight > maxH + COMPOSER_GROWTH_HYSTERESIS_PX;

  // Typing forward or keeping the same length cannot shrink the composer.
  // Never collapse the live textarea down to minHeight just to re-measure it:
  // shrinking a flex item forces synchronous layout of the scroll pane above
  // it and causes Chromium/Edge to clamp scrollTop by a few pixels per keystroke.
  if (text.length >= prevTextLength) {
    if (effectiveCurrent < minH) {
      const target = Math.min(Math.max(Math.ceil(scrollHeight), minH), maxH);
      return { action: 'set', height: target, overflowY: needsScroll ? 'auto' : 'hidden' };
    }
    if (scrollHeight > effectiveCurrent + COMPOSER_GROWTH_HYSTERESIS_PX) {
      const target = Math.min(Math.max(Math.ceil(scrollHeight), minH), maxH);
      if (target !== effectiveCurrent) {
        return { action: 'set', height: target, overflowY: needsScroll ? 'auto' : 'hidden' };
      }
    } else if (effectiveCurrent > maxH) {
      return { action: 'set', height: maxH, overflowY: needsScroll ? 'auto' : 'hidden' };
    }
    return { action: 'noop', overflowY: needsScroll ? 'auto' : 'hidden' };
  }

  // Text got shorter (deletion / paste replacement): only probe shrinking when
  // the textarea is currently taller than its minimum height.
  if (effectiveCurrent <= minH) {
    return { action: 'noop', overflowY: needsScroll ? 'auto' : 'hidden' };
  }
  return { action: 'measure-shrink' };
}

export function resolveShrinkMeasuredHeight(input: {
  measuredScrollHeight: number;
  minH: number;
  maxH: number;
  currentHeight: number;
}): { height: number; overflowY: 'hidden' | 'auto' } {
  const { measuredScrollHeight, minH, maxH, currentHeight } = input;
  const rawTarget = Math.min(Math.max(Math.ceil(measuredScrollHeight), minH), maxH);
  const effectiveCurrent = Math.min(Math.max(Math.round(currentHeight), minH), maxH);
  // Absorb 1-2px CJK/IME underline or fractional-DPR rounding without bouncing.
  const height = Math.abs(rawTarget - effectiveCurrent) <= COMPOSER_GROWTH_HYSTERESIS_PX
    ? effectiveCurrent
    : rawTarget;
  return {
    height,
    overflowY: measuredScrollHeight > maxH + COMPOSER_GROWTH_HYSTERESIS_PX ? 'auto' : 'hidden',
  };
}

function readDesktopBounds(textarea: HTMLTextAreaElement, state: ComposerResizeState): ComposerBounds {
  const pane = textarea.closest<HTMLElement>('.session-workspace-pane');
  const isOsWindow = Boolean(textarea.closest('.os-desktop-window'));
  const isSplitPane = Boolean(pane);
  const dense = pane?.dataset.dense ?? '';
  const wide = typeof window !== 'undefined' && window.innerWidth >= 1280 ? 1 : 0;
  const widthBucket = Math.round(textarea.clientWidth / 16);
  const key = `${isOsWindow ? 1 : 0}:${isSplitPane ? 1 : 0}:${dense}:${wide}:${widthBucket}`;
  if (state.bounds && state.boundsKey === key) return state.bounds;

  const computed = window.getComputedStyle(textarea);
  const parsedMin = Number.parseFloat(computed.minHeight);
  const parsedMax = Number.parseFloat(computed.maxHeight);
  const fallbackMin = isOsWindow ? 64 : isSplitPane ? 60 : 76;
  const fallbackMax = isOsWindow ? 140 : isSplitPane ? 96 : 160;
  const minH = Number.isFinite(parsedMin) && parsedMin > 0 ? Math.round(parsedMin) : fallbackMin;
  const maxH = Math.max(minH, Number.isFinite(parsedMax) && parsedMax > 0 ? Math.round(parsedMax) : fallbackMax);
  const bounds = { minH, maxH };
  state.bounds = bounds;
  state.boundsKey = key;
  return bounds;
}

export function applyComposerAutoResize(options: {
  textarea: HTMLTextAreaElement;
  container: HTMLElement | null;
  state: ComposerResizeState;
  text: string;
  hasMedia: boolean;
  sessionKey?: string | undefined;
  fixedBounds?: ComposerBounds | undefined;
  lockSelector?: string | undefined;
  followBottom: boolean;
  selectionActive: boolean;
}): void {
  const {
    textarea,
    container,
    state,
    text,
    hasMedia,
    sessionKey,
    fixedBounds,
    lockSelector = '.desktop-composer-dock',
    followBottom,
    selectionActive,
  } = options;

  const sessionChanged = sessionKey !== undefined && state.prevSessionKey !== sessionKey;
  const prevTextLength = sessionChanged ? Number.POSITIVE_INFINITY : state.prevTextLength;
  state.prevTextLength = text.length;
  state.prevSessionKey = sessionKey;

  const bounds = fixedBounds ?? readDesktopBounds(textarea, state);
  const { minH, maxH } = bounds;
  const prevScrollTop = container && container.clientHeight > 0 ? container.scrollTop : undefined;
  const parsedInline = Number.parseFloat(textarea.style.height);
  const currentHeight = Number.isFinite(parsedInline) && parsedInline > 0
    ? parsedInline
    : textarea.getBoundingClientRect().height || minH;

  const decision = computeComposerResizeStep({
    text,
    prevTextLength,
    hasMedia,
    minH,
    maxH,
    currentHeight,
    scrollHeight: textarea.scrollHeight,
  });

  let heightChanged = false;
  if (decision.action === 'noop') {
    if (textarea.style.overflowY !== decision.overflowY) {
      textarea.style.overflowY = decision.overflowY;
    }
    return;
  }

  if (decision.action === 'set') {
    const nextPx = `${decision.height}px`;
    if (textarea.style.height !== nextPx) {
      textarea.style.height = nextPx;
      heightChanged = true;
    }
    if (textarea.style.overflowY !== decision.overflowY) {
      textarea.style.overflowY = decision.overflowY;
    }
  } else {
    // Lock the composer dock height while briefly probing shrink height so the
    // flex-1 message pane above never expands/clamps scrollTop mid-probe.
    const lockHost = textarea.closest<HTMLElement>(lockSelector) ?? textarea.parentElement;
    const prevLockMinHeight = lockHost ? lockHost.style.minHeight : '';
    const lockHeight = lockHost ? lockHost.getBoundingClientRect().height : 0;
    if (lockHost && lockHeight > 0) {
      lockHost.style.minHeight = `${lockHeight}px`;
    }
    try {
      const prevHeight = textarea.style.height;
      textarea.style.overflowY = 'hidden';
      textarea.style.height = `${minH}px`;
      const measured = textarea.scrollHeight;
      const resolved = resolveShrinkMeasuredHeight({
        measuredScrollHeight: measured,
        minH,
        maxH,
        currentHeight,
      });
      const nextPx = `${resolved.height}px`;
      textarea.style.height = nextPx;
      heightChanged = prevHeight !== nextPx;
      if (textarea.style.overflowY !== resolved.overflowY) {
        textarea.style.overflowY = resolved.overflowY;
      }
    } finally {
      if (lockHost) {
        lockHost.style.minHeight = prevLockMinHeight;
      }
    }
  }

  if (!container || container.clientHeight <= 0) return;
  if (followBottom && !selectionActive) {
    const targetTop = Math.max(0, container.scrollHeight - container.clientHeight);
    if (Math.abs(targetTop - container.scrollTop) > 1) {
      container.scrollTop = targetTop;
    }
  } else if (!heightChanged && prevScrollTop !== undefined && Math.abs(container.scrollTop - prevScrollTop) > 0.5) {
    container.scrollTop = prevScrollTop;
  }
}
