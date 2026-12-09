import { memo, useEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import type { ChatMessage, SessionSummary } from '@agentopsdeck/shared';
import { Gauge } from 'lucide-react';
import { contextUsageDescription, contextUsageValues } from '../lib/context-usage';
import { formatCompactNumber } from '../lib/session-utils';
import { isPrefersReducedMotion } from '../lib/reduced-motion';
import { isSessionActivelyRunning, shouldEmitTokenGrowthFx } from '../lib/token-growth-fx';
import { useI18n } from '../lib/i18n';
import './SessionContextTokenPill.css';

type TokenSpark = {
  id: number;
  kind: 'tool' | 'message';
  startX: number;
  startY: number;
  midX: number;
  midY: number;
  endX: number;
  endY: number;
};

type DeltaBadge = {
  id: number;
  label: string;
  kind: 'tool' | 'message';
};

const MAX_SPARKS = 5;
const SPARK_DURATION_MS = 680;

function formatDeltaLabel(delta: number): string {
  if (delta >= 1_000_000) return `+${(delta / 1_000_000).toFixed(1).replace(/\.0$/, '')}M`;
  if (delta >= 1_000) return `+${(delta / 1_000).toFixed(delta >= 10_000 ? 0 : 1).replace(/\.0$/, '')}k`;
  return `+${Math.round(delta)}`;
}

function resolveContextDisplay(session: SessionSummary, messages: readonly ChatMessage[]) {
  const native = contextUsageValues(session);
  if (native.used !== undefined) {
    return {
      used: native.used,
      limit: native.limit,
      ratio: native.ratio,
      estimated: false,
    };
  }
  const estimated = typeof session.estimatedTokens === 'number' && Number.isFinite(session.estimatedTokens) && session.estimatedTokens > 0
    ? session.estimatedTokens
    : messages.reduce((sum, message) => sum + (message.text ? Math.max(1, Math.ceil(message.text.length / 4)) : 0), 0);
  const limit = typeof session.contextTokens === 'number' && Number.isFinite(session.contextTokens) && session.contextTokens > 0
    ? session.contextTokens
    : undefined;
  const ratio = limit && estimated > 0 ? Math.min(1, estimated / limit) : 0;
  return {
    used: estimated,
    limit,
    ratio,
    estimated: true,
  };
}

export const SessionContextTokenPill = memo(function SessionContextTokenPill({
  session,
  messages,
  loading,
}: {
  session: SessionSummary;
  messages: readonly ChatMessage[];
  loading?: boolean | undefined;
}) {
  const { t } = useI18n();
  const pillRef = useRef<HTMLDivElement | null>(null);
  const nextSparkId = useRef(1);
  const timersRef = useRef(new Set<ReturnType<typeof setTimeout>>());
  const initializedRef = useRef(false);
  const prevSessionKeyRef = useRef<string | undefined>(undefined);
  const prevUsedRef = useRef<number>(0);
  const prevMessageCountRef = useRef<number>(0);
  const prevActiveRef = useRef<boolean>(false);
  const sessionActive = isSessionActivelyRunning(session);

  const context = useMemo(() => resolveContextDisplay(session, messages), [session, messages]);
  const [animatedUsed, setAnimatedUsed] = useState(context.used);
  const [sparks, setSparks] = useState<TokenSpark[]>([]);
  const [deltaBadge, setDeltaBadge] = useState<DeltaBadge | null>(null);
  const [sipping, setSipping] = useState(false);

  useEffect(() => {
    const timers = timersRef.current;
    return () => {
      for (const timer of timers) clearTimeout(timer);
      timers.clear();
    };
  }, []);

  // Reset cleanly on session switch so initial hydration never fires particles.
  useEffect(() => {
    if (prevSessionKeyRef.current !== session.sessionKey) {
      for (const timer of timersRef.current) clearTimeout(timer);
      timersRef.current.clear();
      prevSessionKeyRef.current = session.sessionKey;
      initializedRef.current = false;
      prevUsedRef.current = context.used;
      prevMessageCountRef.current = messages.length;
      prevActiveRef.current = sessionActive;
      setAnimatedUsed(context.used);
      setSparks([]);
      setDeltaBadge(null);
      setSipping(false);
    }
  }, [session.sessionKey, context.used, messages.length, sessionActive]);

  // Smooth count-up / count-down animation for displayed token count.
  useEffect(() => {
    if (isPrefersReducedMotion() || animatedUsed === context.used) {
      setAnimatedUsed(context.used);
      return;
    }
    const startValue = animatedUsed;
    const endValue = context.used;
    const startTime = performance.now();
    const duration = 380;
    let frameId = 0;
    const step = (now: number) => {
      const progress = Math.min(1, (now - startTime) / duration);
      const eased = 1 - Math.pow(1 - progress, 3);
      setAnimatedUsed(Math.round(startValue + (endValue - startValue) * eased));
      if (progress < 1) frameId = window.requestAnimationFrame(step);
    };
    frameId = window.requestAnimationFrame(step);
    return () => window.cancelAnimationFrame(frameId);
  }, [context.used]);

  // Emit particle flight into the pill whenever context grows from live tool/message activity.
  useEffect(() => {
    if (!initializedRef.current) {
      if (loading) return;
      initializedRef.current = true;
      prevUsedRef.current = context.used;
      prevMessageCountRef.current = messages.length;
      prevActiveRef.current = sessionActive;
      return;
    }

    const delta = context.used - prevUsedRef.current;
    const lastMsg = messages[messages.length - 1];
    const countIncreased = messages.length > prevMessageCountRef.current;
    const wasSessionActive = prevActiveRef.current;
    prevUsedRef.current = context.used;
    prevMessageCountRef.current = messages.length;
    prevActiveRef.current = sessionActive;

    if (!shouldEmitTokenGrowthFx({
      initialized: initializedRef.current,
      loading,
      sessionActive,
      wasSessionActive,
      delta,
      countIncreased,
      reducedMotion: isPrefersReducedMotion(),
      documentHidden: typeof document !== 'undefined' && document.visibilityState === 'hidden',
    })) {
      return;
    }

    const kind: 'tool' | 'message' = lastMsg?.role === 'tool' ? 'tool' : 'message';
    const pill = pillRef.current;
    const dock = pill?.parentElement;
    if (pill && dock) {
      const dockRect = dock.getBoundingClientRect();
      const pillRect = pill.getBoundingClientRect();
      if (pillRect.width >= 10) {
        const endX = pillRect.left - dockRect.left + pillRect.width * 0.42;
        const endY = pillRect.top - dockRect.top + pillRect.height * 0.5;
        const jitterX = (Math.random() - 0.5) * 44;
        const startX = Math.max(16, endX - 68 + jitterX);
        const startY = endY - 58 - Math.random() * 24;
        const midX = (startX + endX) * 0.5 + (kind === 'tool' ? 14 : -12);
        const midY = (startY + endY) * 0.5 - 16;
        const id = nextSparkId.current++;
        setSparks((prev) => [...prev.slice(-(MAX_SPARKS - 1)), { id, kind, startX, startY, midX, midY, endX, endY }]);

        const sipTimer = setTimeout(() => {
          timersRef.current.delete(sipTimer);
          setSipping(true);
          if (delta > 0) {
            setDeltaBadge({ id, label: formatDeltaLabel(delta), kind });
          }
          const clearSip = setTimeout(() => {
            timersRef.current.delete(clearSip);
            setSipping(false);
          }, 360);
          timersRef.current.add(clearSip);
        }, Math.round(SPARK_DURATION_MS * 0.78));
        timersRef.current.add(sipTimer);

        const removeTimer = setTimeout(() => {
          timersRef.current.delete(removeTimer);
          setSparks((prev) => prev.filter((item) => item.id !== id));
        }, SPARK_DURATION_MS + 60);
        timersRef.current.add(removeTimer);
      }
    }
  }, [context.used, messages, loading, sessionActive]);

  if (context.used <= 0 && !context.limit) return null;

  const pct = context.limit ? Math.min(100, Math.round(context.ratio * 100)) : 0;
  const toneClass = pct >= 85 ? 'is-hot' : pct >= 65 ? 'is-warm' : '';
  const usedText = formatCompactNumber(animatedUsed);
  const limitText = context.limit ? formatCompactNumber(context.limit) : undefined;
  const tooltip = context.estimated
    ? `${t('Context')} · ~${animatedUsed.toLocaleString()}${context.limit ? ` / ${context.limit.toLocaleString()}` : ''}`
    : `${t(contextUsageDescription(session))} (${animatedUsed.toLocaleString()}${context.limit ? ` / ${context.limit.toLocaleString()}` : ''})`;

  return (
    <>
      {sparks.length > 0 ? (
        <div className="session-token-fx-layer" aria-hidden="true">
          {sparks.map((spark) => (
            <span
              key={spark.id}
              className={`session-token-spark is-${spark.kind}`}
              style={{
                '--tok-sx': `${spark.startX}px`,
                '--tok-sy': `${spark.startY}px`,
                '--tok-mx': `${spark.midX}px`,
                '--tok-my': `${spark.midY}px`,
                '--tok-ex': `${spark.endX}px`,
                '--tok-ey': `${spark.endY}px`,
              } as CSSProperties}
            />
          ))}
        </div>
      ) : null}
      <div
        ref={pillRef}
        className={`session-context-token-pill ${toneClass}`.trim()}
        data-token-sip={sipping ? 'true' : undefined}
        data-testid="session-context-token-pill"
        title={tooltip}
        aria-label={tooltip}
      >
        <span className="session-context-token-pill__icon" aria-hidden="true">
          <Gauge size={13} />
        </span>
        <span className="session-context-token-pill__value">
          {context.estimated ? '~' : ''}{usedText}{limitText ? ` / ${limitText}` : ''}
        </span>
        {context.limit ? (
          <span className="session-context-token-pill__bar" aria-hidden="true">
            <span className="session-context-token-pill__fill" style={{ width: `${Math.max(3, pct)}%` }} />
          </span>
        ) : null}
        {deltaBadge ? (
          <span key={deltaBadge.id} className={`session-context-token-pill__delta is-${deltaBadge.kind}`} aria-hidden="true">
            {deltaBadge.label}
          </span>
        ) : null}
      </div>
    </>
  );
});

export default SessionContextTokenPill;
