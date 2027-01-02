import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Layers, Link2, MessageSquare, RefreshCw, Search, StickyNote, X } from 'lucide-react';
import type { FederatedNotebookMount } from '@agentopsdeck/shared';
import { json, openMountedSessions, recoveryScope } from '../api';
import { federatedNotebooksApi } from '../lib/federated-notebooks';
import { translate, useI18n, type TranslationKey } from '../lib/i18n';
import type { MountedSession } from '../lib/mounted-sessions';
import { buildPaneFromSharedSlot, sharedCardMetaInfo, type SharedCardMeta, type SharedShape } from '../lib/shared-layout';
import { paneKey, type Pane, type PaneFederation, type SessionPane } from '../lib/workspace-layout';
import { Button } from './ui/button';
import { Badge } from './ui/badge';

type IncomingLayout = {
  id: string;
  revision: number;
  name?: string;
  content: SharedShape;
  pendingInvitations?: string[];
};
type DirectoryResponse = {
  incoming: { binding: string; label?: string; offline?: boolean; layouts: IncomingLayout[] }[];
};
type RawCatalog = {
  incoming: DirectoryResponse['incoming'];
  mounts: MountedSession[];
  notebooks: FederatedNotebookMount[];
};

type CatalogEntry = {
  key: string;
  dedupeKey: string;
  binding: string;
  publisherLabel: string;
  layoutName?: string;
  layoutId?: string;
  title: string;
  kindLabel: string;
  isVirtualGroup: boolean;
  memberCount: number;
  pendingInvitations: string[];
  slot: SharedShape['slots'][number];
  federation: PaneFederation;
  existingPaneKey: string;
  isMountedChat: boolean;
};

const FED_BASE = '/api/hub/v1/federation';

const KIND_LABELS: Record<string, TranslationKey> = {
  'session-hub': 'Multi-session switcher',
  'antigravity-quota': 'Antigravity account quota',
  'git-repo-status': 'Git repository status',
  'terminal': 'Connector terminal',
  'notebook': 'Global notebook',
  'taskboard': 'Task board · Preview',
  'card-stack': 'Card Stack',
  'notebook-group': 'Notebook Group',
  'dashboard': 'Workspace overview · Preview',
  'research': 'Search and sources · Preview',
  'docker': 'Docker & Sandboxes',
  'mounted-chat': 'Mounted chat',
};

