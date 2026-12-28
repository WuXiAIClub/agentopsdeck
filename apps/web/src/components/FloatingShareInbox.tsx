import { useEffect, useRef, useState } from 'react';
import { Check, RefreshCcw, Share2, X } from 'lucide-react';
import { openMountedSessions, recoveryEpoch, recoveryScope, subscribeRecoveryScope } from '../api';
import type { InboxInvitation } from '../lib/mounted-sessions';
import { isFederationShareEnabled } from './QuickShareSessionDialog';
import { useI18n } from '../lib/i18n';
import { Button } from './ui/button';

const POLL_INTERVAL_MS = 45_000;

export function FloatingShareInbox() {
  const { t } = useI18n();
  const [invitations, setInvitations] = useState<InboxInvitation[]>([]);
  const [open, setOpen] = useState(false);
  const [busyId, setBusyId] = useState<string>();
  const [refreshing, setRefreshing] = useState(false);
  const [acceptError, setAcceptError] = useState<string>();
  const [dismissed, setDismissed] = useState<ReadonlySet<string>>(() => new Set());
  const [scope, setScope] = useState<string | undefined>(() => recoveryScope());
  const acceptControllerRef = useRef<AbortController | null>(null);
  const triggerPollRef = useRef<((manual?: boolean) => void) | null>(null);
  const wrapRef = useRef<HTMLDivElement>(null);

  useEffect(() => subscribeRecoveryScope(() => {
    setScope(recoveryScope());
    setInvitations([]);
    setAcceptError(undefined);
    setDismissed(new Set());
  }), []);

  useEffect(() => () => {
    acceptControllerRef.current?.abort();
  }, []);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setOpen(false);
    };
    const onPointerDown = (event: PointerEvent) => {
      if (wrapRef.current && event.target instanceof Node && !wrapRef.current.contains(event.target)) {
        setOpen(false);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    document.addEventListener('pointerdown', onPointerDown, true);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      document.removeEventListener('pointerdown', onPointerDown, true);
    };
  }, [open]);

  useEffect(() => {
    if (!isFederationShareEnabled() || !scope) return;
    let active = true;
    let inFlight = false;
    let timer: number | undefined;
    const controller = new AbortController();

    const poll = async (manual = false) => {
      if (!active || inFlight || recoveryScope() !== scope) return;
      if (!manual && document.visibilityState === 'hidden') return;
      inFlight = true;
      if (manual) setRefreshing(true);
      window.clearTimeout(timer);
      timer = undefined;
      try {
        const client = await openMountedSessions(true);
        const res = await client.inbox(controller.signal);
        if (active && !controller.signal.aborted && recoveryScope() === scope) {
          setInvitations(res.invitations ?? []);
          if (manual) {
            setDismissed(new Set());
            setAcceptError(undefined);
          }
        }
      } catch {
        // Ignore transient offline/unpaired errors.
      } finally {
        inFlight = false;
        if (active && manual) setRefreshing(false);
        if (active && !document.hidden) {
          timer = window.setTimeout(() => void poll(false), POLL_INTERVAL_MS);
        }
      }
    };

    const triggerNow = (manual = false) => {
      if (!active) return;
      if (!manual && document.visibilityState === 'hidden') {
        if (timer !== undefined) {
          window.clearTimeout(timer);
          timer = undefined;
        }
        return;
      }
      if (timer !== undefined) {
        window.clearTimeout(timer);
        timer = undefined;
      }
      void poll(manual);
    };
    const onEvent = () => triggerNow(false);
    triggerPollRef.current = triggerNow;

    void poll(false);
    document.addEventListener('visibilitychange', onEvent);
    window.addEventListener('aod:mount-changed', onEvent);
    window.addEventListener('agentopsdeck:mounted-changed', onEvent);
    return () => {
      active = false;
      triggerPollRef.current = null;
      controller.abort();
      if (timer !== undefined) window.clearTimeout(timer);
      document.removeEventListener('visibilitychange', onEvent);
      window.removeEventListener('aod:mount-changed', onEvent);
      window.removeEventListener('agentopsdeck:mounted-changed', onEvent);
    };
  }, [scope]);

  if (!isFederationShareEnabled() || !scope) return null;
  const visible = invitations.filter(item => !dismissed.has(`${item.binding}:${item.id}`));
  const hasPending = visible.length > 0;

  async function accept(item: InboxInvitation) {
    const key = `${item.binding}:${item.id}`;
    setBusyId(key);
    setAcceptError(undefined);
    acceptControllerRef.current?.abort();
    const controller = new AbortController();
    acceptControllerRef.current = controller;
    try {
      const client = await openMountedSessions(true);
      await client.accept(item.binding, item.id, controller.signal);
      if (controller.signal.aborted) return;
      setInvitations(prev => prev.filter(row => !(row.binding === item.binding && row.id === item.id)));
      window.dispatchEvent(new CustomEvent('aod:mount-changed', { detail: { epoch: recoveryEpoch() } }));
      window.dispatchEvent(new CustomEvent('agentopsdeck:mounted-changed'));
    } catch {
      if (!controller.signal.aborted) {
        setAcceptError(t('Unable to accept share. Try again.'));
      }
    } finally {
      if (acceptControllerRef.current === controller) acceptControllerRef.current = null;
      if (!controller.signal.aborted) setBusyId(undefined);
    }
  }

  return (
    <div ref={wrapRef} className="fixed right-4 top-12 z-40 flex flex-col items-end gap-2">
      <button
        type="button"
        onClick={() => {
          const next = !open;
          setOpen(next);
          if (next) triggerPollRef.current?.(true);
        }}
        aria-expanded={open}
        aria-label={hasPending ? `${t('Shared sessions')} (${visible.length})` : t('Shared sessions')}
        title={t('Pending shares')}
        className={hasPending
          ? 'inline-flex items-center gap-1.5 rounded-full border border-blue-300 bg-blue-600 px-3 py-1.5 text-xs font-semibold text-white shadow-lg shadow-blue-600/25 hover:bg-blue-700'
          : 'inline-flex items-center gap-1.5 rounded-full border border-slate-200/80 bg-white/85 px-2.5 py-1 text-[11px] font-medium text-slate-600 shadow-sm backdrop-blur hover:bg-white hover:text-slate-900 dark:border-slate-700/80 dark:bg-slate-900/80 dark:text-slate-300 dark:hover:bg-slate-900 dark:hover:text-slate-100'}
      >
        <Share2 size={hasPending ? 13 : 12} aria-hidden="true" />
        <span>{hasPending ? `${t('Shared sessions')} (${visible.length})` : t('Shared')}</span>
      </button>
      {open && (
        <div className="w-72 rounded-xl border border-slate-200 bg-white p-2.5 shadow-xl dark:border-slate-700 dark:bg-slate-900">
          <div className="mb-2 flex items-center justify-between gap-2 text-xs font-bold text-slate-700 dark:text-slate-200">
            <span>{t('Pending shares')}</span>
            <div className="flex items-center gap-0.5">
              <button
                type="button"
                aria-label={t('Refresh')}
                title={t('Refresh')}
                disabled={refreshing}
                onClick={() => triggerPollRef.current?.(true)}
                className="rounded p-0.5 text-slate-400 hover:bg-slate-100 hover:text-slate-700 disabled:opacity-50 dark:hover:bg-slate-800 dark:hover:text-slate-200"
              >
                <RefreshCcw size={12} className={refreshing ? 'animate-spin' : undefined} aria-hidden="true" />
              </button>
              <button
                type="button"
                aria-label={t('Close')}
                onClick={() => setOpen(false)}
                className="rounded p-0.5 text-slate-400 hover:bg-slate-100 hover:text-slate-700 dark:hover:bg-slate-800 dark:hover:text-slate-200"
              >
                <X size={13} aria-hidden="true" />
              </button>
            </div>
          </div>
          {acceptError && (
            <p role="alert" className="mb-2 rounded-md bg-rose-50 px-2 py-1 text-[11px] text-rose-700 dark:bg-rose-950/50 dark:text-rose-300">
              {acceptError}
            </p>
          )}
          {!hasPending ? (
            <p className="py-3 text-center text-[11px] text-slate-500 dark:text-slate-400">{t('No pending shares')}</p>
          ) : (
            <div className="max-h-60 space-y-1.5 overflow-y-auto">
              {visible.map(item => {
                const key = `${item.binding}:${item.id}`;
                const label = item.title ?? item.alias ?? item.id.slice(0, 8);
                return (
                  <div
                    key={key}
                    className="flex items-center justify-between gap-2 rounded-lg border border-slate-200/80 bg-slate-50/70 px-2 py-1.5 text-xs dark:border-slate-700/70 dark:bg-slate-800/60"
                  >
                    <div className="min-w-0 flex-1">
                      <div className="truncate font-medium text-slate-800 dark:text-slate-100">{label}</div>
                      {item.binding && (
                        <div className="truncate text-[10px] text-slate-500 dark:text-slate-400">{item.binding}</div>
                      )}
                    </div>
                    <div className="flex shrink-0 items-center gap-1">
                      <Button
                        type="button"
                        size="sm"
                        variant="primary"
                        disabled={busyId === key}
                        className="h-6 px-2 text-[11px]"
                        onClick={() => void accept(item)}
                      >
                        <Check size={11} aria-hidden="true" />
                        {t('Accept')}
                      </Button>
                      <button
                        type="button"
                        aria-label={t('Dismiss')}
                        onClick={() => setDismissed(prev => new Set(prev).add(key))}
                        className="rounded p-1 text-slate-400 hover:bg-slate-200/70 hover:text-slate-700 dark:hover:bg-slate-700 dark:hover:text-slate-200"
                      >
                        <X size={11} aria-hidden="true" />
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
