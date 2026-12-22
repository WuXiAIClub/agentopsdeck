import { useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import type { ChatMessage, OrchestrationGroup, OrchestrationGroupSummary, OrchestrationTask, SessionSummary } from '@agentopsdeck/shared';
import { ArrowDown } from 'lucide-react';
import { recoveryScope, scopedApi } from '../api';
import { useI18n } from '../lib/i18n';
import { rewriteFederatedApiPath } from '../lib/federated-scope';
import { DesktopMessageWithTools, ToolDetailFetcherContext, desktopMessageItems } from './messages';
import { FederatedNativeComposer, type FederatedAttachment } from './FederatedNativeComposer';
import { SessionHubAutoScrollContext } from './AutoScrollControl';

export type FederatedSessionsData = {
  sessions: SessionSummary[];
  groups: OrchestrationGroupSummary[];
  activeGroup: OrchestrationGroup | null;
  activeGroupTasks: OrchestrationTask[];
  refresh: () => void;
  renderPane: (session: SessionSummary) => ReactNode;
};

function RemoteSessionPane({ binding, session }: { binding: string; session: SessionSummary }) {
  const { t } = useI18n();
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
  const stickBottomRef = useRef(true);
  const initialScrollRef = useRef(false);
  const running = session.status === 'running' || session.hasActiveRun === true;
  const runtime = session.agentId || session.sessionKey.split(':')[0] || '';
  const canCompact = runtime === 'claude-code' || runtime === 'ghcp' || runtime === 'antigravity';
  const canAttach = runtime !== 'hermes';

  useEffect(() => {
    const ac = new AbortController();
    let timer: number | undefined;
    const load = async () => {
      try {
        const res = await api.sessionMessages(session.sessionKey, 160, ac.signal);
        if (!ac.signal.aborted) {
          setMessages(res.messages ?? []);
          setError('');
        }
      } catch {
        if (!ac.signal.aborted) setError(t('Shared chat unavailable. Refresh to check access.'));
      }
      if (!ac.signal.aborted) timer = window.setTimeout(load, running ? 1500 : 3500);
    };
    void load();
    return () => { ac.abort(); window.clearTimeout(timer); };
  }, [api, session.sessionKey, running, tick, t]);

  useEffect(() => {
    const el = scrollRef.current;
    if (!el || !messages.length) return;
    if (!autoScrollEnabled && initialScrollRef.current) {
      const distance = el.scrollHeight - el.scrollTop - el.clientHeight;
      setShowJumpLatest(distance > 120);
      return;
    }
    if (window.getSelection()?.isCollapsed === false) return;
    if (!initialScrollRef.current || stickBottomRef.current) {
      el.scrollTop = el.scrollHeight;
      initialScrollRef.current = true;
      setShowJumpLatest(false);
    } else {
      const distance = el.scrollHeight - el.scrollTop - el.clientHeight;
      setShowJumpLatest(distance > 120);
    }
  }, [messages.length, messages[messages.length - 1]?.text.length, autoScrollEnabled]);

  const handleScroll = () => {
    const el = scrollRef.current;
    if (!el) return;
    const distance = el.scrollHeight - el.scrollTop - el.clientHeight;
    const nearBottom = distance < 72;
    stickBottomRef.current = nearBottom;
    setShowJumpLatest(!nearBottom && distance > 160);
  };

  const jumpToLatest = () => {
    const el = scrollRef.current;
    if (!el) return;
    el.scrollTop = el.scrollHeight;
    stickBottomRef.current = true;
    setShowJumpLatest(false);
  };

  const items = useMemo(() => desktopMessageItems(messages), [messages]);
  const fetchDetail = useCallback(
    (sessionKey: string, messageId: string, signal: AbortSignal) => api.sessionMessageDetail(sessionKey, messageId, signal),
    [api],
  );

  const sendAction = async (action: 'send' | 'stop' | 'compact') => {
    if (busy) return;
    if (action === 'send' && !draft.trim() && !attachments.length) return;
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const scope = recoveryScope();
      const headers: Record<string, string> = {
        'content-type': 'application/json',
        'idempotency-key': crypto.randomUUID(),
        ...(scope ? { 'x-agentopsdeck-recovery-scope': scope } : {}),
      };
      const base = `/api/hub/v1/sessions/${encodeURIComponent(session.sessionKey)}`;
      const path = action === 'compact' ? `${base}/compact` : `${base}/messages`;
      const body = action === 'compact'
        ? {}
        : action === 'stop'
          ? { message: '/stop' }
          : {
              message: draft,
              ...(attachments.length ? { media: attachments.map(({ name, mimeType, dataUrl, size }) => ({ name, mimeType, dataUrl, size })) } : {}),
            };
      const res = await fetch(rewriteFederatedApiPath(path, binding), {
        method: 'POST',
        credentials: 'include',
        headers,
        body: JSON.stringify(body),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      if (action === 'send') {
        setDraft('');
        setAttachments([]);
      } else {
        setNotice(action === 'stop' ? t('Stop current run') : t('Compact session'));
      }
      setTick(n => n + 1);
    } catch {
      setError(t('Could not confirm the change. Check sharing status before trying again.'));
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
          <span className="truncate text-[11px] text-slate-500 dark:text-slate-400">{binding}</span>
        </div>
        <div className="relative min-h-0 flex-1 overflow-hidden">
          <div ref={scrollRef} onScroll={handleScroll} className="message-selection-surface h-full space-y-3 overflow-y-auto px-3 py-3">
            {items.map((item, idx) =>
              item.kind === 'message'
                ? <DesktopMessageWithTools key={item.message.id} message={item.message} attachedTools={item.attachedTools} isRecent={idx >= items.length - 4} onMediaLoad={undefined} />
                : null,
            )}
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
    const load = async () => {
      try {
        const [state, orch] = await Promise.all([
          api.sessionsState(),
          api.listOrchestrationGroups(undefined, ac.signal).catch(() => ({ groups: [] as OrchestrationGroupSummary[] })),
        ]);
        if (ac.signal.aborted) return;
        const flat: SessionSummary[] = [];
        for (const group of state.groups ?? []) {
          for (const s of group.sessions ?? []) flat.push(s);
        }
        setSessions(flat);
        setGroups(orch.groups ?? []);
        const targetId = orch.groups?.find(g => g.state === 'running')?.id ?? orch.groups?.[0]?.id;
        if (targetId) {
          const [detail, tasks] = await Promise.all([
            api.getOrchestrationGroup(targetId, ac.signal).catch(() => null),
            api.listOrchestrationTasks(targetId, { limit: 100 }, ac.signal).catch(() => ({ tasks: [] as OrchestrationTask[] })),
          ]);
          if (!ac.signal.aborted) {
            setActiveGroup(detail?.group ?? null);
            setActiveGroupTasks(tasks.tasks ?? []);
          }
        } else {
          setActiveGroup(null);
          setActiveGroupTasks([]);
        }
      } catch {
        // Keep previous snapshot on transient errors
      }
      if (!ac.signal.aborted) timer = window.setTimeout(load, 5000);
    };
    void load();
    return () => { ac.abort(); window.clearTimeout(timer); };
  }, [api, refreshTick]);

  const renderPane = useCallback((session: SessionSummary) => (
    <RemoteSessionPane binding={binding} session={session} />
  ), [binding]);

  return <>{children({ sessions, groups, activeGroup, activeGroupTasks, refresh, renderPane })}</>;
}
