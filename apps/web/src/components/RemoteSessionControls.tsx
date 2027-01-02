import { useEffect, useRef, useState } from 'react';
import {
  Bot,
  FolderOpen,
  Gauge,
  Pencil,
  RefreshCcw,
  RotateCcw,
  Search,
  Sparkles,
} from 'lucide-react';
import type { SessionSummary } from '@agentopsdeck/shared';
import { ApiResponseError, recoveryScope, type HubConnection, type api as ApiType } from '../api';
import { useI18n } from '../lib/i18n';
import { sessionRuntimeUi } from '../lib/session-runtime-ui';
import { effectiveSessionStatus, sessionStatusLabel } from '../lib/session-utils';
import { AnchoredPanel } from './AnchoredPanel';
import { ToolChainVerbosityControl } from './ToolChainVerbosityControl';
import { AutoScrollControl } from './AutoScrollControl';
import { CodePreviewCollapseButton } from './CodePreviewCollapseControl';
import { CaptionIconButton } from './CaptionIconButton';
import { PaneStatusControls, PaneTitle, usePaneStatusTarget } from './PaneToolbar';
import { Button } from './ui/button';
import { editText } from './ui/edit-text';

const THINKING_OPTIONS = [
  { value: '', label: 'Default' },
  { value: 'low', label: 'Low' },
  { value: 'medium', label: 'Medium' },
  { value: 'high', label: 'High' },
  { value: 'xhigh', label: 'XHigh' },
] as const;
const RUNTIME_NAMES = new Set(['codex', 'claude-code', 'ghcp', 'antigravity', 'hermes', 'openclaw']);

export type TokenUsageSummary = {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  models: Array<{ model: string; inputTokens: number; outputTokens: number }>;
};

export function summarizeTokenUsage(data: Record<string, unknown> | undefined): TokenUsageSummary | null {
  if (!data || !Array.isArray(data.buckets)) return null;
  let inputTokens = 0;
  let outputTokens = 0;
  let cacheReadTokens = 0;
  let cacheWriteTokens = 0;
  const byModel = new Map<string, { inputTokens: number; outputTokens: number }>();
  for (const raw of data.buckets) {
    if (!raw || typeof raw !== 'object') continue;
    const bucket = raw as Record<string, unknown>;
    if (typeof bucket.inputTokens === 'number') inputTokens += bucket.inputTokens;
    if (typeof bucket.outputTokens === 'number') outputTokens += bucket.outputTokens;
    if (typeof bucket.cacheReadTokens === 'number') cacheReadTokens += bucket.cacheReadTokens;
    if (typeof bucket.cacheWriteTokens === 'number') cacheWriteTokens += bucket.cacheWriteTokens;
    if (Array.isArray(bucket.models)) {
      for (const mRaw of bucket.models) {
        if (!mRaw || typeof mRaw !== 'object') continue;
        const m = mRaw as Record<string, unknown>;
        const name = typeof m.model === 'string' && m.model ? m.model : 'default';
        const cur = byModel.get(name) ?? { inputTokens: 0, outputTokens: 0 };
        if (typeof m.inputTokens === 'number') cur.inputTokens += m.inputTokens;
        if (typeof m.outputTokens === 'number') cur.outputTokens += m.outputTokens;
        byModel.set(name, cur);
      }
    }
  }
  return {
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    models: [...byModel.entries()]
      .map(([model, counts]) => ({ model, ...counts }))
      .sort((a, b) => (b.inputTokens + b.outputTokens) - (a.inputTokens + a.outputTokens))
      .slice(0, 8),
  };
}

export function extractFileEntries(data: Record<string, unknown> | undefined): Array<{ path: string; kind?: string }> {
  const list = Array.isArray(data?.entries) ? data.entries
    : Array.isArray(data?.files) ? data.files
      : [];
  return list
    .map(item => {
      if (!item || typeof item !== 'object') return null;
      const rec = item as Record<string, unknown>;
      const path = typeof rec.path === 'string' ? rec.path : typeof rec.name === 'string' ? rec.name : '';
      if (!path) return null;
      const kind = typeof rec.kind === 'string' ? rec.kind : undefined;
      return kind ? { path, kind } : { path };
    })
    .filter((item): item is { path: string; kind?: string } => item !== null);
}

