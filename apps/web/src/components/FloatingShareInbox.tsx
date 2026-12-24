import { useEffect, useState } from 'react';
import { Check, Share2, X } from 'lucide-react';
import { openMountedSessions, recoveryScope } from '../api';
import type { InboxInvitation } from '../lib/mounted-sessions';
import { isFederationShareEnabled } from './QuickShareSessionDialog';
import { useI18n } from '../lib/i18n';
import { Button } from './ui/button';

export function FloatingShareInbox() {
  const { t } = useI18n();
  const [invitations, setInvitations] = useState<InboxInvitation[]>([]);
  const [open, setOpen] = useState(false);
  const [busyId, setBusyId] = useState<string>();
  const [dismissed, setDismissed] = useState<ReadonlySet<string>>(() => new Set());
  const scope = recoveryScope();

  useEffect(() => {
    if (!isFederationShareEnabled() || !scope) return;
    let active = true;
    let timer: number | undefined;
    const controller = new AbortController();

    const poll = async () => {
      if (!active || document.visibilityState === 'hidden' || recoveryScope() !== scope) {
        timer = window.setTimeout(() => void poll(), 30_000);
        return;
      }
      try {
        const client = await openMountedSessions(true);
        const res = await client.inbox(controller.signal);
        if (active && !controller.signal.aborted) {
          setInvitations(res.invitations ?? []);
        }
      } catch {
        // Ignore transient offline/unpaired errors.
      }
      if (active) timer = window.setTimeout(() => void poll(), 30_000);
    };

    void poll();
    return () => {
      active = false;
      controller.abort();
      if (timer !== undefined) window.clearTimeout(timer);
    };
  }, [scope]);

  const visible = invitations.filter(item => !dismissed.has(`${item.binding}:${item.id}`));
  if (visible.length === 0) return null;

  async function accept(item: InboxInvitation) {
    const key = `${item.binding}:${item.id}`;
    setBusyId(key);
    try {
      const client = await openMountedSessions(true);
      await client.accept(item.binding, item.id, new AbortController().signal);
      setInvitations(prev => prev.filter(row => !(row.binding === item.binding && row.id === item.id)));
      window.dispatchEvent(new CustomEvent('agentopsdeck:mounted-changed'));
    } catch {
      // Keep item visible if accept fails.
    } finally {
      setBusyId(undefined);
    }
  }

  return (
    <div className="fixed right-4 top-14 z-40 flex flex-col items-end gap-2">
      <button
        type="button"
        onClick={() => setOpen(v => !v)}
        className="inline-flex items-center gap-1.5 rounded-full border border-blue-200 bg-white/95 px-3 py-1.5 text-xs font-semibold text-blue-700 shadow-lg backdrop-blur hover:bg-blue-50 dark:border-blue-800 dark:bg-slate-900/95 dark:text-blue-300"
      >
        <Share2 size={13} aria-hidden="true" />
        <span>{t('Shared sessions')} ({visible.length})</span>
      </button>
      {open && (
        <div className="w-72 rounded-xl border border-slate-200 bg-white p-2.5 shadow-xl dark:border-slate-700 dark:bg-slate-900">
          <div className="mb-2 flex items-center justify-between text-xs font-bold text-slate-700 dark:text-slate-200">
            <span>{t('Pending shares')}</span>
            <button
              type="button"
              aria-label={t('Close')}
              onClick={() => setOpen(false)}
              className="rounded p-0.5 text-slate-400 hover:bg-slate-100 hover:text-slate-700 dark:hover:bg-slate-800 dark:hover:text-slate-200"
            >
              <X size={13} aria-hidden="true" />
            </button>
          </div>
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
        </div>
      )}
    </div>
  );
}
