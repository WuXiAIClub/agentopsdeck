import { useCallback, useEffect, useMemo, useState } from 'react';
import { AlertTriangle, GitFork, Loader2, Sparkles, X } from 'lucide-react';
import type { ChatMessage, SendDeliveryMode, SessionSummary } from '@agentopsdeck/shared';
import { recoveryScope } from '../api';
import { useI18n } from '../lib/i18n';
import {
  evaluateSessionWatermark,
  formatRolloutBytes,
  watermarkDismissKey,
  type SessionWatermarkState,
} from '../lib/session-handoff';
import { useSessionHandoff } from './useSessionHandoff';

export type SessionVolumeWatermarkBannerProps = {
  session: SessionSummary;
  messages: readonly ChatMessage[];
  deliveryMode: SendDeliveryMode;
  maxMessageChars?: number | undefined;
  compact?: boolean | undefined;
};

function readDismissedFlag(key: string): boolean {
  try {
    return window.sessionStorage.getItem(key) === '1';
  } catch {
    return false;
  }
}

function writeDismissedFlag(key: string) {
  try {
    window.sessionStorage.setItem(key, '1');
  } catch {
    // Ignore storage failure; in-memory state still dismisses for current mount.
  }
}

export function SessionVolumeWatermarkBanner({
  session,
  messages,
  deliveryMode,
  maxMessageChars,
  compact = false,
}: SessionVolumeWatermarkBannerProps) {
  const { t } = useI18n();
  const scope = recoveryScope() ?? '';
  const watermark: SessionWatermarkState = useMemo(
    () => evaluateSessionWatermark(session, messages.length),
    [session, messages.length],
  );

  const dismissStorageKey = useMemo(
    () => (watermark.severity ? watermarkDismissKey(scope, session.sessionKey, watermark.severity) : ''),
    [scope, session.sessionKey, watermark.severity],
  );

  const [dismissed, setDismissed] = useState<boolean>(() =>
    dismissStorageKey ? readDismissedFlag(dismissStorageKey) : false,
  );

  const { shared, busy, stageLabel, error, setError, runHandoff } = useSessionHandoff({
    session,
    messages,
    deliveryMode,
    maxMessageChars,
    watermark,
  });

  useEffect(() => {
    setDismissed(dismissStorageKey ? readDismissedFlag(dismissStorageKey) : false);
    setError('');
  }, [dismissStorageKey, setError]);

  const handleDismiss = useCallback(() => {
    if (dismissStorageKey) writeDismissedFlag(dismissStorageKey);
    setDismissed(true);
  }, [dismissStorageKey]);

  if (!watermark.triggered || !watermark.severity || dismissed || shared) {
    return null;
  }

  const isCritical = watermark.severity === 'critical';

  const metricBadges: string[] = [];
  if (watermark.metrics.rolloutBytes > 0) {
    metricBadges.push(
      t('Rollout {size}', { size: formatRolloutBytes(watermark.metrics.rolloutBytes) }),
    );
  }
  if (watermark.metrics.messageCount > 0) {
    metricBadges.push(
      t('{count} msgs', { count: watermark.metrics.messageCount.toLocaleString() }),
    );
  }
  if (watermark.metrics.turnCompactions > 0) {
    metricBadges.push(
      t('{count} compactions/turn', { count: watermark.metrics.turnCompactions }),
    );
  }

  return (
    <div
      className={`session-watermark-banner${isCritical ? ' is-critical' : ' is-warning'}${compact ? ' is-compact' : ''}`}
      role="region"
      aria-label={t('Session volume watermark notice')}
    >
      <div className="session-watermark-main">
        <span className="session-watermark-icon" aria-hidden="true">
          {isCritical ? <AlertTriangle size={15} /> : <Sparkles size={15} />}
        </span>
        <div className="session-watermark-copy">
          <div className="session-watermark-headline">
            <strong className="session-watermark-title">
              {t(
                isCritical
                  ? 'Session volume is critically large'
                  : 'Session volume reached handoff watermark',
              )}
            </strong>
            {metricBadges.length > 0 ? (
              <span className="session-watermark-pills">
                {metricBadges.map((badge) => (
                  <span key={badge} className="session-watermark-pill">
                    {badge}
                  </span>
                ))}
              </span>
            ) : null}
          </div>
          {!compact ? (
            <p className="session-watermark-desc">
              {t(
                'Forking to a clean session carries over summary context, working directory, model settings, and Notebook / Taskboard bindings to keep memory and latency fast.',
              )}
            </p>
          ) : null}
          {error ? (
            <p className="session-watermark-error" role="alert">
              {error}
            </p>
          ) : null}
        </div>
      </div>
      <div className="session-watermark-actions">
        <button
          type="button"
          className="session-watermark-cta"
          disabled={busy}
          onClick={() => void runHandoff()}
        >
          {busy ? (
            <Loader2 size={13} className="animate-spin" aria-hidden="true" />
          ) : (
            <GitFork size={13} aria-hidden="true" />
          )}
          <span>{stageLabel}</span>
        </button>
        <button
          type="button"
          className="session-watermark-dismiss"
          disabled={busy}
          onClick={handleDismiss}
          aria-label={t('Dismiss watermark notice')}
          title={t('Dismiss watermark notice')}
        >
          <X size={14} aria-hidden="true" />
        </button>
      </div>
    </div>
  );
}
