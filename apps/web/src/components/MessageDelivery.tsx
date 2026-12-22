import React, { createContext, useContext, useEffect, useState } from 'react';
import type { ChatMessage } from '@agentopsdeck/shared';
import { hasQueuedMessageControls, showsQueuedMessage } from '../lib/live-session';
import { useI18n } from '../lib/i18n';

export const QueueMessageControls = createContext<{
  active: boolean;
  editingId?: string | undefined;
  render: (message: ChatMessage, onCancelled: () => void) => React.ReactNode;
} | undefined>(undefined);

/** The queue editor replaces the message body, rather than duplicating it. */
export function QueueMessageBody({ message, children }: { message: ChatMessage; children: React.ReactNode }) {
  const controls = useContext(QueueMessageControls);
  return controls?.editingId === message.id && hasQueuedMessageControls(message, controls.active) ? null : <>{children}</>;
}

export function MessageDelivery({ message, placement = 'footer' }: { message: ChatMessage; placement?: 'header' | 'footer' }) {
  const { t } = useI18n();
  const controls = useContext(QueueMessageControls);
  const [showTransient, setShowTransient] = useState(false);
  const [cancelled, setCancelled] = useState(false);
  const isTransient = (placement === 'footer' && message.status === 'sending')
    || (placement === 'header' && message.status === 'sending' && message.queueDisposition === 'waiting')
    || (placement === 'header' && (message.queueObservation === 'dispatching' || message.queueObservation === 'absent' || message.queueObservation === 'unknown'));
  useEffect(() => {
    setShowTransient(false);
    if (!isTransient) return;
    // Routine remote Hub <-> Connector handoffs settle within ~1-2s; avoid flashing transient status labels.
    const delayMs = message.queueObservation === 'unknown' ? 4000 : 3000;
    const timer = window.setTimeout(() => setShowTransient(true), delayMs);
    return () => window.clearTimeout(timer);
  }, [message.id, message.status, message.queueDisposition, message.queueObservation, placement, isTransient]);
  if (message.role !== 'user') return null;
  if (cancelled) return <p className="mb-2 text-xs opacity-80" role="status">{t('Cancelled · will not be sent')}</p>;
  // Idle durable admission is an implementation detail, not a waiting queue.
  if (message.queueDisposition === 'preparing' && (message.queueObservation === 'dispatching' || message.queueObservation === 'absent')) return null;
  if (placement === 'header' && message.queueObservation) {
    if (message.queueObservation !== 'blocked' && !showTransient) return null;
    return <div className="message-delivery" data-delivery="accepted" role="status">
      <span className="queue-card-label">{t(message.queueObservation === 'dispatching' ? 'Starting…'
        : message.queueObservation === 'blocked' ? 'Blocked · not sent'
        : message.queueObservation === 'unknown' ? 'Delivery status unconfirmed' : 'Left queue · syncing history…')}</span>
    </div>;
  }
  if (placement === 'header' && showsQueuedMessage(message, controls?.active ?? false)) return <div className="message-delivery" data-delivery="queued">
    {controls && hasQueuedMessageControls(message, controls.active)
      ? controls.render(message, () => setCancelled(true))
      : <span className="queue-card-label" role="status">{t(controls ? '◷ Queued · confirming controls' : '◷ Queued')}</span>}
  </div>;
  if (placement === 'header' && message.status === 'sending' && message.queueDisposition === 'waiting') {
    return showTransient ? <div className="message-delivery" data-delivery="submitting"><span className="queue-card-label" role="status">{t('◷ Queueing…')}</span></div> : null;
  }
  if (message.status === 'sending' && message.queueDisposition === 'waiting') return null;
  return placement === 'footer' && message.status === 'sending' && showTransient ? <p className="mt-2 text-xs opacity-80" role="status">{t('Sending…')}</p> : null;
}
