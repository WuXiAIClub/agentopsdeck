import { useCallback, useEffect, useRef, useState } from 'react';
import { Archive, Cloud, CloudOff, Lock, RefreshCcw, Save } from 'lucide-react';
import type { FederatedNotebookMount, FederatedNotebookSnapshot, NotebookMergeResult } from '@agentopsdeck/shared';
import { recoveryScope } from '../api';
import {
  federatedNotebooksApi,
  purgeFederatedNotebookState,
  readCachedFederatedNotebook,
  readFederatedNotebookDraft,
  removeFederatedNotebookDraft,
  saveFederatedNotebookWithMerge,
  writeCachedFederatedNotebook,
  writeFederatedNotebookDraft,
} from '../lib/federated-notebooks';
import { useI18n } from '../lib/i18n';
import { formatAgo } from '../lib/session-utils';
import { Badge } from './ui/badge';
import { Button } from './ui/button';

type SyncStatus = 'loading' | 'synced' | 'saving' | 'offline' | 'conflict' | 'revoked';

export default function FederatedNotebookView({
  mount,
  onRevoked,
}: {
  mount: FederatedNotebookMount;
  onRevoked?: () => void;
}) {
  const { t } = useI18n();
  const scope = recoveryScope() ?? '';
  const [snapshot, setSnapshot] = useState<FederatedNotebookSnapshot | null>(() => (
    readCachedFederatedNotebook(scope, mount.mountId)?.snapshot ?? null
  ));
  const [cachedAt, setCachedAt] = useState<number | null>(() => (
    readCachedFederatedNotebook(scope, mount.mountId)?.cachedAt ?? null
  ));
  const [text, setText] = useState<string>(() => {
    const draft = readFederatedNotebookDraft(scope, mount.mountId);
    if (draft) return draft.text;
    return readCachedFederatedNotebook(scope, mount.mountId)?.snapshot.text ?? '';
  });
  const [baseText, setBaseText] = useState<string>(() => {
    const draft = readFederatedNotebookDraft(scope, mount.mountId);
    if (draft) return draft.baseText;
    return readCachedFederatedNotebook(scope, mount.mountId)?.snapshot.text ?? '';
  });
  const [status, setStatus] = useState<SyncStatus>(() => (
    readCachedFederatedNotebook(scope, mount.mountId) ? 'synced' : 'loading'
  ));
  const [notice, setNotice] = useState('');
  const [conflict, setConflict] = useState<{ current: FederatedNotebookSnapshot; merge: NotebookMergeResult } | null>(null);
  const [archiveOpen, setArchiveOpen] = useState(false);
  const [archiveText, setArchiveText] = useState<string | null>(null);
  const [archiveLoading, setArchiveLoading] = useState(false);
  const dirtyRef = useRef(false);
  const snapshotRef = useRef<FederatedNotebookSnapshot | null>(snapshot);
  snapshotRef.current = snapshot;
  const textRef = useRef(text);
  textRef.current = text;
  const baseTextRef = useRef(baseText);
  baseTextRef.current = baseText;

  const isEditable = (snapshot?.scope ?? mount.scope) === 'edit' && status !== 'offline' && status !== 'revoked';
  const includeArchive = snapshot?.includeArchive ?? mount.includeArchive;
  const title = snapshot?.title || mount.title || t('Shared notebook');

  const handleRevoke = useCallback(() => {
    purgeFederatedNotebookState(scope, mount.mountId);
    setStatus('revoked');
    setConflict(null);
    dirtyRef.current = false;
    onRevoked?.();
  }, [mount.mountId, onRevoked, scope]);

  const applyRemoteSnapshot = useCallback((next: FederatedNotebookSnapshot, forceOverwriteText = false) => {
    writeCachedFederatedNotebook(scope, mount.mountId, next);
    setSnapshot(next);
    setCachedAt(Date.now());
    if (forceOverwriteText || !dirtyRef.current) {
      setText(next.text);
      setBaseText(next.text);
      dirtyRef.current = false;
      removeFederatedNotebookDraft(scope, mount.mountId);
      setConflict(null);
    }
    setStatus(prev => (prev === 'saving' || prev === 'conflict') && !forceOverwriteText ? prev : 'synced');
  }, [mount.mountId, scope]);

  const pullSnapshot = useCallback(async (signal?: AbortSignal) => {
    try {
      const res = await federatedNotebooksApi.snapshot(mount.mountId, snapshotRef.current?.etag, signal);
      if (signal?.aborted) return;
      if (res.status === 404 || res.status === 403) {
        handleRevoke();
        return;
      }
      if (res.status === 304) {
        setStatus(prev => (prev === 'offline' || prev === 'loading' ? 'synced' : prev));
        return;
      }
      if (res.status === 200) {
        applyRemoteSnapshot(res.snapshot);
        return;
      }
      setStatus(snapshotRef.current ? 'offline' : 'offline');
    } catch {
      if (!signal?.aborted) setStatus('offline');
    }
  }, [applyRemoteSnapshot, handleRevoke, mount.mountId]);

  useEffect(() => {
    const draft = readFederatedNotebookDraft(scope, mount.mountId);
    dirtyRef.current = Boolean(draft && draft.text !== draft.baseText);
    const controller = new AbortController();
    let pollTimer: ReturnType<typeof setInterval> | undefined;

    void pullSnapshot(controller.signal);

    const startPolling = () => {
      if (pollTimer || controller.signal.aborted) return;
      pollTimer = setInterval(() => {
        void pullSnapshot(controller.signal);
      }, 15_000);
    };
    const stopPolling = () => {
      if (pollTimer) {
        clearInterval(pollTimer);
        pollTimer = undefined;
      }
    };

    void (async () => {
      while (!controller.signal.aborted) {
        const result = await federatedNotebooksApi.stream(
          mount.mountId,
          snapshotRef.current?.etag,
          (evt) => {
            if (evt.type === 'update') {
              stopPolling();
              applyRemoteSnapshot(evt.snapshot);
            } else if (evt.type === 'status') {
              stopPolling();
              setStatus(prev => (prev === 'offline' || prev === 'loading' ? 'synced' : prev));
            } else if (evt.type === 'scope') {
              stopPolling();
              setSnapshot(prev => prev ? {
                ...prev,
                scope: evt.scope,
                includeArchive: evt.includeArchive,
                policyVersion: evt.policyVersion,
              } : prev);
              if (evt.scope === 'read') {
                setNotice(t('Permission changed to read-only.'));
              }
            } else if (evt.type === 'revoked') {
              stopPolling();
              handleRevoke();
            }
          },
          controller.signal,
        );
        if (controller.signal.aborted) break;
        if (result === 'revoked') {
          handleRevoke();
          break;
        }
        setStatus('offline');
        startPolling();
        await new Promise(resolve => setTimeout(resolve, 10_000));
      }
    })();

    return () => {
      controller.abort();
      if (pollTimer) clearInterval(pollTimer);
    };
  }, [applyRemoteSnapshot, handleRevoke, mount.mountId, pullSnapshot, scope, t]);

  const handleEdit = (nextText: string) => {
    setText(nextText);
    const current = snapshotRef.current;
    if (!current) return;
    dirtyRef.current = nextText !== baseTextRef.current;
    if (dirtyRef.current) {
      writeFederatedNotebookDraft(scope, mount.mountId, {
        baseText: baseTextRef.current,
        text: nextText,
        revision: current.revision,
        policyVersion: current.policyVersion,
        updatedAt: Date.now(),
      });
    } else {
      removeFederatedNotebookDraft(scope, mount.mountId);
    }
  };

  const handleSave = async (overrideSnapshot?: FederatedNotebookSnapshot) => {
    const current = overrideSnapshot ?? snapshotRef.current;
    if (!current || (current.scope !== 'edit') || status === 'offline' || status === 'revoked' || status === 'saving') return;
    setStatus('saving');
    setNotice('');
    try {
      const outcome = await saveFederatedNotebookWithMerge(
        {
          baseText: overrideSnapshot ? overrideSnapshot.text : baseTextRef.current,
          localText: textRef.current,
          expectedRevision: current.revision,
          policyVersion: current.policyVersion,
        },
        (input) => federatedNotebooksApi.putSnapshot(mount.mountId, input),
      );
      if (outcome.status === 'saved') {
        applyRemoteSnapshot(outcome.snapshot, true);
        if (outcome.autoMerged) setNotice(t('Merged remote changes automatically.'));
      } else if (outcome.status === 'conflict') {
        setSnapshot(outcome.current);
        writeCachedFederatedNotebook(scope, mount.mountId, outcome.current);
        setConflict({ current: outcome.current, merge: outcome.merge });
        setStatus('conflict');
      } else if (outcome.status === 'forbidden') {
        // Publisher downgraded write permission to read-only; preserve local cache and refresh state.
        setConflict(null);
        setStatus('synced');
        setNotice(t('Permission changed to read-only.'));
        void pullSnapshot();
      } else if (outcome.status === 'revoked') {
        handleRevoke();
      } else {
        setStatus('offline');
        setNotice(t('Could not save right now. Your draft is preserved locally.'));
      }
    } catch {
      setStatus('offline');
      setNotice(t('Could not save right now. Your draft is preserved locally.'));
    }
  };

  const handleToggleArchive = async () => {
    if (archiveOpen) {
      setArchiveOpen(false);
      return;
    }
    setArchiveOpen(true);
    setArchiveLoading(true);
    try {
      const doc = await federatedNotebooksApi.archive(mount.mountId);
      setArchiveText(doc.text);
    } catch {
      setArchiveText(null);
    } finally {
      setArchiveLoading(false);
    }
  };

  if (status === 'revoked') {
    return (
      <div className="flex flex-1 flex-col items-center justify-center gap-2 p-8 text-center">
        <Lock size={24} className="text-slate-400" />
        <h3 className="text-sm font-black text-slate-900 dark:text-slate-100">{t('Shared notebook revoked')}</h3>
        <p className="max-w-sm text-xs text-slate-500">
          {t('Access to this shared notebook was removed and its local cache has been cleared.')}
        </p>
      </div>
    );
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <header className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-slate-200/75 bg-white/90 px-4 py-3 dark:border-slate-700/75 dark:bg-slate-900/80 sm:px-5">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-1.5">
            <h3 className="truncate text-sm font-black text-slate-950 dark:text-slate-100 sm:text-base">{title}</h3>
            <Badge variant="muted" className="px-1.5 py-0 text-[10px]">
              {mount.publisherLabel || mount.publisher}
            </Badge>
            <Badge variant={(snapshot?.scope ?? mount.scope) === 'edit' ? 'accent' : 'muted'} className="px-1.5 py-0 text-[10px]">
              {t((snapshot?.scope ?? mount.scope) === 'edit' ? 'Editable' : 'Read-only')}
            </Badge>
            <Badge
              variant="muted"
              className={
                status === 'offline'
                  ? 'border-amber-300 bg-amber-50 px-1.5 py-0 text-[10px] text-amber-800'
                  : status === 'conflict'
                    ? 'border-rose-300 bg-rose-50 px-1.5 py-0 text-[10px] text-rose-700'
                    : 'border-emerald-200 bg-emerald-50 px-1.5 py-0 text-[10px] text-emerald-700'
              }
            >
              {status === 'offline' ? <CloudOff size={10} className="mr-1 inline" /> : <Cloud size={10} className="mr-1 inline" />}
              {t(
                status === 'saving' ? 'Saving…'
                  : status === 'offline' ? 'Offline · Cached snapshot'
                    : status === 'conflict' ? 'Conflict'
                      : status === 'loading' ? 'Loading…'
                        : 'Synced',
              )}
            </Badge>
          </div>
          {status === 'offline' && cachedAt ? (
            <p className="mt-0.5 text-[11px] text-amber-700">
              {t('Showing cached snapshot from {time}', { time: formatAgo(cachedAt) })}
            </p>
          ) : null}
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          {includeArchive ? (
            <Button size="sm" variant="secondary" onClick={() => void handleToggleArchive()}>
              <Archive size={13} />
              {t('Archive')}
            </Button>
          ) : null}
          <Button size="sm" variant="secondary" onClick={() => void pullSnapshot()}>
            <RefreshCcw size={13} />
            {t('Refresh')}
          </Button>
          {(snapshot?.scope ?? mount.scope) === 'edit' ? (
            <Button size="sm" disabled={!isEditable || status === 'saving'} onClick={() => void handleSave()}>
              <Save size={13} />
              {t('Save')}
            </Button>
          ) : null}
        </div>
      </header>

      {notice ? (
        <div role="status" className="shrink-0 border-b border-blue-200 bg-blue-50 px-4 py-2 text-xs text-blue-800 dark:border-blue-500/40 dark:bg-blue-950/40 dark:text-blue-200">
          {notice}
        </div>
      ) : null}

      {conflict ? (
        <div role="alert" className="shrink-0 space-y-2 border-b border-rose-200 bg-rose-50/90 px-4 py-3 text-xs text-rose-800 dark:border-rose-500/40 dark:bg-rose-950/40 dark:text-rose-200">
          <p className="font-bold">{t('Remote notebook changed while you were editing.')}</p>
          {conflict.merge.conflicts.length > 0 ? (
            <div className="max-h-40 space-y-1.5 overflow-auto rounded-xl border border-rose-200/80 bg-white/90 p-2 dark:border-rose-500/30 dark:bg-slate-900/70">
              {conflict.merge.conflicts.slice(0, 5).map(hunk => (
                <div key={hunk.index} className="grid gap-1.5 font-mono text-[11px] sm:grid-cols-2">
                  <div className="rounded-lg bg-amber-50 p-1.5 text-amber-900">
                    <span className="mb-0.5 block font-sans text-[10px] font-bold uppercase text-amber-700">{t('Your draft')}</span>
                    <pre className="whitespace-pre-wrap break-words">{hunk.local || '∅'}</pre>
                  </div>
                  <div className="rounded-lg bg-blue-50 p-1.5 text-blue-900">
                    <span className="mb-0.5 block font-sans text-[10px] font-bold uppercase text-blue-700">{t('Remote version')}</span>
                    <pre className="whitespace-pre-wrap break-words">{hunk.remote || '∅'}</pre>
                  </div>
                </div>
              ))}
            </div>
          ) : null}
          <div className="flex flex-wrap gap-2">
            <Button size="sm" variant="secondary" onClick={() => applyRemoteSnapshot(conflict.current, true)}>
              {t('Keep remote')}
            </Button>
            {conflict.current.scope === 'edit' ? (
              <Button
                size="sm"
                variant="secondary"
                onClick={() => {
                  const latest = conflict.current;
                  setBaseText(latest.text);
                  baseTextRef.current = latest.text;
                  setConflict(null);
                  void handleSave(latest);
                }}
              >
                {t('Overwrite remote')}
              </Button>
            ) : null}
          </div>
        </div>
      ) : null}

      <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto p-4 sm:p-5">
        <textarea
          name="federated-notebook-body"
          value={text}
          readOnly={!isEditable}
          onChange={(event) => handleEdit(event.target.value)}
          placeholder={t('Empty shared notebook.')}
          className="min-h-[280px] flex-1 resize-none rounded-2xl border border-slate-200/90 bg-white/95 p-4 font-mono text-xs leading-relaxed text-slate-900 outline-none focus:border-blue-400 read-only:bg-slate-50/80 read-only:text-slate-700 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-100"
        />

        {archiveOpen ? (
          <section className="rounded-2xl border border-slate-200/80 bg-slate-50/70 p-3 dark:border-slate-700 dark:bg-slate-800/50">
            <h4 className="mb-2 text-[11px] font-black uppercase tracking-[0.12em] text-slate-500">{t('Archive')}</h4>
            {archiveLoading ? (
              <p className="text-xs text-slate-500">{t('Loading…')}</p>
            ) : (
              <pre className="max-h-60 overflow-auto whitespace-pre-wrap font-mono text-xs text-slate-700 dark:text-slate-300">
                {archiveText || t('Archive is empty.')}
              </pre>
            )}
          </section>
        ) : null}
      </div>
    </div>
  );
}
