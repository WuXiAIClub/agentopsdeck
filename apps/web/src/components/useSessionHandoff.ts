import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ChatMessage, SendDeliveryMode, SessionSummary } from '@agentopsdeck/shared';
import { api, recoveryScope } from '../api';
import { CommandOutcomeUnknownError, newCommandKey } from '../lib/command-recovery';
import { useI18n } from '../lib/i18n';
import { sendMessageWithRecovery } from '../lib/message-submission';
import { sessionAddress } from '../lib/session-address';
import { createSessionWithRecovery } from '../lib/session-creation';
import {
  SESSION_HANDOFF_EVENT,
  buildSessionHandoffPrompt,
  buildSessionHandoffTitle,
  evaluateSessionWatermark,
  inheritSessionArtifacts,
  migratePersistedLayoutsForHandoff,
  pushMigratedLayoutsToCloud,
  type SessionHandoffEventDetail,
  type SessionWatermarkState,
} from '../lib/session-handoff';
import { sessionRuntimeDraft } from '../lib/session-runtime-overrides';
import { newSessionSource, sessionRuntimeUi } from '../lib/session-runtime-ui';
import { updateSettingsWithRecovery } from '../lib/session-settings';

export type SessionHandoffStage = 'idle' | 'creating' | 'inheriting' | 'sending';

export type SessionHandoffTarget = {
  agentId?: string | undefined;
  connectionId?: string | undefined;
  envLabel?: string | undefined;
};

export type UseSessionHandoffOptions = {
  session: SessionSummary;
  messages: readonly ChatMessage[];
  deliveryMode: SendDeliveryMode;
  maxMessageChars?: number | undefined;
  watermark?: SessionWatermarkState | undefined;
};

const COMPOSER_DRAFT_PREFIX = 'agentopsdeck.composerDraft:';

