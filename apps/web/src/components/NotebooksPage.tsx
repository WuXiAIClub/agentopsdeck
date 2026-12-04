import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { BookOpen, Check, Eye, EyeOff, ExternalLink, FileText, MessageSquare, Palette, Pencil, Plus, RefreshCcw, Search, StickyNote } from 'lucide-react';
import { DEFAULT_HUB_NOTEBOOK_LAYOUT, validHubNotebookLayout, type HubNotebookLayout, type SessionSummary } from '@agentopsdeck/shared';
import { api, recoveryScope } from '../api';
import { useI18n } from '../lib/i18n';
import { NOTEBOOK_COLORS } from '../lib/notebook-presentation';
import { readCachedNotebookDocument, writeCachedNotebookDocument } from '../lib/session-notebook';
import { displayTitle, formatAgo } from '../lib/session-utils';
import { cn } from '../lib/cn';
import { Button } from './ui/button';
import { Card } from './ui/card';
import { Input } from './ui/input';
import { useGlobalNotebookManager, useNotebookCatalog, useNotebookController, WorkspaceNotebook } from './SessionNotebook';

type SelectedNotebook =
  | { kind: 'global'; id: string }
  | { kind: 'session'; sessionKey: string };

export function NotebooksPage({
  sessions,
  onOpenSession,
}: {
  sessions: SessionSummary[];
  onOpenSession: (session: SessionSummary) => void;
}) {
  const { t } = useI18n();
  const catalog = useNotebookCatalog();
  const manager = useGlobalNotebookManager();
  const [scopeFilter, setScopeFilter] = useState<'all' | 'global' | 'session'>('all');
  const [query, setQuery] = useState('');
  const [selected, setSelected] = useState<SelectedNotebook | null>(null);

  const sortedSessions = useMemo(
    () => [...sessions].sort((left, right) => (right.lastActiveAt ?? 0) - (left.lastActiveAt ?? 0)),
    [sessions],
  );

  const normalizedQuery = query.trim().toLowerCase();

  const filteredGlobal = useMemo(() => {
    return catalog.filter((item) => {
      if (!normalizedQuery) return true;
      const label = (item.title || t('Global notebook')).toLowerCase();
      return label.includes(normalizedQuery) || item.id.toLowerCase().includes(normalizedQuery);
    });
  }, [catalog, normalizedQuery, t]);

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
    if (selected) {
      if (selected.kind === 'global' && catalog.some((item) => item.id === selected.id)) return;
      if (selected.kind === 'session' && sortedSessions.some((session) => session.sessionKey === selected.sessionKey)) return;
    }
    if (catalog[0]) {
      setSelected({ kind: 'global', id: catalog[0].id });
    } else if (sortedSessions[0]) {
      setSelected({ kind: 'session', sessionKey: sortedSessions[0].sessionKey });
    } else {
      setSelected(null);
    }
  }, [catalog, sortedSessions, selected]);

  const selectedGlobal = selected?.kind === 'global'
    ? catalog.find((item) => item.id === selected.id)
    : undefined;
  const selectedSession = selected?.kind === 'session'
    ? sortedSessions.find((session) => session.sessionKey === selected.sessionKey)
    : undefined;

  const handleCreateGlobal = async () => {
    if (!manager) return;
    const createdId = await manager.create({ hidden: true });
    if (createdId) {
      setScopeFilter('all');
      setSelected({ kind: 'global', id: createdId });
    }
  };

  const floatingCount = useMemo(() => catalog.filter((item) => !item.hidden).length, [catalog]);

  return (
    <div className="notebooks-page flex h-full min-h-0 flex-col gap-4" aria-label={t('Notebooks workspace')}>
      <Card className="shrink-0 overflow-hidden border-white/80 bg-white/82 p-4 shadow-sm sm:p-5">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0">
            <p className="text-[0.68rem] font-black uppercase tracking-[0.18em] text-blue-600">{t('Knowledge & notes')}</p>
            <h2 className="mt-1 text-2xl font-black tracking-[-0.045em] text-slate-950">{t('Global & session notebooks')}</h2>
            <p className="mt-1 max-w-2xl text-xs font-medium leading-relaxed text-slate-500 sm:text-sm">
              {t('Manage global Hub notebooks and per-session notes in one place. Floating cards and workspace panes stay in sync automatically.')}
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <span className="inline-flex items-center gap-1.5 rounded-full border border-slate-200/80 bg-slate-50/90 px-3 py-1 text-xs font-bold text-slate-700">
              <StickyNote size={13} className="text-amber-500" />
              {catalog.length} {t('Global notes')}
            </span>
            <span className="inline-flex items-center gap-1.5 rounded-full border border-slate-200/80 bg-slate-50/90 px-3 py-1 text-xs font-bold text-slate-700">
              <MessageSquare size={13} className="text-blue-500" />
              {sortedSessions.length} {t('Session notes')}
            </span>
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
        <Card className="flex min-h-[260px] flex-col overflow-hidden border-white/80 bg-white/84 p-3.5 shadow-sm lg:min-h-0">
          <div className="shrink-0 space-y-2.5">
            <div className="relative">
              <Search size={14} className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-slate-400" />
              <Input
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                placeholder={t('Search notebooks or sessions…')}
                aria-label={t('Search notebooks or sessions…')}
                className="h-9 rounded-xl border-slate-200/80 bg-white/90 pl-8 text-xs"
              />
            </div>
            <div className="grid grid-cols-3 gap-1 rounded-xl border border-slate-200/70 bg-slate-100/80 p-1" role="tablist" aria-label={t('Notebook scope')}>
              {([
                { id: 'all', label: t('All') },
                { id: 'global', label: t('Global') },
                { id: 'session', label: t('Sessions') },
              ] as const).map((option) => (
                <button
                  key={option.id}
                  type="button"
                  role="tab"
                  aria-selected={scopeFilter === option.id}
                  onClick={() => setScopeFilter(option.id)}
                  className={cn(
                    'rounded-lg px-2 py-1.5 text-xs font-bold transition',
                    scopeFilter === option.id
                      ? 'bg-white text-slate-950 shadow-sm'
                      : 'text-slate-600 hover:text-slate-900',
                  )}
                >
                  {option.label}
                </button>
              ))}
            </div>
          </div>

          <div className="mt-3 min-h-0 flex-1 space-y-4 overflow-y-auto pr-0.5">
            {scopeFilter !== 'session' ? (
              <section aria-label={t('Global notes')}>
                <div className="mb-1.5 flex items-center justify-between px-1">
                  <span className="text-[0.68rem] font-black uppercase tracking-[0.14em] text-slate-400">{t('Global notes')}</span>
                  <span className="rounded-full bg-slate-100 px-2 py-0.5 text-[0.65rem] font-bold text-slate-500">{filteredGlobal.length}</span>
                </div>
                {filteredGlobal.length === 0 ? (
                  <div className="rounded-2xl border border-dashed border-slate-200 bg-slate-50/60 px-3 py-4 text-center text-xs text-slate-500">
                    {catalog.length === 0 ? t('No global notebooks yet. Create one to start taking notes.') : t('No matching global notebooks.')}
                  </div>
                ) : (
                  <div className="space-y-1.5">
                    {filteredGlobal.map((item) => {
                      const active = selected?.kind === 'global' && selected.id === item.id;
                      const itemTitle = item.title || t('Global notebook');
                      return (
                        <button
                          key={item.id}
                          type="button"
                          onClick={() => setSelected({ kind: 'global', id: item.id })}
                          className={cn(
                            'group flex w-full items-center gap-2.5 rounded-2xl border px-3 py-2.5 text-left transition',
                            active
                              ? 'border-blue-300 bg-blue-50/85 shadow-sm'
                              : 'border-slate-200/70 bg-white/80 hover:border-slate-300 hover:bg-slate-50/90',
                          )}
                        >
                          <span
                            className="h-7 w-7 shrink-0 rounded-xl border border-black/10 shadow-inner grid place-items-center"
                            style={{ background: item.color }}
                            aria-hidden="true"
                          >
                            <StickyNote size={13} className="text-slate-700/80" />
                          </span>
                          <div className="min-w-0 flex-1">
                            <div className="flex items-center gap-1.5">
                              <strong className="truncate text-xs font-bold text-slate-900">{itemTitle}</strong>
                            </div>
                            <div className="mt-0.5 flex items-center gap-1.5 text-[0.68rem] font-medium text-slate-500">
                              <span>{item.hidden ? t('Library only') : t('Floating open')}</span>
                            </div>
                          </div>
                          {!item.hidden ? (
                            <span className="shrink-0 rounded-full bg-emerald-100/90 px-2 py-0.5 text-[0.62rem] font-bold text-emerald-700">
                              {t('Floating')}
                            </span>
                          ) : null}
                        </button>
                      );
                    })}
                  </div>
                )}
              </section>
            ) : null}

            {scopeFilter !== 'global' ? (
              <section aria-label={t('Session notes')}>
                <div className="mb-1.5 flex items-center justify-between px-1">
                  <span className="text-[0.68rem] font-black uppercase tracking-[0.14em] text-slate-400">{t('Session notes')}</span>
                  <span className="rounded-full bg-slate-100 px-2 py-0.5 text-[0.65rem] font-bold text-slate-500">{filteredSessions.length}</span>
                </div>
                {filteredSessions.length === 0 ? (
                  <div className="rounded-2xl border border-dashed border-slate-200 bg-slate-50/60 px-3 py-4 text-center text-xs text-slate-500">
                    {t('No matching sessions.')}
                  </div>
                ) : (
                  <div className="space-y-1.5">
                    {filteredSessions.map((session) => {
                      const active = selected?.kind === 'session' && selected.sessionKey === session.sessionKey;
                      return (
                        <button
                          key={session.sessionKey}
                          type="button"
                          onClick={() => setSelected({ kind: 'session', sessionKey: session.sessionKey })}
                          className={cn(
                            'group flex w-full items-center gap-2.5 rounded-2xl border px-3 py-2.5 text-left transition',
                            active
                              ? 'border-blue-300 bg-blue-50/85 shadow-sm'
                              : 'border-slate-200/70 bg-white/80 hover:border-slate-300 hover:bg-slate-50/90',
                          )}
                        >
                          <span className="grid h-7 w-7 shrink-0 place-items-center rounded-xl border border-slate-200/80 bg-slate-100/80 text-slate-600" aria-hidden="true">
                            <FileText size={13} />
                          </span>
                          <div className="min-w-0 flex-1">
                            <strong className="block truncate text-xs font-bold text-slate-900">{displayTitle(session)}</strong>
                            <div className="mt-0.5 flex items-center gap-1.5 text-[0.68rem] font-medium text-slate-500">
                              <span className="truncate">{session.agentId}</span>
                              <span>·</span>
                              <span className="shrink-0">{formatAgo(session.lastActiveAt)}</span>
                            </div>
                          </div>
                        </button>
                      );
                    })}
                  </div>
                )}
              </section>
            ) : null}
          </div>
        </Card>

        <Card className="notebooks-page-editor-shell flex min-h-[420px] flex-col overflow-hidden border-white/80 bg-white/88 shadow-sm lg:min-h-0">
          {selectedGlobal ? (
            <GlobalNotebookDetail key={selectedGlobal.id} item={selectedGlobal} />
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
                  {t('Pick any global or session notebook from the list on the left, or create a new global Hub notebook.')}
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
}: {
  item: ReturnType<typeof useNotebookCatalog>[number];
}) {
  const { t } = useI18n();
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
  const paletteRef = useRef<HTMLDivElement>(null);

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
        layoutController.edit(JSON.stringify({ ...value, ...change }));
      }
    } catch {
      /* ignore invalid layout */
    }
  };

  const title = parsedLayout.title || t('Global notebook');
  const beginRename = () => {
    setNameDraft(parsedLayout.title || title);
    setRenaming(true);
  };
  const commitRename = () => {
    updateLayout({ title: nameDraft.trim().slice(0, 120) });
    setRenaming(false);
  };

  return (
    <>
      <header className="flex shrink-0 flex-wrap items-center justify-between gap-3 border-b border-slate-200/75 bg-white/90 px-4 py-3 sm:px-5">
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
                autoFocus
                value={nameDraft}
                maxLength={120}
                aria-label={t('Notebook name')}
                onChange={(event) => setNameDraft(event.target.value)}
                onBlur={commitRename}
                onKeyDown={(event) => {
                  if (event.key === 'Enter') { event.preventDefault(); commitRename(); }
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
              {t('Global Hub notebook')} · {parsedLayout.hidden ? t('Floating card hidden') : t('Floating card open')}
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
            onClick={() => updateLayout({ hidden: !parsedLayout.hidden })}
          >
            {parsedLayout.hidden ? <Eye size={14} /> : <EyeOff size={14} />}
            {parsedLayout.hidden ? t('Open floating card') : t('Hide floating card')}
          </Button>
        </div>
      </header>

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
      <header className="flex shrink-0 flex-wrap items-center justify-between gap-3 border-b border-slate-200/75 bg-white/90 px-4 py-3 sm:px-5">
        <div className="flex min-w-0 flex-1 items-center gap-2.5">
          <span className="grid h-8 w-8 shrink-0 place-items-center rounded-xl border border-blue-200/80 bg-blue-50 text-blue-600" aria-hidden="true">
            <FileText size={15} />
          </span>
          <div className="min-w-0 flex-1">
            <h3 className="truncate text-sm font-black text-slate-950 sm:text-base">{title}</h3>
            <p className="truncate text-[0.7rem] font-medium text-slate-500">
              {t('Session notebook')} · {session.agentId} · {formatAgo(session.lastActiveAt)}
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
