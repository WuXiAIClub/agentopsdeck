import { useEffect, useRef, useState } from 'react';
import {
  ArrowDownToLine,
  Bot,
  ChevronDown,
  ChevronUp,
  FolderOpen,
  Gauge,
  Pencil,
  RefreshCcw,
  Search,
  Sparkles,
  X,
} from 'lucide-react';
import { ApiResponseError, openMountedSessions } from '../api';
import { useI18n } from '../lib/i18n';
import type { MountMeta } from '../lib/mounted-sessions';
import { Button } from './ui/button';
import { editText } from './ui/edit-text';
import { extractFileEntries, summarizeTokenUsage } from './RemoteSessionControls';

type MountedWriter = {
  updateSettings: (
    payload: { title: string } | { model: string | null; thinking?: string | null },
    requestId: string,
    abort: AbortSignal,
  ) => Promise<unknown>;
};

type ModelCatalogState = {
  supported: boolean;
  runtime: string;
  supportsThinking: boolean;
  models: Array<{ id: string; label: string }>;
  currentModel: string | null;
  modelOverride: string | null;
  currentThinking: string | null;
};

type OpenPanel = 'model' | 'tokens' | 'files' | 'skills' | undefined;

const THINKING_OPTIONS = ['', 'low', 'medium', 'high', 'xhigh'];

