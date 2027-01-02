import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  NOTEBOOK_ARCHIVE_MAX_CHARS,
  extractRecentHandoffMedia,
  isHandoffRuntimeSdk,
  type ChatMessage,
  type HandoffContextTier,
  type SendDeliveryMode,
  type SendMessageUpload,
  type SessionSummary,
} from '@agentopsdeck/shared';
import { api, recoveryScope } from '../api';
import { projectsApi } from '../lib/projects-api';
import { CommandOutcomeUnknownError, newCommandKey } from '../lib/command-recovery';
import { useI18n } from '../lib/i18n';
import { sendMessageWithRecovery } from '../lib/message-submission';
import { sessionAddress } from '../lib/session-address';
import { createSessionWithRecovery } from '../lib/session-creation';
import {
  SESSION_HANDOFF_EVENT,
  buildSessionHandoffBundle,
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
  tier?: HandoffContextTier | undefined;
  model?: string | null | undefined;
  thinking?: string | null | undefined;
  carryMedia?: boolean | undefined;
};

function utf8TextToDataUrl(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return `data:text/markdown;base64,${btoa(binary)}`;
}

async function blobToDataUrl(blob: Blob): Promise<string> {
  const buf = new Uint8Array(await blob.arrayBuffer());
  let binary = '';
  for (let i = 0; i < buf.length; i += 0x8000) {
    binary += String.fromCharCode(...buf.subarray(i, i + 0x8000));
  }
  return `data:${blob.type || 'application/octet-stream'};base64,${btoa(binary)}`;
}

