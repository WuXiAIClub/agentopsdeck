import { useEffect, useId, useMemo, useState } from 'react';
import { createPortal } from 'react-dom';
import { GitFork, Loader2, X } from 'lucide-react';
import type { ChatMessage, ConnectorCapabilities, HandoffContextTier, SendDeliveryMode, SessionSummary } from '@agentopsdeck/shared';
import { extractRecentHandoffMedia } from '@agentopsdeck/shared';
import { useScopedApi, type HubConnection } from '../api';
import { Button } from './ui/button';
import { CaptionIconButton } from './CaptionIconButton';
import { useI18n } from '../lib/i18n';
import { newSessionSource, sessionRuntimeUi } from '../lib/session-runtime-ui';
import { useSessionHandoff } from './useSessionHandoff';

const THINKING_LEVELS = [
  { value: '', label: 'Default' },
  { value: 'low', label: 'Low' },
  { value: 'medium', label: 'Medium' },
  { value: 'high', label: 'High' },
  { value: 'xhigh', label: 'XHigh' },
] as const;

const TIER_OPTIONS: Array<{ value: HandoffContextTier; labelKey: 'Compact (~24k)' | 'Detailed (~60k)' | 'Full (~95k + Archive)' }> = [
  { value: 'compact', labelKey: 'Compact (~24k)' },
  { value: 'detailed', labelKey: 'Detailed (~60k)' },
  { value: 'full', labelKey: 'Full (~95k + Archive)' },
];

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
  const tierSelectId = useId();
  const modelSelectId = useId();
  const thinkingSelectId = useId();
  const { shared, busy, stageLabel, error, runHandoff } = useSessionHandoff({
    session,
    messages,
    deliveryMode,
    maxMessageChars,
  });
  const [open, setOpen] = useState(false);
  const [targetAgent, setTargetAgent] = useState<string>(() => currentAgentId(session));
  const [targetConnection, setTargetConnection] = useState<string>(() => currentConnectionId(session));
  const [tier, setTier] = useState<HandoffContextTier>('detailed');
  const [targetModel, setTargetModel] = useState<string>('');
  const [targetThinking, setTargetThinking] = useState<string>('');
  const [carryMedia, setCarryMedia] = useState<boolean>(true);
  const [connections, setConnections] = useState<HubConnection[]>([]);
  const [connCapabilities, setConnCapabilities] = useState<ConnectorCapabilities | null>(null);
  const [models, setModels] = useState<Array<{ id: string; label: string }>>([]);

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

  useEffect(() => {
    if (!open || !targetConnection) return;
    let alive = true;
    setConnCapabilities(null);
    void api.hubConnectionCapabilities(targetConnection)
      .then(caps => {
        if (alive) setConnCapabilities(caps);
      })
      .catch(() => {
        if (alive) setConnCapabilities(null);
      });
    return () => { alive = false; };
  }, [open, targetConnection, api]);

  const targetUi = useMemo(
    () => sessionRuntimeUi({ source: newSessionSource(targetAgent) }),
    [targetAgent],
  );

  useEffect(() => {
    if (!open || !targetConnection || targetUi.configuredModel || !targetUi.modelCatalog) {
      setModels([]);
      return;
    }
    const controller = new AbortController();
    setTargetModel('');
    setTargetThinking('');
    void api.runtimeModels(targetConnection, targetUi.modelCatalog, controller.signal)
      .then(res => {
        if (!controller.signal.aborted) setModels(Array.isArray(res?.models) ? res.models : []);
      })
      .catch(() => {
        if (!controller.signal.aborted) setModels([]);
      });
    return () => controller.abort();
  }, [open, targetConnection, targetUi.configuredModel, targetUi.modelCatalog, api]);

  const eligibleMediaCount = useMemo(
    () => (open ? extractRecentHandoffMedia(messages, targetAgent, 6).length : 0),
    [open, messages, targetAgent],
  );

  const availableAgents = useMemo(() => {
    const runtimes = connCapabilities?.runtimes;
    if (runtimes) {
      const fromLive = HANDOFF_AGENTS
        .filter(agent => runtimes[agent.id]?.enabled)
        .map(agent => ({
          ...agent,
          ready: runtimes[agent.id]?.ready !== false,
        }));
      if (fromLive.length > 0) return fromLive;
    }
    return HANDOFF_AGENTS.map(agent => ({ ...agent, ready: true }));
  }, [connCapabilities]);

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
                  {agent.label}{!agent.ready ? ` (${t('not ready')})` : ''}
                </option>
              ))}
            </select>
          </div>
          {!targetUi.configuredModel && models.length > 0 && (
            <div className="space-y-1">
              <label className="block font-medium text-slate-600 dark:text-slate-300" htmlFor={modelSelectId}>
                {t('Model')}
              </label>
              <select
                id={modelSelectId}
                value={targetModel}
                disabled={busy}
                onChange={event => setTargetModel(event.target.value)}
                className="w-full rounded-lg border border-slate-200 bg-slate-50 px-2.5 py-1.5 text-xs text-slate-900 outline-none focus:border-blue-500 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100"
              >
                <option value="">{t('Default model')}</option>
                {models.map(choice => (
                  <option key={choice.id} value={choice.id}>{choice.label}</option>
                ))}
              </select>
            </div>
          )}
          {!targetUi.sdk && !targetUi.configuredModel && (
            <div className="space-y-1">
              <label className="block font-medium text-slate-600 dark:text-slate-300" htmlFor={thinkingSelectId}>
                {t('Thinking effort')}
              </label>
              <select
                id={thinkingSelectId}
                value={targetThinking}
                disabled={busy}
                onChange={event => setTargetThinking(event.target.value)}
                className="w-full rounded-lg border border-slate-200 bg-slate-50 px-2.5 py-1.5 text-xs text-slate-900 outline-none focus:border-blue-500 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100"
              >
                {THINKING_LEVELS.map(opt => (
                  <option key={opt.value} value={opt.value}>{t(opt.label)}</option>
                ))}
              </select>
            </div>
          )}
          <div className="space-y-1">
            <label className="block font-medium text-slate-600 dark:text-slate-300" htmlFor={tierSelectId}>
              {t('Context depth')}
            </label>
            <select
              id={tierSelectId}
              value={tier}
              disabled={busy}
              onChange={event => setTier(event.target.value as HandoffContextTier)}
              className="w-full rounded-lg border border-slate-200 bg-slate-50 px-2.5 py-1.5 text-xs text-slate-900 outline-none focus:border-blue-500 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100"
            >
              {TIER_OPTIONS.map(opt => (
                <option key={opt.value} value={opt.value}>{t(opt.labelKey)}</option>
              ))}
            </select>
          </div>
          {eligibleMediaCount > 0 && (
            <label className="flex items-center gap-2 pt-0.5 text-[11px] text-slate-700 dark:text-slate-300">
              <input
                type="checkbox"
                name="sessionhandoff-carry-media"
                checked={carryMedia}
                disabled={busy}
                onChange={event => setCarryMedia(event.target.checked)}
                className="rounded border-slate-300 accent-blue-600"
              />
              <span>{t('Carry over {count} recent attachment(s)', { count: eligibleMediaCount })}</span>
            </label>
          )}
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
              const selectedTier = tier;
              const selectedModel = targetModel || undefined;
              const selectedThinking = targetThinking || undefined;
              const shouldCarryMedia = carryMedia;
              setOpen(false);
              void runHandoff({
                agentId: selected,
                connectionId: selectedConn,
                tier: selectedTier,
                carryMedia: shouldCarryMedia,
                ...(selectedModel ? { model: selectedModel } : {}),
                ...(selectedThinking ? { thinking: selectedThinking } : {}),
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
