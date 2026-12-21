import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import type { ChatMessage, OrchestrationGroup, OrchestrationGroupSummary, OrchestrationTask, SessionSummary } from '@agentopsdeck/shared';
import { Minimize2, Paperclip, Send, Square, X } from 'lucide-react';
import { recoveryScope, scopedApi } from '../api';
import { useI18n } from '../lib/i18n';
import { rewriteFederatedApiPath } from '../lib/federated-scope';
import { DesktopMessageWithTools, ToolDetailFetcherContext, desktopMessageItems } from './messages';
import { Button } from './ui/button';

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
  const api = useMemo(() => scopedApi(binding), [binding]);
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [draft, setDraft] = useState('');
  const [attachments, setAttachments] = useState<Array<{ id: string; name: string; mimeType: string; dataUrl: string; size: number }>>([]);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const [tick, setTick] = useState(0);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const fileRef = useRef<HTMLInputElement | null>(null);
  const running = session.status === 'running' || session.hasActiveRun === true;

  useEffect(() => {
    const ac = new AbortController();
    let timer: number | undefined;
    const load = async () => {
      try {
        const res = await api.sessionMessages(session.sessionKey, 160, ac.signal);
        if (!ac.signal.aborted) {
          setMessages(res.messages ?? []);
          setNotice('');
        }
      } catch {
        if (!ac.signal.aborted) setNotice(t('Shared chat unavailable. Refresh to check access.'));
      }
      if (!ac.signal.aborted) timer = window.setTimeout(load, running ? 1500 : 3500);
    };
    void load();
    return () => { ac.abort(); window.clearTimeout(timer); };
  }, [api, session.sessionKey, running, tick, t]);

  useEffect(() => {
    const el = scrollRef.current;
    if (el && messages.length) el.scrollTop = el.scrollHeight;
  }, [messages.length, messages[messages.length - 1]?.text.length]);

  const items = useMemo(() => desktopMessageItems(messages), [messages]);
  const fetchDetail = useCallback(
    (sessionKey: string, messageId: string, signal: AbortSignal) => api.sessionMessageDetail(sessionKey, messageId, signal),
    [api],
  );

  const addFiles = async (files: FileList | File[]) => {
    const picked = Array.from(files).slice(0, Math.max(0, 8 - attachments.length));
    const loaded: typeof attachments = [];
    for (const file of picked) {
      if (file.size > 5 * 1024 * 1024) continue;
      const dataUrl = await new Promise<string>((res, rej) => {
        const reader = new FileReader();
        reader.onload = () => typeof reader.result === 'string' ? res(reader.result) : rej(new Error('read'));
        reader.onerror = () => rej(new Error('read'));
        reader.readAsDataURL(file);
      }).catch(() => '');
      if (dataUrl) loaded.push({ id: crypto.randomUUID(), name: file.name, mimeType: file.type || 'application/octet-stream', dataUrl, size: file.size });
    }
    if (loaded.length) setAttachments(prev => [...prev, ...loaded].slice(0, 8));
  };

  const sendAction = async (action: 'send' | 'stop' | 'compact') => {
    if (busy) return;
    if (action === 'send' && !draft.trim() && !attachments.length) return;
    setBusy(true);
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
      if (action === 'send') { setDraft(''); setAttachments([]); }
      setTick(n => n + 1);
    } catch {
      setNotice(t('Could not confirm the change. Check sharing status before trying again.'));
    } finally {
      setBusy(false);
    }
  };

  return (
    <ToolDetailFetcherContext.Provider value={fetchDetail}>
      <div className="flex h-full min-h-0 flex-col overflow-hidden text-sm">
        <div ref={scrollRef} className="message-selection-surface min-h-0 flex-1 space-y-3 overflow-y-auto px-3 py-3">
          {items.map((item, idx) =>
            item.kind === 'message'
              ? <DesktopMessageWithTools key={item.message.id} message={item.message} attachedTools={item.attachedTools} isRecent={idx >= items.length - 4} onMediaLoad={undefined} />
              : null,
          )}
          {notice && <p role="alert" className="text-xs text-rose-600 dark:text-rose-400">{notice}</p>}
        </div>
        <div className="shrink-0 space-y-1.5 border-t border-slate-200/80 px-3 py-2 dark:border-slate-700/70">
          {attachments.length > 0 && (
            <div className="flex flex-wrap gap-1.5">
              {attachments.map(a => (
                <div key={a.id} className="inline-flex max-w-[180px] items-center gap-1 rounded-lg border border-slate-200 bg-white px-2 py-0.5 text-xs dark:border-slate-700 dark:bg-slate-900">
                  <span className="truncate">{a.name}</span>
                  <button type="button" onClick={() => setAttachments(prev => prev.filter(x => x.id !== a.id))}><X size={11} /></button>
                </div>
              ))}
            </div>
          )}
          <div className="flex items-end gap-1.5">
            <input ref={fileRef} type="file" multiple className="hidden" onChange={e => { if (e.target.files) void addFiles(e.target.files); e.target.value = ''; }} />
            <Button size="sm" type="button" variant="ghost" className="h-9 w-9 shrink-0 px-0" title={t('Attach file')} onClick={() => fileRef.current?.click()}><Paperclip size={15} /></Button>
            <textarea
              value={draft}
              disabled={busy}
              onChange={e => setDraft(e.target.value)}
              onPaste={e => { if (e.clipboardData.files.length) { e.preventDefault(); void addFiles(e.clipboardData.files); } }}
              onKeyDown={e => { if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') { e.preventDefault(); void sendAction('send'); } }}
              placeholder={t('Write a message to the shared agent…')}
              className="min-h-10 max-h-32 flex-1 resize-y rounded-xl border border-slate-300/80 bg-white px-3 py-2 text-sm dark:border-slate-700 dark:bg-slate-900"
            />
            {running && <Button size="sm" type="button" variant="secondary" disabled={busy} className="h-9 shrink-0 px-2.5 text-rose-600" onClick={() => void sendAction('stop')}><Square size={12} fill="currentColor" /></Button>}
            {!running && <Button size="sm" type="button" variant="ghost" disabled={busy} className="h-9 w-9 shrink-0 px-0" title={t('Compact session')} onClick={() => void sendAction('compact')}><Minimize2 size={14} /></Button>}
            <Button size="sm" type="button" disabled={busy || (!draft.trim() && !attachments.length)} className="h-9 shrink-0 gap-1 px-3" onClick={() => void sendAction('send')}><Send size={13} /><span>{t('Send')}</span></Button>
          </div>
        </div>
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
