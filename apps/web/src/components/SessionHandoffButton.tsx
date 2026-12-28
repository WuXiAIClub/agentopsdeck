import { useEffect, useId, useMemo, useState } from 'react';
import { createPortal } from 'react-dom';
import { GitFork, Loader2, X } from 'lucide-react';
import type { ChatMessage, SendDeliveryMode, SessionSummary } from '@agentopsdeck/shared';
import { useScopedApi, type HubConnection } from '../api';
import { Button } from './ui/button';
import { CaptionIconButton } from './CaptionIconButton';
import { useI18n } from '../lib/i18n';
import { useSessionHandoff } from './useSessionHandoff';

const HANDOFF_AGENTS = [
  { id: 'codex', label: 'Codex' },
  { id: 'antigravity', label: 'Antigravity' },
  { id: 'claude-code', label: 'Claude Code' },
  { id: 'ghcp', label: 'GitHub Copilot' },
  { id: 'hermes', label: 'Hermes' },
] as const;

function currentAgentId(session: SessionSummary): string {
  if (
    session.source === 'codex' ||
    session.source === 'claude-code' ||
    session.source === 'ghcp' ||
    session.source === 'antigravity' ||
    session.source === 'hermes'
  ) {
    return session.source;
  }
  return session.agentId || 'codex';
}

const NON_CONNECTION_KEY_PREFIXES = new Set([
  'codex', 'antigravity', 'claude-code', 'ghcp', 'hermes', 'agent', 'shared', 'openclaw',
]);

function currentConnectionId(session: SessionSummary): string {
  const explicit = (session as SessionSummary & { envConnectionId?: string }).envConnectionId;
  if (explicit && explicit.trim()) return explicit.trim();
  const colon = session.sessionKey.indexOf(':');
  if (colon > 0) {
    const prefix = session.sessionKey.slice(0, colon).trim();
    if (prefix && !NON_CONNECTION_KEY_PREFIXES.has(prefix)) return prefix;
  }
  return 'local';
}

export type SessionHandoffButtonProps = {
  session: SessionSummary;
  messages: readonly ChatMessage[];
  deliveryMode: SendDeliveryMode;
  maxMessageChars?: number | undefined;
  caption?: boolean | undefined;
  onError?: ((message: string) => void) | undefined;
};

