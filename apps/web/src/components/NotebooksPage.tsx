import { isImeComposing, isPlainEnter } from '../lib/ime';
import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { BookOpen, Check, ChevronDown, ChevronRight, Cloud, Eye, EyeOff, ExternalLink, FileText, Folder, FolderOpen, Hash, Palette, Pencil, Plus, RefreshCcw, Search, Share2, StickyNote, X } from 'lucide-react';
import {
  DEFAULT_HUB_NOTEBOOK_LAYOUT,
  NOTEBOOK_FOLDER_MAX_CHARS,
  NOTEBOOK_MAX_TAGS,
  NOTEBOOK_TAG_MAX_CHARS,
  normalizeNotebookFolder,
  normalizeNotebookTags,
  validHubNotebookLayout,
  type FederatedNotebookInvitation,
  type FederatedNotebookMount,
  type HubNotebookLayout,
  type SessionSummary,
} from '@agentopsdeck/shared';
import { api, recoveryScope } from '../api';
import { federatedNotebooksApi } from '../lib/federated-notebooks';
import { useI18n } from '../lib/i18n';
import { NOTEBOOK_COLORS } from '../lib/notebook-presentation';
import { readCachedNotebookDocument, writeCachedNotebookDocument } from '../lib/session-notebook';
import { displayTitle, formatAgo } from '../lib/session-utils';
import { cn } from '../lib/cn';
import { Button } from './ui/button';
import { Card } from './ui/card';
import { Input } from './ui/input';
import {
  useGlobalNotebookManager,
  useNotebookCatalog,
  useNotebookCatalogUpdate,
  useNotebookController,
  WorkspaceNotebook,
} from './SessionNotebook';

const FederatedNotebookShareDialog = lazy(() => import('./FederatedNotebookShareDialog'));
const FederatedNotebookView = lazy(() => import('./FederatedNotebookView'));

type SelectedNotebook =
  | { kind: 'global'; id: string }
  | { kind: 'session'; sessionKey: string }
  | { kind: 'federated'; mountId: string };

const UNFILED_FOLDER = '__unfiled__';

