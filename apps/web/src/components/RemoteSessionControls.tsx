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
import type { SessionSummary } from '@agentopsdeck/shared';
import { ApiResponseError, recoveryScope, type api as ApiType } from '../api';
import { useI18n } from '../lib/i18n';
import { Button } from './ui/button';
import { editText } from './ui/edit-text';

type OpenPanel = 'model' | 'tokens' | 'files' | 'skills' | undefined;

const THINKING_OPTIONS = ['', 'low', 'medium', 'high', 'xhigh'];

function resolveRemoteConnectionId(session: SessionSummary): string | undefined {
  const explicit = (session as SessionSummary & { envConnectionId?: string }).envConnectionId;
  if (explicit && explicit.trim()) return explicit.trim();
  const idx = session.sessionKey.indexOf(':');
  if (idx > 0 && !session.sessionKey.startsWith('antigravity:')) {
    return session.sessionKey.slice(0, idx);
  }
  return undefined;
}

function resolveRemoteRuntime(session: SessionSummary): string {
  const raw = session.source || session.agentId || session.sessionKey.split(':')[0] || '';
  if (raw === 'claude-code' || raw === 'ghcp' || raw === 'antigravity' || raw === 'codex' || raw === 'hermes') {
    return raw;
  }
  return 'openclaw';
}