export function SessionHandoffButton({
  session,
  messages,
  deliveryMode,
  maxMessageChars,
  caption = false,
  onError,
}: SessionHandoffButtonProps) {
  const { t } = useI18n();
  const api = useScopedApi();
  const agentSelectId = useId();
  const connectorSelectId = useId();
  const { shared, busy, stageLabel, error, runHandoff } = useSessionHandoff({
    session,
    messages,
    deliveryMode,
    maxMessageChars,
  });
  const [open, setOpen] = useState(false);
  const [targetAgent, setTargetAgent] = useState<string>(() => currentAgentId(session));
  const [targetConnection, setTargetConnection] = useState<string>(() => currentConnectionId(session));
  const [connections, setConnections] = useState<HubConnection[]>([]);

  useEffect(() => {
    setTargetAgent(currentAgentId(session));
    setTargetConnection(currentConnectionId(session));
  }, [session.sessionKey, session.source, session.agentId]);

  useEffect(() => {
    if (!open) return;
    let alive = true;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !busy) setOpen(false);
    };
    window.addEventListener('keydown', onKeyDown);
    void api.hubConnections()
      .then(res => {
        if (!alive) return;
        const enabled = res.connections.filter(conn => conn.status !== 'disabled');
        setConnections(enabled);
      })
      .catch(() => {
        if (alive) setConnections([]);
      });
    return () => {
      alive = false;
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [open, busy, api]);

  const activeConnector = useMemo(
    () => connections.find(conn => conn.id === targetConnection),
    [connections, targetConnection],
  );

  const availableAgents = useMemo(() => {
    const caps = activeConnector?.capabilities;
    if (!caps?.length) return HANDOFF_AGENTS;
    const matched = HANDOFF_AGENTS.filter(agent =>
      caps.some(cap => cap === agent.id || cap.toLowerCase().includes(agent.id)),
    );
    return matched.length > 0 ? matched : HANDOFF_AGENTS;
  }, [activeConnector]);

  useEffect(() => {
    if (availableAgents.some(a => a.id === targetAgent)) return;
    const fallback = availableAgents[0]?.id;
    if (fallback) setTargetAgent(fallback);
  }, [availableAgents, targetAgent]);

  useEffect(() => {
    if (error && onError) onError(error);
  }, [error, onError]);

  if (shared) {
    return null;
  }

  const label = busy ? stageLabel : t('Handoff session');
  const title = error || (busy ? stageLabel : t('Summarize & Handoff Session'));

  const modal = open && typeof document !== 'undefined' ? createPortal(
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/40 p-4 backdrop-blur-[1px]"
      role="dialog"
      aria-modal="true"
      aria-label={t('Summarize & Handoff Session')}
      onClick={() => { if (!busy) setOpen(false); }}
    >
      <div
        className="w-full max-w-sm rounded-2xl border border-slate-200 bg-white p-4 shadow-xl dark:border-slate-700 dark:bg-slate-900"
        onClick={event => event.stopPropagation()}
      >
        <div className="mb-3 flex items-center justify-between gap-2">
          <div className="flex items-center gap-2 text-sm font-bold text-slate-900 dark:text-slate-100">
            <GitFork size={15} aria-hidden="true" />
            <span>{t('Switch agent')}</span>
          </div>
          <button
            type="button"
            aria-label={t('Close')}
            disabled={busy}
            onClick={() => setOpen(false)}
            className="rounded-md p-1 text-slate-400 hover:bg-slate-100 hover:text-slate-700 dark:hover:bg-slate-800 dark:hover:text-slate-200"
          >
            <X size={14} aria-hidden="true" />
          </button>
        </div>
        <div className="space-y-2.5 text-xs">
          {connections.length > 1 && (
            <div className="space-y-1">
              <label className="block font-medium text-slate-600 dark:text-slate-300" htmlFor={connectorSelectId}>
                {t('Connector')}
              </label>
              <select
                id={connectorSelectId}
                value={targetConnection}
                disabled={busy}
                onChange={event => setTargetConnection(event.target.value)}
                className="w-full rounded-lg border border-slate-200 bg-slate-50 px-2.5 py-1.5 text-xs text-slate-900 outline-none focus:border-blue-500 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100"
              >
                {!connections.some(c => c.id === targetConnection) && (
                  <option value={targetConnection}>{targetConnection}</option>
                )}
                {connections.map(conn => (
                  <option key={conn.id} value={conn.id}>
                    {conn.label}{conn.status !== 'enabled' ? ` (${conn.status})` : ''}
                  </option>
                ))}
              </select>
            </div>
          )}
          <div className="space-y-1">
            <label className="block font-medium text-slate-600 dark:text-slate-300" htmlFor={agentSelectId}>
              {t('Target agent')}
            </label>
            <select
              id={agentSelectId}
              value={targetAgent}
              disabled={busy}
              onChange={event => setTargetAgent(event.target.value)}
              className="w-full rounded-lg border border-slate-200 bg-slate-50 px-2.5 py-1.5 text-xs text-slate-900 outline-none focus:border-blue-500 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100"
            >
              {availableAgents.map(agent => (
                <option key={agent.id} value={agent.id}>
                  {agent.label}
                </option>
              ))}
            </select>
          </div>
          <p className="text-[11px] leading-relaxed text-slate-500 dark:text-slate-400">
            {t('Creates a new session with this conversation summary and artifacts attached.')}
          </p>
        </div>
        <div className="mt-4 flex justify-end gap-2">
          <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={() => setOpen(false)}>
            {t('Cancel')}
          </Button>
          <Button
            type="button"
            size="sm"
            variant="primary"
            disabled={busy}
            onClick={() => {
              const selected = targetAgent;
              const selectedConn = targetConnection;
              const selectedLabel = activeConnector?.label;
              setOpen(false);
              void runHandoff({
                agentId: selected,
                connectionId: selectedConn,
                ...(selectedLabel ? { envLabel: selectedLabel } : {}),
              });
            }}
          >
            {busy ? <Loader2 size={12} className="animate-spin" aria-hidden="true" /> : null}
            {t('Start handoff')}
          </Button>
        </div>
      </div>
    </div>,
    document.body,
  ) : null;

  if (caption) {
    return (
      <>
        <CaptionIconButton
          priority={32}
          className="session-handoff-trigger"
          label={label}
          title={title}
          disabled={busy}
          aria-busy={busy}
          onClick={() => setOpen(true)}
        >
          {busy ? <Loader2 size={14} className="animate-spin" aria-hidden="true" /> : <GitFork size={14} aria-hidden="true" />}
        </CaptionIconButton>
        {modal}
      </>
    );
  }

  return (
    <>
      <Button
        type="button"
        variant="secondary"
        size="sm"
        className="h-7 shrink-0 rounded-xl px-2 text-[0.64rem] font-black"
        disabled={busy}
        aria-busy={busy}
        aria-label={label}
        title={title}
        onClick={() => setOpen(true)}
      >
        {busy ? <Loader2 size={12} className="animate-spin" aria-hidden="true" /> : <GitFork size={12} aria-hidden="true" />}
      </Button>
      {modal}
    </>
  );
}