function resolveRemoteRuntime(session: SessionSummary): NonNullable<SessionSummary['source']> {
  const raw = session.sessionRef?.runtimeId || session.source || session.agentId || session.sessionKey.split(':')[0] || '';
  if (raw === 'claude-code' || raw === 'ghcp' || raw === 'antigravity' || raw === 'codex' || raw === 'hermes') {
    return raw;
  }
  return 'web';
}

function resolveRemoteConnectionId(session: SessionSummary, connections?: ReadonlyArray<HubConnection>): string | undefined {
  const explicit = (session as SessionSummary & { envConnectionId?: string }).envConnectionId;
  if (explicit && explicit.trim()) return explicit.trim();
  const idx = session.sessionKey.indexOf(':');
  const prefix = idx > 0 ? session.sessionKey.slice(0, idx) : '';
  if (connections && connections.length > 0) {
    if (prefix && connections.some(c => c.id === prefix)) return prefix;
    const enabled = connections.filter(c => c.status !== 'disabled');
    const localConn = enabled.find(c => c.kind === 'local');
    if (localConn) return localConn.id;
    if (enabled.length === 1) return enabled[0]!.id;
  }
  if (prefix && !RUNTIME_NAMES.has(prefix)) {
    return prefix;
  }
  return undefined;
}

export function TokenUsageSummaryView({
  totalTokens,
  data,
}: {
  totalTokens?: number | undefined;
  data?: Record<string, unknown> | undefined;
}) {
  const { t } = useI18n();
  const summary = summarizeTokenUsage(data);
  return (
    <div className="space-y-1.5 text-xs">
      {totalTokens !== undefined && (
        <div className="flex justify-between gap-2">
          <span className="text-slate-500 dark:text-slate-400">{t('Total')}</span>
          <strong className="tabular-nums">{totalTokens.toLocaleString()}</strong>
        </div>
      )}
      {summary ? (
        <>
          <div className="flex justify-between gap-2">
            <span className="text-slate-500 dark:text-slate-400">{t('Input tokens')}</span>
            <span className="tabular-nums font-medium">{summary.inputTokens.toLocaleString()}</span>
          </div>
          <div className="flex justify-between gap-2">
            <span className="text-slate-500 dark:text-slate-400">{t('Output tokens')}</span>
            <span className="tabular-nums font-medium">{summary.outputTokens.toLocaleString()}</span>
          </div>
          {summary.cacheReadTokens > 0 && (
            <div className="flex justify-between gap-2">
              <span className="text-slate-500 dark:text-slate-400">{t('Cache read')}</span>
              <span className="tabular-nums font-medium">{summary.cacheReadTokens.toLocaleString()}</span>
            </div>
          )}
          {summary.cacheWriteTokens > 0 && (
            <div className="flex justify-between gap-2">
              <span className="text-slate-500 dark:text-slate-400">{t('Cache write')}</span>
              <span className="tabular-nums font-medium">{summary.cacheWriteTokens.toLocaleString()}</span>
            </div>
          )}
          {summary.models.length > 0 && (
            <div className="mt-1.5 border-t border-slate-200/70 pt-1.5 dark:border-slate-700/70">
              {summary.models.map(item => (
                <div key={item.model} className="flex justify-between gap-2 text-[11px]">
                  <span className="truncate font-mono text-slate-600 dark:text-slate-300">{item.model}</span>
                  <span className="shrink-0 tabular-nums text-slate-500 dark:text-slate-400">
                    {(item.inputTokens + item.outputTokens).toLocaleString()}
                  </span>
                </div>
              ))}
            </div>
          )}
        </>
      ) : data?.summary && typeof data.summary === 'object' ? (
        Object.entries(data.summary as Record<string, unknown>)
          .filter(([, v]) => typeof v === 'number' || typeof v === 'string')
          .map(([k, v]) => (
            <div key={k} className="flex justify-between gap-2">
              <span className="truncate text-slate-500 dark:text-slate-400">{k}</span>
              <span className="tabular-nums font-medium">{typeof v === 'number' ? v.toLocaleString() : String(v)}</span>
            </div>
          ))
      ) : (
        <p className="text-slate-500 dark:text-slate-400">—</p>
      )}
    </div>
  );
}