function resolveCreationAgentId(session: SessionSummary): string {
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

function resolveConnectionId(session: SessionSummary): string {
  const explicit = (session as SessionSummary & { envConnectionId?: string }).envConnectionId;
  if (explicit && explicit.trim()) return explicit.trim();
  const colon = session.sessionKey.indexOf(':');
  if (colon > 0) {
    const prefix = session.sessionKey.slice(0, colon).trim();
    if (prefix && !NON_CONNECTION_KEY_PREFIXES.has(prefix)) return prefix;
  }
  return 'local';
}

function saveFallbackDraft(scope: string, sessionKey: string, prompt: string) {
  if (!scope || !prompt) return;
  try {
    window.sessionStorage.setItem(`${COMPOSER_DRAFT_PREFIX}${scope}:${sessionKey}`, prompt);
  } catch {
    // Storage quota or private-mode restriction; ignore silently.
  }
}

export function useSessionHandoff({
  session,
  messages,
  deliveryMode,
  maxMessageChars,
  watermark: providedWatermark,
}: UseSessionHandoffOptions) {
  const { t } = useI18n();
  const address = useMemo(() => sessionAddress(session.sessionKey), [session.sessionKey]);
  const watermark = useMemo(
    () => providedWatermark ?? evaluateSessionWatermark(session, messages.length),
    [providedWatermark, session, messages.length],
  );
  const [stage, setStage] = useState<SessionHandoffStage>('idle');
  const [error, setError] = useState<string>('');
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    setError('');
    setStage('idle');
  }, [session.sessionKey]);

  const busy = stage !== 'idle';

  const stageLabel =
    stage === 'creating'
      ? t('Creating continuation session…')
      : stage === 'inheriting'
        ? t('Syncing notebooks & taskboards…')
        : stage === 'sending'
          ? t('Sending handoff summary…')
          : t('Summarize & Handoff Session');

  const runHandoff = useCallback(async (target?: SessionHandoffTarget) => {
    if (stage !== 'idle' || address.shared) return;
    const startScope = recoveryScope() ?? '';
    const sourceAgentId = resolveCreationAgentId(session);
    const agentId = target?.agentId?.trim() || sourceAgentId;
    const crossAgent = agentId !== sourceAgentId;
    const connectionId = target?.connectionId?.trim() || resolveConnectionId(session);
    const handoffTitle = buildSessionHandoffTitle(session.title, session.sessionKey);
    const envLabel = target?.envLabel?.trim() || (session as SessionSummary & { envConnectionLabel?: string }).envConnectionLabel;

    setError('');
    setStage('creating');

    try {
      await createSessionWithRecovery({ agentId, connectionId }, handoffTitle, async (created) => {
        if (recoveryScope() !== startScope) return;

        const nextSummary: SessionSummary = {
          sessionKey: created.key,
          agentId,
          title: handoffTitle,
          status: 'idle',
          source: newSessionSource(agentId),
          lastActiveAt: Date.now(),
          messageCount: 0,
          ...((session as SessionSummary & { cwd?: string }).cwd
            ? { cwd: (session as SessionSummary & { cwd?: string }).cwd }
            : {}),
          ...(!crossAgent && session.model ? { model: session.model } : {}),
          ...(!crossAgent && session.modelProvider ? { modelProvider: session.modelProvider } : {}),
          ...(!crossAgent && session.thinkingLevel ? { thinkingLevel: session.thinkingLevel } : {}),
          ...(connectionId ? { envConnectionId: connectionId } : {}),
          ...(envLabel ? { envConnectionLabel: envLabel } : {}),
        } as SessionSummary;

        if (mountedRef.current) setStage('inheriting');

        const inherited = await inheritSessionArtifacts(session.sessionKey, created.key, {
          isSharedSession: false,
          applyModelSettings: async () => {
            if (crossAgent) return false;
            const draft = sessionRuntimeDraft(session);
            if (!draft.model && !draft.thinking) return false;
            const ui = sessionRuntimeUi(session);
            if (ui.configuredModel) return false;
            await updateSettingsWithRecovery(created.key, {
              model: draft.model || null,
              ...(!ui.sdk ? { thinking: draft.thinking || null } : {}),
            });
            return true;
          },
          readSessionNotebook: (key) => api.sessionNotebook(key),
          saveSessionNotebook: (key, value) => api.saveSessionNotebook(key, value),
          readSessionGuidance: (key, sig) => api.sessionGuidance(key, sig),
          saveSessionGuidance: (key, value, sig) => api.saveSessionGuidance(key, value, sig),
          listWorkspaceBoards: (sig) => api.workspaceBoards(sig),
          readFileBoardBinding: (id, sig) => api.fileBoardBinding(id, sig),
          revokeFileBoard: (id, bindingId, sig) => api.revokeFileBoard(id, bindingId, sig),
          readWorkspaceBoard: (id, sig) => api.workspaceBoard(id, sig),
          bindFileBoard: (id, input, sig) => api.bindFileBoard(id, input, sig),
          listHubNotebooks: (after) => api.hubNotebooks(after),
          readFileCardBinding: (id, sig) => api.fileCardBinding(id, sig),
          revokeFileCard: (id, bindingId, sig) => api.revokeFileCard(id, bindingId, sig),
          readFileCard: (id, sig) => api.fileCard(id, sig),
          bindFileCard: (id, input, sig) => api.bindFileCard(id, input, sig),
        });

        if (recoveryScope() !== startScope) return;
        if (mountedRef.current) setStage('sending');

        const prompt = buildSessionHandoffPrompt({
          sourceSession: session,
          messages,
          watermark,
          inherited,
          maxChars: maxMessageChars,
        });

        try {
          await sendMessageWithRecovery(created.key, prompt, deliveryMode, [], newCommandKey());
        } catch (sendErr) {
          if (!(sendErr instanceof CommandOutcomeUnknownError)) {
            saveFallbackDraft(startScope, created.key, prompt);
          }
        }

        if (recoveryScope() !== startScope) return;
        const migratedLayouts = migratePersistedLayoutsForHandoff({
          scope: startScope,
          fromSessionKey: session.sessionKey,
          toSessionKey: created.key,
          replaceSourcePane: true,
        });
        const detail: SessionHandoffEventDetail = {
          fromSessionKey: session.sessionKey,
          toSessionKey: created.key,
          session: nextSummary,
          replaceSourcePane: true,
        };
        window.dispatchEvent(new CustomEvent<SessionHandoffEventDetail>(SESSION_HANDOFF_EVENT, { detail }));
        const pendingSavedForCloud = detail.claimedSavedSync ? null : migratedLayouts.savedSerialized;
        const pendingCurrentForCloud = detail.claimedCurrentSync ? null : migratedLayouts.currentSerialized;
        if (pendingSavedForCloud || pendingCurrentForCloud) {
          void pushMigratedLayoutsToCloud({
            scope: startScope,
            isCurrentScope: () => recoveryScope() === startScope,
            savedSerialized: pendingSavedForCloud,
            currentSerialized: pendingCurrentForCloud,
            loadLayout: (kind, sig) => api.workspaceLayouts(kind, sig),
            saveLayout: (kind, val, sig) => api.saveWorkspaceLayouts(kind, val, sig),
            fromSessionKey: session.sessionKey,
            toSessionKey: created.key,
            replaceSourcePane: true,
          });
        }
      });
    } catch (err) {
      if (mountedRef.current) {
        setError(err instanceof Error ? err.message : String(err));
      }
    } finally {
      if (mountedRef.current) {
        setStage('idle');
      }
    }
  }, [address.shared, deliveryMode, maxMessageChars, messages, session, stage, watermark]);

  return {
    shared: address.shared,
    watermark,
    stage,
    busy,
    stageLabel,
    error,
    setError,
    runHandoff,
  };
}
