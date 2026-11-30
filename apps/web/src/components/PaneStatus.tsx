import { useRef, useState, type ReactNode } from 'react';
import { AnchoredPanel } from './AnchoredPanel';
import { useI18n, type TranslationKey } from '../lib/i18n';
import { usePrefersReducedMotion } from '../lib/reduced-motion';

const MOTION_SENSITIVE_STATES = new Set(['running', 'completed', 'unread']);

export function PaneStatus({ label, state, children }: { label: TranslationKey; state: string; children: ReactNode }) {
  const { t } = useI18n();
  const reducedMotion = usePrefersReducedMotion();
  const anchor = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const showReducedMotionHint = reducedMotion && MOTION_SENSITIVE_STATES.has(state);
  const tooltip = showReducedMotionHint
    ? `${t(label)} · ${t('System reduced motion is on: running border, unread breathing, and completion bounce/flash animations are paused.')}`
    : t(label);
  return <>
    <button ref={anchor} type="button" data-caption-priority={110} className="pane-status-indicator" data-state={state} title={tooltip} aria-label={t('Session status')} aria-expanded={open} onClick={() => setOpen(!open)}>
      <i aria-hidden="true" /><span>{t(label)}</span>
    </button>
    <AnchoredPanel open={open} onClose={() => setOpen(false)} anchor={anchor} label={t('Session status')}>
      {children}
      {showReducedMotionHint ? <p className="pane-reduced-motion-note" role="status">{t('System "Reduce motion" (prefers-reduced-motion) is enabled, so running border light-stream, unread breathing, and completion bounce/flash fall back to static indicators. Open Browser settings for steps to re-enable OS animations.')}</p> : null}
    </AnchoredPanel>
  </>;
}
