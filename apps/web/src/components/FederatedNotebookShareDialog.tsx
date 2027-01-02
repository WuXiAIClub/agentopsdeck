import { useCallback, useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { Share2, Trash2, X } from 'lucide-react';
import type { FederatedNotebookGrant, NotebookShareScope } from '@agentopsdeck/shared';
import { openMountedSessions } from '../api';
import { federatedNotebooksApi } from '../lib/federated-notebooks';
import { useI18n } from '../lib/i18n';
import { Button } from './ui/button';
import { Badge } from './ui/badge';

type RecipientOption = { binding: string; hub: string; subject: string; label?: string };

export default function FederatedNotebookShareDialog({
  notebookId,
  title,
  onClose,
}: {
  notebookId: string;
  title: string;
  onClose: () => void;
}) {
  const { t } = useI18n();
  const [recipients, setRecipients] = useState<RecipientOption[]>([]);
  const [grants, setGrants] = useState<FederatedNotebookGrant[]>([]);
  const [binding, setBinding] = useState('');
  const [scope, setScope] = useState<NotebookShareScope>('read');
  const [includeArchive, setIncludeArchive] = useState(false);
  const [hours, setHours] = useState<number>(0);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  const load = useCallback(async (signal?: AbortSignal) => {
    setLoading(true);
    setError('');
    try {
      const [settings, grantsRes] = await Promise.all([
        openMountedSessions(true).then(client => client.settings(signal ?? new AbortController().signal)),
        federatedNotebooksApi.listGrants(signal),
      ]);
      if (signal?.aborted) return;
      const list: RecipientOption[] = settings.recipients.map(r => ({
        binding: r.binding,
        hub: r.hub,
        subject: r.subject,
        ...(r.label ? { label: r.label } : {}),
      }));
      setRecipients(list);
      setBinding(prev => prev && list.some(r => r.binding === prev) ? prev : (list[0]?.binding ?? ''));
      setGrants(grantsRes.grants.filter(g => g.kind === 'hub' && g.targetId === notebookId && g.state !== 'retired'));
    } catch {
      if (!signal?.aborted) setError(t('Could not load notebook sharing settings.'));
    } finally {
      if (!signal?.aborted) setLoading(false);
    }
  }, [notebookId, t]);

  useEffect(() => {
    const controller = new AbortController();
    void load(controller.signal);
    return () => controller.abort();
  }, [load]);

  const handleOffer = async () => {
    if (!binding || busy) return;
    setBusy(true);
    setError('');
    setNotice('');
    try {
      await federatedNotebooksApi.offerNotebook({
        binding,
        kind: 'hub',
        targetId: notebookId,
        title,
        scope,
        includeArchive,
        hours,
      });
      setNotice(t('Notebook invitation sent.'));
      await load();
    } catch {
      setError(t('Could not share this notebook.'));
    } finally {
      setBusy(false);
    }
  };

  const handleToggleScope = async (grant: FederatedNotebookGrant) => {
    if (busy) return;
    setBusy(true);
    setError('');
    setNotice('');
    try {
      await federatedNotebooksApi.setPolicy(grant.binding, grant.id, {
        expectedPolicyVersion: grant.policyVersion,
        scope: grant.scope === 'edit' ? 'read' : 'edit',
      });
      await load();
    } catch {
      setError(t('Could not update notebook permission.'));
    } finally {
      setBusy(false);
    }
  };

  const handleRevoke = async (grant: FederatedNotebookGrant) => {
    if (busy) return;
    setBusy(true);
    setError('');
    setNotice('');
    try {
      await federatedNotebooksApi.revokeGrant(grant.binding, grant.id);
      await load();
    } catch {
      setError(t('Could not revoke notebook share.'));
    } finally {
      setBusy(false);
    }
  };

  return createPortal(
    <div
      className="fixed inset-0 z-[220] flex items-center justify-center bg-slate-950/50 p-4 backdrop-blur-xs"
      role="presentation"
      onMouseDown={(event) => { if (event.target === event.currentTarget) onClose(); }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label={t('Share notebook to Hub')}
        className="flex max-h-[82vh] w-full max-w-lg flex-col overflow-hidden rounded-2xl border border-slate-200/80 bg-white shadow-2xl dark:border-slate-700 dark:bg-slate-900"
      >
        <header className="flex items-start justify-between gap-3 border-b border-slate-200/75 px-4 py-3 dark:border-slate-700/75">
          <div className="flex min-w-0 items-center gap-2.5">
            <span className="grid h-8 w-8 shrink-0 place-items-center rounded-xl bg-blue-600/12 text-blue-600 dark:bg-blue-500/20 dark:text-blue-300" aria-hidden="true">
              <Share2 size={15} />
            </span>
            <div className="min-w-0">
              <h3 className="truncate text-sm font-black text-slate-950 dark:text-slate-100">{t('Share notebook to Hub')}</h3>
              <p className="truncate text-xs text-slate-500 dark:text-slate-400">{title}</p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label={t('Close')}
            className="grid h-7 w-7 place-items-center rounded-lg text-slate-500 transition hover:bg-slate-100 hover:text-slate-800 dark:text-slate-400 dark:hover:bg-slate-800"
          >
            <X size={15} />
          </button>
        </header>

        <div className="min-h-0 flex-1 space-y-4 overflow-y-auto px-4 py-4 text-xs">
          {error ? <p role="alert" className="rounded-xl border border-rose-200 bg-rose-50 px-3 py-2 text-rose-700 dark:border-rose-500/40 dark:bg-rose-950/40 dark:text-rose-300">{error}</p> : null}
          {notice ? <p role="status" className="rounded-xl border border-emerald-200 bg-emerald-50 px-3 py-2 text-emerald-700 dark:border-emerald-500/40 dark:bg-emerald-950/40 dark:text-emerald-300">{notice}</p> : null}

          {loading ? (
            <p className="py-4 text-center text-slate-500">{t('Loading…')}</p>
          ) : recipients.length === 0 ? (
            <p className="rounded-xl border border-dashed border-slate-200 bg-slate-50/70 px-3 py-4 text-center text-slate-500 dark:border-slate-700 dark:bg-slate-800/40">
              {t('No paired recipient Hubs configured yet.')}
            </p>
          ) : (
            <div className="space-y-3 rounded-xl border border-slate-200/80 bg-slate-50/60 p-3 dark:border-slate-700 dark:bg-slate-800/40">
              <label className="block space-y-1">
                <span className="font-bold text-slate-700 dark:text-slate-200">{t('Recipient Hub')}</span>
                <select
                  name="notebook-share-binding"
                  value={binding}
                  onChange={(event) => setBinding(event.target.value)}
                  className="h-8 w-full rounded-lg border border-slate-200 bg-white px-2 text-xs text-slate-900 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-100"
                >
                  {recipients.map(r => (
                    <option key={r.binding} value={r.binding}>
                      {r.label ? `${r.label} (${r.binding})` : r.binding}
                    </option>
                  ))}
                </select>
              </label>

              <div className="grid grid-cols-2 gap-2.5">
                <label className="block space-y-1">
                  <span className="font-bold text-slate-700 dark:text-slate-200">{t('Permission')}</span>
                  <select
                    name="notebook-share-scope"
                    value={scope}
                    onChange={(event) => setScope(event.target.value === 'edit' ? 'edit' : 'read')}
                    className="h-8 w-full rounded-lg border border-slate-200 bg-white px-2 text-xs text-slate-900 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-100"
                  >
                    <option value="read">{t('Read-only')}</option>
                    <option value="edit">{t('Editable')}</option>
                  </select>
                </label>

                <label className="block space-y-1">
                  <span className="font-bold text-slate-700 dark:text-slate-200">{t('Duration')}</span>
                  <select
                    name="notebook-share-hours"
                    value={String(hours)}
                    onChange={(event) => setHours(Number(event.target.value))}
                    className="h-8 w-full rounded-lg border border-slate-200 bg-white px-2 text-xs text-slate-900 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-100"
                  >
                    <option value="0">{t('Permanent')}</option>
                    <option value="24">{t('24 hours')}</option>
                    <option value="168">{t('7 days')}</option>
                    <option value="720">{t('30 days')}</option>
                  </select>
                </label>
              </div>

              <label className="flex items-center gap-2 text-slate-700 dark:text-slate-200">
                <input
                  type="checkbox"
                  name="notebook-share-archive"
                  checked={includeArchive}
                  onChange={(event) => setIncludeArchive(event.target.checked)}
                  className="rounded border-slate-300"
                />
                <span>{t('Include archive notes')}</span>
              </label>

              <div className="flex justify-end">
                <Button size="sm" disabled={busy || !binding} onClick={() => void handleOffer()}>
                  <Share2 size={13} />
                  {t('Send invitation')}
                </Button>
              </div>
            </div>
          )}

          {grants.length > 0 ? (
            <div className="space-y-2">
              <h4 className="font-black uppercase tracking-[0.12em] text-slate-500">{t('Active notebook shares')}</h4>
              <div className="space-y-1.5">
                {grants.map(grant => (
                  <div
                    key={grant.id}
                    className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-slate-200/80 bg-white px-3 py-2 dark:border-slate-700 dark:bg-slate-800/60"
                  >
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <strong className="truncate text-slate-900 dark:text-slate-100">{grant.binding}</strong>
                        <Badge variant={grant.scope === 'edit' ? 'accent' : 'muted'} className="px-1.5 py-0 text-[10px]">
                          {t(grant.scope === 'edit' ? 'Editable' : 'Read-only')}
                        </Badge>
                        <Badge variant="muted" className="px-1.5 py-0 text-[10px]">
                          {grant.state === 'accepted' ? t('Accepted') : t('Pending acceptance')}
                        </Badge>
                      </div>
                      <p className="mt-0.5 text-[11px] text-slate-500">
                        {grant.includeArchive ? t('Includes archive') : t('Hot notes only')}
                      </p>
                    </div>
                    <div className="flex items-center gap-1.5">
                      <Button size="sm" variant="secondary" disabled={busy} onClick={() => void handleToggleScope(grant)}>
                        {t(grant.scope === 'edit' ? 'Make read-only' : 'Allow edit')}
                      </Button>
                      <Button size="sm" variant="secondary" disabled={busy} onClick={() => void handleRevoke(grant)} aria-label={t('Revoke')}>
                        <Trash2 size={13} />
                      </Button>
                    </div>
                  </div>
                ))}
              </div>
            </div>
          ) : null}
        </div>
      </div>
    </div>,
    document.body,
  );
}