async function fetchHandoffMediaUploads(
  messages: readonly ChatMessage[],
  targetAgentId: string,
  maxItems: number,
): Promise<SendMessageUpload[]> {
  const refs = extractRecentHandoffMedia(messages, targetAgentId, maxItems);
  const uploads: SendMessageUpload[] = [];
  for (const ref of refs) {
    try {
      if (!ref.url.startsWith('/') || ref.url.startsWith('//')) continue;
      const response = await fetch(ref.url, { credentials: 'include' });
      if (!response.ok) continue;
      const blob = await response.blob();
      if (!blob.size || blob.size > 5 * 1024 * 1024) continue;
      const mimeType = ref.mimeType || blob.type || (ref.type === 'image' ? 'image/png' : 'text/plain');
      const dataUrl = await blobToDataUrl(new Blob([blob], { type: mimeType }));
      uploads.push({
        type: ref.type,
        name: ref.name.replace(/[/\\\x00-\x1f\x7f]/g, '_').slice(0, 200) || 'attachment',
        mimeType,
        size: blob.size,
        dataUrl,
      });
    } catch {
      // Best-effort attachment forwarding; never block handoff creation.
    }
  }
  return uploads;
}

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
    const tier: HandoffContextTier = target?.tier ?? 'detailed';
    const connectionId = target?.connectionId?.trim() || resolveConnectionId(session);
    const handoffTitle = buildSessionHandoffTitle(session.title, session.sessionKey);
    const envLabel = target?.envLabel?.trim() || (session as SessionSummary & { envConnectionLabel?: string }).envConnectionLabel;
    const targetUi = sessionRuntimeUi({ source: newSessionSource(agentId) });
    const explicitModel = target?.model !== undefined ? (target.model?.trim() || null) : undefined;
    const explicitThinking = target?.thinking !== undefined ? (target.thinking?.trim() || null) : undefined;

    const sourceCwd = (session as SessionSummary & { cwd?: string }).cwd;

    setError('');
    setStage('creating');

    try {
      // Prefer Hub backend transactional Handover when available; cleanly fall
      // back to legacy client-side orchestration if the server coordinator is
      // not wired (503/404) or if explicit client-side overrides require it.
      if (!explicitModel && !explicitThinking && target?.carryMedia !== true) {
        try {
          const backend = await projectsApi.handoverSession(session.sessionKey, {
            targetRuntime: agentId,
            targetConnectionId: connectionId,
            tier,
            idempotencyKey: newCommandKey(),
          });
          if (backend.status === 'handed_over' && backend.childHubSessionId) {
            if (recoveryScope() !== startScope) return;
            const nextSummary: SessionSummary = {
              sessionKey: backend.childHubSessionId,
              agentId,
              title: handoffTitle,
              status: 'idle',
              source: newSessionSource(agentId),
              lastActiveAt: Date.now(),
              messageCount: 0,
              ...(sourceCwd ? { cwd: sourceCwd } : {}),
              ...(connectionId ? { envConnectionId: connectionId } : {}),
              ...(envLabel ? { envConnectionLabel: envLabel } : {}),
            } as SessionSummary;
            const migratedLayouts = migratePersistedLayoutsForHandoff({
              scope: startScope,
              fromSessionKey: session.sessionKey,
              toSessionKey: backend.childHubSessionId,
              replaceSourcePane: true,
            });
            const detail: SessionHandoffEventDetail = {
              fromSessionKey: session.sessionKey,
              toSessionKey: backend.childHubSessionId,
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
                toSessionKey: backend.childHubSessionId,
                replaceSourcePane: true,
              });
            }
            return;
          }
        } catch {
          // Fall back seamlessly to legacy client-side handover flow.
        }
      }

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
          ...(explicitModel ? { model: explicitModel } : !crossAgent && session.model ? { model: session.model } : {}),
          ...(!crossAgent && session.modelProvider ? { modelProvider: session.modelProvider } : {}),
          ...(explicitThinking ? { thinkingLevel: explicitThinking } : !crossAgent && session.thinkingLevel ? { thinkingLevel: session.thinkingLevel } : {}),
          ...(connectionId ? { envConnectionId: connectionId } : {}),
          ...(envLabel ? { envConnectionLabel: envLabel } : {}),
        } as SessionSummary;

        if (mountedRef.current) setStage('inheriting');

        let authoritativeMessages: readonly ChatMessage[] = messages;
        if (messages.length < 400 && (session.messageCount ?? 0) > messages.length) {
          try {
            const fetched = await api.sessionMessages(session.sessionKey, 400);
            if (Array.isArray(fetched?.messages) && fetched.messages.length > messages.length) {
              authoritativeMessages = fetched.messages;
            }
          } catch {
            // Fall back to already-loaded messages if history fetch fails.
          }
        }

        const inherited = await inheritSessionArtifacts(session.sessionKey, created.key, {
          isSharedSession: false,
          applyModelSettings: async () => {
            if (targetUi.configuredModel) return false;
            if (explicitModel !== undefined || explicitThinking !== undefined) {
              if (!explicitModel && !explicitThinking) return false;
              await updateSettingsWithRecovery(created.key, {
                model: explicitModel ?? null,
                ...(!targetUi.sdk && explicitThinking !== undefined ? { thinking: explicitThinking } : {}),
              });
              return true;
            }
            if (crossAgent) return false;
            const draft = sessionRuntimeDraft(session);
            if (!draft.model && !draft.thinking) return false;
            await updateSettingsWithRecovery(created.key, {
              model: draft.model || null,
              ...(!targetUi.sdk ? { thinking: draft.thinking || null } : {}),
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

        const targetIsSdk = isHandoffRuntimeSdk(agentId);
        const mediaCap = targetIsSdk ? 5 : 6;
        const uploads: SendMessageUpload[] = target?.carryMedia !== false
          ? await fetchHandoffMediaUploads(authoritativeMessages, agentId, mediaCap)
          : [];

        const prelimBundle = buildSessionHandoffBundle({
          sourceSession: session,
          messages: authoritativeMessages,
          watermark,
          inherited,
          maxChars: maxMessageChars,
          tier,
          carriedAttachmentCount: uploads.length,
        });

        let overflowArchiveTarget: 'attachment' | 'notebook-archive' | undefined;
        if (prelimBundle.overflowMarkdown) {
          const cleanOverflow = prelimBundle.overflowMarkdown.replace(/\0/g, '').slice(0, NOTEBOOK_ARCHIVE_MAX_CHARS - 2000);
          if (targetIsSdk && cleanOverflow.length <= 96_000) {
            const dataUrl = utf8TextToDataUrl(cleanOverflow);
            const sizeBytes = new TextEncoder().encode(cleanOverflow).byteLength;
            uploads.unshift({
              type: 'file',
              name: 'handoff-history.md',
              mimeType: 'text/markdown',
              size: sizeBytes,
              dataUrl,
            });
            overflowArchiveTarget = 'attachment';
          } else {
            try {
              const dstArchive = await api.notebookArchive(created.key);
              const merged = dstArchive.text.trim()
                ? `${dstArchive.text.trimEnd()}\n\n---\n\n${cleanOverflow}`.slice(-NOTEBOOK_ARCHIVE_MAX_CHARS)
                : cleanOverflow.slice(0, NOTEBOOK_ARCHIVE_MAX_CHARS);
              await api.saveNotebookArchive(created.key, 'default', {
                resourceId: dstArchive.resourceId,
                text: merged,
                revision: dstArchive.revision,
              });
              overflowArchiveTarget = 'notebook-archive';
            } catch {
              // Non-fatal: still deliver inline handoff prompt.
            }
          }
        }

        const prompt = overflowArchiveTarget
          ? buildSessionHandoffBundle({
              sourceSession: session,
              messages: authoritativeMessages,
              watermark,
              inherited,
              maxChars: maxMessageChars,
              tier,
              overflowArchiveTarget,
              carriedAttachmentCount: uploads.length - (overflowArchiveTarget === 'attachment' ? 1 : 0),
            }).prompt
          : prelimBundle.prompt;

        try {
          await sendMessageWithRecovery(created.key, prompt, deliveryMode, uploads, newCommandKey());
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
      }, sourceCwd ? { cwd: sourceCwd } : undefined);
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