export function NotebooksPage({
  sessions,
  onOpenSession,
  initialFederatedMountId,
  onConsumedFederatedMountId,
}: {
  sessions: SessionSummary[];
  onOpenSession: (session: SessionSummary) => void;
  initialFederatedMountId?: string | undefined;
  onConsumedFederatedMountId?: () => void;
}) {
  const { t } = useI18n();
  const catalog = useNotebookCatalog();
  const manager = useGlobalNotebookManager();
  const [folderFilter, setFolderFilter] = useState<string>('all');
  const [tagFilter, setTagFilter] = useState<string | null>(null);
  const [query, setQuery] = useState('');
  const [selected, setSelected] = useState<SelectedNotebook | null>(() => (
    initialFederatedMountId ? { kind: 'federated', mountId: initialFederatedMountId } : null
  ));
  const [legacySessionsOpen, setLegacySessionsOpen] = useState(false);
  const [sharedOpen, setSharedOpen] = useState(true);
  const [fedMounts, setFedMounts] = useState<FederatedNotebookMount[]>([]);
  const [fedLoaded, setFedLoaded] = useState(false);
  const [fedInvitations, setFedInvitations] = useState<FederatedNotebookInvitation[]>([]);
  const [fedBusy, setFedBusy] = useState(false);

  const loadFederatedNotebooks = useCallback(async (signal?: AbortSignal) => {
    try {
      const [mountsRes, invRes] = await Promise.allSettled([
        federatedNotebooksApi.listMounts(signal),
        federatedNotebooksApi.listInvitations(signal),
      ]);
      if (signal?.aborted) return;
      if (mountsRes.status === 'fulfilled') setFedMounts(mountsRes.value.notebooks);
      if (invRes.status === 'fulfilled') setFedInvitations(invRes.value.invitations);
      setFedLoaded(true);
    } catch {
      if (!signal?.aborted) setFedLoaded(true);
    }
  }, []);

  useEffect(() => {
    if (!initialFederatedMountId) return;
    setSharedOpen(true);
    setSelected({ kind: 'federated', mountId: initialFederatedMountId });
    onConsumedFederatedMountId?.();
  }, [initialFederatedMountId, onConsumedFederatedMountId]);

  useEffect(() => {
    const controller = new AbortController();
    void loadFederatedNotebooks(controller.signal);
    const onOpenFed = (event: Event) => {
      const mountId = (event as CustomEvent<{ mountId?: string }>).detail?.mountId;
      if (typeof mountId === 'string' && mountId) {
        setSharedOpen(true);
        setSelected({ kind: 'federated', mountId });
      }
    };
    window.addEventListener('aod:open-federated-notebook', onOpenFed);
    return () => {
      controller.abort();
      window.removeEventListener('aod:open-federated-notebook', onOpenFed);
    };
  }, [loadFederatedNotebooks]);

  const handleAcceptFedInvitation = async (inv: FederatedNotebookInvitation) => {
    if (fedBusy) return;
    setFedBusy(true);
    try {
      const accepted = await federatedNotebooksApi.acceptInvitation(inv.publisher, inv.id);
      await loadFederatedNotebooks();
      setSelected({ kind: 'federated', mountId: accepted.mountId });
    } catch { /* Ignore if already accepted or withdrawn. */ }
    finally { setFedBusy(false); }
  };

  const sortedSessions = useMemo(
    () => [...sessions].sort((left, right) => (right.lastActiveAt ?? 0) - (left.lastActiveAt ?? 0)),
    [sessions],
  );

  const folderEntries = useMemo(() => {
    const counts = new Map<string, number>();
    let unfiledCount = 0;
    for (const item of catalog) {
      const folder = normalizeNotebookFolder(item.folder);
      if (folder) {
        counts.set(folder, (counts.get(folder) ?? 0) + 1);
      } else {
        unfiledCount += 1;
      }
    }
    const sorted = [...counts.entries()].sort((left, right) => left[0].localeCompare(right[0]));
    return { sorted, unfiledCount };
  }, [catalog]);

  const knownFolders = useMemo(
    () => folderEntries.sorted.map(([folder]) => folder),
    [folderEntries],
  );

  const tagEntries = useMemo(() => {
    const counts = new Map<string, number>();
    for (const item of catalog) {
      for (const tag of normalizeNotebookTags(item.tags)) {
        counts.set(tag, (counts.get(tag) ?? 0) + 1);
      }
    }
    return [...counts.entries()].sort((left, right) => right[1] - left[1] || left[0].localeCompare(right[0]));
  }, [catalog]);

  const normalizedQuery = query.trim().toLowerCase();

  const filteredGlobal = useMemo(() => {
    return catalog.filter((item) => {
      const itemFolder = normalizeNotebookFolder(item.folder);
      const itemTags = normalizeNotebookTags(item.tags);
      if (folderFilter === UNFILED_FOLDER) {
        if (itemFolder) return false;
      } else if (folderFilter !== 'all') {
        if (itemFolder !== folderFilter) return false;
      }
      if (tagFilter && !itemTags.includes(tagFilter)) return false;
      if (!normalizedQuery) return true;
      const label = (item.title || t('Untitled notebook')).toLowerCase();
      return label.includes(normalizedQuery)
        || (itemFolder ?? '').toLowerCase().includes(normalizedQuery)
        || itemTags.some((tag) => tag.toLowerCase().includes(normalizedQuery))
        || item.id.toLowerCase().includes(normalizedQuery);
    });
  }, [catalog, folderFilter, tagFilter, normalizedQuery, t]);

  const filteredSessions = useMemo(() => {
    return sortedSessions.filter((session) => {
      if (!normalizedQuery) return true;
      const label = displayTitle(session).toLowerCase();
      return label.includes(normalizedQuery)
        || (session.agentId ?? '').toLowerCase().includes(normalizedQuery)
        || session.sessionKey.toLowerCase().includes(normalizedQuery);
    });
  }, [sortedSessions, normalizedQuery]);

  useEffect(() => {
    if (folderFilter !== 'all' && folderFilter !== UNFILED_FOLDER && !knownFolders.includes(folderFilter)) {
      setFolderFilter('all');
    }
  }, [folderFilter, knownFolders]);

  useEffect(() => {
    if (tagFilter && !tagEntries.some(([tag]) => tag === tagFilter)) {
      setTagFilter(null);
    }
  }, [tagFilter, tagEntries]);

  useEffect(() => {
    if (selected) {
      if (selected.kind === 'global' && catalog.some((item) => item.id === selected.id)) return;
      if (selected.kind === 'session' && sortedSessions.some((session) => session.sessionKey === selected.sessionKey)) return;
      if (selected.kind === 'federated' && (!fedLoaded || fedMounts.some((mount) => mount.mountId === selected.mountId))) return;
    }
    if (catalog[0]) {
      setSelected({ kind: 'global', id: catalog[0].id });
    } else if (fedMounts[0]) {
      setSelected({ kind: 'federated', mountId: fedMounts[0].mountId });
    } else {
      setSelected(null);
    }
  }, [catalog, sortedSessions, fedMounts, fedLoaded, selected]);

  const selectedGlobal = selected?.kind === 'global'
    ? catalog.find((item) => item.id === selected.id)
    : undefined;
  const selectedSession = selected?.kind === 'session'
    ? sortedSessions.find((session) => session.sessionKey === selected.sessionKey)
    : undefined;
  const selectedFederated = selected?.kind === 'federated'
    ? fedMounts.find((mount) => mount.mountId === selected.mountId)
    : undefined;

  const handleCreateGlobal = async () => {
    if (!manager) return;
    const initialFolder = folderFilter !== 'all' && folderFilter !== UNFILED_FOLDER ? folderFilter : undefined;
    const initialTags = tagFilter ? [tagFilter] : undefined;
    const createdId = await manager.create({
      hidden: true,
      ...(initialFolder ? { folder: initialFolder } : {}),
      ...(initialTags ? { tags: initialTags } : {}),
    });
    if (createdId) {
      setSelected({ kind: 'global', id: createdId });
    }
  };

  const floatingCount = useMemo(() => catalog.filter((item) => !item.hidden).length, [catalog]);
  const activeFilterCount = (folderFilter !== 'all' ? 1 : 0) + (tagFilter ? 1 : 0);

  return (
    <div className="notebooks-page flex h-full min-h-0 flex-col gap-4" aria-label={t('Notebooks workspace')}>
      <Card className="notebooks-page-header shrink-0 overflow-hidden border-white/80 bg-white/82 p-4 shadow-sm sm:p-5">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0">
            <p className="text-[0.68rem] font-black uppercase tracking-[0.18em] text-blue-600">{t('Knowledge & notes')}</p>
            <h2 className="mt-1 text-2xl font-black tracking-[-0.045em] text-slate-950">{t('Notebooks')}</h2>
            <p className="mt-1 max-w-2xl text-xs font-medium leading-relaxed text-slate-500 sm:text-sm">
              {t('Organize shared notebooks by folders and tags, then bind any notebook to sessions in your workspace.')}
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <span className="notebooks-stat-pill inline-flex items-center gap-1.5 rounded-full border border-slate-200/80 bg-slate-50/90 px-3 py-1 text-xs font-bold text-slate-700">
              <StickyNote size={13} className="text-amber-500" />
              {catalog.length} {t('Notebooks')}
            </span>
            {knownFolders.length > 0 ? (
              <span className="notebooks-stat-pill inline-flex items-center gap-1.5 rounded-full border border-slate-200/80 bg-slate-50/90 px-3 py-1 text-xs font-bold text-slate-700">
                <Folder size={13} className="text-blue-500" />
                {knownFolders.length} {t('Folders')}
              </span>
            ) : null}
            {tagEntries.length > 0 ? (
              <span className="notebooks-stat-pill inline-flex items-center gap-1.5 rounded-full border border-slate-200/80 bg-slate-50/90 px-3 py-1 text-xs font-bold text-slate-700">
                <Hash size={13} className="text-violet-500" />
                {tagEntries.length} {t('Tags')}
              </span>
            ) : null}
            {floatingCount > 0 ? (
              <span className="inline-flex items-center gap-1.5 rounded-full border border-emerald-200/80 bg-emerald-50/90 px-3 py-1 text-xs font-bold text-emerald-700">
                <Eye size={13} />
                {floatingCount} {t('floating')}
              </span>
            ) : null}
            <Button
              variant="secondary"
              size="sm"
              onClick={() => manager?.reload()}
              aria-label={t('Refresh')}
              title={t('Refresh')}
            >
              <RefreshCcw size={14} />
              {t('Refresh')}
            </Button>
            <Button
              size="sm"
              disabled={!manager || manager.creating}
              onClick={() => void handleCreateGlobal()}
            >
              <Plus size={14} />
              {t(manager?.creating ? 'Saving…' : 'New notebook')}
            </Button>
          </div>
        </div>
      </Card>

      {manager?.error ? (
        <div className="flex shrink-0 items-center justify-between gap-3 rounded-2xl border border-amber-200/90 bg-amber-50/90 px-4 py-2.5 text-xs font-semibold text-amber-800" role="status">
          <span>{t('Notebook unavailable · retrying automatically')}</span>
          <Button variant="secondary" size="sm" onClick={() => manager.reload()}>{t('Retry')}</Button>
        </div>
      ) : null}

      <div className="grid min-h-0 flex-1 gap-4 lg:grid-cols-[320px_minmax(0,1fr)] xl:grid-cols-[350px_minmax(0,1fr)]">
        <Card className="notebooks-page-list-card flex min-h-[260px] flex-col overflow-hidden border-white/80 bg-white/84 p-3.5 shadow-sm lg:min-h-0">
          <div className="shrink-0 space-y-2.5">
            <div className="relative">
              <Search size={14} className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-slate-400" />
              <Input
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                placeholder={t('Search notebooks, folders, or tags…')}
                aria-label={t('Search notebooks, folders, or tags…')}
                className="h-9 rounded-xl border-slate-200/80 bg-white/90 pl-8 text-xs"
              />
            </div>
            <div className="notebooks-folder-strip flex flex-wrap items-center gap-1" role="tablist" aria-label={t('Folders')}>
              <button
                type="button"
                role="tab"
                aria-selected={folderFilter === 'all'}
                onClick={() => setFolderFilter('all')}
                className={cn(
                  'inline-flex items-center gap-1 rounded-lg px-2 py-1 text-[0.7rem] font-bold transition',
                  folderFilter === 'all'
                    ? 'bg-blue-600 text-white shadow-xs'
                    : 'bg-slate-100/90 text-slate-600 hover:bg-slate-200/80 hover:text-slate-900',
                )}
              >
                <span>{t('All')}</span>
                <span className="opacity-75">{catalog.length}</span>
              </button>
              {folderEntries.sorted.map(([folder, count]) => (
                <button
                  key={folder}
                  type="button"
                  role="tab"
                  aria-selected={folderFilter === folder}
                  onClick={() => setFolderFilter(folder)}
                  className={cn(
                    'inline-flex max-w-full items-center gap-1 rounded-lg px-2 py-1 text-[0.7rem] font-bold transition',
                    folderFilter === folder
                      ? 'bg-blue-600 text-white shadow-xs'
                      : 'bg-slate-100/90 text-slate-600 hover:bg-slate-200/80 hover:text-slate-900',
                  )}
                >
                  <Folder size={11} className="shrink-0 opacity-80" />
                  <span className="truncate">{folder}</span>
                  <span className="opacity-75">{count}</span>
                </button>
              ))}
              {folderEntries.unfiledCount > 0 && knownFolders.length > 0 ? (
                <button
                  type="button"
                  role="tab"
                  aria-selected={folderFilter === UNFILED_FOLDER}
                  onClick={() => setFolderFilter(UNFILED_FOLDER)}
                  className={cn(
                    'inline-flex items-center gap-1 rounded-lg px-2 py-1 text-[0.7rem] font-bold transition',
                    folderFilter === UNFILED_FOLDER
                      ? 'bg-blue-600 text-white shadow-xs'
                      : 'bg-slate-100/90 text-slate-600 hover:bg-slate-200/80 hover:text-slate-900',
                  )}
                >
                  <span>{t('Unfiled')}</span>
                  <span className="opacity-75">{folderEntries.unfiledCount}</span>
                </button>
              ) : null}
            </div>
            {tagEntries.length > 0 ? (
              <div className="notebooks-tag-strip flex flex-wrap items-center gap-1" aria-label={t('Tags')}>
                {tagEntries.map(([tag, count]) => {
                  const active = tagFilter === tag;
                  return (
                    <button
                      key={tag}
                      type="button"
                      aria-pressed={active}
                      onClick={() => setTagFilter(active ? null : tag)}
                      className={cn(
                        'inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[0.66rem] font-bold transition',
                        active
                          ? 'border-violet-400 bg-violet-100 text-violet-800'
                          : 'border-slate-200/80 bg-white/80 text-slate-600 hover:border-slate-300 hover:text-slate-900',
                      )}
                    >
                      <span>#{tag}</span>
                      <span className="opacity-65">{count}</span>
                    </button>
                  );
                })}
                {activeFilterCount > 0 ? (
                  <button
                    type="button"
                    onClick={() => { setFolderFilter('all'); setTagFilter(null); }}
                    className="inline-flex items-center gap-0.5 rounded-full px-1.5 py-0.5 text-[0.66rem] font-semibold text-slate-500 transition hover:text-slate-800"
                  >
                    <X size={11} />
                    {t('Clear filters')}
                  </button>
                ) : null}
              </div>
            ) : null}
          </div>

          <div className="mt-3 min-h-0 flex-1 space-y-4 overflow-y-auto pr-0.5">
            <section aria-label={t('Notebooks')}>
              {filteredGlobal.length === 0 ? (
                <div className="rounded-2xl border border-dashed border-slate-200 bg-slate-50/60 px-3 py-5 text-center text-xs text-slate-500">
                  {catalog.length === 0 ? t('No notebooks yet. Create one to start taking notes.') : t('No matching notebooks.')}
                </div>
              ) : (
                <div className="space-y-1.5">
                  {filteredGlobal.map((item) => {
                    const active = selected?.kind === 'global' && selected.id === item.id;
                    const itemTitle = item.title || t('Untitled notebook');
                    const itemFolder = normalizeNotebookFolder(item.folder);
                    const itemTags = normalizeNotebookTags(item.tags);
                    return (
                      <button
                        key={item.id}
                        type="button"
                        aria-current={active ? 'true' : undefined}
                        onClick={() => setSelected({ kind: 'global', id: item.id })}
                        className={cn(
                          'group flex w-full items-start gap-2.5 rounded-2xl border px-3 py-2.5 text-left transition',
                          active
                            ? 'border-blue-300 bg-blue-50/85 shadow-sm'
                            : 'border-slate-200/70 bg-white/80 hover:border-slate-300 hover:bg-slate-50/90',
                        )}
                      >
                        <span
                          className="mt-0.5 grid h-7 w-7 shrink-0 place-items-center rounded-xl border border-black/10 shadow-inner"
                          style={{ background: item.color }}
                          aria-hidden="true"
                        >
                          <StickyNote size={13} className="text-slate-700/80" />
                        </span>
                        <div className="min-w-0 flex-1">
                          <div className="flex items-center justify-between gap-1.5">
                            <strong className="truncate text-xs font-bold text-slate-900">{itemTitle}</strong>
                            {!item.hidden ? (
                              <span className="shrink-0 rounded-full bg-emerald-100/90 px-2 py-0.5 text-[0.6rem] font-bold text-emerald-700">
                                {t('Floating')}
                              </span>
                            ) : null}
                          </div>
                          <div className="mt-1 flex flex-wrap items-center gap-1 text-[0.65rem] font-medium text-slate-500">
                            {itemFolder ? (
                              <span className="inline-flex items-center gap-1 rounded-md bg-slate-100 px-1.5 py-0.5 text-slate-600">
                                <Folder size={10} />
                                <span className="max-w-[110px] truncate">{itemFolder}</span>
                              </span>
                            ) : null}
                            {itemTags.slice(0, 3).map((tag) => (
                              <span key={tag} className="rounded-md bg-violet-50 px-1.5 py-0.5 text-violet-700">
                                #{tag}
                              </span>
                            ))}
                            {itemTags.length > 3 ? (
                              <span className="text-[0.62rem] text-slate-400">+{itemTags.length - 3}</span>
                            ) : null}
                            {!itemFolder && itemTags.length === 0 ? (
                              <span>{item.hidden ? t('Library only') : t('Floating open')}</span>
                            ) : null}
                          </div>
                        </div>
                      </button>
                    );
                  })}
                </div>
              )}
            </section>

            {(fedMounts.length > 0 || fedInvitations.length > 0) ? (
              <section className="border-t border-slate-200/70 pt-3" aria-label={t('Shared from paired Hubs')}>
                <button
                  type="button"
                  aria-expanded={sharedOpen}
                  onClick={() => setSharedOpen((open) => !open)}
                  className="flex w-full items-center justify-between rounded-xl px-1.5 py-1 text-left text-[0.68rem] font-bold uppercase tracking-[0.12em] text-blue-600 transition hover:bg-blue-50/70"
                >
                  <span className="inline-flex items-center gap-1">
                    {sharedOpen ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
                    {t('Shared from paired Hubs')}
                  </span>
                  <span className="rounded-full bg-blue-100 px-2 py-0.5 text-[0.62rem] font-bold text-blue-700">
                    {fedMounts.length + fedInvitations.length}
                  </span>
                </button>
                {sharedOpen ? (
                  <div className="mt-2 space-y-1.5">
                    {fedInvitations.map((inv) => (
                      <div key={inv.id} className="flex items-center justify-between gap-2 rounded-2xl border border-amber-200 bg-amber-50/70 px-3 py-2">
                        <div className="min-w-0 flex-1">
                          <strong className="block truncate text-xs font-bold text-slate-900">{inv.title || inv.alias}</strong>
                          <span className="text-[0.66rem] text-slate-600">
                            {t('From {source}', { source: inv.publisherLabel || inv.publisher })} · {t(inv.scope === 'edit' ? 'Editable' : 'Read-only')}
                          </span>
                        </div>
                        <Button size="sm" disabled={fedBusy} onClick={() => void handleAcceptFedInvitation(inv)}>
                          {t('Accept')}
                        </Button>
                      </div>
                    ))}
                    {fedMounts.map((mount) => {
                      const active = selected?.kind === 'federated' && selected.mountId === mount.mountId;
                      return (
                        <button
                          key={mount.mountId}
                          type="button"
                          aria-current={active ? 'true' : undefined}
                          onClick={() => setSelected({ kind: 'federated', mountId: mount.mountId })}
                          className={cn(
                            'group flex w-full items-center gap-2.5 rounded-2xl border px-3 py-2 text-left transition',
                            active
                              ? 'border-blue-300 bg-blue-50/85 shadow-sm'
                              : 'border-slate-200/70 bg-white/80 hover:border-slate-300 hover:bg-slate-50/90',
                          )}
                        >
                          <span className="grid h-6 w-6 shrink-0 place-items-center rounded-lg border border-blue-200/80 bg-blue-50 text-blue-600" aria-hidden="true">
                            <Cloud size={12} />
                          </span>
                          <div className="min-w-0 flex-1">
                            <strong className="block truncate text-xs font-bold text-slate-900">{mount.title || mount.alias}</strong>
                            <div className="mt-0.5 flex flex-wrap items-center gap-1 text-[0.64rem] font-medium text-slate-500">
                              <span className="truncate">{mount.publisherLabel || mount.publisher}</span>
                              <span>·</span>
                              <span className={mount.scope === 'edit' ? 'text-blue-600' : 'text-slate-500'}>
                                {t(mount.scope === 'edit' ? 'Editable' : 'Read-only')}
                              </span>
                            </div>
                          </div>
                        </button>
                      );
                    })}
                  </div>
                ) : null}
              </section>
            ) : null}

            {sortedSessions.length > 0 ? (
              <section className="border-t border-slate-200/70 pt-3" aria-label={t('Legacy session notes')}>
                <button
                  type="button"
                  aria-expanded={legacySessionsOpen}
                  onClick={() => setLegacySessionsOpen((open) => !open)}
                  className="flex w-full items-center justify-between rounded-xl px-1.5 py-1 text-left text-[0.68rem] font-bold uppercase tracking-[0.12em] text-slate-400 transition hover:bg-slate-100/80 hover:text-slate-600"
                >
                  <span className="inline-flex items-center gap-1">
                    {legacySessionsOpen ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
                    {t('Legacy session notes')}
                  </span>
                  <span className="rounded-full bg-slate-100 px-2 py-0.5 text-[0.62rem] font-bold text-slate-500">
                    {filteredSessions.length}
                  </span>
                </button>
                {legacySessionsOpen ? (
                  filteredSessions.length === 0 ? (
                    <div className="mt-2 rounded-2xl border border-dashed border-slate-200 bg-slate-50/60 px-3 py-3 text-center text-xs text-slate-500">
                      {t('No matching sessions.')}
                    </div>
                  ) : (
                    <div className="mt-2 space-y-1.5">
                      {filteredSessions.map((session) => {
                        const active = selected?.kind === 'session' && selected.sessionKey === session.sessionKey;
                        return (
                          <button
                            key={session.sessionKey}
                            type="button"
                            aria-current={active ? 'true' : undefined}
                            onClick={() => setSelected({ kind: 'session', sessionKey: session.sessionKey })}
                            className={cn(
                              'group flex w-full items-center gap-2.5 rounded-2xl border px-3 py-2 text-left transition',
                              active
                                ? 'border-blue-300 bg-blue-50/85 shadow-sm'
                                : 'border-slate-200/70 bg-white/80 hover:border-slate-300 hover:bg-slate-50/90',
                            )}
                          >
                            <span className="grid h-6 w-6 shrink-0 place-items-center rounded-lg border border-slate-200/80 bg-slate-100/80 text-slate-600" aria-hidden="true">
                              <FileText size={12} />
                            </span>
                            <div className="min-w-0 flex-1">
                              <strong className="block truncate text-xs font-bold text-slate-900">{displayTitle(session)}</strong>
                              <div className="mt-0.5 flex items-center gap-1.5 text-[0.66rem] font-medium text-slate-500">
                                <span className="truncate">{session.agentId}</span>
                                <span>·</span>
                                <span className="shrink-0">{formatAgo(session.lastActiveAt)}</span>
                              </div>
                            </div>
                          </button>
                        );
                      })}
                    </div>
                  )
                ) : null}
              </section>
            ) : null}
          </div>
        </Card>

        <Card className="notebooks-page-editor-card notebooks-page-editor-shell flex min-h-[420px] flex-col overflow-hidden border-white/80 bg-white/88 shadow-sm lg:min-h-0">
          {selectedGlobal ? (
            <GlobalNotebookDetail
              key={selectedGlobal.id}
              item={selectedGlobal}
              knownFolders={knownFolders}
            />
          ) : selectedFederated ? (
            <Suspense fallback={<div className="p-6 text-xs text-slate-500">{t('Loading…')}</div>}>
              <FederatedNotebookView
                key={selectedFederated.mountId}
                mount={selectedFederated}
                onRevoked={() => void loadFederatedNotebooks()}
              />
            </Suspense>
          ) : selectedSession ? (
            <SessionNotebookDetail
              key={selectedSession.sessionKey}
              session={selectedSession}
              onOpenSession={() => onOpenSession(selectedSession)}
            />
          ) : (
            <div className="flex flex-1 flex-col items-center justify-center gap-3 p-8 text-center">
              <div className="grid h-14 w-14 place-items-center rounded-2xl bg-blue-50 text-blue-600">
                <BookOpen size={26} />
              </div>
              <div>
                <h3 className="text-base font-black text-slate-900">{t('Select or create a notebook')}</h3>
                <p className="mt-1 max-w-sm text-xs text-slate-500">
                  {t('Pick a notebook from the library on the left, or create a new one organized with folders and tags.')}
                </p>
              </div>
              <Button size="sm" disabled={!manager || manager.creating} onClick={() => void handleCreateGlobal()}>
                <Plus size={14} />
                {t('New notebook')}
              </Button>
            </div>
          )}
        </Card>
      </div>
    </div>
  );
}

function GlobalNotebookDetail({
  item,
  knownFolders,
}: {
  item: ReturnType<typeof useNotebookCatalog>[number];
  knownFolders: string[];
}) {
  const { t } = useI18n();
  const updateCatalog = useNotebookCatalogUpdate();
  const scope = recoveryScope();
  const layoutCacheKey = JSON.stringify([scope, 'layout', item.id]);
  if (!readCachedNotebookDocument(layoutCacheKey)) writeCachedNotebookDocument(layoutCacheKey, item.document);
  const layoutController = useNotebookController(`layout:${item.id}`, {
    read: () => api.hubNotebookById(item.id, true),
    write: (value) => api.saveHubNotebookById(item.id, value, true),
    storage: () => localStorage,
    key: `agentopsdeck.notebook-layout-draft:${JSON.stringify([scope, item.id])}`,
    cacheKey: layoutCacheKey,
  });
  const layoutState = useSyncExternalStore(layoutController.subscribe, layoutController.get);
  const parsedLayout = useMemo<HubNotebookLayout>(() => {
    try {
      const value: unknown = JSON.parse(layoutState.document ? layoutState.text : item.document.text);
      return validHubNotebookLayout(value) ? value : DEFAULT_HUB_NOTEBOOK_LAYOUT;
    } catch {
      return DEFAULT_HUB_NOTEBOOK_LAYOUT;
    }
  }, [layoutState.document, layoutState.text, item.document.text]);

  const [renaming, setRenaming] = useState(false);
  const [nameDraft, setNameDraft] = useState('');
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [shareOpen, setShareOpen] = useState(false);
  const [folderDraft, setFolderDraft] = useState(() => normalizeNotebookFolder(parsedLayout.folder) ?? '');
  const [tagDraft, setTagDraft] = useState('');
  const paletteRef = useRef<HTMLDivElement>(null);

  const currentFolder = normalizeNotebookFolder(parsedLayout.folder) ?? '';
  const currentTags = useMemo(() => normalizeNotebookTags(parsedLayout.tags), [parsedLayout.tags]);

  useEffect(() => {
    setFolderDraft(currentFolder);
  }, [currentFolder]);

  useEffect(() => {
    if (!paletteOpen) return;
    const onPointerDown = (event: PointerEvent) => {
      if (paletteRef.current?.contains(event.target as Node)) return;
      setPaletteOpen(false);
    };
    window.addEventListener('pointerdown', onPointerDown, true);
    return () => window.removeEventListener('pointerdown', onPointerDown, true);
  }, [paletteOpen]);

  const updateLayout = (change: Partial<HubNotebookLayout>) => {
    const current = layoutController.get();
    if (!current.document) return;
    try {
      const value: unknown = JSON.parse(current.text);
      if (validHubNotebookLayout(value)) {
        const merged: HubNotebookLayout = { ...value, ...change };
        const normalizedFolder = normalizeNotebookFolder(merged.folder);
        if (normalizedFolder) {
          merged.folder = normalizedFolder;
        } else {
          delete merged.folder;
        }
        const normalizedTags = normalizeNotebookTags(merged.tags);
        if (normalizedTags.length > 0) {
          merged.tags = normalizedTags;
        } else {
          delete merged.tags;
        }
        const nextText = JSON.stringify(merged);
        layoutController.edit(nextText);
        updateCatalog((existing) => existing.map((doc) => (
          doc.resourceId === item.document.resourceId ? { ...doc, text: nextText } : doc
        )));
      }
    } catch {
      /* ignore invalid layout */
    }
  };

  const title = parsedLayout.title || t('Untitled notebook');
  const beginRename = () => {
    setNameDraft(parsedLayout.title || title);
    setRenaming(true);
  };
  const commitRename = () => {
    updateLayout({ title: nameDraft.trim().slice(0, 120) });
    setRenaming(false);
  };

  const commitFolder = () => {
    const nextFolder = normalizeNotebookFolder(folderDraft);
    if ((nextFolder ?? '') !== currentFolder) {
      updateLayout({ folder: nextFolder });
    }
    setFolderDraft(nextFolder ?? '');
  };

  const addTagsFromDraft = (raw: string) => {
    const incoming = raw
      .split(/[,，\n]/)
      .map((entry) => entry.replace(/^#+/, '').trim())
      .filter(Boolean);
    if (incoming.length === 0) {
      setTagDraft('');
      return;
    }
    const nextTags = normalizeNotebookTags([...currentTags, ...incoming]);
    updateLayout({ tags: nextTags });
    setTagDraft('');
  };

  const removeTag = (tagToRemove: string) => {
    updateLayout({ tags: currentTags.filter((tag) => tag !== tagToRemove) });
  };

  const folderListId = `notebook-folders-${item.id}`;

  return (
    <>
      <header className="notebooks-page-editor-header flex shrink-0 flex-wrap items-center justify-between gap-3 border-b border-slate-200/75 bg-white/90 px-4 py-3 sm:px-5">
        <div className="flex min-w-0 flex-1 items-center gap-2.5">
          <span
            className="grid h-8 w-8 shrink-0 place-items-center rounded-xl border border-black/10 shadow-inner"
            style={{ background: parsedLayout.color }}
            aria-hidden="true"
          >
            <StickyNote size={15} className="text-slate-700/80" />
          </span>
          <div className="min-w-0 flex-1">
            {renaming ? (
              <input
                name="notebook-rename"
                autoFocus
                value={nameDraft}
                maxLength={120}
                aria-label={t('Notebook name')}
                onChange={(event) => setNameDraft(event.target.value)}
                onBlur={commitRename}
                onKeyDown={(event) => {
                  if (isPlainEnter(event)) { event.preventDefault(); commitRename(); }
                  if (event.key === 'Escape') { event.stopPropagation(); setRenaming(false); }
                }}
                className="w-full max-w-sm rounded-lg border border-blue-400 bg-white px-2.5 py-1 text-sm font-bold text-slate-900 outline-none ring-2 ring-blue-200"
              />
            ) : (
              <div className="flex items-center gap-1.5">
                <h3 className="truncate text-sm font-black text-slate-950 sm:text-base">{title}</h3>
                <button
                  type="button"
                  onClick={beginRename}
                  className="rounded-lg p-1 text-slate-400 transition hover:bg-slate-100 hover:text-slate-700"
                  aria-label={t('Rename')}
                  title={t('Rename')}
                >
                  <Pencil size={13} />
                </button>
              </div>
            )}
            <p className="text-[0.7rem] font-medium text-slate-500">
              {parsedLayout.hidden ? t('Library notebook · Floating card hidden') : t('Library notebook · Floating card open')}
            </p>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <div className="relative" ref={paletteRef}>
            <Button
              variant="secondary"
              size="sm"
              onClick={() => setPaletteOpen((open) => !open)}
              aria-label={t('Color')}
              aria-expanded={paletteOpen}
            >
              <Palette size={14} />
              {t('Color')}
            </Button>
            {paletteOpen ? (
              <div className="absolute right-0 top-full z-30 mt-1.5 flex items-center gap-1.5 rounded-2xl border border-slate-200/90 bg-white p-2 shadow-xl">
                {NOTEBOOK_COLORS.map((color, index) => (
                  <button
                    key={color}
                    type="button"
                    onClick={() => { updateLayout({ color }); setPaletteOpen(false); }}
                    aria-label={t('Note color {number}', { number: index + 1 })}
                    aria-pressed={parsedLayout.color === color}
                    style={{ background: color }}
                    className="grid h-6 w-6 place-items-center rounded-full border border-black/15 transition hover:scale-110"
                  >
                    {parsedLayout.color === color ? <Check size={12} className="text-slate-800" /> : null}
                  </button>
                ))}
              </div>
            ) : null}
          </div>
          <Button
            variant="secondary"
            size="sm"
            onClick={() => setShareOpen(true)}
          >
            <Share2 size={14} />
            {t('Share to Hub')}
          </Button>
          <Button
            variant="secondary"
            size="sm"
            onClick={() => updateLayout({ hidden: !parsedLayout.hidden })}
          >
            {parsedLayout.hidden ? <Eye size={14} /> : <EyeOff size={14} />}
            {parsedLayout.hidden ? t('Open floating card') : t('Hide floating card')}
          </Button>
        </div>
        {shareOpen ? (
          <Suspense fallback={null}>
            <FederatedNotebookShareDialog
              notebookId={item.id}
              title={title}
              onClose={() => setShareOpen(false)}
            />
          </Suspense>
        ) : null}
      </header>

      <div className="notebooks-meta-bar flex shrink-0 flex-wrap items-center gap-x-4 gap-y-2 border-b border-slate-200/70 bg-slate-50/70 px-4 py-2 text-xs sm:px-5">
        <label className="inline-flex items-center gap-1.5 text-slate-500">
          <FolderOpen size={13} className="shrink-0 text-blue-500" />
          <span className="font-semibold">{t('Folder')}</span>
          <input
            type="text"
            name="notebook-folder"
            list={folderListId}
            value={folderDraft}
            maxLength={NOTEBOOK_FOLDER_MAX_CHARS}
            placeholder={t('Unfiled')}
            aria-label={t('Folder')}
            onChange={(event) => setFolderDraft(event.target.value)}
            onBlur={commitFolder}
            onKeyDown={(event) => {
              if (isPlainEnter(event)) {
                event.preventDefault();
                commitFolder();
                event.currentTarget.blur();
              } else if (event.key === 'Escape') {
                setFolderDraft(currentFolder);
                event.currentTarget.blur();
              }
            }}
            className="w-36 rounded-lg border border-slate-200/90 bg-white/90 px-2 py-0.5 text-xs font-medium text-slate-800 outline-none focus:border-blue-400"
          />
          <datalist id={folderListId}>
            {knownFolders.map((folder) => (
              <option key={folder} value={folder} />
            ))}
          </datalist>
        </label>

        <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5">
          <Hash size={13} className="shrink-0 text-violet-500" aria-hidden="true" />
          {currentTags.map((tag) => (
            <span
              key={tag}
              className="notebooks-tag-chip inline-flex items-center gap-1 rounded-full border border-violet-200/90 bg-violet-50 px-2 py-0.5 text-[0.68rem] font-bold text-violet-700"
            >
              <span>#{tag}</span>
              <button
                type="button"
                onClick={() => removeTag(tag)}
                aria-label={t('Remove tag {tag}', { tag })}
                className="rounded-full p-0.5 text-violet-500 transition hover:bg-violet-200/70 hover:text-violet-900"
              >
                <X size={10} />
              </button>
            </span>
          ))}
          {currentTags.length < NOTEBOOK_MAX_TAGS ? (
            <input
              type="text"
              name="notebook-tag"
              value={tagDraft}
              maxLength={NOTEBOOK_TAG_MAX_CHARS}
              placeholder={t('Add tag…')}
              aria-label={t('Add tag…')}
              onChange={(event) => setTagDraft(event.target.value)}
              onBlur={() => { if (tagDraft.trim()) addTagsFromDraft(tagDraft); }}
              onKeyDown={(event) => {
                if (!isImeComposing(event) && (event.key === 'Enter' || event.key === ',' || event.key === '，')) {
                  event.preventDefault();
                  addTagsFromDraft(tagDraft);
                } else if (event.key === 'Backspace' && !tagDraft && currentTags.length > 0) {
                  const lastTag = currentTags[currentTags.length - 1];
                  if (lastTag) removeTag(lastTag);
                }
              }}
              className="w-28 rounded-lg border border-transparent bg-transparent px-1.5 py-0.5 text-xs font-medium text-slate-700 outline-none placeholder:text-slate-400 focus:border-slate-200 focus:bg-white/90"
            />
          ) : null}
        </div>
      </div>

      <div className="notebooks-page-editor-body min-h-0 flex-1">
        <WorkspaceNotebook initial={item.document} title={title} />
      </div>
    </>
  );
}

function SessionNotebookDetail({
  session,
  onOpenSession,
}: {
  session: SessionSummary;
  onOpenSession: () => void;
}) {
  const { t } = useI18n();
  const title = displayTitle(session);

  return (
    <>
      <header className="notebooks-page-editor-header flex shrink-0 flex-wrap items-center justify-between gap-3 border-b border-slate-200/75 bg-white/90 px-4 py-3 sm:px-5">
        <div className="flex min-w-0 flex-1 items-center gap-2.5">
          <span className="grid h-8 w-8 shrink-0 place-items-center rounded-xl border border-blue-200/80 bg-blue-50 text-blue-600" aria-hidden="true">
            <FileText size={15} />
          </span>
          <div className="min-w-0 flex-1">
            <h3 className="truncate text-sm font-black text-slate-950 sm:text-base">{title}</h3>
            <p className="truncate text-[0.7rem] font-medium text-slate-500">
              {t('Legacy session note')} · {session.agentId} · {formatAgo(session.lastActiveAt)}
            </p>
          </div>
        </div>
        <Button variant="secondary" size="sm" onClick={onOpenSession}>
          <ExternalLink size={14} />
          {t('Open session')}
        </Button>
      </header>

      <div className="notebooks-page-editor-body min-h-0 flex-1">
        <WorkspaceNotebook sessionKey={session.sessionKey} title={title} />
      </div>
    </>
  );
}
