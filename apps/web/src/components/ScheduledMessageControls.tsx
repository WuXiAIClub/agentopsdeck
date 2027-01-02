import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { CalendarClock, Clock, Loader2, Send, X } from 'lucide-react';
import type {
  ScheduledMessageDeliveryMode,
  ScheduledMessageRecord,
  SessionSummary,
} from '@agentopsdeck/shared';
import { useScopedApi } from '../api';
import { useI18n } from '../lib/i18n';
import { sessionAddress } from '../lib/session-address';
import { Button } from './ui/button';

const LazyScheduledMessagePopover = lazy(() =>
  import('./ScheduledMessagePopover').then(module => ({ default: module.ScheduledMessagePopover })),
);

function formatCountdown(targetMs: number, nowMs: number): string {
  const diff = Math.max(0, targetMs - nowMs);
  const totalSec = Math.ceil(diff / 1000);
  if (totalSec < 60) return `${totalSec}s`;
  const totalMin = Math.floor(totalSec / 60);
  if (totalMin < 60) return `${totalMin}m`;
  const hours = Math.floor(totalMin / 60);
  const mins = totalMin % 60;
  if (hours < 24) return mins > 0 ? `${hours}h ${mins}m` : `${hours}h`;
  const days = Math.floor(hours / 24);
  const remHours = hours % 24;
  return remHours > 0 ? `${days}d ${remHours}h` : `${days}d`;
}

