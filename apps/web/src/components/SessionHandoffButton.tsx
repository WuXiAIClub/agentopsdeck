import { useEffect } from 'react';
import { GitFork, Loader2 } from 'lucide-react';
import type { ChatMessage, SendDeliveryMode, SessionSummary } from '@agentopsdeck/shared';
import { Button } from './ui/button';
import { CaptionIconButton } from './CaptionIconButton';
import { useI18n } from '../lib/i18n';
import { useSessionHandoff } from './useSessionHandoff';

export type SessionHandoffButtonProps = {
  session: SessionSummary;
  messages: readonly ChatMessage[];
  deliveryMode: SendDeliveryMode;
  maxMessageChars?: number | undefined;
  caption?: boolean | undefined;
  onError?: ((message: string) => void) | undefined;
};

export function SessionHandoffButton({
  session,
  messages,
  deliveryMode,
  maxMessageChars,
  caption = false,
  onError,
}: SessionHandoffButtonProps) {
  const { t } = useI18n();
  const { shared, busy, stageLabel, error, runHandoff } = useSessionHandoff({
    session,
    messages,
    deliveryMode,
    maxMessageChars,
  });

  useEffect(() => {
    if (error && onError) onError(error);
  }, [error, onError]);

  if (shared) {
    return null;
  }

  const label = busy ? stageLabel : t('Handoff session');
  const title = error || (busy ? stageLabel : t('Summarize & Handoff Session'));

  if (caption) {
    return (
      <CaptionIconButton
        priority={32}
        className="session-handoff-trigger"
        label={label}
        title={title}
        disabled={busy}
        aria-busy={busy}
        onClick={() => void runHandoff()}
      >
        {busy ? <Loader2 size={14} className="animate-spin" aria-hidden="true" /> : <GitFork size={14} aria-hidden="true" />}
      </CaptionIconButton>
    );
  }

  return (
    <Button
      type="button"
      variant="secondary"
      size="sm"
      className="h-7 shrink-0 rounded-xl px-2 text-[0.64rem] font-black"
      disabled={busy}
      aria-busy={busy}
      aria-label={label}
      title={title}
      onClick={() => void runHandoff()}
    >
      {busy ? <Loader2 size={12} className="animate-spin" aria-hidden="true" /> : <GitFork size={12} aria-hidden="true" />}
    </Button>
  );
}