export function FileEntriesListView({ data }: { data?: Record<string, unknown> | undefined }) {
  const filesList = extractFileEntries(data);
  if (filesList.length === 0) return <p className="text-xs text-slate-500 dark:text-slate-400">—</p>;
  return (
    <ul className="max-h-60 space-y-1 overflow-y-auto">
      {filesList.slice(0, 60).map((f, idx) => (
        <li key={`${f.path}-${idx}`} className="flex items-center gap-1.5 rounded px-1.5 py-0.5 text-[11px] hover:bg-slate-100 dark:hover:bg-slate-800">
          {f.kind && <span className="shrink-0 rounded bg-slate-100 px-1 text-[10px] text-slate-500 dark:bg-slate-800 dark:text-slate-400">{f.kind}</span>}
          <span className="min-w-0 truncate font-mono">{f.path}</span>
        </li>
      ))}
    </ul>
  );
}

export function SkillsListView({ data }: { data?: Record<string, unknown> | undefined }) {
  const skillsList = Array.isArray(data?.skills) ? data.skills as Array<Record<string, unknown>> : [];
  if (skillsList.length === 0) return <p className="text-xs text-slate-500 dark:text-slate-400">—</p>;
  return (
    <ul className="max-h-60 space-y-1 overflow-y-auto">
      {skillsList.slice(0, 60).map((s, idx) => (
        <li key={idx} className="truncate rounded px-1.5 py-0.5 text-[11px] hover:bg-slate-100 dark:hover:bg-slate-800">
          <strong>{String(s.name ?? s.id ?? '')}</strong>
          {typeof s.description === 'string' && s.description ? ` — ${s.description}` : ''}
        </li>
      ))}
    </ul>
  );
}

