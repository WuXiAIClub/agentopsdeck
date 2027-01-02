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
import { ApiResponseError, openMountedSessions } from '../api';
import { useI18n } from '../lib/i18n';
import type { MountMeta } from '../lib/mounted-sessions';
import { AnchoredPanel } from './AnchoredPanel';
import { AutoScrollControl } from './AutoScrollControl';
import { CodePreviewCollapseButton } from './CodePreviewCollapseControl';
import { CaptionIconButton } from './CaptionIconButton';
import { PaneStatusControls, usePaneStatusTarget } from './PaneToolbar';
import { FileEntriesListView, SkillsListView, TokenUsageSummaryView } from './RemoteSessionControls';
import { Button } from './ui/button';
import { editText } from './ui/edit-text';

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

const THINKING_OPTIONS = [
  { value: '', label: 'Default' },
  { value: 'low', label: 'Low' },
  { value: 'medium', label: 'Medium' },
  { value: 'high', label: 'High' },
  { value: 'xhigh', label: 'XHigh' },
] as const;
const SDK_RUNTIMES = new Set(['claude-code', 'ghcp', 'antigravity']);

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

  const [catalog, setCatalog] = useState<ModelCatalogState>();
  const [catalogState, setCatalogState] = useState<'idle' | 'loading' | 'ready' | 'error'>('idle');
  const [catalogAttempt, setCatalogAttempt] = useState(0);
  const [modelDraft, setModelDraft] = useState('');
  const [thinkingDraft, setThinkingDraft] = useState('');
  const [customModel, setCustomModel] = useState(false);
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

  const effectiveRuntime = catalog?.runtime || meta?.runtime || '';
  const isSdk = SDK_RUNTIMES.has(effectiveRuntime);
  const supportsThinking = Boolean(catalog?.supportsThinking && !isSdk);
  const totalTokens = typeof session?.totalTokens === 'number' ? session.totalTokens : undefined;
  const trimmedSearch = searchQuery.trim();

  useEffect(() => {
    setModelOpen(false);
    setTokensOpen(false);
    setFilesOpen(false);
    setSkillsOpen(false);
    setSearchOpen(false);
    setModelMessage('');
    setCustomModel(false);
  }, [mountId]);

  useEffect(() => {
    if (!modelOpen) return;
    const controller = new AbortController();
    setCatalogState('loading');
    setModelMessage('');
    void openMountedSessions(true)
      .then(client => client.models(mountId, controller.signal))
      .then(res => {
        if (controller.signal.aborted) return;
        setCatalog(res);
        setModelDraft(res.modelOverride ?? res.currentModel ?? '');
        setThinkingDraft(res.currentThinking ?? '');
        setCustomModel(false);
        setCatalogState('ready');
      })
      .catch(() => {
        if (!controller.signal.aborted) setCatalogState('error');
      });
    return () => controller.abort();
  }, [modelOpen, mountId, catalogAttempt]);

  useEffect(() => {
    if (!tokensOpen) return;
    const controller = new AbortController();
    setTokensLoading(true);
    setTokensError('');
    const now = Date.now();
    void openMountedSessions(true)
      .then(client => client.resource(mountId, 'token-usage', `?from=${now - 7 * 24 * 3600 * 1000}&to=${now}&bucketMs=3600000`, controller.signal))
      .then(res => { if (!controller.signal.aborted) setTokensData(res); })
      .catch(err => {
        if (controller.signal.aborted) return;
        if (err instanceof ApiResponseError && err.status === 404) setTokensData({});
        else setTokensError(t('Shared chat unavailable. Refresh to check access.'));
      })
      .finally(() => { if (!controller.signal.aborted) setTokensLoading(false); });
    return () => controller.abort();
  }, [tokensOpen, mountId, t]);

  useEffect(() => {
    if (!filesOpen) return;
    const controller = new AbortController();
    setFilesLoading(true);
    setFilesError('');
    void openMountedSessions(true)
      .then(client => client.resource(mountId, 'files', undefined, controller.signal))
      .then(res => { if (!controller.signal.aborted) setFilesData(res); })
      .catch(err => {
        if (controller.signal.aborted) return;
        if (err instanceof ApiResponseError && err.status === 404) setFilesData({});
        else setFilesError(t('Shared chat unavailable. Refresh to check access.'));
      })
      .finally(() => { if (!controller.signal.aborted) setFilesLoading(false); });
    return () => controller.abort();
  }, [filesOpen, mountId, t]);

  useEffect(() => {
    if (!skillsOpen) return;
    const controller = new AbortController();
    setSkillsLoading(true);
    setSkillsError('');
    void openMountedSessions(true)
      .then(client => client.resource(mountId, 'skills', undefined, controller.signal))
      .then(res => { if (!controller.signal.aborted) setSkillsData(res); })
      .catch(err => {
        if (controller.signal.aborted) return;
        if (err instanceof ApiResponseError && err.status === 404) setSkillsData({});
        else setSkillsError(t('Shared chat unavailable. Refresh to check access.'));
      })
      .finally(() => { if (!controller.signal.aborted) setSkillsLoading(false); });
    return () => controller.abort();
  }, [skillsOpen, mountId, t]);

  const applyModel = async (reset = false) => {
    if (!writer || saving) return;
    setSaving(true);
    setModelMessage('');
    const controller = new AbortController();
    try {
      const payload = reset
        ? { model: null, ...(supportsThinking ? { thinking: null } : {}) }
        : { model: modelDraft.trim() || null, ...(supportsThinking ? { thinking: thinkingDraft.trim() || null } : {}) };
      await writer.updateSettings(payload, crypto.randomUUID(), controller.signal);
      if (!controller.signal.aborted) {
        setModelMessage(t(reset ? 'Settings reset accepted; refreshing current view.' : 'Settings change accepted; refreshing current view.'));
        onMutated();
      }
    } catch (err) {
      if (!controller.signal.aborted) {
        const detail = err instanceof Error && err.message ? err.message : String(err);
        setModelMessage(t(reset ? 'Reset unavailable: {error}' : 'Update unavailable: {error}', { error: detail }));
      }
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

  const currentModel = catalog?.modelOverride ?? catalog?.currentModel ?? '';
  const currentThinking = supportsThinking ? (catalog?.currentThinking ?? '') : '';
  const hasChanges = modelDraft.trim() !== currentModel || (supportsThinking && thinkingDraft.trim() !== currentThinking);
  const hasOverrides = Boolean(catalog?.modelOverride || (supportsThinking && catalog?.currentThinking));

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
      <AutoScrollControl enabled={autoScroll} onChange={onToggleAutoScroll} />

      <CaptionIconButton priority={80} ref={modelAnchor} label={t('Session model')} title={modelLabel ?? t('Default model')} aria-expanded={modelOpen} onClick={() => setModelOpen(v => !v)}>
        <Bot size={13} />
      </CaptionIconButton>
      <AnchoredPanel open={modelOpen} onClose={() => setModelOpen(false)} anchor={modelAnchor} label={t('Session model')}>
        <h3 className="mb-2 text-xs font-semibold">{t('Session model')}</h3>
        {catalog && !catalog.supported ? (
          <span className="block min-w-0 max-w-full truncate text-xs text-slate-500" title={t('Set provider and model in the dedicated Hermes configuration')}>
            {t('Hermes · configured model')}
          </span>
        ) : (
          <div className="flex min-w-0 max-w-full flex-wrap items-center gap-1.5 text-xs font-semibold">
            {!writer && <span className="w-full text-[11px] font-normal text-amber-700 dark:text-amber-300">{t('View only')}</span>}
            <select
              name="mounted-session-model"
              aria-label={t('Session model')}
              disabled={!writer || saving}
              value={customModel ? '__custom_model__' : modelDraft}
              onChange={event => {
                const value = event.currentTarget.value;
                setCustomModel(value === '__custom_model__');
                if (value !== '__custom_model__') setModelDraft(value);
              }}
              className="desktop-chat-toolbar-control h-8 min-w-0 w-44 max-w-full rounded-xl border border-slate-200/80 bg-white/75 px-3 text-slate-700 outline-none focus:ring-1 focus:ring-blue-300 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100"
            >
              <option value="">{t('Default model')}</option>
              {catalog?.models.map(choice => <option key={choice.id} value={choice.id}>{choice.label}</option>)}
              {modelDraft && !catalog?.models.some(choice => choice.id === modelDraft) ? <option value={modelDraft}>{modelDraft}</option> : null}
              {catalogState === 'loading' ? <option disabled>{t('Loading models…')}</option> : null}
              {!isSdk ? <option value="__custom_model__">{t('Custom model…')}</option> : null}
            </select>
            {customModel && (
              <input
                type="text"
                name="mounted-session-custom-model"
                disabled={!writer || saving}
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
                name="mounted-session-thinking"
                aria-label={t('Session thinking level')}
                disabled={!writer || saving}
                value={thinkingDraft}
                onChange={event => setThinkingDraft(event.currentTarget.value)}
                className="desktop-chat-toolbar-control h-8 min-w-0 w-24 rounded-xl border border-slate-200/80 bg-white/75 px-3 tracking-normal text-slate-700 outline-none focus:ring-1 focus:ring-blue-300 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100"
              >
                {THINKING_OPTIONS.map(opt => <option key={opt.value} value={opt.value}>{opt.value ? opt.label : t('Default')}</option>)}
                {currentThinking && !THINKING_OPTIONS.some(opt => opt.value === currentThinking) ? <option value={currentThinking}>{currentThinking}</option> : null}
              </select>
            )}
            {writer && hasChanges && (
              <Button type="button" variant="primary" size="sm" className="desktop-chat-toolbar-control h-8 shrink-0 rounded-xl px-3" disabled={saving} onClick={() => void applyModel(false)}>
                {saving ? t('Applying…') : t('Apply')}
              </Button>
            )}
            {writer && hasOverrides && (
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

      {writer && (
        <CaptionIconButton priority={20} label={t('Rename session')} onClick={renameSession}>
          <Pencil size={13} />
        </CaptionIconButton>
      )}

      <CaptionIconButton priority={15} label={t('Refresh')} onClick={onMutated}>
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
              name="mounted-session-search"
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
    return <PaneStatusControls>{controls}</PaneStatusControls>;
  }

  return (
    <div className="workspace-session-hub-stage-bar">
      <div className="workspace-session-hub-stage-title">
        <span className="truncate text-sm font-bold leading-snug">{meta?.title ?? meta?.alias ?? t('Shared session')}</span>
        {meta?.runtime && <span className="workspace-session-hub-stage-runtime">{meta.runtime}</span>}
      </div>
      <div className="session-pane-status-actions">{controls}</div>
    </div>
  );
}
