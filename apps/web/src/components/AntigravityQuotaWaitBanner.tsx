import { useEffect, useMemo, useRef, useState } from 'react';
import { Clock3, Play, X } from 'lucide-react';
import {
  formatQuotaCountdown,
  parseAntigravityQuotaWait,
  type AntigravityQuotaWaitState,
  type ChatMessage,
  type SessionSummary,
} from '@agentopsdeck/shared';
import { useI18n } from '../lib/i18n';
import { recoveryScope } from '../api';
import './antigravity-quota-wait.css';

const QUOTA_CANCEL_STORAGE_PREFIX = 'aod:agy-quota-wait-cancelled:';

function quotaCancelStorageKey(scope: string | undefined, sessionKey: string): string {
  return `${QUOTA_CANCEL_STORAGE_PREFIX}${JSON.stringify([scope ?? '', sessionKey])}`;
}

function readCancelledDetectedAt(scope: string | undefined, sessionKey: string): number | null {
  try {
    const raw = window.localStorage.getItem(quotaCancelStorageKey(scope, sessionKey));
    if (!raw) return null;
    const parsed = Number(raw);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
  } catch {
    return null;
  }
}

function writeCancelledDetectedAt(scope: string | undefined, sessionKey: string, detectedAt: number): void {
  try {
    window.localStorage.setItem(quotaCancelStorageKey(scope, sessionKey), String(detectedAt));
  } catch {
    /* ignore storage errors */
  }
}

export function resolveActiveQuotaWait(
  session: SessionSummary,
  messages: readonly ChatMessage[],
  now = Date.now(),
): AntigravityQuotaWaitState | undefined {
  if (session.hasActiveRun || session.status === 'running') return undefined;
  if (session.quotaWait && session.quotaWait.retryAt > now) {
    return session.quotaWait;
  }
  const isAntigravity = session.source === 'antigravity'
    || session.agentId === 'antigravity'
    || session.sessionKey.startsWith('antigravity:');
  if (!isAntigravity) return undefined;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const msg = messages[i]!;
    if (msg.role === 'user') break;
    if (msg.role !== 'assistant' || !msg.text) continue;
    const parsed = parseAntigravityQuotaWait(msg.text, msg.createdAt || now);
    if (parsed && parsed.retryAt > now) {
      return parsed;
    }
    break;
  }
  return undefined;
}

export function AntigravityQuotaWaitBanner({
  session,
  messages,
  onRetryNow,
  onAutoResume,
  onCancel,
}: {
  session: SessionSummary;
  messages: readonly ChatMessage[];
  onRetryNow: () => void;
  onAutoResume?: () => void;
  onCancel?: () => void | Promise<void>;
}) {
  const { t, locale } = useI18n();
  const scope = recoveryScope();
  const [now, setNow] = useState(() => Date.now());
  const [cancelling, setCancelling] = useState(false);
  const [cancelledForDetectedAt, setCancelledForDetectedAt] = useState<number | null>(() =>
    readCancelledDetectedAt(scope, session.sessionKey),
  );
  const autoResumedForRef = useRef<number | null>(null);

  useEffect(() => {
    setCancelledForDetectedAt(readCancelledDetectedAt(scope, session.sessionKey));
    setCancelling(false);
  }, [scope, session.sessionKey]);

  const wait = useMemo(() => resolveActiveQuotaWait(session, messages, now), [session, messages, now]);
  const cancelled = wait ? cancelledForDetectedAt === wait.detectedAt : false;

  const cancelCurrentWait = (detectedAt: number, notifyServer: boolean) => {
    setCancelledForDetectedAt(detectedAt);
    autoResumedForRef.current = detectedAt;
    writeCancelledDetectedAt(scope, session.sessionKey, detectedAt);
    if (notifyServer && onCancel) {
      setCancelling(true);
      void Promise.resolve(onCancel()).finally(() => setCancelling(false));
    }
  };

  useEffect(() => {
    if (!wait || cancelled) return;
    let timer: number | undefined;
    const start = () => {
      if (timer === undefined && !document.hidden) {
        timer = window.setInterval(() => setNow(Date.now()), 1_000);
      }
    };
    const stop = () => {
      if (timer !== undefined) {
        window.clearInterval(timer);
        timer = undefined;
      }
    };
    const onVisibility = () => {
      if (document.hidden) {
        stop();
      } else {
        setNow(Date.now());
        start();
      }
    };
    start();
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      stop();
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [wait?.detectedAt, wait?.retryAt, cancelled]);

  useEffect(() => {
    if (!wait || cancelled || !wait.autoRetry || !onAutoResume) return;
    const remaining = wait.retryAt - now;
    if (remaining <= 0 && autoResumedForRef.current !== wait.detectedAt) {
      autoResumedForRef.current = wait.detectedAt;
      onAutoResume();
    }
  }, [wait, cancelled, now, onAutoResume]);

  if (!wait || cancelled) return null;

  const remainingMs = Math.max(0, wait.retryAt - now);
  const progress = wait.retryAfterMs > 0
    ? Math.max(0, Math.min(1, 1 - remainingMs / wait.retryAfterMs))
    : 1;
  const resumeAtLabel = new Date(wait.retryAt).toLocaleTimeString(locale, {
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });

  const isWeeklyReserve = wait.kind === 'weekly_reserve';
  const headline = isWeeklyReserve
    ? t('Weekly quota reserve active')
    : t('Waiting for Antigravity quota reset');
  const metaCopy = isWeeklyReserve
    ? (wait.autoRetry
      ? t('Auto-resumes when ≤24h left ({time})', { time: resumeAtLabel })
      : t('New inputs rejected until ≤24h left ({time})', { time: resumeAtLabel }))
    : t('Auto-continues at {time}', { time: resumeAtLabel });

  return (
    <div
      className="antigravity-quota-wait-banner"
      data-antigravity-quota-wait
      data-quota-wait-kind={wait.kind ?? 'rate_limit'}
      role="status"
      aria-live="polite"
    >
      <div className="antigravity-quota-wait-main">
        <span className="antigravity-quota-wait-icon" aria-hidden="true">
          <Clock3 size={15} />
        </span>
        <div className="antigravity-quota-wait-copy">
          <div className="antigravity-quota-wait-head">
            <strong>{headline}</strong>
            <span className="antigravity-quota-wait-countdown">{formatQuotaCountdown(remainingMs)}</span>
          </div>
          <p className="antigravity-quota-wait-meta">
            {metaCopy}
          </p>
        </div>
        <div className="antigravity-quota-wait-actions">
          {!isWeeklyReserve && (
            <button
              type="button"
              className="antigravity-quota-wait-btn is-primary"
              disabled={cancelling}
              onClick={() => {
                cancelCurrentWait(wait.detectedAt, true);
                onRetryNow();
              }}
            >
              <Play size={12} aria-hidden="true" />
              <span>{t('Retry now')}</span>
            </button>
          )}
          <button
            type="button"
            className="antigravity-quota-wait-btn"
            disabled={cancelling}
            aria-label={t('Cancel auto-retry')}
            title={t('Cancel auto-retry')}
            onClick={() => cancelCurrentWait(wait.detectedAt, true)}
          >
            <X size={12} aria-hidden="true" />
            <span>{t('Cancel')}</span>
          </button>
        </div>
      </div>
      <div className="antigravity-quota-wait-track" aria-hidden="true">
        <span className="antigravity-quota-wait-bar" style={{ width: `${Math.round(progress * 100)}%` }} />
      </div>
    </div>
  );
}
