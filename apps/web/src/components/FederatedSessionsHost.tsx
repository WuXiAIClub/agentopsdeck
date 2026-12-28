import { useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import type { ChatMessage, OrchestrationGroup, OrchestrationGroupSummary, OrchestrationTask, SessionSummary } from '@agentopsdeck/shared';
import { ArrowDown } from 'lucide-react';
import { ApiResponseError, recoveryScope, scopedApi } from '../api';
import { translate, useI18n } from '../lib/i18n';
import { useChatAutoScroll } from '../lib/use-chat-auto-scroll';
import { DesktopMessageWithTools, DesktopToolTimeline, ToolDetailFetcherContext, desktopMessageItems } from './messages';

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
const FEDERATED_MSG_CACHE_LIMIT = 20;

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
    const trimmed = messages.slice(-FEDERATED_MSG_CACHE_LIMIT).map(msg => ({
      ...msg,
      ...(msg.media?.length ? { media: msg.media.filter(item => !item.url.startsWith('data:')) } : {}),
    }));
    const serialized = JSON.stringify(trimmed);
    if (serialized.length <= 28_000) {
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
import { AutoScrollControl, SessionHubAutoScrollContext } from './AutoScrollControl';
import { ScheduledMessageButton, ScheduledMessagesBar, useSessionScheduledMessages } from './ScheduledMessageControls';

export type FederatedSessionsData = {
  sessions: SessionSummary[];
  groups: OrchestrationGroupSummary[];
  activeGroup: OrchestrationGroup | null;
  activeGroupTasks: OrchestrationTask[];
  refresh: () => void;
  renderPane: (session: SessionSummary) => ReactNode;
};

function RemoteSessionPane({
  binding,
  session,
  onRefreshSessions,
}: {
  binding: string;
  session: SessionSummary;
  onRefreshSessions?: () => void;
}) {
  const { locale, t } = useI18n();
  const localeRef = useRef(locale);
  localeRef.current = locale;
  const hubAutoScroll = useContext(SessionHubAutoScrollContext);
  const autoScrollEnabled = hubAutoScroll ? hubAutoScroll.enabled : true;
  const api = useMemo(() => scopedApi(binding), [binding]);
  const [messages, setMessages] = useState<ChatMessage[]>(() =>
    readFederatedMessageCache(recoveryScope(), binding, session.sessionKey),
  );
  const [optimistic, setOptimistic] = useState<OptimisticEntry[]>([]);
  const [draft, setDraft] = useState('');
  const [attachments, setAttachments] = useState<FederatedAttachment[]>([]);
  const [controlBusy, setControlBusy] = useState(false);
  const [pendingSends, setPendingSends] = useState(0);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [showJumpLatest, setShowJumpLatest] = useState(false);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const stickBottomRef = useRef(true);
  const initialScrollRef = useRef(false);
  const prevAutoScrollRef = useRef(autoScrollEnabled);
  const triggerPollRef = useRef<(() => void) | null>(null);
  const burstUntilRef = useRef(0);
  const running = session.status === 'running' || session.hasActiveRun === true || pendingSends > 0;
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
        const res = await api.sessionMessages(session.sessionKey, 160, ac.signal);
        if (!ac.signal.aborted) {
          const next = res.messages ?? [];
          const sig = messagesSignature(next);
          if (sig !== lastSig) {
            lastSig = sig;
            setMessages(next);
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

  const displayedMessages = useMemo(
    () => mergeOptimisticMessages(messages, optimistic),
    [messages, optimistic],
  );
  const contentSig = useMemo(() => messagesSignature(displayedMessages), [displayedMessages]);

  useLayoutEffect(() => {
    const wasEnabled = prevAutoScrollRef.current;
    prevAutoScrollRef.current = autoScrollEnabled;
    if (!displayedMessages.length) return;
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
  }, [contentSig, autoScrollEnabled, displayedMessages.length, scrollToBottom]);

  const jumpToLatest = () => {
    scrollToBottom('auto', true);
  };

  const handleMediaLoad = useCallback(() => {
    if (autoScrollEnabled && stickBottomRef.current) {
      scrollToBottom('auto', false);
    }
  }, [autoScrollEnabled, scrollToBottom]);

  const items = useMemo(() => desktopMessageItems(displayedMessages), [displayedMessages]);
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
    api.invalidateSessionMessagesCache(session.sessionKey, 160);
    onRefreshSessions?.();
    triggerPollRef.current?.();
    window.clearTimeout(followUpTimerRef.current);
    followUpTimerRef.current = window.setTimeout(() => {
      api.invalidateSessionMessagesCache(session.sessionKey, 160);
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

  return (
    <ToolDetailFetcherContext.Provider value={fetchDetail}>
      <div data-font-area="chat" className="desktop-session-frame relative flex h-full min-h-0 min-w-0 flex-col overflow-hidden text-sm">
        <div className="flex shrink-0 flex-wrap items-center justify-between gap-1.5 border-b border-slate-200/70 px-3 py-1.5 text-xs dark:border-slate-700/70">
          <div className="flex min-w-0 items-center gap-1.5">
            {runtime && <span className="rounded-md bg-slate-100 px-1.5 py-0.5 text-[11px] font-medium text-slate-600 dark:bg-slate-800 dark:text-slate-300">{runtime}</span>}
            {session.model && <span className="truncate rounded-md bg-indigo-50 px-1.5 py-0.5 text-[11px] font-medium text-indigo-700 dark:bg-indigo-950/60 dark:text-indigo-300">{session.model}</span>}
            {running && (
              <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-amber-100 px-2 py-0.5 text-[11px] font-medium text-amber-800 dark:bg-amber-950/60 dark:text-amber-300">
                <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-amber-500" />
                {t('Running')}
              </span>
            )}
          </div>
          <div className="flex shrink-0 items-center gap-2">
            {hubAutoScroll ? <AutoScrollControl enabled={hubAutoScroll.enabled} onChange={hubAutoScroll.toggle} /> : null}
            <span className="truncate text-[11px] text-slate-500 dark:text-slate-400">{binding}</span>
          </div>
        </div>
        <div className="relative flex min-h-0 flex-1 flex-col overflow-hidden">
          <div ref={scrollRef} onScroll={handleScroll} className="message-selection-surface min-h-0 flex-1 overflow-x-hidden overflow-y-auto px-3 py-3">
            <div ref={contentRef} className="flow-root space-y-3">
              {items.map((item, idx) =>
                item.kind === 'toolGroup'
                  ? <DesktopToolTimeline key={`tool-group-${item.messages[0]?.toolCallId ?? item.messages[0]?.id ?? item.startIndex}`} messages={item.messages} />
                  : <DesktopMessageWithTools key={item.message.id} message={item.message} attachedTools={item.attachedTools} isRecent={idx >= items.length - 4} onMediaLoad={handleMediaLoad} remote />,
              )}
            </div>
          </div>
          {showJumpLatest && (
            <button
              type="button"
              onClick={jumpToLatest}
              className="absolute bottom-3 right-3 z-10 inline-flex items-center gap-1 rounded-full border border-slate-200/90 bg-white/95 px-2.5 py-1 text-xs font-semibold text-slate-700 shadow-md backdrop-blur hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-900/95 dark:text-slate-200 dark:hover:bg-slate-800"
            >
              <ArrowDown size={13} aria-hidden="true" />
              <span>{t('Jump to latest messages')}</span>
            </button>
          )}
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
  const [sessions, setSessions] = useState<SessionSummary[]>([]);
  const [groups, setGroups] = useState<OrchestrationGroupSummary[]>([]);
  const [activeGroup, setActiveGroup] = useState<OrchestrationGroup | null>(null);
  const [activeGroupTasks, setActiveGroupTasks] = useState<OrchestrationTask[]>([]);
  const triggerRefreshRef = useRef<(() => void) | null>(null);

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
        const flat: SessionSummary[] = [];
        for (const group of state.groups ?? []) {
          for (const s of group.sessions ?? []) flat.push(s);
        }
        const sessionsSig = JSON.stringify(flat.map(s => [s.sessionKey, s.title, s.status, s.hasActiveRun, s.model, s.lastActiveAt]));
        if (sessionsSig !== lastSessionsSig) {
          lastSessionsSig = sessionsSig;
          setSessions(flat);
        }
        if (orch !== null) {
          const nextGroups = orch.groups ?? [];
          hadOrch = nextGroups.length > 0;
          const groupsSig = JSON.stringify(nextGroups.map(g => [g.id, g.state, g.name]));
          if (groupsSig !== lastGroupsSig) {
            lastGroupsSig = groupsSig;
            setGroups(nextGroups);
          }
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
            }
          } else if (lastGroupSig !== 'null' || lastTasksSig !== '[]') {
            lastGroupSig = 'null';
            lastTasksSig = '[]';
            setActiveGroup(null);
            setActiveGroupTasks([]);
          }
        }
      } catch {
        // Keep previous snapshot on transient errors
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
    <RemoteSessionPane key={`${binding}:${session.sessionKey}`} binding={binding} session={session} onRefreshSessions={refresh} />
  ), [binding, refresh]);

  return <>{children({ sessions, groups, activeGroup, activeGroupTasks, refresh, renderPane })}</>;
}
