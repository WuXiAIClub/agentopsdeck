import React from 'react';
import { cn } from '../../lib/cn';

export type StatusTone = 'ok' | 'warn' | 'err' | 'info' | 'neutral';

const TONE_VARS: Record<StatusTone, { bg: string; fg: string }> = {
  ok: { bg: 'var(--aod-status-ok-bg, #dcfce7)', fg: 'var(--aod-status-ok-fg, #166534)' },
  warn: { bg: 'var(--aod-status-warn-bg, #fef3c7)', fg: 'var(--aod-status-warn-fg, #92400e)' },
  err: { bg: 'var(--aod-status-err-bg, #fee2e2)', fg: 'var(--aod-status-err-fg, #991b1b)' },
  info: { bg: 'var(--aod-status-info-bg, #dbeafe)', fg: 'var(--aod-status-info-fg, #1e40af)' },
  neutral: { bg: 'var(--aod-status-neutral-bg, #f1f5f9)', fg: 'var(--aod-status-neutral-fg, #334155)' },
};

/** Unified accessible status badge backed by semantic design tokens (UI-06, UI-08). */
export function StatusBadge({
  tone = 'neutral',
  className,
  children,
  ...props
}: React.HTMLAttributes<HTMLSpanElement> & { tone?: StatusTone }) {
  const palette = TONE_VARS[tone];
  return (
    <span
      data-status-tone={tone}
      className={cn('inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-semibold leading-tight', className)}
      style={{ backgroundColor: palette.bg, color: palette.fg, ...props.style }}
      {...props}
    >
      {children}
    </span>
  );
}