export function RemoteSessionControls({
  api,
  binding,
  session,
  connections,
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
  onRefreshSessions,
}: {
  api: typeof ApiType;
  binding: string;
  session: SessionSummary;
  connections?: ReadonlyArray<HubConnection> | undefined;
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
  onRefreshSessions?: (() => void) | undefined;
}) {
  const { t } = useI18n();
  const statusTarget = usePaneStatusTarget();
  const modelAnchor = useRef<HTMLButtonElement>(null);
  const tokensAnchor = useRef<HTMLButtonElement>(null);
  const filesAnchor = useRef<HTMLButtonElement>(null);
  const skillsAnchor = useRef<HTMLButtonElement>(null);
  const searchAnchor = useRef<HTMLButtonElement>(null);

  const [modelOpen, setModelOpen] = useState(false);
  const [tokensOpen, setTokensOpen] = useState(false);
  const [filesOpen, setFilesOpen] = useState(false);
  const [skillsOpen, setSkillsOpen] = useState(false);
  const [searchOpen, setSearchOpen] = useState(false);

  const [models, setModels] = useState<Array<{ id: string; label: string }>>([]);
  const [catalogState, setCatalogState] = useState<'idle' | 'loading' | 'ready' | 'error'>('idle');
  const [catalogAttempt, setCatalogAttempt] = useState(0);
  const [modelDraft, setModelDraft] = useState('');
  const [thinkingDraft, setThinkingDraft] = useState('');
  const [customModel, setCustomModel] = useState(false);
  const [writeForbidden, setWriteForbidden] = useState(false);
  const [saving, setSaving] = useState(false);
  const [modelMessage, setModelMessage] = useState('');

  const [tokensData, setTokensData] = useState<Record<string, unknown>>();
  const [tokensLoading, setTokensLoading] = useState(false);
  const [tokensError, setTokensError] = useState('');
  const [filesData, setFilesData] = useState<Record<string, unknown>>();
  const [filesLoading, setFilesLoading] = useState(false);
  const [filesError, setFilesError] = useState('');
  const [skillsData, setSkillsData] = useState<Record<string, unknown>>();
  const [skillsLoading, setSkillsLoading] = useState(false);
  const [skillsError, setSkillsError] = useState('');

  const runtime = resolveRemoteRuntime(session);
  const ui = sessionRuntimeUi({ source: runtime, ...(session.controlCapabilities ? { controlCapabilities: session.controlCapabilities } : {}) });
  const supportsThinking = !ui.sdk && !ui.configuredModel;
  const connectionId = resolveRemoteConnectionId(session, connections);
  const currentModel = session.model ?? '';
  const currentThinking = supportsThinking ? (session.thinkingLevel ?? '') : '';
  const totalTokens = typeof session.totalTokens === 'number' ? session.totalTokens : undefined;

  useEffect(() => {
    setModelOpen(false);
    setTokensOpen(false);
    setFilesOpen(false);
    setSkillsOpen(false);
    setSearchOpen(false);
    setWriteForbidden(false);
    setModelMessage('');
    setCustomModel(false);
    setModelDraft(currentModel);
    setThinkingDraft(currentThinking);
  }, [session.sessionKey, binding]);

  useEffect(() => {
    if (!modelOpen) return;
    setModelDraft(currentModel);
    setThinkingDraft(currentThinking);
    setCustomModel(false);
    setModelMessage('');
  }, [modelOpen]);

  useEffect(() => {
    const host = modelAnchor.current?.closest('.desktop-session-frame') ?? searchAnchor.current?.closest('.desktop-session-frame');
    if (!host) return;
    const openModel = () => setModelOpen(true);
    const openSearch = () => setSearchOpen(true);
    host.addEventListener('agentopsdeck:session-model', openModel);
    host.addEventListener('agentopsdeck:session-search', openSearch);
    return () => {
      host.removeEventListener('agentopsdeck:session-model', openModel);
      host.removeEventListener('agentopsdeck:session-search', openSearch);
    };
  }, [session.sessionKey, binding]);

  useEffect(() => {
    if (!modelOpen || ui.configuredModel) return;
    const catalogRuntime = ui.modelCatalog;
    if (!connectionId || !catalogRuntime) {
      setModels([]);
      setCatalogState('error');
      return;
    }
    const controller = new AbortController();
    setCatalogState('loading');
    if (catalogAttempt > 0) api.invalidateRuntimeModelsCache(connectionId, catalogRuntime);
    void api.runtimeModels(connectionId, catalogRuntime, controller.signal)
      .then(res => {
        if (controller.signal.aborted) return;
        const list = Array.isArray(res?.models) ? res.models : [];
        setModels(list);
        setCatalogState(list.length > 0 ? 'ready' : 'error');
      })
      .catch(() => {
        if (!controller.signal.aborted) {
          setModels([]);
          setCatalogState('error');
        }
      });
    return () => controller.abort();
  }, [modelOpen, api, connectionId, ui.configuredModel, ui.modelCatalog, catalogAttempt]);

  useEffect(() => {
    if (!tokensOpen) return;
    const controller = new AbortController();
    setTokensLoading(true);
    setTokensError('');
    const now = Date.now();
    void api.sessionTokenUsage(session.sessionKey, now - 7 * 24 * 3600 * 1000, now, 3600_000, controller.signal)
      .then(res => { if (!controller.signal.aborted) setTokensData(res as unknown as Record<string, unknown>); })
      .catch(err => {
        if (controller.signal.aborted) return;
        if (err instanceof ApiResponseError && err.status === 404) setTokensData({});
        else setTokensError(t('Shared chat unavailable. Refresh to check access.'));
      })
      .finally(() => { if (!controller.signal.aborted) setTokensLoading(false); });
    return () => controller.abort();
  }, [tokensOpen, api, session.sessionKey, t]);

  useEffect(() => {
    if (!filesOpen) return;
    const controller = new AbortController();
    setFilesLoading(true);
    setFilesError('');
    void api.sessionFiles(session.sessionKey, controller.signal)
      .then(res => { if (!controller.signal.aborted) setFilesData(res as unknown as Record<string, unknown>); })
      .catch(err => {
        if (controller.signal.aborted) return;
        if (err instanceof ApiResponseError && err.status === 404) setFilesData({});
        else setFilesError(t('Shared chat unavailable. Refresh to check access.'));
      })
      .finally(() => { if (!controller.signal.aborted) setFilesLoading(false); });
    return () => controller.abort();
  }, [filesOpen, api, session.sessionKey, t]);

  useEffect(() => {
    if (!skillsOpen) return;
    const controller = new AbortController();
    setSkillsLoading(true);
    setSkillsError('');
    void api.sessionSkills(session.sessionKey, controller.signal)
      .then(res => { if (!controller.signal.aborted) setSkillsData(res as unknown as Record<string, unknown>); })
      .catch(err => {
        if (controller.signal.aborted) return;
        if (err instanceof ApiResponseError && err.status === 404) setSkillsData({});
        else setSkillsError(t('Shared chat unavailable. Refresh to check access.'));
      })
      .finally(() => { if (!controller.signal.aborted) setSkillsLoading(false); });
    return () => controller.abort();
  }, [skillsOpen, api, session.sessionKey, t]);

  const applyModel = async (reset = false) => {
    if (saving || writeForbidden) return;
    const scope = recoveryScope();
    if (!scope) {
      setModelMessage(t('Could not confirm the change. Check sharing status before trying again.'));
      return;
    }
    setSaving(true);
    setModelMessage('');
    try {
      const payload = reset
        ? { model: null, ...(supportsThinking ? { thinking: null } : {}) }
        : {
            model: modelDraft.trim() || null,
            ...(supportsThinking ? { thinking: thinkingDraft.trim() || null } : {}),
          };
      await api.updateSettings(session.sessionKey, payload, crypto.randomUUID(), scope);
      setModelMessage(t(reset ? 'Settings reset accepted; refreshing current view.' : 'Settings change accepted; refreshing current view.'));
      onRefresh();
      onRefreshSessions?.();
    } catch (err) {
      if (err instanceof ApiResponseError && err.status === 403) {
        setWriteForbidden(true);
        setModelMessage(t('View only'));
      } else {
        const detail = err instanceof Error && err.message ? err.message : String(err);
        setModelMessage(t(reset ? 'Reset unavailable: {error}' : 'Update unavailable: {error}', { error: detail }));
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
        onRefreshSessions?.();
      },
    });
  };

  const hasChanges = modelDraft.trim() !== currentModel || (supportsThinking && thinkingDraft.trim() !== currentThinking);
  const hasOverrides = Boolean(currentModel || (supportsThinking && currentThinking));
  const trimmedSearch = searchQuery.trim();

  const controls = (
    <>
      <CaptionIconButton priority={60} ref={filesAnchor} label={t('Session files')} aria-expanded={filesOpen} onClick={() => setFilesOpen(v => !v)}>
        <FolderOpen size={13} />
      </CaptionIconButton>
      <AnchoredPanel open={filesOpen} onClose={() => setFilesOpen(false)} anchor={filesAnchor} label={t('Session files')}>
        <h3 className="mb-2 text-xs font-semibold">{t('Session files')}</h3>
        {filesLoading ? <p role="status" className="text-xs text-slate-500">{t('Loading…')}</p>
          : filesError ? <p role="alert" className="text-xs text-red-600 dark:text-red-400">{filesError}</p>
            : <FileEntriesListView data={filesData} />}
      </AnchoredPanel>

      <CaptionIconButton priority={55} ref={skillsAnchor} label={t('Skills')} aria-expanded={skillsOpen} onClick={() => setSkillsOpen(v => !v)}>
        <Sparkles size={13} />
      </CaptionIconButton>
      <AnchoredPanel open={skillsOpen} onClose={() => setSkillsOpen(false)} anchor={skillsAnchor} label={t('Skills')}>
        <h3 className="mb-2 text-xs font-semibold">{t('Skills')}</h3>
        {skillsLoading ? <p role="status" className="text-xs text-slate-500">{t('Loading…')}</p>
          : skillsError ? <p role="alert" className="text-xs text-red-600 dark:text-red-400">{skillsError}</p>
            : <SkillsListView data={skillsData} />}
      </AnchoredPanel>

      <CodePreviewCollapseButton priority={52} />
      {onToggleAutoScroll && (
        <AutoScrollControl enabled={autoScroll} onChange={onToggleAutoScroll} />
      )}

      <CaptionIconButton priority={80} ref={modelAnchor} label={t('Session model')} title={currentModel || t('Default model')} aria-expanded={modelOpen} onClick={() => setModelOpen(v => !v)}>
        <Bot size={13} />
      </CaptionIconButton>
      <AnchoredPanel open={modelOpen} onClose={() => setModelOpen(false)} anchor={modelAnchor} label={t('Session model')}>
        <h3 className="mb-2 text-xs font-semibold">{t('Session model')}</h3>
        {ui.configuredModel ? (
          <span className="block min-w-0 max-w-full truncate text-xs text-slate-500" title={t('Set provider and model in the dedicated Hermes configuration')}>
            {t('Hermes · configured model')}
          </span>
        ) : (
          <div className="flex min-w-0 max-w-full flex-wrap items-center gap-1.5 text-xs font-semibold">
            {writeForbidden && <span className="w-full text-[11px] font-normal text-amber-700 dark:text-amber-300">{t('View only')}</span>}
            <select
              name="remote-session-model"
              aria-label={t('Session model')}
              disabled={writeForbidden || saving}
              value={customModel ? '__custom_model__' : modelDraft}
              onChange={event => {
                const value = event.currentTarget.value;
                setCustomModel(value === '__custom_model__');
                if (value !== '__custom_model__') setModelDraft(value);
              }}
              className="desktop-chat-toolbar-control h-8 min-w-0 w-44 max-w-full rounded-xl border border-slate-200/80 bg-white/75 px-3 text-slate-700 outline-none focus:ring-1 focus:ring-blue-300 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100"
            >
              <option value="">{t('Default model')}</option>
              {models.map(choice => <option key={choice.id} value={choice.id}>{choice.label}</option>)}
              {modelDraft && !models.some(choice => choice.id === modelDraft) ? <option value={modelDraft}>{modelDraft}</option> : null}
              {catalogState === 'loading' ? <option disabled>{t('Loading models…')}</option> : null}
              {!ui.sdk ? <option value="__custom_model__">{t('Custom model…')}</option> : null}
            </select>
            {customModel && (
              <input
                type="text"
                name="remote-session-custom-model"
                disabled={writeForbidden || saving}
                value={modelDraft}
                onChange={event => setModelDraft(event.currentTarget.value)}
                aria-label={t('Custom model ID')}
                placeholder={t('Model ID')}
                maxLength={4096}
                className="h-8 w-44 rounded-xl border border-slate-200 px-3 dark:border-slate-700 dark:bg-slate-800"
              />
            )}
            {catalogState === 'error' && (
              <button
                type="button"
                className="text-xs font-normal text-slate-500 underline"
                onClick={() => setCatalogAttempt(v => v + 1)}
                title={t('Model list unavailable; check Connector version and model permissions')}
              >
                {t('Retry models')}
              </button>
            )}
            {supportsThinking && (
              <select
                name="remote-session-thinking"
                aria-label={t('Session thinking level')}
                disabled={writeForbidden || saving}
                value={thinkingDraft}
                onChange={event => setThinkingDraft(event.currentTarget.value)}
                className="desktop-chat-toolbar-control h-8 min-w-0 w-24 rounded-xl border border-slate-200/80 bg-white/75 px-3 tracking-normal text-slate-700 outline-none focus:ring-1 focus:ring-blue-300 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100"
              >
                {THINKING_OPTIONS.map(opt => <option key={opt.value} value={opt.value}>{opt.value ? opt.label : t('Default')}</option>)}
                {currentThinking && !THINKING_OPTIONS.some(opt => opt.value === currentThinking) ? <option value={currentThinking}>{currentThinking}</option> : null}
              </select>
            )}
            {!writeForbidden && hasChanges && (
              <Button type="button" variant="primary" size="sm" className="desktop-chat-toolbar-control h-8 shrink-0 rounded-xl px-3" disabled={saving} onClick={() => void applyModel(false)}>
                {saving ? t('Applying…') : t('Apply')}
              </Button>
            )}
            {!writeForbidden && hasOverrides && (
              <Button type="button" variant="secondary" size="sm" className="h-8 shrink-0 rounded-xl border-slate-200/80 bg-white/75 text-slate-500 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-300" disabled={saving} onClick={() => void applyModel(true)}>
                <RotateCcw size={13} />
                {t('Reset defaults')}
              </Button>
            )}
            {modelMessage && (
              <p role="status" className="w-full pt-1 text-[11px] font-normal text-slate-600 dark:text-slate-300">{modelMessage}</p>
            )}
            {running && !modelMessage && (
              <p className="w-full text-[11px] font-normal text-amber-700 dark:text-amber-300">{t('Running')}</p>
            )}
          </div>
        )}
        <ToolChainVerbosityControl sessionKey={session.sessionKey} />
      </AnchoredPanel>

      <CaptionIconButton priority={40} ref={tokensAnchor} label={t('Token usage')} title={totalTokens !== undefined ? totalTokens.toLocaleString() : undefined} aria-expanded={tokensOpen} onClick={() => setTokensOpen(v => !v)}>
        <Gauge size={13} />
      </CaptionIconButton>
      <AnchoredPanel open={tokensOpen} onClose={() => setTokensOpen(false)} anchor={tokensAnchor} label={t('Token usage')}>
        <h3 className="mb-2 text-xs font-semibold">{t('Token usage')}</h3>
        {tokensLoading ? <p role="status" className="text-xs text-slate-500">{t('Loading…')}</p>
          : tokensError ? <p role="alert" className="text-xs text-red-600 dark:text-red-400">{tokensError}</p>
            : <TokenUsageSummaryView totalTokens={totalTokens} data={tokensData} />}
      </AnchoredPanel>

      {!writeForbidden && (
        <CaptionIconButton priority={20} label={t('Rename session')} onClick={renameSession}>
          <Pencil size={13} />
        </CaptionIconButton>
      )}

      <CaptionIconButton priority={15} label={t('Refresh')} onClick={onRefresh}>
        <RefreshCcw size={13} />
      </CaptionIconButton>

      <CaptionIconButton priority={100} ref={searchAnchor} label={t('Search messages')} aria-expanded={searchOpen} data-has-query={Boolean(trimmedSearch)} onClick={() => setSearchOpen(v => !v)}>
        <Search size={13} />
      </CaptionIconButton>
      <AnchoredPanel open={searchOpen} onClose={() => setSearchOpen(false)} anchor={searchAnchor} label={t('Search messages')}>
        <div className="message-search-panel">
          <div className="relative min-w-0 flex-1">
            <Search className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-slate-400" size={14} />
            <input
              type="search"
              name="remote-session-search"
              aria-label={t('Search messages')}
              className="desktop-chat-toolbar-control h-8 w-full rounded-xl border border-slate-200/80 bg-white/75 pl-8 pr-7 text-xs outline-none focus:ring-1 focus:ring-blue-300 dark:border-slate-700 dark:bg-slate-800"
              placeholder={t('Search messages in this chat…')}
              value={searchQuery}
              autoFocus
              onChange={event => onSearchChange(event.currentTarget.value)}
            />
            {searchQuery && (
              <button type="button" className="absolute right-2 top-1/2 grid h-5 w-5 -translate-y-1/2 place-items-center rounded-full text-xs font-bold text-slate-400 hover:bg-slate-100 hover:text-slate-700" onClick={() => onSearchChange('')} aria-label={t('Clear message search')}>×</button>
            )}
          </div>
          <span className="shrink-0 text-xs tabular-nums">{trimmedSearch ? (matchCount ? `${activeMatchIndex + 1}/${matchCount}` : '0/0') : ''}</span>
          <Button type="button" variant="secondary" size="icon" className="h-8 w-8 shrink-0 rounded-xl" disabled={!trimmedSearch || matchCount === 0} onMouseDown={e => e.preventDefault()} onClick={onPrevMatch} aria-label={t('Previous search result')}>↑</Button>
          <Button type="button" variant="secondary" size="icon" className="h-8 w-8 shrink-0 rounded-xl" disabled={!trimmedSearch || matchCount === 0} onMouseDown={e => e.preventDefault()} onClick={onNextMatch} aria-label={t('Next search result')}>↓</Button>
        </div>
      </AnchoredPanel>
    </>
  );

  if (statusTarget) {
    return (
      <>
        <PaneTitle>
          <span className="truncate text-sm font-bold leading-snug">{session.title || session.sessionKey}</span>
        </PaneTitle>
        <PaneStatusControls>{controls}</PaneStatusControls>
      </>
    );
  }

  return (
    <div className="workspace-session-hub-stage-bar">
      <div className="workspace-session-hub-stage-title">
        <span className="truncate text-sm font-bold leading-snug">{session.title || session.sessionKey}</span>
        <span className="workspace-session-hub-status is-stage-pill" data-status={running ? 'running' : effectiveSessionStatus(session)}>
          {running ? t('Running') : sessionStatusLabel(effectiveSessionStatus(session))}
        </span>
        <span className="workspace-session-hub-stage-runtime">{runtime}</span>
      </div>
      <div className="session-pane-status-actions">{controls}</div>
    </div>
  );
}
