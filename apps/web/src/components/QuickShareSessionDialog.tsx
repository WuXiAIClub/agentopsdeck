import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { SessionSummary } from '@agentopsdeck/shared';
import { Share2, X } from 'lucide-react';
import { openMountedSessions, recoveryScope } from '../api';
import { useI18n } from '../lib/i18n';
import { displayTitle } from '../lib/session-utils';
import { Button } from './ui/button';

export function isFederationShareEnabled(): boolean {
  return typeof document !== 'undefined'
    && Boolean(document.querySelector('meta[name="aod-federation-import"][content="enabled"]'));
}

type RecipientOption = { binding: string; hub: string; subject: string; label?: string };

const DURATION_OPTIONS: ReadonlyArray<{ hours: 0 | 24 | 168 | 720; labelKey: 'Permanent' | '24 hours' | '7 days' | '30 days' }> = [
  { hours: 0, labelKey: 'Permanent' },
  { hours: 24, labelKey: '24 hours' },
  { hours: 168, labelKey: '7 days' },
  { hours: 720, labelKey: '30 days' },
];

export function QuickShareSessionDialog({
  session,
  sessions,
  subtitle,
  onClose,
}: {
  session?: SessionSummary | undefined;
  sessions?: readonly SessionSummary[] | undefined;
  subtitle?: string | undefined;
  onClose: () => void;
}) {
  const { t } = useI18n();
  const dialogRef = useRef<HTMLDialogElement>(null);
  const scope = useRef(recoveryScope()).current;
  const activeRef = useRef<AbortController | null>(null);
  const candidateSessions = sessions && sessions.length > 0 ? sessions : (session ? [session] : []);
  const isMulti = candidateSessions.length > 1;
  const [checkedKeys, setCheckedKeys] = useState<ReadonlySet<string>>(
    () => new Set(candidateSessions.slice(0, 32).map(s => s.sessionKey)),
  );
  const [loading, setLoading] = useState(true);
  const [recipients, setRecipients] = useState<RecipientOption[]>([]);
  const [binding, setBinding] = useState('');
  const [hours, setHours] = useState<0 | 24 | 168 | 720>(0);
  const [allowCollab, setAllowCollab] = useState(!isMulti);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [successTarget, setSuccessTarget] = useState('');
  const [sharedCount, setSharedCount] = useState(0);

  useEffect(() => {
    const previous = document.activeElement;
    dialogRef.current?.showModal();
    window.addEventListener('agentopsdeck:auth-required', onClose);
    const controller = new AbortController();
    void openMountedSessions(true)
      .then(client => client.settings(controller.signal))
      .then(data => {
        if (controller.signal.aborted) return;
        const rows = data.recipients.map(r => ({
          binding: r.binding,
          hub: r.hub,
          subject: r.subject,
          ...(r.label ? { label: r.label } : {}),
        }));
        setRecipients(rows);
        if (rows[0]) setBinding(rows[0].binding);
      })
      .catch(() => {
        if (!controller.signal.aborted) setError(t('Failed to share session. Check Hub pairing status and try again.'));
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => {
      controller.abort();
      activeRef.current?.abort();
      window.removeEventListener('agentopsdeck:auth-required', onClose);
      if (previous instanceof HTMLElement && previous.isConnected) previous.focus();
    };
  }, [onClose, t]);

  const selected = recipients.find(r => r.binding === binding) ?? recipients[0];
  const targetLabel = selected ? (selected.label || selected.binding) : '';
  const selectedSessions = candidateSessions.filter(s => checkedKeys.has(s.sessionKey));

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!selected || busy || selectedSessions.length === 0) return;
    if (!scope || recoveryScope() !== scope) {
      onClose();
      return;
    }
    const controller = new AbortController();
    activeRef.current = controller;
    setBusy(true);
    setError('');
    try {
      const client = await openMountedSessions(true);
      let ok = 0;
      let failed = 0;
      for (const item of selectedSessions) {
        if (controller.signal.aborted) break;
        try {
          await client.offerSession(selected.binding, item.sessionKey, hours, { allowParticipation: allowCollab }, controller.signal);
          ok += 1;
        } catch {
          failed += 1;
        }
      }
      if (!controller.signal.aborted) {
        setSharedCount(ok);
        if (ok > 0) setSuccessTarget(targetLabel);
        if (failed > 0) {
          setError(t('Failed to share session. Check Hub pairing status and try again.'));
        }
      }
    } catch {
      if (!controller.signal.aborted) {
        setError(t('Failed to share session. Check Hub pairing status and try again.'));
      }
    } finally {
      activeRef.current = null;
      if (!controller.signal.aborted) setBusy(false);
    }
  };

  const node = (
    <dialog
      ref={dialogRef}
      className="action-dialog max-w-md rounded-2xl border border-slate-200/90 bg-white/95 p-4 text-slate-900 shadow-2xl backdrop:bg-slate-950/35 dark:border-slate-700/80 dark:bg-slate-900/95 dark:text-slate-100"
      aria-labelledby="quick-share-title"
      onCancel={event => {
        event.preventDefault();
        if (!busy) onClose();
      }}
      onClick={event => {
        if (event.target === dialogRef.current && !busy) onClose();
      }}
    >
      <form onSubmit={e => void submit(e)} className="space-y-3.5">
        <div className="flex items-start justify-between gap-2">
          <div className="flex min-w-0 items-center gap-2">
            <span className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-xl bg-blue-50 text-blue-600 dark:bg-blue-950/60 dark:text-blue-300">
              <Share2 size={16} aria-hidden="true" />
            </span>
            <div className="min-w-0">
              <h2 id="quick-share-title" className="text-sm font-bold leading-snug">{t('Share to Hub')}</h2>
              <p className="truncate text-xs text-slate-500 dark:text-slate-400">
                {subtitle ?? (candidateSessions.length === 1 ? displayTitle(candidateSessions[0]!) : `${t('Sessions')} (${selectedSessions.length}/${candidateSessions.length})`)}
              </p>
            </div>
          </div>
          <button
            type="button"
            aria-label={t('Close')}
            disabled={busy}
            onClick={onClose}
            className="rounded-lg p-1 text-slate-400 hover:bg-slate-100 hover:text-slate-700 dark:hover:bg-slate-800 dark:hover:text-slate-200"
          >
            <X size={16} />
          </button>
        </div>

        {loading ? (
          <p role="status" className="text-xs text-slate-500 dark:text-slate-400">{t('Loading…')}</p>
        ) : recipients.length === 0 ? (
          <p role="status" className="rounded-xl border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-800 dark:border-amber-900/60 dark:bg-amber-950/40 dark:text-amber-200">
            {t('No paired recipient Hubs yet. Pair a Hub under Management → Sharing first.')}
          </p>
        ) : successTarget ? (
          <p role="status" className="rounded-xl border border-emerald-200 bg-emerald-50 px-3 py-2 text-xs font-medium text-emerald-800 dark:border-emerald-900/60 dark:bg-emerald-950/40 dark:text-emerald-200">
            {t('Shared with {target}. They can accept it from their inbox.', { target: targetLabel })}
            {isMulti ? ` (${sharedCount}/${selectedSessions.length})` : ''}
          </p>
        ) : (
          <>
            {isMulti && (
              <div className="space-y-1.5">
                <span className="block text-xs font-semibold text-slate-600 dark:text-slate-300">
                  {t('Sessions')} ({selectedSessions.length}/{candidateSessions.length})
                </span>
                <div className="max-h-36 space-y-1 overflow-y-auto rounded-xl border border-slate-200 bg-slate-50/70 p-2 dark:border-slate-700 dark:bg-slate-800/60">
                  {candidateSessions.slice(0, 32).map(item => {
                    const checked = checkedKeys.has(item.sessionKey);
                    return (
                      <label key={item.sessionKey} className="flex cursor-pointer items-center gap-2 rounded px-1 py-0.5 text-xs hover:bg-slate-200/50 dark:hover:bg-slate-700/50">
                        <input
                          type="checkbox"
                          name={`quick-share-session-${item.sessionKey}`}
                          checked={checked}
                          onChange={() => {
                            setCheckedKeys(prev => {
                              const next = new Set(prev);
                              if (next.has(item.sessionKey)) next.delete(item.sessionKey);
                              else next.add(item.sessionKey);
                              return next;
                            });
                          }}
                          className="h-3.5 w-3.5 rounded border-slate-300 text-blue-600 focus:ring-blue-500"
                        />
                        <span className="truncate">{displayTitle(item)}</span>
                      </label>
                    );
                  })}
                </div>
              </div>
            )}
            <div className="space-y-1.5">
              <span className="block text-xs font-semibold text-slate-600 dark:text-slate-300">{t('Target Hub')}</span>
              {recipients.length === 1 ? (
                <div className="rounded-xl border border-slate-200 bg-slate-50 px-3 py-2 text-xs font-medium dark:border-slate-700 dark:bg-slate-800/70">
                  {targetLabel}
                </div>
              ) : (
                <select
                  name="quick-share-target-hub"
                  aria-label={t('Target Hub')}
                  value={binding}
                  onChange={e => setBinding(e.target.value)}
                  className="min-h-9 w-full rounded-xl border border-slate-200 bg-white px-2.5 text-xs dark:border-slate-700 dark:bg-slate-800"
                >
                  {recipients.map(r => (
                    <option key={r.binding} value={r.binding}>{r.label || r.binding}</option>
                  ))}
                </select>
              )}
            </div>

            <div className="space-y-1.5">
              <span className="block text-xs font-semibold text-slate-600 dark:text-slate-300">{t('Duration')}</span>
              <div className="flex flex-wrap gap-1.5">
                {DURATION_OPTIONS.map(opt => (
                  <button
                    key={opt.hours}
                    type="button"
                    aria-pressed={hours === opt.hours}
                    onClick={() => setHours(opt.hours)}
                    className={hours === opt.hours
                      ? 'rounded-lg border border-blue-500 bg-blue-600 px-2.5 py-1 text-xs font-semibold text-white'
                      : 'rounded-lg border border-slate-200 bg-white px-2.5 py-1 text-xs font-medium text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200 dark:hover:bg-slate-700'}
                  >
                    {t(opt.labelKey)}
                  </button>
                ))}
              </div>
            </div>

            <label className="flex cursor-pointer items-center gap-2 text-xs text-slate-700 dark:text-slate-200">
              <input
                type="checkbox"
                name="quick-share-allow-collab"
                checked={allowCollab}
                onChange={e => setAllowCollab(e.target.checked)}
                className="h-4 w-4 rounded border-slate-300 text-blue-600 focus:ring-blue-500"
              />
              <span>{t('Allow collaborator to send messages')}</span>
            </label>
          </>
        )}

        {error && (
          <p role="alert" className="rounded-xl border border-red-200 bg-red-50 px-3 py-2 text-xs font-medium text-red-700 dark:border-red-900/60 dark:bg-red-950/40 dark:text-red-300">
            {error}
          </p>
        )}

        <div className="flex items-center justify-end gap-2 pt-1">
          <Button type="button" size="sm" variant="secondary" disabled={busy} onClick={onClose}>
            {t(successTarget || recipients.length === 0 ? 'Close' : 'Cancel')}
          </Button>
          {!loading && recipients.length > 0 && !successTarget && (
            <Button type="submit" size="sm" disabled={busy || !selected || selectedSessions.length === 0}>
              <Share2 size={14} aria-hidden="true" />
              <span>{busy ? '…' : t('Share now')}</span>
            </Button>
          )}
        </div>
      </form>
    </dialog>
  );

  return createPortal(node, document.body);
}