export function AddFederatedCardDialog({
  scope,
  existingPanes,
  capacityFull,
  onAddPane,
  onClose,
}: {
  scope: string;
  existingPanes: Pane[];
  capacityFull: boolean;
  onAddPane: (pane: Exclude<Pane, SessionPane>) => boolean;
  onClose: () => void;
}) {
  const { locale, t } = useI18n();
  const [catalog, setCatalog] = useState<RawCatalog | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [query, setQuery] = useState('');
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [refreshTick, setRefreshTick] = useState(0);
  const localeRef = useRef(locale);
  localeRef.current = locale;

  const existingKeys = useMemo(() => new Set(existingPanes.map(paneKey)), [existingPanes]);

  const loadCatalog = useCallback(async (signal: AbortSignal) => {
    setLoading(true);
    setError('');
    try {
      const [layoutsResult, mountsResult, notebooksResult] = await Promise.allSettled([
        json<DirectoryResponse>(`${FED_BASE}/layouts`, { signal, cache: 'no-store', timeoutMs: 8000 }),
        openMountedSessions(true).then(client => client.directory(signal, undefined, '', false)),
        federatedNotebooksApi.listMounts(signal),
      ]);
      if (signal.aborted || recoveryScope() !== scope) return;

      const layoutsOk = layoutsResult.status === 'fulfilled';
      const mountsOk = mountsResult.status === 'fulfilled';
      const notebooksOk = notebooksResult.status === 'fulfilled';
      if (!layoutsOk && !mountsOk && !notebooksOk) {
        setError(translate('Could not load shared cards. Try refreshing.', localeRef.current));
        setCatalog(prev => prev ?? { incoming: [], mounts: [], notebooks: [] });
        return;
      }

      setCatalog(prev => ({
        incoming: layoutsOk ? (layoutsResult.value.incoming ?? []) : (prev?.incoming ?? []),
        mounts: mountsOk ? (mountsResult.value.sessions ?? []) : (prev?.mounts ?? []),
        notebooks: notebooksOk ? (notebooksResult.value.notebooks ?? []) : (prev?.notebooks ?? []),
      }));
    } catch {
      if (!signal.aborted && recoveryScope() === scope) {
        setError(translate('Could not load shared cards. Try refreshing.', localeRef.current));
      }
    } finally {
      if (!signal.aborted && recoveryScope() === scope) setLoading(false);
    }
  }, [scope]);

  const entries = useMemo<CatalogEntry[]>(() => {
    if (!catalog) return [];
    const collected = new Map<string, CatalogEntry>();
    const tr = (key: TranslationKey, params?: Record<string, string | number>) => translate(key, locale, params);

    for (const source of catalog.incoming) {
      const fed: PaneFederation = {
        binding: source.binding,
        ...(source.label ? { publisherLabel: source.label } : {}),
      };
      const publisherLabel = source.label || source.binding;
      for (const layout of source.layouts ?? []) {
        const layoutName = layout.name || undefined;
        const pendingInvitations = Array.isArray(layout.pendingInvitations) ? layout.pendingInvitations : [];
        for (const slot of layout.content?.slots ?? []) {
          if (slot.card) {
            const card: SharedCardMeta = slot.card;
            const info = sharedCardMetaInfo(card);
            const kindKey = KIND_LABELS[card.kind];
            const kindLabel = kindKey ? tr(kindKey) : card.kind;
            const title = info.title || kindLabel;
            const dedupeKey = `card:${source.binding}:${card.kind}:${card.target ?? ''}:${card.resourceId}`;
            const candidateKey = card.kind === 'notebook'
              ? `\u0000fed:${source.binding}:notebook:${JSON.stringify([card.target ?? 'hub', card.resourceId])}`
              : `\u0000fed:${source.binding}:${card.kind}:${card.resourceId}`;
            if (!collected.has(dedupeKey)) {
              collected.set(dedupeKey, {
                key: `${dedupeKey}:${layout.id}`,
                dedupeKey,
                binding: source.binding,
                publisherLabel,
                ...(layoutName ? { layoutName } : {}),
                layoutId: layout.id,
                title,
                kindLabel,
                isVirtualGroup: info.isVirtualGroup,
                memberCount: info.memberCount,
                pendingInvitations: [],
                slot,
                federation: fed,
                existingPaneKey: candidateKey,
                isMountedChat: false,
              });
            }
          } else if (slot.ref) {
            const dedupeKey = `mount:${slot.ref}`;
            const candidateKey = `\u0000mounted-chat:${slot.ref}`;
            if (!collected.has(dedupeKey)) {
              collected.set(dedupeKey, {
                key: `${dedupeKey}:${layout.id}`,
                dedupeKey,
                binding: source.binding,
                publisherLabel,
                ...(layoutName ? { layoutName } : {}),
                layoutId: layout.id,
                title: layoutName || tr('Mounted chat'),
                kindLabel: tr('Mounted chat'),
                isVirtualGroup: false,
                memberCount: 0,
                pendingInvitations,
                slot,
                federation: fed,
                existingPaneKey: candidateKey,
                isMountedChat: true,
              });
            }
          }
        }
      }
    }

    for (const session of catalog.mounts) {
      const dedupeKey = `mount:${session.mountId}`;
      const existing = collected.get(dedupeKey);
      const title = session.title || session.label || tr('Mounted chat');
      if (existing) {
        existing.title = title;
        existing.pendingInvitations = [];
      } else {
        collected.set(dedupeKey, {
          key: dedupeKey,
          dedupeKey,
          binding: session.publisherLabel || 'mounted',
          publisherLabel: session.publisherLabel || tr('Mounted chat'),
          title,
          kindLabel: session.runtime ? `${tr('Mounted chat')} · ${session.runtime}` : tr('Mounted chat'),
          isVirtualGroup: false,
          memberCount: 0,
          pendingInvitations: [],
          slot: { ref: session.mountId, floating: null, frame: null },
          federation: { binding: session.publisherLabel || 'mounted' },
          existingPaneKey: `\u0000mounted-chat:${session.mountId}`,
          isMountedChat: true,
        });
      }
    }

    return [...collected.values()];
  }, [catalog, locale]);

  useEffect(() => {
    const controller = new AbortController();
    void loadCatalog(controller.signal);
    return () => controller.abort();
  }, [loadCatalog, refreshTick]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        onClose();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return entries;
    return entries.filter(item =>
      [item.title, item.kindLabel, item.publisherLabel, item.layoutName, item.binding]
        .filter(Boolean)
        .some(part => part!.toLowerCase().includes(q)),
    );
  }, [entries, query]);

  const grouped = useMemo(() => {
    const map = new Map<string, { label: string; items: CatalogEntry[] }>();
    for (const item of filtered) {
      const groupKey = item.publisherLabel;
      const existing = map.get(groupKey);
      if (existing) existing.items.push(item);
      else map.set(groupKey, { label: item.publisherLabel, items: [item] });
    }
    return [...map.values()];
  }, [filtered]);

  const handleAdd = async (entry: CatalogEntry) => {
    if (busyKey || recoveryScope() !== scope) return;
    setBusyKey(entry.key);
    setError('');
    try {
      let slot = entry.slot;
      if (entry.isMountedChat && entry.pendingInvitations.length > 0) {
        await Promise.all(entry.pendingInvitations.map(invId =>
          json(`${FED_BASE}/publishers/${encodeURIComponent(entry.binding)}/invitations/${invId}/accept`, {
            method: 'POST',
            timeoutMs: 10000,
          }),
        ));
        const refreshed = await json<DirectoryResponse>(`${FED_BASE}/layouts`, { cache: 'no-store', timeoutMs: 8000 });
        if (recoveryScope() !== scope) return;
        const src = refreshed.incoming.find(s => s.binding === entry.binding);
        const layout = src?.layouts.find(l => l.id === entry.layoutId);
        const updatedSlot = layout?.content?.slots?.find(s => s.ref === entry.slot.ref);
        if (updatedSlot) slot = updatedSlot;
      }

      const pane = buildPaneFromSharedSlot(slot, entry.federation, { includeFrame: false });
      if (pane.kind === 'session') return;
      const ok = onAddPane(pane as Exclude<Pane, SessionPane>);
      if (!ok) {
        setError(t('Workspace card limit reached.'));
        return;
      }
      onClose();
    } catch {
      setError(t('Could not add this shared card.'));
    } finally {
      setBusyKey(null);
    }
  };

  return createPortal(
    <div
      className="fixed inset-0 z-[220] flex items-center justify-center bg-slate-950/50 p-4 backdrop-blur-xs"
      role="presentation"
      onMouseDown={event => { if (event.target === event.currentTarget) onClose(); }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label={t('Add shared Hub card')}
        className="aod-cp-modal flex max-h-[82vh] w-full max-w-lg flex-col overflow-hidden rounded-2xl border border-slate-200/80 bg-white shadow-2xl dark:border-slate-700 dark:bg-slate-900"
      >
        <header className="flex items-start justify-between gap-3 border-b border-slate-200/75 px-4 py-3 dark:border-slate-700/75">
          <div className="flex min-w-0 items-start gap-2.5">
            <span className="mt-0.5 grid h-8 w-8 shrink-0 place-items-center rounded-xl bg-blue-600/12 text-blue-600 dark:bg-blue-500/20 dark:text-blue-300" aria-hidden="true">
              <Link2 size={16} />
            </span>
            <div className="min-w-0">
              <h3 className="text-sm font-black tracking-[-0.02em] text-slate-950 dark:text-slate-100">
                {t('Add shared Hub card')}
              </h3>
              <p className="mt-0.5 text-xs text-slate-500 dark:text-slate-400">
                {t('Add a single card from a paired Hub without copying its full layout.')}
              </p>
            </div>
          </div>
          <div className="flex shrink-0 items-center gap-1">
            <button
              type="button"
              onClick={() => setRefreshTick(n => n + 1)}
              disabled={loading}
              aria-label={t('Refresh')}
              className="grid h-7 w-7 place-items-center rounded-lg text-slate-500 transition hover:bg-slate-100 hover:text-slate-800 disabled:opacity-50 dark:text-slate-400 dark:hover:bg-slate-800 dark:hover:text-slate-100"
            >
              <RefreshCw size={14} className={loading ? 'animate-spin' : ''} />
            </button>
            <button
              type="button"
              onClick={onClose}
              aria-label={t('Close')}
              className="grid h-7 w-7 place-items-center rounded-lg text-slate-500 transition hover:bg-slate-100 hover:text-slate-800 dark:text-slate-400 dark:hover:bg-slate-800 dark:hover:text-slate-100"
            >
              <X size={15} />
            </button>
          </div>
        </header>

        {entries.length >= 4 ? (
          <div className="border-b border-slate-200/70 px-4 py-2.5 dark:border-slate-700/70">
            <label className="relative flex items-center">
              <Search size={14} className="pointer-events-none absolute left-2.5 text-slate-400" aria-hidden="true" />
              <input
                type="search"
                name="federated-card-search"
                value={query}
                onChange={e => setQuery(e.target.value)}
                placeholder={t('Search shared cards…')}
                className="h-8 w-full rounded-lg border border-slate-200/90 bg-slate-50/70 pl-8 pr-3 text-xs text-slate-900 outline-none transition focus:border-blue-400 focus:bg-white dark:border-slate-700 dark:bg-slate-800/70 dark:text-slate-100 dark:focus:bg-slate-800"
              />
            </label>
          </div>
        ) : null}

        <div className="min-h-0 flex-1 space-y-3 overflow-y-auto px-4 py-3">
          {error ? (
            <p role="alert" className="rounded-xl border border-rose-200 bg-rose-50 px-3 py-2 text-xs text-rose-700 dark:border-rose-500/40 dark:bg-rose-950/40 dark:text-rose-300">
              {error}
            </p>
          ) : null}

          {loading && catalog === null ? (
            <p role="status" className="py-8 text-center text-xs text-slate-500 dark:text-slate-400">
              {t('Loading…')}
            </p>
          ) : !grouped.length ? (
            <p className="rounded-xl border border-dashed border-slate-200/80 bg-slate-50/50 px-4 py-8 text-center text-xs text-slate-500 dark:border-slate-700 dark:bg-slate-800/40 dark:text-slate-400">
              {t('No shared cards available from paired Hubs yet.')}
            </p>
          ) : (
            grouped.map(group => (
              <section key={group.label} className="space-y-1.5">
                <h4 className="px-0.5 text-[11px] font-black uppercase tracking-[0.12em] text-slate-500 dark:text-slate-400">
                  {group.label}
                </h4>
                <div className="space-y-1.5">
                  {group.items.map(entry => {
                    const alreadyOpen = existingKeys.has(entry.existingPaneKey);
                    const isPending = entry.isMountedChat && entry.pendingInvitations.length > 0;
                    const isBusy = busyKey === entry.key;
                    return (
                      <div
                        key={entry.key}
                        className="flex items-center justify-between gap-3 rounded-xl border border-slate-200/75 bg-slate-50/60 px-3 py-2.5 dark:border-slate-700/75 dark:bg-slate-800/50"
                      >
                        <div className="flex min-w-0 items-center gap-2.5">
                          <span className="grid h-8 w-8 shrink-0 place-items-center rounded-lg bg-white text-slate-600 shadow-2xs ring-1 ring-slate-200/70 dark:bg-slate-900 dark:text-slate-300 dark:ring-slate-700" aria-hidden="true">
                            {entry.isMountedChat ? <MessageSquare size={15} /> : <Layers size={15} />}
                          </span>
                          <div className="min-w-0">
                            <div className="flex flex-wrap items-center gap-1.5">
                              <strong className="truncate text-xs font-bold text-slate-900 dark:text-slate-100">
                                {entry.title}
                              </strong>
                              {entry.isVirtualGroup ? (
                                <Badge variant="accent" className="px-1.5 py-0 text-[10px]">
                                  {t('Virtual group')}
                                  {entry.memberCount > 0 ? ` (${entry.memberCount})` : ''}
                                </Badge>
                              ) : null}
                              {isPending ? (
                                <Badge variant="muted" className="border-amber-300 bg-amber-50 px-1.5 py-0 text-[10px] text-amber-800 dark:border-amber-500/40 dark:bg-amber-950/50 dark:text-amber-300">
                                  {t('Pending acceptance')}
                                </Badge>
                              ) : null}
                              {alreadyOpen ? (
                                <Badge variant="muted" className="px-1.5 py-0 text-[10px]">
                                  {t('Already on desktop')}
                                </Badge>
                              ) : null}
                            </div>
                            <p className="mt-0.5 truncate text-[11px] text-slate-500 dark:text-slate-400">
                              {entry.kindLabel}
                              {entry.layoutName ? ` · ${t('From layout: {name}', { name: entry.layoutName })}` : ''}
                            </p>
                          </div>
                        </div>
                        <Button
                          size="sm"
                          variant={alreadyOpen ? 'secondary' : 'primary'}
                          disabled={busyKey !== null || (!alreadyOpen && capacityFull)}
                          onClick={() => void handleAdd(entry)}
                          className="shrink-0"
                        >
                          {isBusy
                            ? t(isPending ? 'Accepting invitation…' : 'Loading…')
                            : alreadyOpen
                              ? t('Focus')
                              : t(isPending ? 'Accept & add' : 'Add card')}
                        </Button>
                      </div>
                    );
                  })}
                </div>
              </section>
            ))
          )}
          {!loading && catalog && catalog.notebooks.length > 0 ? (
            <section className="space-y-1.5 border-t border-slate-200/70 pt-3 dark:border-slate-700/70">
              <h4 className="px-0.5 text-[11px] font-black uppercase tracking-[0.12em] text-slate-500 dark:text-slate-400">
                {t('Shared from paired Hubs')}
              </h4>
              <div className="space-y-1.5">
                {catalog.notebooks.map(nb => (
                  <div
                    key={nb.mountId}
                    className="flex items-center justify-between gap-3 rounded-xl border border-slate-200/75 bg-slate-50/60 px-3 py-2.5 dark:border-slate-700/75 dark:bg-slate-800/50"
                  >
                    <div className="flex min-w-0 items-center gap-2.5">
                      <span className="grid h-8 w-8 shrink-0 place-items-center rounded-lg bg-white text-blue-600 shadow-2xs ring-1 ring-slate-200/70 dark:bg-slate-900 dark:text-blue-300 dark:ring-slate-700" aria-hidden="true">
                        <StickyNote size={15} />
                      </span>
                      <div className="min-w-0">
                        <strong className="block truncate text-xs font-bold text-slate-900 dark:text-slate-100">
                          {nb.title || nb.alias}
                        </strong>
                        <p className="mt-0.5 truncate text-[11px] text-slate-500 dark:text-slate-400">
                          {(nb.publisherLabel || nb.publisher)} · {t(nb.scope === 'edit' ? 'Editable' : 'Read-only')}
                        </p>
                      </div>
                    </div>
                    <Button
                      size="sm"
                      variant="secondary"
                      onClick={() => {
                        window.dispatchEvent(new CustomEvent('aod:open-federated-notebook', { detail: { mountId: nb.mountId } }));
                        onClose();
                      }}
                    >
                      {t('Open notebook')}
                    </Button>
                  </div>
                ))}
              </div>
            </section>
          ) : null}
        </div>
      </div>
    </div>,
    document.body,
  );
}