export function RemoteSessionControls({
  api,
  binding,
  session,
  running,
  autoScroll,
  onToggleAutoScroll,
  searchQuery,
  onSearchChange,
  matchCount,
  activeMatchIndex,
  onPrevMatch,
  onNextMatch,
  onRefresh,
}: {
  api: typeof ApiType;
  binding: string;
  session: SessionSummary;
  running: boolean;
  autoScroll: boolean;
  onToggleAutoScroll?: (() => void) | undefined;
  searchQuery: string;
  onSearchChange: (value: string) => void;
  matchCount: number;
  activeMatchIndex: number;
  onPrevMatch: () => void;
  onNextMatch: () => void;
  onRefresh: () => void;
}) {
  const { t } = useI18n();
  const [openPanel, setOpenPanel] = useState<OpenPanel>();
  const [searchOpen, setSearchOpen] = useState(false);
  const [models, setModels] = useState<Array<{ id: string; label: string }>>([]);
  const [modelDraft, setModelDraft] = useState('');
  const [thinkingDraft, setThinkingDraft] = useState('');
  const [customModel, setCustomModel] = useState(false);
  const [panelLoading, setPanelLoading] = useState(false);
  const [panelError, setPanelError] = useState('');
  const [panelNotice, setPanelNotice] = useState('');
  const [writeForbidden, setWriteForbidden] = useState(false);
  const [saving, setSaving] = useState(false);
  const [resourceData, setResourceData] = useState<Record<string, unknown>>();
  const wrapRef = useRef<HTMLDivElement>(null);

  const runtime = resolveRemoteRuntime(session);
  const connectionId = resolveRemoteConnectionId(session);
  const supportsModelChange = runtime !== 'hermes';
  const supportsThinking = runtime === 'codex' || runtime === 'claude-code' || runtime === 'antigravity';
  const modelLabel = session.model;
  const totalTokens = typeof session.totalTokens === 'number' ? session.totalTokens : undefined;

  useEffect(() => {
    setOpenPanel(undefined);
    setWriteForbidden(false);
    setPanelError('');
    setPanelNotice('');
    setResourceData(undefined);
  }, [session.sessionKey, binding]);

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
      if (openPanel === 'model') {
        setModelDraft(session.model ?? '');
        setThinkingDraft(session.thinkingLevel ?? '');
        setCustomModel(false);
        if (!supportsModelChange) return;
        if (connectionId) {
          try {
            const res = await api.runtimeModels(connectionId, runtime, controller.signal);
            if (!controller.signal.aborted) setModels(res.models ?? []);
          } catch (err) {
            if (!controller.signal.aborted) {
              if (err instanceof ApiResponseError && err.status === 403) {
                setWriteForbidden(true);
              }
              setModels([]);
            }
          }
        }
      } else if (openPanel === 'tokens') {
        const now = Date.now();
        const from = now - 7 * 24 * 3600 * 1000;
        const res = await api.sessionTokenUsage(session.sessionKey, from, now, 3600_000, controller.signal);
        if (!controller.signal.aborted) setResourceData(res as unknown as Record<string, unknown>);
      } else if (openPanel === 'files') {
        const res = await api.sessionFiles(session.sessionKey, controller.signal);
        if (!controller.signal.aborted) setResourceData(res as unknown as Record<string, unknown>);
      } else if (openPanel === 'skills') {
        const res = await api.sessionSkills(session.sessionKey, controller.signal);
        if (!controller.signal.aborted) setResourceData(res as unknown as Record<string, unknown>);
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
  }, [openPanel, api, session.sessionKey, connectionId, runtime, supportsModelChange, t]);

  const applyModel = async (reset = false) => {
    if (saving || writeForbidden) return;
    const scope = recoveryScope();
    if (!scope) {
      setPanelError(t('Could not confirm the change. Check sharing status before trying again.'));
      return;
    }
    setSaving(true);
    setPanelError('');
    setPanelNotice('');
    try {
      const payload = reset
        ? { model: null, ...(supportsThinking ? { thinking: null } : {}) }
        : {
            model: modelDraft.trim() || null,
            ...(supportsThinking ? { thinking: thinkingDraft.trim() || null } : {}),
          };
      await api.updateSettings(session.sessionKey, payload, crypto.randomUUID(), scope);
      setPanelNotice(t('Settings change accepted; refreshing current view.'));
      onRefresh();
    } catch (err) {
      if (err instanceof ApiResponseError && err.status === 403) {
        setWriteForbidden(true);
        setPanelError(t('View only'));
      } else {
        const detail = err instanceof ApiResponseError && err.message && err.message !== `HTTP ${err.status}`
          ? ` (${err.status}: ${err.message})`
          : '';
        setPanelError(`${t('Could not confirm the change. Check sharing status before trying again.')}${detail}`);
      }
    } finally {
      setSaving(false);
    }
  };

  const renameSession = () => {
    if (writeForbidden) return;
    const scope = recoveryScope();
    if (!scope) return;
    editText({
      title: t('Rename session'),
      initial: session.title ?? '',
      maxLength: 200,
      onSave: async nextTitle => {
        const trimmed = nextTitle.trim();
        if (!trimmed) return;
        await api.updateSettings(session.sessionKey, { title: trimmed }, crypto.randomUUID(), scope);
        onRefresh();
      },
    });
  };

  const togglePanel = (panel: Exclude<OpenPanel, undefined>) => {
    setOpenPanel(prev => prev === panel ? undefined : panel);
  };

  const filesList = Array.isArray(resourceData?.files) ? resourceData.files as Array<Record<string, unknown>> : [];
  const skillsList = Array.isArray(resourceData?.skills) ? resourceData.skills as Array<Record<string, unknown>> : [];

  return (
    <div ref={wrapRef} className="relative shrink-0 border-b border-slate-200/70 dark:border-slate-700/70">
      <div className="flex flex-wrap items-center justify-between gap-1.5 px-3 py-1.5 text-xs">
        <div className="flex min-w-0 items-center gap-1.5">
          {runtime && (
            <span className="rounded-md bg-slate-100 px-1.5 py-0.5 text-[11px] font-medium text-slate-600 dark:bg-slate-800 dark:text-slate-300">
              {runtime}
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
          <span className="hidden truncate text-[11px] text-slate-500 sm:inline dark:text-slate-400">
            {binding}
          </span>
        </div>
        <div className="flex shrink-0 items-center gap-0.5">
          {!writeForbidden && (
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
          {onToggleAutoScroll && (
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
          )}
          <button
            type="button"
            onClick={onRefresh}
            aria-label={t('Refresh')}
            title={t('Refresh')}
            className="rounded-md p-1 text-slate-500 hover:bg-slate-100 hover:text-slate-800 dark:text-slate-400 dark:hover:bg-slate-800 dark:hover:text-slate-100"
          >
            <RefreshCcw size={13} />
          </button>
        </div>
      </div>

      {searchOpen && (
        <div className="flex items-center gap-1.5 border-t border-slate-200/60 bg-slate-50/80 px-3 py-1 text-xs dark:border-slate-700/60 dark:bg-slate-900/60">
          <Search size={12} className="shrink-0 text-slate-400" aria-hidden="true" />
          <input
            type="search"
            name="remote-session-search"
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
            !supportsModelChange ? (
              <p className="text-slate-500">{t('Set provider and model in the dedicated Hermes configuration')}</p>
            ) : (
              <div className="space-y-2.5">
                {writeForbidden && (
                  <p className="text-[11px] text-amber-700 dark:text-amber-300">{t('View only')}</p>
                )}
                <select
                  name="remote-session-model"
                  aria-label={t('Session model')}
                  disabled={writeForbidden || saving}
                  value={customModel ? '__custom__' : modelDraft}
                  onChange={e => {
                    const v = e.currentTarget.value;
                    setCustomModel(v === '__custom__');
                    if (v !== '__custom__') setModelDraft(v);
                  }}
                  className="min-h-8 w-full rounded-lg border border-slate-200 bg-white px-2 text-xs dark:border-slate-700 dark:bg-slate-800"
                >
                  <option value="">{t('Default model')}</option>
                  {models.map(m => <option key={m.id} value={m.id}>{m.label}</option>)}
                  {modelDraft && !models.some(m => m.id === modelDraft) && <option value={modelDraft}>{modelDraft}</option>}
                  <option value="__custom__">{t('Custom model…')}</option>
                </select>
                {customModel && (
                  <input
                    type="text"
                    name="remote-session-custom-model"
                    disabled={writeForbidden || saving}
                    value={modelDraft}
                    onChange={e => setModelDraft(e.target.value)}
                    placeholder={t('model-id')}
                    className="min-h-8 w-full rounded-lg border border-slate-200 bg-white px-2 text-xs dark:border-slate-700 dark:bg-slate-800"
                  />
                )}
                {supportsThinking && (
                  <select
                    name="remote-session-thinking"
                    aria-label={t('Thinking')}
                    disabled={writeForbidden || saving}
                    value={thinkingDraft}
                    onChange={e => setThinkingDraft(e.target.value)}
                    className="min-h-8 w-full rounded-lg border border-slate-200 bg-white px-2 text-xs dark:border-slate-700 dark:bg-slate-800"
                  >
                    {THINKING_OPTIONS.map(opt => <option key={opt} value={opt}>{opt || t('Default')}</option>)}
                  </select>
                )}
                {panelNotice && <p role="status" className="text-[11px] text-emerald-700 dark:text-emerald-300">{panelNotice}</p>}
                {!writeForbidden && (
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
              {resourceData?.summary && typeof resourceData.summary === 'object' ? (
                Object.entries(resourceData.summary as Record<string, unknown>)
                  .filter(([, v]) => typeof v === 'number' || typeof v === 'string')
                  .map(([k, v]) => (
                    <div key={k} className="flex justify-between gap-2">
                      <span className="truncate text-slate-500">{k}</span>
                      <span className="tabular-nums font-medium">{typeof v === 'number' ? v.toLocaleString() : String(v)}</span>
                    </div>
                  ))
              ) : (
                <pre className="max-h-40 overflow-auto whitespace-pre-wrap rounded bg-slate-50 p-2 text-[10px] dark:bg-slate-800">
                  {JSON.stringify(resourceData ?? {}, null, 2)}
                </pre>
              )}
            </div>
          ) : openPanel === 'files' ? (
            filesList.length === 0 ? (
              <p className="text-slate-500">—</p>
            ) : (
              <ul className="space-y-1">
                {filesList.slice(0, 60).map((f, idx) => (
                  <li key={idx} className="truncate rounded px-1.5 py-0.5 font-mono text-[11px] hover:bg-slate-100 dark:hover:bg-slate-800">
                    {String(f.path ?? f.name ?? JSON.stringify(f))}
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
