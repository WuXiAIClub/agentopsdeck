import { useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import type { ChatMessage, OrchestrationGroup, OrchestrationGroupSummary, OrchestrationTask, SessionSummary } from '@agentopsdeck/shared';
import { ArrowDown } from 'lucide-react';
import { ApiResponseError, recoveryScope, scopedApi, type HubConnection } from '../api';
import { translate, useI18n } from '../lib/i18n';
import { prependHistory, refreshHistory } from '../lib/message-history';
import type { HistoryReadSchedule } from '../lib/history-read-scheduler';
import type { HistoryBackfillOutcome } from '../lib/history-backfill-attempts';
import { useChatAutoScroll } from '../lib/use-chat-auto-scroll';
import { useMessageHistory } from '../lib/use-message-history';
import { FEDERATED_MSG_CACHE_LIMIT, mergeFederatedSessionsState, selectMessagesToCache } from '../lib/federated-sessions-merge';
import { DesktopMessageWithTools, DesktopToolTimeline, ToolDetailFetcherContext, desktopMessageItems } from './messages';
import { SessionCodePreviewContext, useSessionCodePreviewProvider } from '../lib/code-preview-collapse';
import { SessionAreaContextMenu } from './SessionAreaContextMenu';
import { editText } from './ui/edit-text';

function hasTextSelectionInside(container: HTMLElement | null): boolean {
  if (!container) return false;
  const sel = window.getSelection();
  if (!sel || sel.isCollapsed) return false;
  return (Boolean(sel.anchorNode) && container.contains(sel.anchorNode))
    || (Boolean(sel.focusNode) && container.contains(sel.focusNode));
}

function messagesSignature(messages: readonly ChatMessage[]): string {
  if (!messages.length) return '0';
  const start = Math.max(0, messages.length - 8);
  const parts = [`${messages.length}:${messages[0]?.id ?? ''}`];
  for (let i = start; i < messages.length; i++) {
    const m = messages[i]!;
    const tail = m.text ? m.text.slice(-64) : '';
    parts.push(`${m.id}|${m.status ?? ''}|${m.createdAt ?? 0}|${m.text?.length ?? 0}|${tail}|${m.toolPhase ?? ''}|${m.toolName ?? ''}|${m.toolDetailAvailable ? 1 : 0}|${m.toolPreview?.length ?? 0}`);
  }
  return parts.join(';');
}

const FEDERATED_MSG_CACHE_PREFIX = 'aod.fed-msgs:v1:';
const FEDERATED_HISTORY_PAGE_SIZE = 200;
const FEDERATED_HISTORY_TOP_THRESHOLD_PX = 96;

type RemoteHistoryState = {
  items: ChatMessage[];
  hiddenCount: number;
  historyExpanded: boolean;
  historyLoading: boolean;
  hasServerSnapshot: boolean;
};

function federatedMessageCacheKey(scope: string | undefined, binding: string, sessionKey: string): string | undefined {
  if (!scope) return undefined;
  return `${FEDERATED_MSG_CACHE_PREFIX}${JSON.stringify([scope, binding, sessionKey])}`;
}

function readFederatedMessageCache(scope: string | undefined, binding: string, sessionKey: string): ChatMessage[] {
  const key = federatedMessageCacheKey(scope, binding, sessionKey);
  if (!key || typeof localStorage === 'undefined') return [];
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? (parsed as ChatMessage[]) : [];
  } catch {
    return [];
  }
}

function writeFederatedMessageCache(scope: string | undefined, binding: string, sessionKey: string, messages: readonly ChatMessage[]): void {
  const key = federatedMessageCacheKey(scope, binding, sessionKey);
  if (!key || typeof localStorage === 'undefined') return;
  try {
    const serialized = selectMessagesToCache(messages, FEDERATED_MSG_CACHE_LIMIT);
    if (serialized) {
      localStorage.setItem(key, serialized);
    }
  } catch {
    /* ignore storage quota errors */
  }
}

type OptimisticEntry = {
  id: string;
  sentAt: number;
  text: string;
  message: ChatMessage;
};

function mergeOptimisticMessages(remote: readonly ChatMessage[], optimistic: readonly OptimisticEntry[]): ChatMessage[] {
  if (!optimistic.length) return remote as ChatMessage[];
  const now = Date.now();
  const remaining = optimistic.filter(entry => {
    if (now - entry.sentAt > 45_000) return false;
    const trimmed = entry.text.trim();
    return !remote.some(msg =>
      msg.role === 'user'
      && msg.text.trim() === trimmed
      && (typeof msg.createdAt !== 'number' || msg.createdAt >= entry.sentAt - 15_000),
    );
  });
  if (!remaining.length) return remote as ChatMessage[];
  return [...remote, ...remaining.map(entry => entry.message)];
}
import { FederatedNativeComposer, type FederatedAttachment } from './FederatedNativeComposer';
import { RemoteSessionControls } from './RemoteSessionControls';
import { SessionHubAutoScrollContext } from './AutoScrollControl';
import { ScheduledMessageButton, ScheduledMessagesBar, useSessionScheduledMessages } from './ScheduledMessageControls';
import { SessionContextTokenPill } from './SessionContextTokenPill';
import { SessionInputMap } from './SessionInputMap';
import { activeToolProgressSummary, compactProgressLabel, isSessionBusy, runSyncNotice, sessionRunOutcome } from '../lib/live-session';

