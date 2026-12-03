import { copilotLifecycleFrame, type CopilotLifecycleFrame } from './worker-protocol.js';
import { normalizeSourceFiles, type CodexSubagentObservation, type CodexSubagentStep, type SourceFileChange } from '@agentopsdeck/shared';

export const COPILOT_MESSAGE_TEXT_LIMIT = 100_000;
export type CopilotMessageScope = { agentId?: string; parentToolCallId?: string };
export type CopilotProjectedMessage = CopilotMessageScope & {
  nativeEventId: string; role: 'user' | 'assistant' | 'tool'; messageId?: string;
  text: string; truncated: boolean; createdAt: number;
  toolCallId?: string; toolName?: string; toolPhase?: 'call' | 'result'; toolError?: boolean;
  sourceFiles?: SourceFileChange[];
  codexSubagent?: CodexSubagentObservation;
};
export const copilotIdentifier = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z0-9_-]{1,512}$/.test(value);
const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const invalid = () => new Error('Invalid Copilot message projection');

/** Stable assistant identity across delta/final/reopen, not transient event
 * UUIDs. Child scope is part of the key, never flattened into the root. */
export function copilotMessageId(key: string, scope: CopilotMessageScope, role: string, identity: string) {
  const prefix = key.startsWith('antigravity:') ? 'antigravity-message' : 'ghcp-message';
  return `${prefix}:${Buffer.from(JSON.stringify([key, scope.agentId ?? null, scope.parentToolCallId ?? null, role, identity])).toString('base64url')}`;
}

export function projectCopilotMessage(value: unknown): CopilotProjectedMessage | undefined {
  const frame = copilotLifecycleFrame(value);
  if (!['user.message', 'assistant.message', 'tool.execution_start', 'tool.execution_complete'].includes(frame.type)) return;
  const event = value as { timestamp?: unknown; data: Record<string, unknown> };
  const time = typeof event.timestamp === 'string' ? Date.parse(event.timestamp) : NaN;
  if (!Number.isSafeInteger(time) || time < 0) throw invalid();
  const base: CopilotMessageScope & { nativeEventId: string; createdAt: number } = {
    nativeEventId: frame.id, createdAt: time,
    ...(frame.agentId ? { agentId: frame.agentId } : {}),
    ...(typeof frame.data.parentToolCallId === 'string' ? { parentToolCallId: frame.data.parentToolCallId } : {}),
  };
  if (frame.type === 'user.message' || frame.type === 'assistant.message') {
    if (!copilotIdentifier(frame.data.messageId) || typeof event.data.content !== 'string') throw invalid();
    return { ...base, role: frame.type === 'user.message' ? 'user' : 'assistant', messageId: frame.data.messageId,
      text: event.data.content.slice(0, COPILOT_MESSAGE_TEXT_LIMIT), truncated: event.data.content.length > COPILOT_MESSAGE_TEXT_LIMIT };
  }
  if (!copilotIdentifier(frame.data.toolCallId)) throw invalid();
  if (frame.type === 'tool.execution_start') {
    const rawName = typeof event.data.toolName === 'string' ? event.data.toolName : '';
    const cleanedName = rawName.replace(/[^A-Za-z0-9_.:/-]/g, '_').slice(0, 512) || 'tool';
    return { ...base, role: 'tool', toolCallId: frame.data.toolCallId, toolName: cleanedName,
      toolPhase: 'call', text: cleanedName, truncated: false };
  }
  if (typeof frame.data.success !== 'boolean') throw invalid();
  // Raw results/errors/binary attachments are deliberately not eager history.
  // This is only an execution summary; lazy authorized details are separate.
  return { ...base, role: 'tool', toolCallId: frame.data.toolCallId, toolPhase: 'result',
    text: '', truncated: false, toolError: !frame.data.success };
}

/** Parent validates and copies only known fields. Adjacent lifecycle frame
 * binds the projection to the exact native event and child scope. */

const SUBAGENT_ACTIONS = new Set(['spawnAgent', 'sendInput', 'resumeAgent', 'wait', 'closeAgent', 'started', 'interacted', 'interrupted']);
const SUBAGENT_STATUSES = new Set(['pendingInit', 'running', 'interrupted', 'completed', 'errored', 'shutdown', 'notFound', 'unknown']);
const SUBAGENT_TURN_STATUSES = new Set(['running', 'completed', 'failed', 'interrupted']);
const SUBAGENT_STEP_KINDS = new Set(['tool', 'assistant', 'reasoning', 'status']);
const SUBAGENT_STEP_STATUSES = new Set(['running', 'done', 'error']);