export function MountedSessionControls({
  mountId,
  meta,
  session,
  writer,
  modelLabel,
  running,
  autoScroll,
  onToggleAutoScroll,
  searchQuery,
  onSearchChange,
  matchCount,
  activeMatchIndex,
  onPrevMatch,
  onNextMatch,
  onMutated,
}: {
  mountId: string;
  meta?: MountMeta | undefined;
  session?: Record<string, unknown> | null | undefined;
  writer?: MountedWriter | undefined;
  modelLabel?: string | undefined;
  running: boolean;
  autoScroll: boolean;
  onToggleAutoScroll: () => void;
  searchQuery: string;
  onSearchChange: (value: string) => void;
  matchCount: number;
  activeMatchIndex: number;
  onPrevMatch: () => void;
  onNextMatch: () => void;
  onMutated: () => void;
}) {
  const { t } = useI18n();
  const [openPanel, setOpenPanel] = useState<OpenPanel>();
  const [searchOpen, setSearchOpen] = useState(false);
  const [catalog, setCatalog] = useState<ModelCatalogState>();
  const [modelDraft, setModelDraft] = useState('');
  const [thinkingDraft, setThinkingDraft] = useState('');
  const [customModel, setCustomModel] = useState(false);
  const [panelLoading, setPanelLoading] = useState(false);
  const [panelError, setPanelError] = useState('');
  const [panelNotice, setPanelNotice] = useState('');
  const [saving, setSaving] = useState(false);
  const [resourceData, setResourceData] = useState<Record<string, unknown>>();
  const wrapRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!openPanel) return;
    const onOutside = (event: PointerEvent) => {
      if (wrapRef.current && event.target instanceof Node && !wrapRef.current.contains(event.target)) {
        setOpenPanel(undefined);
      }
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setOpenPanel(undefined);
    };
    document.addEventListener('pointerdown', onOutside, true);
    window.addEventListener('keydown', onKey, true);
    return () => {
      document.removeEventListener('pointerdown', onOutside, true);
      window.removeEventListener('keydown', onKey, true);
    };
  }, [openPanel]);

  useEffect(() => {
    if (!openPanel) return;
    const controller = new AbortController();
    setPanelLoading(true);
    setPanelError('');
    setPanelNotice('');
    setResourceData(undefined);
    const load = async () => {
      const client = await openMountedSessions(true);
      if (openPanel === 'model') {
        const res = await client.models(mountId, controller.signal);
        if (controller.signal.aborted) return;
        setCatalog(res);
        setModelDraft(res.modelOverride ?? res.currentModel ?? '');
        setThinkingDraft(res.currentThinking ?? '');
        setCustomModel(false);
      } else if (openPanel === 'tokens') {
        const now = Date.now();
        const from = now - 7 * 24 * 3600 * 1000;
        const res = await client.resource(mountId, 'token-usage', `?from=${from}&to=${now}&bucketMs=3600000`, controller.signal);
        if (!controller.signal.aborted) setResourceData(res);
      } else if (openPanel === 'files') {
        const res = await client.resource(mountId, 'files', undefined, controller.signal);
        if (!controller.signal.aborted) setResourceData(res);
      } else if (openPanel === 'skills') {
        const res = await client.resource(mountId, 'skills', undefined, controller.signal);
        if (!controller.signal.aborted) setResourceData(res);
      }
    };
    void load()
      .catch(err => {
        if (controller.signal.aborted) return;
        if (err instanceof ApiResponseError && err.status === 404 && (openPanel === 'skills' || openPanel === 'files' || openPanel === 'tokens')) {
          setResourceData({});
          return;
        }
        setPanelError(t('Shared chat unavailable. Refresh to check access.'));
      })
      .finally(() => { if (!controller.signal.aborted) setPanelLoading(false); });
    return () => controller.abort();
  }, [openPanel, mountId, t]);

  const applyModel = async (reset = false) => {
    if (!writer || saving) return;
    setSaving(true);
    setPanelError('');
    setPanelNotice('');
    const controller = new AbortController();
    try {
      const payload = reset
        ? { model: null, ...(catalog?.supportsThinking ? { thinking: null } : {}) }
        : { model: modelDraft.trim() || null, ...(catalog?.supportsThinking ? { thinking: thinkingDraft.trim() || null } : {}) };
      await writer.updateSettings(payload, crypto.randomUUID(), controller.signal);
      if (!controller.signal.aborted) {
        setPanelNotice(t('Settings change accepted; refreshing current view.'));
        onMutated();
      }
    } catch {
      if (!controller.signal.aborted) setPanelError(t('Could not confirm the change. Check sharing status before trying again.'));
    } finally {
      if (!controller.signal.aborted) setSaving(false);
    }
  };

  const renameSession = () => {
    if (!writer) return;
    editText({
      title: t('Rename session'),
      initial: meta?.title ?? (typeof session?.title === 'string' ? session.title : ''),
      maxLength: 200,
      onSave: async nextTitle => {
        const trimmed = nextTitle.trim();
        if (!trimmed) return;
        const controller = new AbortController();
        await writer.updateSettings({ title: trimmed }, crypto.randomUUID(), controller.signal);
        const caption = `${trimmed} · ${meta?.publisherLabel ?? meta?.publisher ?? ''}`.replace(/ · $/, '');
        window.dispatchEvent(new CustomEvent('aod:mounted-meta', { detail: { id: mountId, title: caption, runtime: meta?.runtime } }));
        onMutated();
      },
    });
  };

  const togglePanel = (panel: Exclude<OpenPanel, undefined>) => {
    setOpenPanel(prev => prev === panel ? undefined : panel);
  };

  const totalTokens = typeof session?.totalTokens === 'number' ? session.totalTokens : undefined;
  const filesList = extractFileEntries(resourceData);
  const tokenSummary = openPanel === 'tokens' ? summarizeTokenUsage(resourceData) : null;
  const skillsList = Array.isArray(resourceData?.skills) ? resourceData.skills as Array<Record<string, unknown>> : [];

  return (
    <div ref={wrapRef} className="relative shrink-0 border-b border-slate-200/70 dark:border-slate-700/70">
      <div className="flex flex-wrap items-center justify-between gap-1.5 px-3 py-1.5 text-xs">
        <div className="flex min-w-0 items-center gap-1.5">
          {meta?.runtime && (
            <span className="rounded-md bg-slate-100 px-1.5 py-0.5 text-[11px] font-medium text-slate-600 dark:bg-slate-800 dark:text-slate-300">
              {meta.runtime}
            </span>
          )}
          <button
            type="button"
            onClick={() => togglePanel('model')}
            className="inline-flex min-w-0 max-w-[180px] items-center gap-1 rounded-md bg-indigo-50 px-1.5 py-0.5 text-[11px] font-medium text-indigo-700 hover:bg-indigo-100 dark:bg-indigo-950/60 dark:text-indigo-300 dark:hover:bg-indigo-900/60"
            title={t('Session model')}
          >
            <Bot size={11} className="shrink-0" aria-hidden="true" />
            <span className="truncate">{modelLabel ?? t('Default model')}</span>
          </button>
          {running && (
            <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-amber-100 px-2 py-0.5 text-[11px] font-medium text-amber-800 dark:bg-amber-950/60 dark:text-amber-300">
              <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-amber-500" />
              {t('Running')}
            </span>
          )}
          {meta && (
            <span className="hidden truncate text-slate-500 sm:inline dark:text-slate-400">
              {t('From {source}', { source: meta.publisherLabel ?? meta.publisher })}
            </span>
          )}
        </div>
        <div className="flex shrink-0 items-center gap-0.5">
          {writer && (
            <button
              type="button"
              onClick={renameSession}
              aria-label={t('Rename session')}
              title={t('Rename session')}
              className="rounded-md p-1 text-slate-500 hover:bg-slate-100 hover:text-slate-800 dark:text-slate-400 dark:hover:bg-slate-800 dark:hover:text-slate-100"
            >
              <Pencil size={13} />
            </button>
          )}
          <button
            type="button"
            onClick={() => togglePanel('tokens')}
            aria-label={t('Token usage')}
            title={totalTokens !== undefined ? `${t('Token usage')} · ${totalTokens.toLocaleString()}` : t('Token usage')}
            className={`rounded-md p-1 hover:bg-slate-100 dark:hover:bg-slate-800 ${openPanel === 'tokens' ? 'bg-slate-100 text-blue-600 dark:bg-slate-800 dark:text-blue-400' : 'text-slate-500 dark:text-slate-400'}`}
          >
            <Gauge size={13} />
          </button>
          <button
            type="button"
            onClick={() => togglePanel('files')}
            aria-label={t('Session files')}
            title={t('Session files')}
            className={`rounded-md p-1 hover:bg-slate-100 dark:hover:bg-slate-800 ${openPanel === 'files' ? 'bg-slate-100 text-blue-600 dark:bg-slate-800 dark:text-blue-400' : 'text-slate-500 dark:text-slate-400'}`}
          >
            <FolderOpen size={13} />
          </button>
          <button
            type="button"
            onClick={() => togglePanel('skills')}
            aria-label={t('Skills')}
            title={t('Skills')}
            className={`rounded-md p-1 hover:bg-slate-100 dark:hover:bg-slate-800 ${openPanel === 'skills' ? 'bg-slate-100 text-blue-600 dark:bg-slate-800 dark:text-blue-400' : 'text-slate-500 dark:text-slate-400'}`}
          >
            <Sparkles size={13} />
          </button>
          <button
            type="button"
            onClick={() => setSearchOpen(v => !v)}
            aria-label={t('Search messages')}
            title={t('Search messages')}
            className={`rounded-md p-1 hover:bg-slate-100 dark:hover:bg-slate-800 ${searchOpen || searchQuery ? 'bg-slate-100 text-blue-600 dark:bg-slate-800 dark:text-blue-400' : 'text-slate-500 dark:text-slate-400'}`}
          >
            <Search size={13} />
          </button>
          <button
            type="button"
            onClick={onToggleAutoScroll}
            aria-pressed={autoScroll}
            aria-label={t('Auto-scroll')}
            title={t('Auto-scroll')}
            className={`rounded-md p-1 hover:bg-slate-100 dark:hover:bg-slate-800 ${autoScroll ? 'text-blue-600 dark:text-blue-400' : 'text-slate-400 dark:text-slate-500'}`}
          >
            <ArrowDownToLine size={13} />
          </button>
          <button
            type="button"
            onClick={onMutated}
            aria-label={t('Refresh')}
            title={t('Refresh')}
            className="rounded-md p-1 text-slate-500 hover:bg-slate-100 hover:text-slate-800 dark:text-slate-400 dark:hover:bg-slate-800 dark:hover:text-slate-100"
          >
            <RefreshCcw size={13} />
          </button>
          <span className={writer
            ? 'ml-1 shrink-0 rounded-full bg-emerald-100 px-2 py-0.5 text-[10px] font-medium text-emerald-700 dark:bg-emerald-950/60 dark:text-emerald-300'
            : 'ml-1 shrink-0 rounded-full bg-slate-100 px-2 py-0.5 text-[10px] font-medium text-slate-600 dark:bg-slate-800 dark:text-slate-300'}>
            {writer ? t('Collaborating') : t('View only')}
          </span>
        </div>
      </div>

      {searchOpen && (
        <div className="flex items-center gap-1.5 border-t border-slate-200/60 bg-slate-50/80 px-3 py-1 text-xs dark:border-slate-700/60 dark:bg-slate-900/60">
          <Search size={12} className="shrink-0 text-slate-400" aria-hidden="true" />
          <input
            type="search"
            name="mounted-session-search"
            value={searchQuery}
            onChange={e => onSearchChange(e.target.value)}
            placeholder={t('Search messages')}
            className="min-w-0 flex-1 bg-transparent text-xs outline-none placeholder:text-slate-400"
            autoFocus
          />
          {searchQuery && (
            <span className="shrink-0 tabular-nums text-[11px] text-slate-500">
              {matchCount > 0 ? `${activeMatchIndex + 1}/${matchCount}` : '0'}
            </span>
          )}
          <button type="button" disabled={!matchCount} onClick={onPrevMatch} className="rounded p-0.5 text-slate-500 hover:bg-slate-200/60 disabled:opacity-40 dark:hover:bg-slate-800" aria-label={t('Previous')}><ChevronUp size={13} /></button>
          <button type="button" disabled={!matchCount} onClick={onNextMatch} className="rounded p-0.5 text-slate-500 hover:bg-slate-200/60 disabled:opacity-40 dark:hover:bg-slate-800" aria-label={t('Next')}><ChevronDown size={13} /></button>
          <button type="button" onClick={() => { onSearchChange(''); setSearchOpen(false); }} className="rounded p-0.5 text-slate-400 hover:text-slate-700 dark:hover:text-slate-200" aria-label={t('Close')}><X size={13} /></button>
        </div>
      )}

      {openPanel && (
        <div className="absolute left-2 right-2 top-full z-30 mt-1 max-h-72 overflow-y-auto rounded-xl border border-slate-200/90 bg-white/98 p-3 text-xs shadow-xl backdrop-blur dark:border-slate-700 dark:bg-slate-900/98">
          <div className="mb-2 flex items-center justify-between gap-2">
            <strong className="text-xs font-semibold">
              {openPanel === 'model' ? t('Session model')
                : openPanel === 'tokens' ? t('Token usage')
                  : openPanel === 'files' ? t('Session files')
                    : t('Skills')}
            </strong>
            <button type="button" onClick={() => setOpenPanel(undefined)} className="rounded p-0.5 text-slate-400 hover:bg-slate-100 hover:text-slate-700 dark:hover:bg-slate-800 dark:hover:text-slate-200" aria-label={t('Close')}>
              <X size={14} />
            </button>
          </div>
          {panelLoading ? (
            <p role="status" className="text-slate-500">{t('Loading…')}</p>
          ) : panelError ? (
            <p role="alert" className="text-red-600 dark:text-red-400">{panelError}</p>
          ) : openPanel === 'model' ? (
            catalog && !catalog.supported ? (
              <p className="text-slate-500">{t('Set provider and model in the dedicated Hermes configuration')}</p>
            ) : (
              <div className="space-y-2.5">
                {!writer && (
                  <p className="text-[11px] text-amber-700 dark:text-amber-300">{t('View only')}</p>
                )}
                <select
                  name="mounted-session-model"
                  aria-label={t('Session model')}
                  disabled={!writer || saving}
                  value={customModel ? '__custom__' : modelDraft}
                  onChange={e => {
                    const v = e.currentTarget.value;
                    setCustomModel(v === '__custom__');
                    if (v !== '__custom__') setModelDraft(v);
                  }}
                  className="min-h-8 w-full rounded-lg border border-slate-200 bg-white px-2 text-xs dark:border-slate-700 dark:bg-slate-800"
                >
                  <option value="">{t('Default model')}</option>
                  {catalog?.models.map(m => <option key={m.id} value={m.id}>{m.label}</option>)}
                  {modelDraft && !catalog?.models.some(m => m.id === modelDraft) && <option value={modelDraft}>{modelDraft}</option>}
                  <option value="__custom__">{t('Custom model…')}</option>
                </select>
                {customModel && (
                  <input
                    type="text"
                    name="mounted-session-custom-model"
                    disabled={!writer || saving}
                    value={modelDraft}
                    onChange={e => setModelDraft(e.target.value)}
                    placeholder={t('model-id')}
                    className="min-h-8 w-full rounded-lg border border-slate-200 bg-white px-2 text-xs dark:border-slate-700 dark:bg-slate-800"
                  />
                )}
                {catalog?.supportsThinking && (
                  <select
                    name="mounted-session-thinking"
                    aria-label={t('Thinking')}
                    disabled={!writer || saving}
                    value={thinkingDraft}
                    onChange={e => setThinkingDraft(e.target.value)}
                    className="min-h-8 w-full rounded-lg border border-slate-200 bg-white px-2 text-xs dark:border-slate-700 dark:bg-slate-800"
                  >
                    {THINKING_OPTIONS.map(opt => <option key={opt} value={opt}>{opt || t('Default')}</option>)}
                  </select>
                )}
                {panelNotice && <p role="status" className="text-[11px] text-emerald-700 dark:text-emerald-300">{panelNotice}</p>}
                {writer && (
                  <div className="flex items-center justify-end gap-2">
                    <Button type="button" size="sm" variant="secondary" disabled={saving} onClick={() => void applyModel(true)}>
                      {t('Reset')}
                    </Button>
                    <Button type="button" size="sm" disabled={saving} onClick={() => void applyModel(false)}>
                      {saving ? '…' : t('Apply')}
                    </Button>
                  </div>
                )}
              </div>
            )
          ) : openPanel === 'tokens' ? (
            <div className="space-y-1.5 text-xs">
              {totalTokens !== undefined && (
                <div className="flex justify-between"><span className="text-slate-500">{t('Total')}</span><strong className="tabular-nums">{totalTokens.toLocaleString()}</strong></div>
              )}
              {tokenSummary ? (
                <>
                  <div className="flex justify-between gap-2"><span className="text-slate-500">{t('Input tokens')}</span><span className="tabular-nums font-medium">{tokenSummary.inputTokens.toLocaleString()}</span></div>
                  <div className="flex justify-between gap-2"><span className="text-slate-500">{t('Output tokens')}</span><span className="tabular-nums font-medium">{tokenSummary.outputTokens.toLocaleString()}</span></div>
                  {tokenSummary.cacheReadTokens > 0 && (
                    <div className="flex justify-between gap-2"><span className="text-slate-500">{t('Cache read')}</span><span className="tabular-nums font-medium">{tokenSummary.cacheReadTokens.toLocaleString()}</span></div>
                  )}
                  {tokenSummary.cacheWriteTokens > 0 && (
                    <div className="flex justify-between gap-2"><span className="text-slate-500">{t('Cache write')}</span><span className="tabular-nums font-medium">{tokenSummary.cacheWriteTokens.toLocaleString()}</span></div>
                  )}
                  {tokenSummary.models.length > 0 && (
                    <div className="mt-1.5 border-t border-slate-200/70 pt-1.5 dark:border-slate-700/70">
                      {tokenSummary.models.map(item => (
                        <div key={item.model} className="flex justify-between gap-2 text-[11px]">
                          <span className="truncate font-mono text-slate-600 dark:text-slate-300">{item.model}</span>
                          <span className="shrink-0 tabular-nums text-slate-500">{(item.inputTokens + item.outputTokens).toLocaleString()}</span>
                        </div>
                      ))}
                    </div>
                  )}
                </>
              ) : resourceData?.summary && typeof resourceData.summary === 'object' ? (
                Object.entries(resourceData.summary as Record<string, unknown>)
                  .filter(([, v]) => typeof v === 'number' || typeof v === 'string')
                  .map(([k, v]) => (
                    <div key={k} className="flex justify-between gap-2">
                      <span className="truncate text-slate-500">{k}</span>
                      <span className="tabular-nums font-medium">{typeof v === 'number' ? v.toLocaleString() : String(v)}</span>
                    </div>
                  ))
              ) : (
                <p className="text-slate-500">—</p>
              )}
            </div>
          ) : openPanel === 'files' ? (
            filesList.length === 0 ? (
              <p className="text-slate-500">—</p>
            ) : (
              <ul className="space-y-1">
                {filesList.slice(0, 60).map((f, idx) => (
                  <li key={`${f.path}-${idx}`} className="flex items-center gap-1.5 rounded px-1.5 py-0.5 text-[11px] hover:bg-slate-100 dark:hover:bg-slate-800">
                    {f.kind && <span className="shrink-0 rounded bg-slate-100 px-1 text-[10px] text-slate-500 dark:bg-slate-800 dark:text-slate-400">{f.kind}</span>}
                    <span className="min-w-0 truncate font-mono">{f.path}</span>
                  </li>
                ))}
              </ul>
            )
          ) : (
            skillsList.length === 0 ? (
              <p className="text-slate-500">—</p>
            ) : (
              <ul className="space-y-1">
                {skillsList.slice(0, 60).map((s, idx) => (
                  <li key={idx} className="truncate rounded px-1.5 py-0.5 text-[11px] hover:bg-slate-100 dark:hover:bg-slate-800">
                    <strong>{String(s.name ?? s.id ?? '')}</strong>
                    {typeof s.description === 'string' && s.description ? ` — ${s.description}` : ''}
                  </li>
                ))}
              </ul>
            )
          )}
        </div>
      )}
    </div>
  );
}