function RemoteRunStatus({
  session,
  messages,
}: {
  session: SessionSummary;
  messages: readonly ChatMessage[];
}) {
  const { t } = useI18n();
  const [now, setNow] = useState(() => Date.now());
  const busy = isSessionBusy(session);
  const runtime = session.runtime;
  const needsLiveClock = busy
    || runtime?.phase === 'starting' || runtime?.phase === 'running' || runtime?.phase === 'waiting'
    || runtime?.phase === 'finalizing' || runtime?.phase === 'unknown'
    || runtime?.threadActivity === 'unknown' || runtime?.threadActivity === 'waiting'
    || runtime?.sync === 'error' || runtime?.connection === 'disconnected';
  useEffect(() => {
    if (!needsLiveClock) return;
    setNow(Date.now());
    const timer = window.setInterval(() => {
      if (!document.hidden) setNow(Date.now());
    }, 1_000);
    return () => window.clearInterval(timer);
  }, [needsLiveClock]);
  const notice = runSyncNotice(session, now, false);
  const outcome = sessionRunOutcome(session);
  const compactLabel = compactProgressLabel(session);
  const rawLabel = compactLabel
    || notice.executionLabel || notice.backgroundWorkLabel
    || (runtime?.connection === 'connected' && runtime.threadActivity !== 'unknown' && notice.threadLabel)
    || notice.errorLabel || notice.syncLabel || notice.connectionLabel
    || notice.threadLabel
    || (outcome === 'completed' ? 'Done · ready for your next message'
      : outcome === 'failed' ? 'Run failed · review the response above'
        : outcome === 'interrupted' ? 'Run interrupted'
          : notice.progressLabel || (runtime?.phase === 'finalizing' ? 'Run finished · syncing final response…'
            : runtime?.phase === 'unknown' || runtime?.threadActivity === 'unknown' ? 'Checking run state…'
              : runtime?.phase === 'waiting' || runtime?.threadActivity === 'waiting' ? 'Waiting for approval or input'
                : runtime?.phase === 'starting' ? 'Starting…' : busy ? 'Agent is working…' : runtime?.reason));
  const activeTool = useMemo(
    () => (rawLabel === 'Agent is working…' ? activeToolProgressSummary(session, messages) : undefined),
    [rawLabel, session, messages],
  );
  const label = activeTool?.detail || rawLabel;
  void t;
  if (!label) return null;
  const tone = outcome === 'failed' || notice.errorLabel
    ? 'text-rose-600 dark:text-rose-400'
    : busy || needsLiveClock
      ? 'text-indigo-600 dark:text-indigo-300'
      : 'text-slate-500 dark:text-slate-400';
  return (
    <span className={`inline-flex min-w-0 items-center gap-1.5 truncate text-[11px] font-medium ${tone}`} role="status">
      <span
        className={`h-1.5 w-1.5 shrink-0 rounded-full ${
          outcome === 'failed' || notice.errorLabel
            ? 'bg-rose-500'
            : busy || needsLiveClock
              ? 'animate-pulse bg-indigo-500'
              : outcome === 'completed'
                ? 'bg-emerald-500'
                : 'bg-slate-400'
        }`}
        aria-hidden="true"
      />
      <span className="truncate">{translate(label)}</span>
    </span>
  );
}

const FEDERATED_SESSIONS_CACHE_PREFIX = 'aod.fed-sessions:v1:';
type FederatedSessionsSnapshot = {
  sessions: SessionSummary[];
  connections: HubConnection[];
  groups: OrchestrationGroupSummary[];
  activeGroup: OrchestrationGroup | null;
  activeGroupTasks: OrchestrationTask[];
  updatedAt: number;
};

function federatedSessionsCacheKey(binding: string): string {
  return `${FEDERATED_SESSIONS_CACHE_PREFIX}${recoveryScope() ?? 'default'}:${binding}`;
}

function readFederatedSessionsCache(binding: string): FederatedSessionsSnapshot | null {
  try {
    const raw = window.localStorage.getItem(federatedSessionsCacheKey(binding));
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<FederatedSessionsSnapshot>;
    if (!Array.isArray(parsed.sessions)) return null;
    return {
      sessions: parsed.sessions,
      connections: Array.isArray(parsed.connections) ? parsed.connections : [],
      groups: Array.isArray(parsed.groups) ? parsed.groups : [],
      activeGroup: parsed.activeGroup ?? null,
      activeGroupTasks: Array.isArray(parsed.activeGroupTasks) ? parsed.activeGroupTasks : [],
      updatedAt: typeof parsed.updatedAt === 'number' ? parsed.updatedAt : Date.now(),
    };
  } catch {
    return null;
  }
}

function writeFederatedSessionsCache(binding: string, snapshot: FederatedSessionsSnapshot): void {
  try {
    window.localStorage.setItem(federatedSessionsCacheKey(binding), JSON.stringify(snapshot));
  } catch { /* ignore quota errors */ }
}

export type FederatedSessionsData = {
  sessions: SessionSummary[];
  groups: OrchestrationGroupSummary[];
  activeGroup: OrchestrationGroup | null;
  activeGroupTasks: OrchestrationTask[];
  offline?: boolean;
  lastSyncedAt?: number;
  refresh: () => void;
  renderPane: (session: SessionSummary) => ReactNode;
};