function formatScheduledTime(ms: number, locale: string): string {
  const target = new Date(ms);
  const now = new Date();
  const sameDay =
    target.getFullYear() === now.getFullYear() &&
    target.getMonth() === now.getMonth() &&
    target.getDate() === now.getDate();
  if (sameDay) {
    return target.toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit' });
  }
  return target.toLocaleString(locale, {
    month: 'numeric',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

export function useSessionScheduledMessages(sessionKey: string, enabled = true) {
  const api = useScopedApi();
  const [messages, setMessages] = useState<ScheduledMessageRecord[]>([]);
  const [tick, setTick] = useState(0);
  const isShared = useMemo(() => sessionAddress(sessionKey).shared, [sessionKey]);
  const active = enabled && !isShared;

  const refresh = useCallback(() => setTick(n => n + 1), []);

  useEffect(() => {
    if (!active) {
      setMessages([]);
      return;
    }
    const controller = new AbortController();
    let timer: number | undefined;
    const load = async () => {
      if (controller.signal.aborted || document.hidden) return;
      try {
        const res = await api.listScheduledMessages(sessionKey, controller.signal);
        if (!controller.signal.aborted) {
          setMessages((res.messages ?? []).filter(m => m.status === 'pending' || m.status === 'sending'));
        }
      } catch {
        /* Older Hub or transient offline; keep existing state */
      }
      if (!controller.signal.aborted && !document.hidden) {
        timer = window.setTimeout(() => { void load(); }, 20_000);
      }
    };
    const onVisibility = () => {
      if (document.hidden) window.clearTimeout(timer);
      else void load();
    };
    document.addEventListener('visibilitychange', onVisibility);
    void load();
    return () => {
      document.removeEventListener('visibilitychange', onVisibility);
      controller.abort();
      window.clearTimeout(timer);
    };
  }, [active, api, sessionKey, tick]);

  const cancel = useCallback(async (id: string) => {
    await api.cancelScheduledMessage(sessionKey, id);
    setMessages(prev => prev.filter(m => m.id !== id));
  }, [api, sessionKey]);

  const sendNow = useCallback(async (id: string) => {
    await api.sendScheduledMessageNow(sessionKey, id);
    setMessages(prev => prev.filter(m => m.id !== id));
  }, [api, sessionKey]);

  const schedule = useCallback(async (text: string, sendAt: number, deliveryMode: ScheduledMessageDeliveryMode, sourceLabel?: string) => {
    const res = await api.createScheduledMessage(sessionKey, {
      text,
      sendAt,
      deliveryMode,
      ...(sourceLabel ? { sourceLabel } : {}),
    });
    setMessages(prev => [...prev, res.message].sort((a, b) => a.sendAt - b.sendAt));
    return res.message;
  }, [api, sessionKey]);

  return { messages, refresh, cancel, sendNow, schedule };
}

export function ScheduledMessagesBar({
  messages,
  onCancel,
  onSendNow,
}: {
  messages: readonly ScheduledMessageRecord[];
  onCancel: (id: string) => Promise<void>;
  onSendNow: (id: string) => Promise<void>;
}) {
  const { t, locale } = useI18n();
  const [now, setNow] = useState(() => Date.now());
  const [busyId, setBusyId] = useState<string>();

  useEffect(() => {
    if (!messages.length) return;
    let timer: number | undefined;
    const start = () => {
      if (timer === undefined && !document.hidden) {
        timer = window.setInterval(() => setNow(Date.now()), 15_000);
      }
    };
    const stop = () => {
      if (timer !== undefined) {
        window.clearInterval(timer);
        timer = undefined;
      }
    };
    const onVis = () => {
      if (document.hidden) stop();
      else {
        setNow(Date.now());
        start();
      }
    };
    start();
    document.addEventListener('visibilitychange', onVis);
    return () => {
      stop();
      document.removeEventListener('visibilitychange', onVis);
    };
  }, [messages.length]);

  if (!messages.length) return null;

  return (
    <div
      className="mb-2 overflow-hidden rounded-xl border border-indigo-200/80 bg-gradient-to-b from-indigo-50/80 to-white/90 shadow-xs dark:border-indigo-500/30 dark:from-indigo-950/50 dark:to-slate-900/90"
      role="region"
      aria-label={t('Scheduled messages')}
    >
      <div className="flex items-center justify-between gap-2 border-b border-indigo-200/50 px-3 py-1.5 dark:border-indigo-500/20">
        <span className="inline-flex items-center gap-1.5 text-[11px] font-semibold text-indigo-800 dark:text-indigo-200">
          <CalendarClock size={12} className="shrink-0 text-indigo-600 dark:text-indigo-400" aria-hidden="true" />
          <span>{t('Scheduled messages')}</span>
          <span className="inline-flex h-4 min-w-4 items-center justify-center rounded-full bg-indigo-600/12 px-1 text-[10px] font-bold tabular-nums text-indigo-700 dark:bg-indigo-400/20 dark:text-indigo-200">
            {messages.length}
          </span>
        </span>
      </div>
      <div className="divide-y divide-indigo-100/80 dark:divide-indigo-500/15">
        {messages.map(item => {
          const busy = busyId === item.id || item.status === 'sending';
          return (
            <div
              key={item.id}
              className="flex items-center justify-between gap-2.5 px-3 py-2 text-[11px] text-slate-800 transition-colors hover:bg-indigo-50/50 dark:text-slate-100 dark:hover:bg-indigo-950/35"
            >
              <div className="flex min-w-0 flex-1 items-center gap-2">
                <span className="inline-flex shrink-0 items-center gap-1 rounded-md border border-indigo-200/80 bg-white/90 px-1.5 py-0.5 font-mono text-[10px] font-semibold tabular-nums text-indigo-700 shadow-[0_1px_1px_rgba(15,23,42,0.04)] dark:border-indigo-500/30 dark:bg-indigo-950/70 dark:text-indigo-200">
                  <Clock size={10} aria-hidden="true" />
                  <span>{formatScheduledTime(item.sendAt, locale)}</span>
                  <span className="text-indigo-400 dark:text-indigo-500">·</span>
                  <span>{formatCountdown(item.sendAt, now)}</span>
                </span>
                {item.sourceLabel && (
                  <span className="hidden shrink-0 rounded-md bg-indigo-100/90 px-1.5 py-0.5 text-[10px] font-medium text-indigo-700 sm:inline-flex dark:bg-indigo-900/70 dark:text-indigo-200">
                    {item.sourceLabel}
                  </span>
                )}
                <span className="min-w-0 truncate text-slate-600 dark:text-slate-300">{item.text}</span>
              </div>
              <div className="flex shrink-0 items-center gap-1">
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => {
                    setBusyId(item.id);
                    void onSendNow(item.id).finally(() => setBusyId(undefined));
                  }}
                  className="inline-flex h-6 items-center gap-1 rounded-md bg-indigo-600 px-2 text-[10px] font-semibold text-white shadow-xs transition-colors hover:bg-indigo-700 disabled:opacity-50"
                  title={t('Send now')}
                >
                  {busy ? <Loader2 size={10} className="animate-spin" aria-hidden="true" /> : <Send size={10} aria-hidden="true" />}
                  <span>{t('Send now')}</span>
                </button>
                <button
                  type="button"
                  disabled={busy}
                  aria-label={t('Cancel')}
                  title={t('Cancel')}
                  onClick={() => {
                    setBusyId(item.id);
                    void onCancel(item.id).finally(() => setBusyId(undefined));
                  }}
                  className="inline-flex h-6 w-6 items-center justify-center rounded-md text-slate-400 transition-colors hover:bg-rose-50 hover:text-rose-600 disabled:opacity-50 dark:hover:bg-rose-950/50 dark:hover:text-rose-300"
                >
                  <X size={12} aria-hidden="true" />
                </button>
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}

export function ScheduledMessageButton({
  session,
  draft,
  deliveryMode = 'web-only',
  disabled = false,
  onSchedule,
  onScheduled,
}: {
  session: SessionSummary;
  draft: string;
  deliveryMode?: ScheduledMessageDeliveryMode;
  disabled?: boolean;
  onSchedule: (text: string, sendAt: number, deliveryMode: ScheduledMessageDeliveryMode, sourceLabel?: string) => Promise<ScheduledMessageRecord>;
  onScheduled?: () => void;
}) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const anchorRef = useRef<HTMLButtonElement | null>(null);
  const isShared = sessionAddress(session.sessionKey).shared;
  if (isShared) return null;

  return (
    <>
      <Button
        ref={anchorRef}
        variant="ghost"
        size="icon"
        className={`composer-action${open ? ' bg-indigo-50 text-indigo-600 dark:bg-indigo-950/60 dark:text-indigo-300' : ''}`}
        type="button"
        disabled={disabled}
        aria-expanded={open}
        aria-haspopup="dialog"
        aria-label={t('Schedule message')}
        title={t('Schedule message')}
        onClick={() => setOpen(v => !v)}
      >
        <Clock size={16} />
      </Button>
      {open ? (
        <Suspense fallback={null}>
          <LazyScheduledMessagePopover
            anchorRef={anchorRef}
            session={session}
            draft={draft}
            deliveryMode={deliveryMode}
            onClose={() => setOpen(false)}
            onSchedule={onSchedule}
            onScheduled={onScheduled}
          />
        </Suspense>
      ) : null}
    </>
  );
}