export function normalizeCodexSubagentObservation(value: unknown): CodexSubagentObservation | undefined {
  if (value === undefined) return undefined;
  if (!record(value) || typeof value.action !== 'string' || !SUBAGENT_ACTIONS.has(value.action)) return undefined;
  if (value.source !== 'live' && value.source !== 'history') return undefined;
  if (value.observedAt !== undefined && (!Number.isSafeInteger(value.observedAt) || (value.observedAt as number) < 0)) return undefined;
  if (value.task !== undefined && (typeof value.task !== 'string' || value.task.length > 2048)) return undefined;
  if (!Array.isArray(value.agents) || value.agents.length > 32) return undefined;
  const agents: CodexSubagentObservation['agents'] = [];
  for (const item of value.agents) {
    if (!record(item) || typeof item.id !== 'string' || item.id.length === 0 || item.id.length > 512) return undefined;
    if (typeof item.status !== 'string' || !SUBAGENT_STATUSES.has(item.status)) return undefined;
    if (item.path !== undefined && (typeof item.path !== 'string' || item.path.length > 1024)) return undefined;
    if (item.message !== undefined && (typeof item.message !== 'string' || item.message.length > 2048)) return undefined;
    if (item.currentStep !== undefined && (typeof item.currentStep !== 'string' || item.currentStep.length > 512)) return undefined;
    if (item.latestText !== undefined && (typeof item.latestText !== 'string' || item.latestText.length > 2048)) return undefined;
    if (item.turnStatus !== undefined && (typeof item.turnStatus !== 'string' || !SUBAGENT_TURN_STATUSES.has(item.turnStatus))) return undefined;
    let steps: CodexSubagentStep[] | undefined;
    if (item.steps !== undefined) {
      if (!Array.isArray(item.steps) || item.steps.length > 32) return undefined;
      steps = [];
      for (const step of item.steps) {
        if (!record(step) || typeof step.id !== 'string' || step.id.length === 0 || step.id.length > 512) return undefined;
        if (typeof step.kind !== 'string' || !SUBAGENT_STEP_KINDS.has(step.kind)) return undefined;
        if (typeof step.title !== 'string' || step.title.length > 512) return undefined;
        if (step.detail !== undefined && (typeof step.detail !== 'string' || step.detail.length > 1024)) return undefined;
        if (typeof step.status !== 'string' || !SUBAGENT_STEP_STATUSES.has(step.status)) return undefined;
        if (step.updatedAt !== undefined && (!Number.isSafeInteger(step.updatedAt) || (step.updatedAt as number) < 0)) return undefined;
        steps.push({
          id: step.id,
          kind: step.kind as CodexSubagentStep['kind'],
          title: step.title,
          ...(step.detail !== undefined ? { detail: step.detail } : {}),
          status: step.status as CodexSubagentStep['status'],
          ...(step.updatedAt !== undefined ? { updatedAt: step.updatedAt as number } : {}),
        });
      }
    }
    agents.push({
      id: item.id,
      ...(item.path !== undefined ? { path: item.path } : {}),
      status: item.status as CodexSubagentObservation['agents'][number]['status'],
      ...(item.message !== undefined ? { message: item.message } : {}),
      ...(item.currentStep !== undefined ? { currentStep: item.currentStep } : {}),
      ...(item.latestText !== undefined ? { latestText: item.latestText } : {}),
      ...(item.turnStatus !== undefined ? { turnStatus: item.turnStatus as NonNullable<CodexSubagentObservation['agents'][number]['turnStatus']> } : {}),
      ...(steps ? { steps } : {}),
    });
  }
  return {
    action: value.action as CodexSubagentObservation['action'],
    source: value.source,
    ...(value.observedAt !== undefined ? { observedAt: value.observedAt as number } : {}),
    ...(value.task !== undefined ? { task: value.task } : {}),
    agents,
  };
}

export function validateCopilotProjection(value: unknown, event: CopilotLifecycleFrame): CopilotProjectedMessage {
  if (!record(value) || value.nativeEventId !== event.id || value.agentId !== event.agentId
    || value.parentToolCallId !== event.data.parentToolCallId || typeof value.text !== 'string'
    || value.text.length > COPILOT_MESSAGE_TEXT_LIMIT || typeof value.truncated !== 'boolean'
    || !Number.isSafeInteger(value.createdAt) || (value.createdAt as number) < 0) throw invalid();
  const projected = projectCopilotMessage({ ...event, timestamp: new Date(value.createdAt as number).toISOString(),
    data: { ...event.data, content: value.text, toolName: value.toolName } });
  if (!projected || projected.role !== value.role || projected.messageId !== value.messageId
    || projected.toolCallId !== value.toolCallId || projected.toolName !== value.toolName
    || projected.toolPhase !== value.toolPhase || projected.toolError !== value.toolError
    || projected.text !== value.text || projected.role === 'tool' && value.truncated) throw invalid();
  const files = projected.toolPhase === 'result' && projected.toolError === false ? normalizeSourceFiles(value.sourceFiles) : [];
  if (value.codexSubagent !== undefined && projected.role !== 'tool') throw invalid();
  const codexSubagent = value.codexSubagent !== undefined ? normalizeCodexSubagentObservation(value.codexSubagent) : undefined;
  if (value.codexSubagent !== undefined && !codexSubagent) throw invalid();
  return { ...projected, truncated: value.truncated, ...(files.length ? { sourceFiles: files } : {}), ...(codexSubagent ? { codexSubagent } : {}) };
}