function RemoteSessionPane({
  binding,
  session,
  connections,
  onRefreshSessions,
}: {
  binding: string;
  session: SessionSummary;
  connections?: ReadonlyArray<HubConnection> | undefined;
  onRefreshSessions?: () => void;
}) {
  const { locale, t } = useI18n();
  const localeRef = useRef(locale);
  localeRef.current = locale;
  const hubAutoScroll = useContext(SessionHubAutoScrollContext);
  const autoScrollEnabled = hubAutoScroll ? hubAutoScroll.enabled : true;
  const api = useMemo(() => scopedApi(binding), [binding]);
  const [history, setHistory] = useState<RemoteHistoryState>(() => ({
    items: readFederatedMessageCache(recoveryScope(), binding, session.sessionKey),
    hiddenCount: 0,
    historyExpanded: false,
    historyLoading: false,
    hasServerSnapshot: false,
  }));
  const historyRef = useRef(history);
  historyRef.current = history;
  const [optimistic, setOptimistic] = useState<OptimisticEntry[]>([]);
  const [draft, setDraft] = useState('');
  const [attachments, setAttachments] = useState<FederatedAttachment[]>([]);
  const [controlBusy, setControlBusy] = useState(false);
  const [pendingSends, setPendingSends] = useState(0);
  const [error, setError] = useState('');
  const [olderError, setOlderError] = useState('');
  const [notice, setNotice] = useState('');
  const [searchQuery, setSearchQuery] = useState('');
  const [activeMatchIndex, setActiveMatchIndex] = useState(0);
  const [inputMapJumpId, setInputMapJumpId] = useState<string>();
  const inputMapJumpTimerRef = useRef<number | undefined>(undefined);
  const [showJumpLatest, setShowJumpLatest] = useState(false);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const stickBottomRef = useRef(true);
  const initialScrollRef = useRef(false);
  const prevAutoScrollRef = useRef(autoScrollEnabled);
  const triggerPollRef = useRef<(() => void) | null>(null);
  const burstUntilRef = useRef(0);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);
  const running = session.status === 'running' || session.hasActiveRun === true || pendingSends > 0;
  const runningRef = useRef(running);
  runningRef.current = running;
  const runtime = session.agentId || session.sessionKey.split(':')[0] || '';
  const canCompact = runtime === 'claude-code' || runtime === 'ghcp' || runtime === 'antigravity';
  const canAttach = runtime !== 'hermes';
  const scheduled = useSessionScheduledMessages(session.sessionKey, true);

  const isSelectionActive = useCallback(() => hasTextSelectionInside(scrollRef.current), []);
  const { contentRef, scrollToBottom, handleScroll } = useChatAutoScroll({
    containerRef: scrollRef,
    followingRef: stickBottomRef,
    enabled: autoScrollEnabled,
    selectionActive: isSelectionActive,
    onMessagesBelowChange: setShowJumpLatest,
  });

  useEffect(() => {
    const ac = new AbortController();
    let timer: number | undefined;
    let lastSig = '';
    let failures = 0;
    let inFlight = false;
    let queued = false;
    const schedule = () => {
      window.clearTimeout(timer);
      if (ac.signal.aborted || document.hidden) return;
      const bursting = Date.now() < burstUntilRef.current;
      const base = failures > 0
        ? Math.min(10_000, 1000 * 2 ** Math.min(failures - 1, 4))
        : ((running || bursting) ? 1500 : 8000);
      const delay = Math.round(base * (0.85 + Math.random() * 0.3));
      timer = window.setTimeout(() => { void load(); }, delay);
    };
    const load = async () => {
      if (ac.signal.aborted || document.hidden) return;
      if (inFlight) {
        queued = true;
        return;
      }
      inFlight = true;
      window.clearTimeout(timer);
      try {
        const res = await api.sessionMessages(session.sessionKey, FEDERATED_HISTORY_PAGE_SIZE, ac.signal);
        if (!ac.signal.aborted) {
          const next = res.messages ?? [];
          const hidden = res.hiddenCount ?? 0;
          const sig = `${messagesSignature(next)}|h:${hidden}`;
          if (sig !== lastSig || !historyRef.current.hasServerSnapshot) {
            lastSig = sig;
            setHistory(current => {
              if (!current.hasServerSnapshot) {
                return {
                  ...current,
                  items: next,
                  hiddenCount: hidden,
                  historyExpanded: false,
                  hasServerSnapshot: true,
                };
              }
              const refreshed = refreshHistory(
                current,
                { messages: next, hiddenCount: hidden },
                { streaming: runningRef.current },
              );
              return {
                ...current,
                items: refreshed.items,
                hiddenCount: refreshed.hiddenCount,
                historyExpanded: refreshed.historyExpanded,
                hasServerSnapshot: true,
              };
            });
            writeFederatedMessageCache(recoveryScope(), binding, session.sessionKey, next);
            setOptimistic(prev => {
              if (!prev.length) return prev;
              const now = Date.now();
              const kept = prev.filter(entry => {
                if (now - entry.sentAt > 45_000) return false;
                const trimmed = entry.text.trim();
                return !next.some(msg =>
                  msg.role === 'user'
                  && msg.text.trim() === trimmed
                  && (typeof msg.createdAt !== 'number' || msg.createdAt >= entry.sentAt - 15_000),
                );
              });
              return kept.length === prev.length ? prev : kept;
            });
          }
          failures = 0;
          setError('');
        }
      } catch (err) {
        if (!ac.signal.aborted) {
          const authOrMissing = err instanceof ApiResponseError && (err.status === 401 || err.status === 403 || err.status === 404);
          failures += 1;
          if (authOrMissing || failures >= 3) {
            const base = translate('Shared chat unavailable. Refresh to check access.', localeRef.current);
            const detail = err instanceof ApiResponseError
              ? (err.message && err.message !== `HTTP ${err.status}` ? ` (${err.status}: ${err.message})` : ` (HTTP ${err.status})`)
              : err instanceof Error && err.message
                ? ` (${err.message})`
                : '';
            setError(`${base}${detail}`);
          }
        }
      } finally {
        inFlight = false;
        if (!ac.signal.aborted) {
          if (queued && !document.hidden) {
            queued = false;
            void load();
          } else {
            schedule();
          }
        }
      }
    };
    triggerPollRef.current = () => {
      if (ac.signal.aborted || document.hidden) return;
      if (inFlight) {
        queued = true;
        return;
      }
      void load();
    };
    const onVisibility = () => {
      if (document.hidden) {
        window.clearTimeout(timer);
      } else {
        void load();
      }
    };
    document.addEventListener('visibilitychange', onVisibility);
    void load();
    return () => {
      triggerPollRef.current = null;
      document.removeEventListener('visibilitychange', onVisibility);
      ac.abort();
      window.clearTimeout(timer);
    };
  }, [api, session.sessionKey, running]);

  const loadMoreHistory = useCallback(async (
    schedule?: HistoryReadSchedule,
    signal?: AbortSignal,
  ): Promise<HistoryBackfillOutcome> => {
    const currentState = historyRef.current;
    if (currentState.historyLoading || currentState.hiddenCount <= 0) return;
    const before = currentState.items[0]?.id;
    if (!before) return;
    setHistory(current => ({ ...current, historyLoading: true }));
    try {
      const data = await api.sessionMessages(
        session.sessionKey,
        FEDERATED_HISTORY_PAGE_SIZE,
        signal,
        before,
        false,
        schedule,
      );
      if (!mountedRef.current || signal?.aborted) return 'superseded';
      setOlderError('');
      let applied = false;
      setHistory(current => {
        const prepended = prependHistory(current.items, data, before);
        if (prepended) applied = true;
        return {
          ...current,
          ...(prepended ?? {}),
          historyLoading: false,
        };
      });
      if (!applied && historyRef.current.items[0]?.id !== before) {
        return 'superseded';
      }
      return undefined;
    } catch (err) {
      if (!mountedRef.current || signal?.aborted || (err instanceof DOMException && err.name === 'AbortError')) {
        return 'superseded';
      }
      if (err instanceof ApiResponseError && err.status === 409) {
        triggerPollRef.current?.();
        setHistory(current => ({ ...current, historyLoading: false }));
        return 'superseded';
      }
      setOlderError(err instanceof Error ? err.message : String(err));
      setHistory(current => ({ ...current, historyLoading: false }));
      return 'retryable-error';
    } finally {
      if (mountedRef.current) {
        setHistory(current => (current.historyLoading ? { ...current, historyLoading: false } : current));
      }
    }
  }, [api, session.sessionKey]);

  const displayedMessages = useMemo(
    () => mergeOptimisticMessages(history.items, optimistic),
    [history.items, optimistic],
  );
  const { visible: visibleRemoteMessages, loadOlder: loadOlderMessages, loadOlderNow: loadOlderMessagesNow } = useMessageHistory({
    messages: displayedMessages,
    hiddenCount: history.hiddenCount,
    loading: history.historyLoading,
    loadMore: loadMoreHistory,
    containerRef: scrollRef,
    followingRef: stickBottomRef,
    autoScrollEnabled,
    automaticReadPriority: () => 4,
  });
  const olderHistoryAvailable = visibleRemoteMessages.length < displayedMessages.length || history.hiddenCount > 0;
  const olderHistoryTotal = Math.max(0, displayedMessages.length - visibleRemoteMessages.length) + Math.max(0, history.hiddenCount);
  const contentSig = useMemo(() => messagesSignature(visibleRemoteMessages), [visibleRemoteMessages]);

  useLayoutEffect(() => {
    const wasEnabled = prevAutoScrollRef.current;
    prevAutoScrollRef.current = autoScrollEnabled;
    if (!visibleRemoteMessages.length) return;
    if (!initialScrollRef.current) {
      initialScrollRef.current = true;
      scrollToBottom('auto', true);
      return;
    }
    if (!wasEnabled && autoScrollEnabled) {
      scrollToBottom('auto', true);
      return;
    }
    if (autoScrollEnabled && stickBottomRef.current) {
      scrollToBottom('auto', false);
    }
  }, [contentSig, autoScrollEnabled, visibleRemoteMessages.length, scrollToBottom]);

  const handleRemoteScroll = useCallback(() => {
    const container = scrollRef.current;
    if (isSelectionActive()) return;
    handleScroll();
    if (!container || stickBottomRef.current || container.scrollTop > FEDERATED_HISTORY_TOP_THRESHOLD_PX) return;
    void loadOlderMessages();
  }, [handleScroll, isSelectionActive, loadOlderMessages]);

  const jumpToLatest = useCallback(() => {
    scrollToBottom('auto', true);
  }, [scrollToBottom]);

  const jumpToInputMessage = useCallback((messageId: string) => {
    stickBottomRef.current = false;
    setInputMapJumpId(messageId);
  }, []);

  useEffect(() => {
    if (!inputMapJumpId) return;
    const escaped = typeof CSS !== 'undefined' && typeof CSS.escape === 'function'
      ? CSS.escape(inputMapJumpId)
      : inputMapJumpId.replace(/["\\]/g, '\\$&');
    const el = scrollRef.current?.querySelector<HTMLElement>(`[data-message-search-id="${escaped}"]`);
    if (el) {
      const reduced = typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
      el.scrollIntoView({ block: 'center', behavior: reduced ? 'auto' : 'smooth' });
    }
    if (inputMapJumpTimerRef.current !== undefined) window.clearTimeout(inputMapJumpTimerRef.current);
    inputMapJumpTimerRef.current = window.setTimeout(() => {
      setInputMapJumpId(current => (current === inputMapJumpId ? undefined : current));
    }, 1800);
    return () => {
      if (inputMapJumpTimerRef.current !== undefined) window.clearTimeout(inputMapJumpTimerRef.current);
    };
  }, [inputMapJumpId]);

  const handleMediaLoad = useCallback(() => {
    if (autoScrollEnabled && stickBottomRef.current) {
      scrollToBottom('auto', false);
    }
  }, [autoScrollEnabled, scrollToBottom]);

  const items = useMemo(() => desktopMessageItems(visibleRemoteMessages), [visibleRemoteMessages]);
  const matchIds = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return [];
    return visibleRemoteMessages
      .filter(m => (m.text ?? '').toLowerCase().includes(q))
      .map(m => m.id);
  }, [searchQuery, visibleRemoteMessages]);
  useEffect(() => { setActiveMatchIndex(0); }, [searchQuery]);
  useEffect(() => {
    const targetId = matchIds[activeMatchIndex];
    if (!targetId || !scrollRef.current) return;
    const escaped = typeof CSS !== 'undefined' && typeof CSS.escape === 'function'
      ? CSS.escape(targetId)
      : targetId.replace(/["\\]/g, '\\$&');
    const node = scrollRef.current.querySelector<HTMLElement>(`[data-message-search-id="${escaped}"]`);
    node?.scrollIntoView({ block: 'center', behavior: 'smooth' });
  }, [matchIds, activeMatchIndex]);
  const fetchDetail = useCallback(
    (sessionKey: string, messageId: string, signal: AbortSignal) => api.sessionMessageDetail(sessionKey, messageId, signal),
    [api],
  );

  const followUpTimerRef = useRef<number | undefined>(undefined);
  const noticeTimerRef = useRef<number | undefined>(undefined);

  useEffect(() => () => {
    window.clearTimeout(followUpTimerRef.current);
    window.clearTimeout(noticeTimerRef.current);
  }, []);

  const flashNotice = useCallback((text: string) => {
    setNotice(text);
    window.clearTimeout(noticeTimerRef.current);
    noticeTimerRef.current = window.setTimeout(() => setNotice(''), 3000);
  }, []);

  const triggerBurstRefresh = useCallback(() => {
    burstUntilRef.current = Math.max(burstUntilRef.current, Date.now() + 25_000);
    api.invalidateSessionMessagesCache(session.sessionKey, FEDERATED_HISTORY_PAGE_SIZE);
    onRefreshSessions?.();
    triggerPollRef.current?.();
    window.clearTimeout(followUpTimerRef.current);
    followUpTimerRef.current = window.setTimeout(() => {
      api.invalidateSessionMessagesCache(session.sessionKey, FEDERATED_HISTORY_PAGE_SIZE);
      triggerPollRef.current?.();
    }, 1200);
  }, [api, onRefreshSessions, session.sessionKey]);

  const sendAction = async (action: 'send' | 'stop' | 'compact') => {
    const scope = recoveryScope();
    const idempotencyKey = crypto.randomUUID();
    if (action !== 'send') {
      if (controlBusy) return;
      setControlBusy(true);
      setError('');
      setNotice('');
      try {
        if (action === 'compact') {
          await api.compactSession(session.sessionKey, false, idempotencyKey, scope);
          flashNotice(t('Compact session'));
        } else {
          await api.sendMessage(session.sessionKey, '/stop', 'web-only', [], idempotencyKey, scope);
          flashNotice(t('Stop current run'));
        }
        triggerBurstRefresh();
      } catch (err) {
        if (err instanceof ApiResponseError) {
          const detail = err.message && err.message !== `HTTP ${err.status}` ? ` (${err.status}: ${err.message})` : ` (HTTP ${err.status})`;
          setError(`${t('Could not confirm the change. Check sharing status before trying again.')}${detail}`);
        } else {
          setError(t('Could not confirm the change. Check sharing status before trying again.'));
        }
      } finally {
        setControlBusy(false);
      }
      return;
    }

    const textToSend = draft;
    const attachmentsToSend = attachments;
    if (!textToSend.trim() && !attachmentsToSend.length) return;

    const sentAt = Date.now();
    const optimisticId = `optimistic-${idempotencyKey}`;
    const optimisticMessage: ChatMessage = {
      id: optimisticId,
      sessionKey: session.sessionKey,
      role: 'user',
      text: textToSend,
      createdAt: sentAt,
      status: 'sending',
      ...(attachmentsToSend.length
        ? {
            media: attachmentsToSend.map(item => ({
              type: item.mimeType.startsWith('image/') ? ('image' as const) : ('file' as const),
              url: item.dataUrl,
              name: item.name,
              mimeType: item.mimeType,
              size: item.size,
            })),
          }
        : {}),
    };

    // Optimistically clear composer and append user bubble so input never freezes.
    setDraft('');
    setAttachments([]);
    setError('');
    setNotice('');
    setOptimistic(prev => [...prev, { id: optimisticId, sentAt, text: textToSend, message: optimisticMessage }]);
    setPendingSends(n => n + 1);
    burstUntilRef.current = Math.max(burstUntilRef.current, sentAt + 25_000);
    scrollToBottom('auto', true);

    try {
      await api.sendMessage(
        session.sessionKey,
        textToSend,
        'web-only',
        attachmentsToSend.map(({ name, mimeType, dataUrl, size }) => ({
          type: mimeType.startsWith('image/') ? ('image' as const) : ('file' as const),
          name,
          mimeType,
          dataUrl,
          size,
        })),
        idempotencyKey,
        scope,
      );
      setOptimistic(prev => prev.map(entry =>
        entry.id === optimisticId
          ? { ...entry, message: { ...entry.message, status: 'sent' } }
          : entry,
      ));
      triggerBurstRefresh();
    } catch (err) {
      const definitiveClientReject = err instanceof ApiResponseError && err.status >= 400 && err.status < 500;
      if (definitiveClientReject) {
        setOptimistic(prev => prev.filter(entry => entry.id !== optimisticId));
        setDraft(current => current || textToSend);
        setAttachments(current => current.length ? current : attachmentsToSend);
        const detail = err.message && err.message !== `HTTP ${err.status}` ? ` (${err.status}: ${err.message})` : ` (HTTP ${err.status})`;
        setError(`${t('Could not confirm the change. Check sharing status before trying again.')}${detail}`);
      } else {
        // 5xx/network/timeout: remote Hub may have accepted the message; keep the
        // optimistic bubble and let burst polling reconcile cleanly.
        flashNotice(t('Confirming delivery…'));
        triggerBurstRefresh();
      }
    } finally {
      setPendingSends(n => Math.max(0, n - 1));
    }
  };

  const remoteMessagePane = useMemo(() => (
    <div className="relative flex min-h-0 flex-1 flex-col overflow-hidden">
      <div ref={scrollRef} onScroll={handleRemoteScroll} className="message-selection-surface min-h-0 flex-1 overflow-x-hidden overflow-y-auto px-3 py-3">
        <div ref={contentRef} className="flow-root space-y-3">
          {history.historyLoading ? (
            <div className="mx-auto w-fit rounded-full border border-blue-100 bg-blue-50 px-3 py-1 text-[0.68rem] font-bold text-blue-700 dark:border-blue-900/60 dark:bg-blue-950/60 dark:text-blue-300">
              {t('Loading older history…')}
            </div>
          ) : olderHistoryAvailable && displayedMessages.length > 0 ? (
            <div className="flex flex-col items-center gap-1 py-1">
              <button type="button" className="history-load-more-btn" onClick={() => void loadOlderMessagesNow()}>
                {olderHistoryTotal > 0 ? t('Load older messages ({count})', { count: olderHistoryTotal }) : t('Load older messages')}
              </button>
              {olderError ? <p className="text-[11px] text-red-600 dark:text-red-400">{olderError}</p> : null}
            </div>
          ) : null}
          {items.map((item, idx) => {
            if (item.kind === 'toolGroup') {
              return <DesktopToolTimeline key={`tool-group-${item.messages[0]?.toolCallId ?? item.messages[0]?.id ?? item.startIndex}`} messages={item.messages} />;
            }
            const matchIdx = matchIds.indexOf(item.message.id);
            const isMatch = matchIdx !== -1;
            const isActiveMatch = isMatch && matchIdx === activeMatchIndex;
            return (
              <div
                key={item.message.id}
                data-message-search-id={item.message.id}
                data-input-map-target={item.message.id === inputMapJumpId || undefined}
                className={isActiveMatch
                  ? 'rounded-2xl bg-amber-100/75 ring-2 ring-amber-400'
                  : isMatch
                    ? 'rounded-2xl bg-amber-100/40 ring-1 ring-amber-300/70'
                    : undefined}
              >
                <DesktopMessageWithTools message={item.message} attachedTools={item.attachedTools} isRecent={idx >= items.length - 4} onMediaLoad={handleMediaLoad} remote />
              </div>
            );
          })}
        </div>
      </div>
      <SessionInputMap
        messages={visibleRemoteMessages}
        scrollContainerRef={scrollRef}
        onJumpToMessage={jumpToInputMessage}
      />
      {showJumpLatest && (
        <button
          type="button"
          onClick={jumpToLatest}
          className="newer-messages-pill"
        >
          <ArrowDown size={13} aria-hidden="true" />
          <span>{t('Jump to latest messages')}</span>
        </button>
      )}
    </div>
  ), [
    activeMatchIndex,
    contentRef,
    displayedMessages.length,
    handleMediaLoad,
    handleRemoteScroll,
    history.historyLoading,
    inputMapJumpId,
    items,
    jumpToInputMessage,
    jumpToLatest,
    loadOlderMessagesNow,
    matchIds,
    olderError,
    olderHistoryAvailable,
    olderHistoryTotal,
    showJumpLatest,
    t,
    visibleRemoteMessages,
  ]);

  const codePreviewState = useSessionCodePreviewProvider(session.sessionKey, binding);
  const frameRef = useRef<HTMLDivElement>(null);
  return (
    <SessionCodePreviewContext.Provider value={codePreviewState}>
    <ToolDetailFetcherContext.Provider value={fetchDetail}>
      <div ref={frameRef} data-font-area="chat" className="desktop-session-frame relative flex h-full min-h-0 min-w-0 flex-col overflow-hidden text-sm">
        <SessionAreaContextMenu
          containerRef={frameRef}
          session={session}
          onOpenModel={() => frameRef.current?.dispatchEvent(new Event('agentopsdeck:session-model'))}
          onOpenSearch={() => frameRef.current?.dispatchEvent(new Event('agentopsdeck:session-search'))}
          onCompact={canCompact ? () => void sendAction('compact') : undefined}
          compactDisabled={controlBusy || running}
          onRefresh={triggerBurstRefresh}
          onRename={() => {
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
                triggerBurstRefresh();
              },
            });
          }}
          autoScrollEnabled={autoScrollEnabled}
          onToggleAutoScroll={hubAutoScroll?.toggle}
        />
        <RemoteSessionControls
          api={api}
          binding={binding}
          session={session}
          connections={connections}
          running={running}
          autoScroll={autoScrollEnabled}
          onToggleAutoScroll={hubAutoScroll?.toggle}
          searchQuery={searchQuery}
          onSearchChange={setSearchQuery}
          matchCount={matchIds.length}
          activeMatchIndex={activeMatchIndex}
          onPrevMatch={() => setActiveMatchIndex(i => matchIds.length ? (i - 1 + matchIds.length) % matchIds.length : 0)}
          onNextMatch={() => setActiveMatchIndex(i => matchIds.length ? (i + 1) % matchIds.length : 0)}
          onRefresh={triggerBurstRefresh}
          onRefreshSessions={onRefreshSessions}
        />
        {remoteMessagePane}
        <div data-chat-activity className="session-activity-dock">
          <div className="session-activity-status-slot">
            <RemoteRunStatus session={session} messages={displayedMessages} />
          </div>
          <SessionContextTokenPill
            session={session}
            messages={displayedMessages}
            loading={!history.hasServerSnapshot && !displayedMessages.length}
          />
        </div>
        <FederatedNativeComposer
          draft={draft}
          onDraftChange={setDraft}
          attachments={attachments}
          onAttachmentsChange={setAttachments}
          busy={controlBusy}
          running={running}
          canAttach={canAttach}
          canCompact={canCompact}
          canInterrupt
          notice={notice}
          error={error}
          onSubmit={() => sendAction('send')}
          onStop={() => sendAction('stop')}
          onCompact={() => sendAction('compact')}
          extraBanner={
            <ScheduledMessagesBar
              messages={scheduled.messages}
              onCancel={scheduled.cancel}
              onSendNow={async id => {
                await scheduled.sendNow(id);
                triggerBurstRefresh();
              }}
            />
          }
          extraToolbarActions={
            <ScheduledMessageButton
              session={session}
              draft={draft}
              deliveryMode="web-only"
              onSchedule={scheduled.schedule}
              onScheduled={() => {
                setDraft('');
                flashNotice(t('Message scheduled.'));
              }}
            />
          }
        />
      </div>
    </ToolDetailFetcherContext.Provider>
    </SessionCodePreviewContext.Provider>
  );
}

