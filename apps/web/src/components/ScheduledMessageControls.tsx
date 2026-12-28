import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Clock, Send, Sparkles, X } from 'lucide-react';
import type {
  AntigravityUsage,
  ScheduledMessageDeliveryMode,
  ScheduledMessageRecord,
  SessionSummary,
} from '@agentopsdeck/shared';
import { useScopedApi } from '../api';
import { useI18n } from '../lib/i18n';
import { sessionAddress } from '../lib/session-address';
import { Button } from './ui/button';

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

function toDatetimeLocalValue(ms: number): string {
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function resolveSessionConnectionId(session: SessionSummary): string | undefined {
  const explicit = (session as SessionSummary & { envConnectionId?: string }).envConnectionId;
  if (explicit && explicit.trim()) return explicit.trim();
  const colon = session.sessionKey.indexOf(':');
  if (colon > 0 && !session.sessionKey.startsWith('antigravity:')) {
    return session.sessionKey.slice(0, colon);
  }
  return undefined;
}

function extractAntigravityResets(usage: AntigravityUsage | null | undefined): { reset5h?: number; resetWeekly?: number } {
  if (!usage?.groups?.length) return {};
  const geminiGroup = usage.groups.find(g => /gemini/i.test(g.name)) ?? usage.groups[0];
  if (!geminiGroup) return {};
  const now = Date.now();
  let reset5h: number | undefined;
  let resetWeekly: number | undefined;
  for (const w of geminiGroup.windows ?? []) {
    const rawReset: unknown = w.resetAt;
    const ts = typeof rawReset === 'number' ? rawReset : typeof rawReset === 'string' ? Date.parse(rawReset) : NaN;
    if (!Number.isFinite(ts) || ts <= now) continue;
    if (w.window === '5h') reset5h = ts + 60_000;
    else if (w.window === 'weekly') resetWeekly = ts + 60_000;
  }
  return {
    ...(reset5h ? { reset5h } : {}),
    ...(resetWeekly ? { resetWeekly } : {}),
  };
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
    <div className="mb-1.5 space-y-1 px-1" role="region" aria-label={t('Scheduled messages')}>
      {messages.map(item => {
        const busy = busyId === item.id || item.status === 'sending';
        return (
          <div
            key={item.id}
            className="flex items-center justify-between gap-2 rounded-xl border border-indigo-200/80 bg-indigo-50/75 px-2.5 py-1.5 text-[11px] text-indigo-950 dark:border-indigo-500/35 dark:bg-indigo-950/45 dark:text-indigo-100"
          >
            <div className="flex min-w-0 flex-1 items-center gap-1.5">
              <Clock size={12} className="shrink-0 text-indigo-600 dark:text-indigo-400" aria-hidden="true" />
              <span className="shrink-0 font-semibold tabular-nums">
                {new Date(item.sendAt).toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit' })}
                {' · '}
                {formatCountdown(item.sendAt, now)}
              </span>
              {item.sourceLabel && (
                <span className="shrink-0 rounded bg-indigo-100 px-1.5 py-0.5 text-[10px] font-semibold text-indigo-700 dark:bg-indigo-900/80 dark:text-indigo-200">
                  {item.sourceLabel}
                </span>
              )}
              <span className="min-w-0 truncate opacity-85">{item.text}</span>
            </div>
            <div className="flex shrink-0 items-center gap-1">
              <button
                type="button"
                disabled={busy}
                onClick={() => {
                  setBusyId(item.id);
                  void onSendNow(item.id).finally(() => setBusyId(undefined));
                }}
                className="inline-flex items-center gap-0.5 rounded-md bg-indigo-600 px-1.5 py-0.5 text-[10px] font-semibold text-white hover:bg-indigo-700 disabled:opacity-50"
                title={t('Send now')}
              >
                <Send size={10} aria-hidden="true" />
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
                className="rounded p-0.5 text-indigo-500 hover:bg-indigo-100 hover:text-indigo-900 disabled:opacity-50 dark:hover:bg-indigo-900/60 dark:hover:text-indigo-100"
              >
                <X size={12} aria-hidden="true" />
              </button>
            </div>
          </div>
        );
      })}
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
  const { t, locale } = useI18n();
  const api = useScopedApi();
  const [open, setOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string>();
  const [customTime, setCustomTime] = useState(() => toDatetimeLocalValue(Date.now() + 60 * 60_000));
  const [resets, setResets] = useState<{ reset5h?: number; resetWeekly?: number }>({});
  const rootRef = useRef<HTMLDivElement | null>(null);
  const isShared = sessionAddress(session.sessionKey).shared;
  const isAntigravity = session.source === 'antigravity' || session.agentId === 'antigravity';

  useEffect(() => {
    if (!open) return;
    setCustomTime(toDatetimeLocalValue(Date.now() + 60 * 60_000));
    setError(undefined);
    const onPointerDown = (event: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(event.target as Node)) {
        setOpen(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setOpen(false);
    };
    document.addEventListener('mousedown', onPointerDown);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('mousedown', onPointerDown);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [open]);

  useEffect(() => {
    if (!open || !isAntigravity) return;
    const controller = new AbortController();
    const connId = resolveSessionConnectionId(session);
    const req = connId
      ? api.connectionAntigravityUsage(connId, controller.signal)
      : api.antigravityUsage(controller.signal);
    void req
      .then(res => {
        if (!controller.signal.aborted) setResets(extractAntigravityResets(res.usage));
      })
      .catch(() => {
        if (!controller.signal.aborted) setResets({});
      });
    return () => controller.abort();
  }, [open, isAntigravity, session, api]);

  if (isShared) return null;

  const commitSchedule = async (sendAt: number, sourceLabel?: string) => {
    const trimmed = draft.trim();
    if (!trimmed) {
      setError(t('Type a message before scheduling.'));
      return;
    }
    if (!Number.isFinite(sendAt) || sendAt <= Date.now()) {
      setError(t('Choose a future time to send.'));
      return;
    }
    setSaving(true);
    setError(undefined);
    try {
      await onSchedule(draft, sendAt, deliveryMode, sourceLabel);
      setOpen(false);
      onScheduled?.();
    } catch (err) {
      setError(err instanceof Error ? err.message : t('Failed to schedule message.'));
    } finally {
      setSaving(false);
    }
  };

  return (
    <div ref={rootRef} className="relative inline-flex">
      <Button
        variant="ghost"
        size="icon"
        className="composer-action"
        type="button"
        disabled={disabled}
        aria-expanded={open}
        aria-label={t('Schedule message')}
        title={t('Schedule message')}
        onClick={() => setOpen(v => !v)}
      >
        <Clock size={16} />
      </Button>
      {open && (
        <div
          role="dialog"
          aria-label={t('Schedule message')}
          className="absolute bottom-full right-0 z-40 mb-2 w-72 rounded-2xl border border-slate-200/90 bg-white p-3 text-xs shadow-xl dark:border-slate-700 dark:bg-slate-900"
        >
          <div className="mb-2 flex items-center justify-between gap-2">
            <span className="inline-flex items-center gap-1.5 font-bold text-slate-900 dark:text-slate-100">
              <Clock size={13} className="text-indigo-600 dark:text-indigo-400" aria-hidden="true" />
              {t('Schedule send')}
            </span>
            <button
              type="button"
              aria-label={t('Close')}
              onClick={() => setOpen(false)}
              className="rounded p-0.5 text-slate-400 hover:bg-slate-100 hover:text-slate-700 dark:hover:bg-slate-800 dark:hover:text-slate-200"
            >
              <X size={13} />
            </button>
          </div>

          {!draft.trim() && (
            <p className="mb-2 rounded-lg bg-amber-50 px-2 py-1 text-[11px] text-amber-800 dark:bg-amber-950/50 dark:text-amber-200">
              {t('Type a message in the box first, then pick a send time.')}
            </p>
          )}

          {(resets.reset5h || resets.resetWeekly) && (
            <div className="mb-2 space-y-1">
              <div className="flex items-center gap-1 text-[10px] font-bold uppercase tracking-wider text-indigo-600 dark:text-indigo-400">
                <Sparkles size={11} aria-hidden="true" />
                <span>{t('Antigravity quota reset')}</span>
              </div>
              {resets.reset5h && (
                <button
                  type="button"
                  disabled={saving || !draft.trim()}
                  onClick={() => void commitSchedule(resets.reset5h!, t('After 5h reset'))}
                  className="flex w-full items-center justify-between rounded-lg border border-indigo-200/80 bg-indigo-50/70 px-2.5 py-1.5 text-left font-medium text-indigo-900 hover:bg-indigo-100/80 disabled:opacity-50 dark:border-indigo-500/35 dark:bg-indigo-950/40 dark:text-indigo-100 dark:hover:bg-indigo-900/50"
                >
                  <span>{t('After 5h reset (+1m)')}</span>
                  <span className="font-mono text-[10px] opacity-80">
                    {new Date(resets.reset5h).toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit' })}
                  </span>
                </button>
              )}
              {resets.resetWeekly && (
                <button
                  type="button"
                  disabled={saving || !draft.trim()}
                  onClick={() => void commitSchedule(resets.resetWeekly!, t('After weekly reset'))}
                  className="flex w-full items-center justify-between rounded-lg border border-indigo-200/80 bg-indigo-50/70 px-2.5 py-1.5 text-left font-medium text-indigo-900 hover:bg-indigo-100/80 disabled:opacity-50 dark:border-indigo-500/35 dark:bg-indigo-950/40 dark:text-indigo-100 dark:hover:bg-indigo-900/50"
                >
                  <span>{t('After weekly reset (+1m)')}</span>
                  <span className="font-mono text-[10px] opacity-80">
                    {new Date(resets.resetWeekly).toLocaleString(locale, { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })}
                  </span>
                </button>
              )}
            </div>
          )}

          <div className="mb-2 grid grid-cols-4 gap-1">
            {[
              { label: '+30m', ms: 30 * 60_000 },
              { label: '+1h', ms: 60 * 60_000 },
              { label: '+2h', ms: 2 * 60 * 60_000 },
              { label: '+5h', ms: 5 * 60 * 60_000 },
            ].map(preset => (
              <button
                key={preset.label}
                type="button"
                disabled={saving || !draft.trim()}
                onClick={() => void commitSchedule(Date.now() + preset.ms, preset.label)}
                className="rounded-lg border border-slate-200 bg-slate-50 px-2 py-1.5 font-mono text-[11px] font-semibold text-slate-700 hover:bg-slate-100 disabled:opacity-50 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200 dark:hover:bg-slate-700"
              >
                {preset.label}
              </button>
            ))}
          </div>

          <div className="space-y-1.5 border-t border-slate-200/70 pt-2 dark:border-slate-700/70">
            <label className="grid gap-1">
              <span className="text-[11px] font-semibold text-slate-600 dark:text-slate-300">{t('Custom send time')}</span>
              <input
                type="datetime-local"
                name="scheduled-message-datetime"
                value={customTime}
                onChange={e => setCustomTime(e.target.value)}
                className="h-8 rounded-lg border border-slate-200 bg-white px-2 text-xs text-slate-900 outline-none focus:border-indigo-500 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100"
              />
            </label>
            <Button
              type="button"
              size="sm"
              className="w-full"
              disabled={saving || !draft.trim() || !customTime}
              onClick={() => {
                const parsed = Date.parse(customTime);
                void commitSchedule(parsed, t('Scheduled'));
              }}
            >
              {t('Schedule send')}
            </Button>
          </div>

          {error && (
            <p role="alert" className="mt-1.5 text-[11px] text-rose-600 dark:text-rose-400">
              {error}
            </p>
          )}
        </div>
      )}
    </div>
  );
}
