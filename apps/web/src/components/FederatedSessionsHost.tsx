import { useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import type { ChatMessage, OrchestrationGroup, OrchestrationGroupSummary, OrchestrationTask, SessionSummary } from '@agentopsdeck/shared';
import { ArrowDown } from 'lucide-react';
import { ApiResponseError, recoveryScope, scopedApi } from '../api';
import { translate, useI18n } from '../lib/i18n';
import { DesktopMessageWithTools, DesktopToolTimeline, ToolDetailFetcherContext, desktopMessageItems } from './messages';

function messagesSignature(messages: readonly ChatMessage[]): string {
  if (!messages.length) return '0';
  const start = Math.max(0, messages.length - 8);
  const parts = [`${messages.length}:${messages[0]?.id ?? ''}`];
  for (let i = start; i < messages.length; i++) {
    const m = messages[i]!;
    parts.push(`${m.id}|${m.status ?? ''}|${m.text?.length ?? 0}|${m.toolPhase ?? ''}|${m.toolName ?? ''}|${m.toolDetailAvailable ? 1 : 0}|${m.toolPreview?.length ?? 0}`);
  }
  return parts.join(';');
}
import { FederatedNativeComposer, type FederatedAttachment } from './FederatedNativeComposer';
import { AutoScrollControl, SessionHubAutoScrollContext } from './AutoScrollControl';

export type FederatedSessionsData = {
  sessions: SessionSummary[];
  groups: OrchestrationGroupSummary[];
  activeGroup: OrchestrationGroup | null;
  activeGroupTasks: OrchestrationTask[];
  refresh: () => void;
  renderPane: (session: SessionSummary) => ReactNode;
};

function RemoteSessionPane({ binding, session }: { binding: string; session: SessionSummary }) {
  const { locale, t } = useI18n();
  const localeRef = useRef(locale);
  localeRef.current = locale;
  const hubAutoScroll = useContext(SessionHubAutoScrollContext);
  const autoScrollEnabled = hubAutoScroll ? hubAutoScroll.enabled : true;
  const api = useMemo(() => scopedApi(binding), [binding]);
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [draft, setDraft] = useState('');
  const [attachments, setAttachments] = useState<FederatedAttachment[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [tick, setTick] = useState(0);
  const [showJumpLatest, setShowJumpLatest] = useState(false);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const contentRef = useRef<HTMLDivElement | null>(null);
  const stickBottomRef = useRef(true);
  const initialScrollRef = useRef(false);
  const autoScrollRef = useRef(autoScrollEnabled);
  autoScrollRef.current = autoScrollEnabled;
  const running = session.status === 'running' || session.hasActiveRun === true;
  const runtime = session.agentId || session.sessionKey.split(':')[0] || '';
  const canCompact = runtime === 'claude-code' || runtime === 'ghcp' || runtime === 'antigravity';
  const canAttach = runtime !== 'hermes';

  const syncScrollPosition = useCallback((forceBottom = false) => {
    const el = scrollRef.current;
    if (!el) return;
    if (forceBottom || !initialScrollRef.current) {
      el.scrollTop = el.scrollHeight;
      initialScrollRef.current = true;
      stickBottomRef.current = true;
      setShowJumpLatest(false);
      return;
    }
    if (autoScrollRef.current && stickBottomRef.current) {
      if (window.getSelection()?.isCollapsed !== false) {
        const distance = el.scrollHeight - el.scrollTop - el.clientHeight;
        if (distance > 1) el.scrollTop = el.scrollHeight;
        setShowJumpLatest(false);
        return;
      }
    }
    const distance = el.scrollHeight - el.scrollTop - el.clientHeight;
    setShowJumpLatest(distance > 120);
  }, []);

  useEffect(() => {
    const ac = new AbortController();
    let timer: number | undefined;
    let lastSig = '';
    let failures = 0;
    const schedule = () => {
      window.clearTimeout(timer);
      if (ac.signal.aborted || document.hidden) return;
      const base = failures > 0 ? Math.min(10_000, 1000 * 2 ** Math.min(failures - 1, 4)) : (running ? 1500 : 8000);
      const delay = Math.round(base * (0.85 + Math.random() * 0.3));
      timer = window.setTimeout(() => { void load(); }, delay);
    };
    const load = async () => {
      if (ac.signal.aborted || document.hidden) return;
      try {
        const res = await api.sessionMessages(session.sessionKey, 160, ac.signal);
        if (!ac.signal.aborted) {
          const next = res.messages ?? [];
          const sig = messagesSignature(next);
          if (sig !== lastSig) {
            lastSig = sig;
            setMessages(next);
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
      }
      schedule();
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
      document.removeEventListener('visibilitychange', onVisibility);
      ac.abort();
      window.clearTimeout(timer);
    };
  }, [api, session.sessionKey, running, tick]);

  const contentSig = useMemo(() => messagesSignature(messages), [messages]);

  useEffect(() => {
    if (!messages.length) return;
    syncScrollPosition(false);
  }, [contentSig, autoScrollEnabled, messages.length, syncScrollPosition]);

  useEffect(() => {
    const el = scrollRef.current;
    const content = contentRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => {
      if (!initialScrollRef.current) return;
      syncScrollPosition(false);
    });
    observer.observe(el);
    if (content) observer.observe(content);
    return () => observer.disconnect();
  }, [syncScrollPosition]);

  const handleScroll = () => {
    const el = scrollRef.current;
    if (!el) return;
    const distance = el.scrollHeight - el.scrollTop - el.clientHeight;
    const nearBottom = distance < 72;
    stickBottomRef.current = nearBottom;
    setShowJumpLatest(!nearBottom && distance > 120);
  };

  const jumpToLatest = () => {
    syncScrollPosition(true);
  };

  const handleMediaLoad = useCallback(() => {
    syncScrollPosition(false);
  }, [syncScrollPosition]);

  const items = useMemo(() => desktopMessageItems(messages), [messages]);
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

  const sendAction = async (action: 'send' | 'stop' | 'compact') => {
    if (busy) return;
    if (action === 'send' && !draft.trim() && !attachments.length) return;
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const scope = recoveryScope();
      const idempotencyKey = crypto.randomUUID();
      if (action === 'compact') {
        await api.compactSession(session.sessionKey, false, idempotencyKey, scope);
        flashNotice(t('Compact session'));
      } else if (action === 'stop') {
        await api.sendMessage(session.sessionKey, '/stop', 'web-only', [], idempotencyKey, scope);
        flashNotice(t('Stop current run'));
      } else {
        await api.sendMessage(
          session.sessionKey,
          draft,
          'web-only',
          attachments.map(({ name, mimeType, dataUrl, size }) => ({
            type: mimeType.startsWith('image/') ? ('image' as const) : ('file' as const),
            name,
            mimeType,
            dataUrl,
            size,
          })),
          idempotencyKey,
          scope,
        );
        setDraft('');
        setAttachments([]);
        stickBottomRef.current = true;
      }
      setTick(n => n + 1);
      window.clearTimeout(followUpTimerRef.current);
      followUpTimerRef.current = window.setTimeout(() => setTick(n => n + 1), 800);
    } catch (err) {
      if (err instanceof ApiResponseError) {
        const detail = err.message && err.message !== `HTTP ${err.status}` ? ` (${err.status}: ${err.message})` : ` (HTTP ${err.status})`;
        setError(`${t('Could not confirm the change. Check sharing status before trying again.')}${detail}`);
      } else {
        setError(t('Could not confirm the change. Check sharing status before trying again.'));
      }
    } finally {
      setBusy(false);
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
          busy={busy}
          running={running}
          canAttach={canAttach}
          canCompact={canCompact}
          canInterrupt
          notice={notice}
          error={error}
          onSubmit={() => sendAction('send')}
          onStop={() => sendAction('stop')}
          onCompact={() => sendAction('compact')}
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
  const [refreshTick, setRefreshTick] = useState(0);

  const refresh = useCallback(() => setRefreshTick(n => n + 1), []);

  useEffect(() => {
    const ac = new AbortController();
    let timer: number | undefined;
    let tickCount = 0;
    let hadOrch = false;
    let lastSessionsSig = '';
    let lastGroupsSig = '';
    let lastGroupSig = '';
    let lastTasksSig = '';
    const schedule = () => {
      window.clearTimeout(timer);
      if (ac.signal.aborted || document.hidden) return;
      const delay = Math.round(12_000 * (0.8 + Math.random() * 0.4));
      timer = window.setTimeout(() => { void load(); }, delay);
    };
    const load = async () => {
      if (ac.signal.aborted || document.hidden) return;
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
      }
      schedule();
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
      document.removeEventListener('visibilitychange', onVisibility);
      ac.abort();
      window.clearTimeout(timer);
    };
  }, [api, refreshTick]);

  const renderPane = useCallback((session: SessionSummary) => (
    <RemoteSessionPane key={`${binding}:${session.sessionKey}`} binding={binding} session={session} />
  ), [binding]);

  return <>{children({ sessions, groups, activeGroup, activeGroupTasks, refresh, renderPane })}</>;
}
