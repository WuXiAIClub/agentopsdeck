import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { CalendarClock, Clock, Loader2, Send, Sparkles, X } from 'lucide-react';
import type {
  AntigravityUsage,
  ScheduledMessageDeliveryMode,
  ScheduledMessageRecord,
  SessionSummary,
} from '@agentopsdeck/shared';
import { useScopedApi } from '../api';
import { useI18n } from '../lib/i18n';
import { sessionAddress } from '../lib/session-address';
import { AnchoredPanel } from './AnchoredPanel';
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

function nextMorningAtNine(nowMs = Date.now()): number {
  const d = new Date(nowMs);
  d.setDate(d.getDate() + 1);
  d.setHours(9, 0, 0, 0);
  return d.getTime();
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

type SelectionKey = '5h' | 'weekly' | '15m' | '30m' | '1h' | '2h' | '5h-delay' | 'tomorrow' | 'custom';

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
  const [selectedKey, setSelectedKey] = useState<SelectionKey>('1h');
  const [selectedLabel, setSelectedLabel] = useState<string | undefined>('+1h');
  const [customTime, setCustomTime] = useState(() => toDatetimeLocalValue(Date.now() + 60 * 60_000));
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [resets, setResets] = useState<{ reset5h?: number; resetWeekly?: number }>({});
  const anchorRef = useRef<HTMLButtonElement | null>(null);
  const isShared = sessionAddress(session.sessionKey).shared;
  const isAntigravity = session.source === 'antigravity' || session.agentId === 'antigravity';

  useEffect(() => {
    if (!open) return;
    const now = Date.now();
    setNowMs(now);
    setSelectedKey('1h');
    setSelectedLabel('+1h');
    setCustomTime(toDatetimeLocalValue(now + 60 * 60_000));
    setError(undefined);
    const interval = window.setInterval(() => setNowMs(Date.now()), 30_000);
    return () => window.clearInterval(interval);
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

  const trimmedDraft = draft.trim();
  const parsedCustom = customTime ? Date.parse(customTime) : NaN;
  const isFutureTarget = Number.isFinite(parsedCustom) && parsedCustom > nowMs;
  const targetLabel = isFutureTarget ? formatScheduledTime(parsedCustom, locale) : undefined;
  const targetCountdown = isFutureTarget ? formatCountdown(parsedCustom, nowMs) : undefined;

  const presets: Array<{ key: SelectionKey; label: string; resolve: () => number; sourceLabel: string }> = [
    { key: '15m', label: '+15m', resolve: () => Date.now() + 15 * 60_000, sourceLabel: '+15m' },
    { key: '30m', label: '+30m', resolve: () => Date.now() + 30 * 60_000, sourceLabel: '+30m' },
    { key: '1h', label: '+1h', resolve: () => Date.now() + 60 * 60_000, sourceLabel: '+1h' },
    { key: '2h', label: '+2h', resolve: () => Date.now() + 2 * 60 * 60_000, sourceLabel: '+2h' },
    { key: '5h-delay', label: '+5h', resolve: () => Date.now() + 5 * 60 * 60_000, sourceLabel: '+5h' },
    { key: 'tomorrow', label: t('Tomorrow 09:00'), resolve: () => nextMorningAtNine(), sourceLabel: t('Tomorrow 09:00') },
  ];

  const selectTarget = (key: SelectionKey, targetMs: number, sourceLabel?: string) => {
    setSelectedKey(key);
    setSelectedLabel(sourceLabel);
    setCustomTime(toDatetimeLocalValue(targetMs));
    setNowMs(Date.now());
    setError(undefined);
  };

  const commitSchedule = async () => {
    if (!trimmedDraft) {
      setError(t('Type a message before scheduling.'));
      return;
    }
    const sendAt = customTime ? Date.parse(customTime) : NaN;
    if (!Number.isFinite(sendAt) || sendAt <= Date.now()) {
      setError(t('Choose a future time to send.'));
      return;
    }
    setSaving(true);
    setError(undefined);
    try {
      await onSchedule(draft, sendAt, deliveryMode, selectedLabel ?? t('Scheduled'));
      setOpen(false);
      onScheduled?.();
    } catch (err) {
      setError(err instanceof Error ? err.message : t('Failed to schedule message.'));
    } finally {
      setSaving(false);
    }
  };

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
      <AnchoredPanel
        open={open}
        onClose={() => setOpen(false)}
        anchor={anchorRef}
        label={t('Schedule message')}
        placement="above"
        className="fixed inset-auto m-0 w-[348px] max-w-[calc(100vw-24px)] max-h-[calc(100dvh-24px)] overflow-y-auto rounded-2xl border border-slate-200/90 bg-white p-0 text-xs text-slate-800 shadow-[0_24px_60px_-14px_rgba(15,23,42,0.28)] dark:border-slate-700/85 dark:bg-slate-900 dark:text-slate-100 dark:shadow-[0_24px_60px_-14px_rgba(0,0,0,0.72)]"
      >
        <div className="flex items-start justify-between gap-3 border-b border-slate-200/80 bg-slate-50/70 px-4 py-3 dark:border-slate-700/70 dark:bg-slate-800/45">
          <div className="flex min-w-0 items-center gap-2.5">
            <span className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-xl bg-indigo-600/10 text-indigo-600 ring-1 ring-inset ring-indigo-600/15 dark:bg-indigo-500/20 dark:text-indigo-300 dark:ring-indigo-400/25">
              <CalendarClock size={16} aria-hidden="true" />
            </span>
            <div className="min-w-0">
              <div className="text-[13px] font-semibold leading-tight text-slate-900 dark:text-slate-50">
                {t('Schedule send')}
              </div>
              <div className="mt-0.5 truncate text-[11px] text-slate-500 dark:text-slate-400">
                {session.title}
              </div>
            </div>
          </div>
          <button
            type="button"
            aria-label={t('Close')}
            onClick={() => setOpen(false)}
            className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-lg text-slate-400 transition-colors hover:bg-slate-200/70 hover:text-slate-700 dark:hover:bg-slate-700/70 dark:hover:text-slate-100"
          >
            <X size={14} aria-hidden="true" />
          </button>
        </div>

        <div className="space-y-3.5 p-4">
          {trimmedDraft ? (
            <div className="rounded-xl border border-slate-200/80 bg-slate-50/80 px-3 py-2 dark:border-slate-700/70 dark:bg-slate-800/50">
              <div className="mb-1 text-[10px] font-semibold uppercase tracking-wide text-slate-400 dark:text-slate-500">
                {t('Message preview')}
              </div>
              <p className="line-clamp-2 whitespace-pre-wrap break-words text-[11px] leading-relaxed text-slate-700 dark:text-slate-200">
                {trimmedDraft}
              </p>
            </div>
          ) : (
            <div className="flex items-start gap-2 rounded-xl border border-amber-200/90 bg-amber-50/90 px-3 py-2.5 text-[11px] text-amber-800 dark:border-amber-500/30 dark:bg-amber-950/40 dark:text-amber-200">
              <Clock size={13} className="mt-0.5 shrink-0 text-amber-600 dark:text-amber-400" aria-hidden="true" />
              <span className="leading-snug">{t('Type a message in the box first, then pick a send time.')}</span>
            </div>
          )}

          {(resets.reset5h || resets.resetWeekly) && (
            <div className="space-y-1.5">
              <div className="flex items-center gap-1.5 text-[10px] font-semibold uppercase tracking-wider text-indigo-600 dark:text-indigo-400">
                <Sparkles size={11} aria-hidden="true" />
                <span>{t('Antigravity quota reset')}</span>
              </div>
              <div className="space-y-1.5">
                {resets.reset5h && (
                  <button
                    type="button"
                    disabled={saving}
                    aria-pressed={selectedKey === '5h'}
                    onClick={() => selectTarget('5h', resets.reset5h!, t('After 5h reset'))}
                    className={`flex w-full items-center justify-between gap-2 rounded-xl border px-3 py-2 text-left transition-all ${
                      selectedKey === '5h'
                        ? 'border-indigo-500 bg-indigo-50 text-indigo-950 ring-1 ring-indigo-500/40 dark:border-indigo-400 dark:bg-indigo-950/60 dark:text-indigo-50'
                        : 'border-slate-200/85 bg-white text-slate-800 hover:border-indigo-300 hover:bg-indigo-50/40 dark:border-slate-700/80 dark:bg-slate-800/50 dark:text-slate-100 dark:hover:border-indigo-500/50'
                    }`}
                  >
                    <span className="font-medium">{t('After 5h reset (+1m)')}</span>
                    <span className="shrink-0 rounded-md bg-indigo-600/10 px-1.5 py-0.5 font-mono text-[10px] font-semibold tabular-nums text-indigo-700 dark:bg-indigo-400/20 dark:text-indigo-200">
                      {formatScheduledTime(resets.reset5h, locale)} · {formatCountdown(resets.reset5h, nowMs)}
                    </span>
                  </button>
                )}
                {resets.resetWeekly && (
                  <button
                    type="button"
                    disabled={saving}
                    aria-pressed={selectedKey === 'weekly'}
                    onClick={() => selectTarget('weekly', resets.resetWeekly!, t('After weekly reset'))}
                    className={`flex w-full items-center justify-between gap-2 rounded-xl border px-3 py-2 text-left transition-all ${
                      selectedKey === 'weekly'
                        ? 'border-indigo-500 bg-indigo-50 text-indigo-950 ring-1 ring-indigo-500/40 dark:border-indigo-400 dark:bg-indigo-950/60 dark:text-indigo-50'
                        : 'border-slate-200/85 bg-white text-slate-800 hover:border-indigo-300 hover:bg-indigo-50/40 dark:border-slate-700/80 dark:bg-slate-800/50 dark:text-slate-100 dark:hover:border-indigo-500/50'
                    }`}
                  >
                    <span className="font-medium">{t('After weekly reset (+1m)')}</span>
                    <span className="shrink-0 rounded-md bg-indigo-600/10 px-1.5 py-0.5 font-mono text-[10px] font-semibold tabular-nums text-indigo-700 dark:bg-indigo-400/20 dark:text-indigo-200">
                      {formatScheduledTime(resets.resetWeekly, locale)} · {formatCountdown(resets.resetWeekly, nowMs)}
                    </span>
                  </button>
                )}
              </div>
            </div>
          )}

          <div className="space-y-1.5">
            <div className="text-[10px] font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400">
              {t('Delay presets')}
            </div>
            <div className="grid grid-cols-3 gap-1.5">
              {presets.map(preset => {
                const active = selectedKey === preset.key;
                return (
                  <button
                    key={preset.key}
                    type="button"
                    disabled={saving}
                    aria-pressed={active}
                    onClick={() => selectTarget(preset.key, preset.resolve(), preset.sourceLabel)}
                    className={`rounded-lg border px-2 py-1.5 text-center text-[11px] font-semibold tabular-nums transition-all ${
                      active
                        ? 'border-indigo-500 bg-indigo-600 text-white shadow-xs dark:border-indigo-400 dark:bg-indigo-500'
                        : 'border-slate-200/90 bg-slate-50/80 text-slate-700 hover:border-indigo-300 hover:bg-indigo-50/60 hover:text-indigo-800 dark:border-slate-700 dark:bg-slate-800/70 dark:text-slate-200 dark:hover:border-indigo-500/50 dark:hover:bg-indigo-950/40'
                    }`}
                  >
                    {preset.label}
                  </button>
                );
              })}
            </div>
          </div>

          <label className="block space-y-1.5">
            <span className="text-[10px] font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400">
              {t('Custom send time')}
            </span>
            <input
              type="datetime-local"
              name="scheduled-message-datetime"
              value={customTime}
              onChange={e => {
                setSelectedKey('custom');
                setSelectedLabel(t('Scheduled'));
                setCustomTime(e.target.value);
                setError(undefined);
              }}
              onKeyDown={e => {
                if (e.key === 'Enter' && trimmedDraft && isFutureTarget && !saving) {
                  e.preventDefault();
                  void commitSchedule();
                }
              }}
              className="h-9 w-full rounded-xl border border-slate-200 bg-white px-3 text-xs tabular-nums text-slate-900 shadow-[inset_0_1px_2px_rgba(15,23,42,0.03)] outline-none transition-colors [color-scheme:light] focus:border-indigo-500 focus:ring-2 focus:ring-indigo-500/15 dark:border-slate-700 dark:bg-slate-800/80 dark:text-slate-100 dark:[color-scheme:dark] dark:focus:border-indigo-400 dark:focus:ring-indigo-400/20"
            />
          </label>

          {error && (
            <p role="alert" className="rounded-lg border border-rose-200 bg-rose-50 px-2.5 py-1.5 text-[11px] text-rose-700 dark:border-rose-500/30 dark:bg-rose-950/45 dark:text-rose-300">
              {error}
            </p>
          )}
        </div>

        <div className="flex items-center justify-between gap-2 border-t border-slate-200/80 bg-slate-50/70 px-4 py-2.5 dark:border-slate-700/70 dark:bg-slate-800/45">
          <div className="min-w-0 truncate text-[11px] tabular-nums text-slate-600 dark:text-slate-300">
            {targetLabel && targetCountdown ? (
              <span>
                {t('Will send at {time}', { time: `${targetLabel} (${targetCountdown})` })}
              </span>
            ) : (
              <span className="text-rose-600 dark:text-rose-400">{t('Choose a future time to send.')}</span>
            )}
          </div>
          <div className="flex shrink-0 items-center gap-1.5">
            <Button
              type="button"
              size="sm"
              variant="ghost"
              disabled={saving}
              onClick={() => setOpen(false)}
              className="h-8 px-2.5 text-xs"
            >
              {t('Cancel')}
            </Button>
            <Button
              type="button"
              size="sm"
              variant="primary"
              disabled={saving || !trimmedDraft || !isFutureTarget}
              onClick={() => void commitSchedule()}
              className="h-8 gap-1.5 bg-indigo-600 px-3 text-xs text-white hover:bg-indigo-700 dark:bg-indigo-500 dark:hover:bg-indigo-400"
            >
              {saving ? (
                <>
                  <Loader2 size={12} className="animate-spin" aria-hidden="true" />
                  <span>{t('Scheduling…')}</span>
                </>
              ) : (
                <>
                  <Send size={12} aria-hidden="true" />
                  <span>{t('Schedule send')}</span>
                </>
              )}
            </Button>
          </div>
        </div>
      </AnchoredPanel>
    </>
  );
}