export function FederatedSessionsHost({
  binding,
  children,
}: {
  binding: string;
  children: (data: FederatedSessionsData) => ReactNode;
}) {
  const api = useMemo(() => scopedApi(binding), [binding]);
  const initialCache = useMemo(() => readFederatedSessionsCache(binding), [binding]);
  const [sessions, setSessions] = useState<SessionSummary[]>(() => initialCache?.sessions ?? []);
  const [connections, setConnections] = useState<HubConnection[]>(() => initialCache?.connections ?? []);
  const [groups, setGroups] = useState<OrchestrationGroupSummary[]>(() => initialCache?.groups ?? []);
  const [activeGroup, setActiveGroup] = useState<OrchestrationGroup | null>(() => initialCache?.activeGroup ?? null);
  const [activeGroupTasks, setActiveGroupTasks] = useState<OrchestrationTask[]>(() => initialCache?.activeGroupTasks ?? []);
  const [offline, setOffline] = useState(false);
  const [lastSyncedAt, setLastSyncedAt] = useState<number | undefined>(() => initialCache?.updatedAt);
  const snapshotRef = useRef<FederatedSessionsSnapshot>({
    sessions: initialCache?.sessions ?? [],
    connections: initialCache?.connections ?? [],
    groups: initialCache?.groups ?? [],
    activeGroup: initialCache?.activeGroup ?? null,
    activeGroupTasks: initialCache?.activeGroupTasks ?? [],
    updatedAt: initialCache?.updatedAt ?? 0,
  });
  const triggerRefreshRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    let cancelled = false;
    void api.hubConnections()
      .then(res => {
        if (!cancelled && Array.isArray(res?.connections)) {
          setConnections(res.connections);
          snapshotRef.current = { ...snapshotRef.current, connections: res.connections };
          writeFederatedSessionsCache(binding, snapshotRef.current);
        }
      })
      .catch(() => undefined);
    return () => { cancelled = true; };
  }, [api, binding]);

  const refresh = useCallback(() => {
    triggerRefreshRef.current?.();
  }, []);

  useEffect(() => {
    const ac = new AbortController();
    let timer: number | undefined;
    let tickCount = 0;
    let hadOrch = false;
    let lastSessionsSig = '';
    let lastGroupsSig = '';
    let lastGroupSig = '';
    let lastTasksSig = '';
    let inFlight = false;
    let queued = false;
    const schedule = () => {
      window.clearTimeout(timer);
      if (ac.signal.aborted || document.hidden) return;
      const delay = Math.round(12_000 * (0.8 + Math.random() * 0.4));
      timer = window.setTimeout(() => { void load(); }, delay);
    };
    const load = async () => {
      if (ac.signal.aborted || document.hidden) return;
      if (inFlight) {
        queued = true;
        return;
      }
      inFlight = true;
      window.clearTimeout(timer);
      const shouldCheckOrch = tickCount === 0 || hadOrch || tickCount % 3 === 0;
      tickCount++;
      try {
        const [state, orch] = await Promise.all([
          api.sessionsState(),
          shouldCheckOrch
            ? api.listOrchestrationGroups(undefined, ac.signal).catch(() => ({ groups: [] as OrchestrationGroupSummary[] }))
            : Promise.resolve(null),
        ]);
        if (ac.signal.aborted) return;
        const merged = mergeFederatedSessionsState(snapshotRef.current.sessions, state);
        const flat = merged.sessions;
        const sessionsSig = JSON.stringify(flat.map(s => [
          s.sessionKey,
          s.title,
          s.status,
          s.hasActiveRun,
          s.model,
          s.lastActiveAt,
          s.totalTokens,
          s.estimatedTokens,
          s.inputTokens,
          s.outputTokens,
          s.contextTokens,
          s.contextUsedTokens,
          s.contextSampleBasis,
          s.runStartedAt,
          s.runCompletedAt,
          s.pinned,
          s.thinkingLevel,
          s.structuredStatus?.displayStatus,
          s.runtime?.phase,
          s.runtime?.reason,
          s.runtime?.sync,
          s.runtime?.threadActivity,
          s.runtime?.connection,
          s.runtime?.turnId,
          s.runtime?.operation,
          s.runtime?.executionProtection?.state,
        ]));
        if (sessionsSig !== lastSessionsSig) {
          lastSessionsSig = sessionsSig;
          setSessions(flat);
        }
        const nextUpdatedAt = merged.degraded ? snapshotRef.current.updatedAt : Date.now();
        snapshotRef.current = { ...snapshotRef.current, sessions: flat, updatedAt: nextUpdatedAt };
        setOffline(merged.degraded);
        if (!merged.degraded) setLastSyncedAt(nextUpdatedAt);
        if (snapshotRef.current.connections.length === 0) {
          void api.hubConnections().then(res => {
            if (!ac.signal.aborted && Array.isArray(res?.connections) && res.connections.length > 0) {
              setConnections(res.connections);
              snapshotRef.current = { ...snapshotRef.current, connections: res.connections };
              writeFederatedSessionsCache(binding, snapshotRef.current);
            }
          }).catch(() => undefined);
        }
        if (orch !== null) {
          const nextGroups = orch.groups ?? [];
          hadOrch = nextGroups.length > 0;
          const groupsSig = JSON.stringify(nextGroups.map(g => [g.id, g.state, g.name]));
          if (groupsSig !== lastGroupsSig) {
            lastGroupsSig = groupsSig;
            setGroups(nextGroups);
          }
          snapshotRef.current = { ...snapshotRef.current, groups: nextGroups };
          const targetId = nextGroups.find(g => g.state === 'running')?.id ?? nextGroups[0]?.id;
          if (targetId) {
            const [detail, tasks] = await Promise.all([
              api.getOrchestrationGroup(targetId, ac.signal).catch(() => null),
              api.listOrchestrationTasks(targetId, { limit: 100 }, ac.signal).catch(() => ({ tasks: [] as OrchestrationTask[] })),
            ]);
            if (!ac.signal.aborted) {
              const nextGroup = detail?.group ?? null;
              const nextTasks = tasks.tasks ?? [];
              const gSig = JSON.stringify(nextGroup ? [nextGroup.id, nextGroup.state, nextGroup.updatedAt] : null);
              if (gSig !== lastGroupSig) {
                lastGroupSig = gSig;
                setActiveGroup(nextGroup);
              }
              const tSig = JSON.stringify(nextTasks.map(t => [t.id, t.status, t.updatedAt]));
              if (tSig !== lastTasksSig) {
                lastTasksSig = tSig;
                setActiveGroupTasks(nextTasks);
              }
              snapshotRef.current = { ...snapshotRef.current, activeGroup: nextGroup, activeGroupTasks: nextTasks };
            }
          } else if (lastGroupSig !== 'null' || lastTasksSig !== '[]') {
            lastGroupSig = 'null';
            lastTasksSig = '[]';
            setActiveGroup(null);
            setActiveGroupTasks([]);
            snapshotRef.current = { ...snapshotRef.current, activeGroup: null, activeGroupTasks: [] };
          }
        }
        if (!merged.degraded || snapshotRef.current.sessions.length > 0) {
          writeFederatedSessionsCache(binding, snapshotRef.current);
        }
      } catch {
        // Keep cached / last-good snapshot on transient disconnects.
        if (!ac.signal.aborted) setOffline(true);
      } finally {
        inFlight = false;
        if (!ac.signal.aborted) {
          if (queued && !document.hidden) {
            queued = false;
            void load();
          } else {
            schedule();
          }
        }
      }
    };
    triggerRefreshRef.current = () => {
      if (ac.signal.aborted || document.hidden) return;
      if (inFlight) {
        queued = true;
        return;
      }
      void load();
    };
    const onVisibility = () => {
      if (document.hidden) {
        window.clearTimeout(timer);
      } else {
        void load();
      }
    };
    document.addEventListener('visibilitychange', onVisibility);
    void load();
    return () => {
      triggerRefreshRef.current = null;
      document.removeEventListener('visibilitychange', onVisibility);
      ac.abort();
      window.clearTimeout(timer);
    };
  }, [api]);

  const renderPane = useCallback((session: SessionSummary) => (
    <RemoteSessionPane key={`${binding}:${session.sessionKey}`} binding={binding} session={session} connections={connections} onRefreshSessions={refresh} />
  ), [binding, connections, refresh]);

  return <>{children({ sessions, groups, activeGroup, activeGroupTasks, offline, ...(lastSyncedAt !== undefined ? { lastSyncedAt } : {}), refresh, renderPane })}</>;
}
