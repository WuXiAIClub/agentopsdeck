import type { AgentRuntime, ChatMessage, SessionStatus, SessionStructuredStatus } from './index.js';

export const FAST_MESSAGE_EVENT_TYPE = 'message.fast' as const;
export const FAST_SESSION_EVENT_TYPE = 'session.fast' as const;

export const FAST_MESSAGE_MAX_TEXT_CHARS = 12 * 1024;
export const FAST_MESSAGE_MAX_DELTA_CHARS = 8 * 1024;

export type FastMessagePatch =
  | {
      kind: 'delta';
      id: string;
      sessionKey: string;
      role: ChatMessage['role'];
      baseLength: number;
      delta: string;
      textLength: number;
      createdAt: number;
      updatedAt?: number;
      status?: ChatMessage['status'];
      phase?: ChatMessage['phase'];
      turnId?: string;
      parentToolUseId?: string;
      toolName?: string;
      toolPhase?: ChatMessage['toolPhase'];
      toolCallId?: string;
      toolPreview?: string;
      toolDetailAvailable?: boolean;
      toolLineCount?: number;
      toolContextTokens?: number;
      contentTruncated?: boolean;
      failureReason?: string;
      codexSubagent?: import('./codex-subagent.js').CodexSubagentObservation;
    }
  | {
      kind: 'snapshot';
      id: string;
      sessionKey: string;
      role: ChatMessage['role'];
      text: string;
      textLength: number;
      textTruncated?: boolean;
      createdAt: number;
      updatedAt?: number;
      status?: ChatMessage['status'];
      phase?: ChatMessage['phase'];
      turnId?: string;
      parentToolUseId?: string;
      toolName?: string;
      toolPhase?: ChatMessage['toolPhase'];
      toolCallId?: string;
      toolPreview?: string;
      toolDetailAvailable?: boolean;
      toolLineCount?: number;
      toolContextTokens?: number;
      contentTruncated?: boolean;
      failureReason?: string;
      codexSubagent?: import('./codex-subagent.js').CodexSubagentObservation;
    }
  | {
      kind: 'deleted';
      id: string;
      sessionKey: string;
    };

export type FastSessionPatch = {
  sessionKey: string;
  agentId?: string;
  title?: string;
  recent?: string;
  status: SessionStatus;
  structuredStatus?: SessionStructuredStatus;
  runtime?: AgentRuntime;
  hasActiveRun?: boolean;
  runStartedAt?: number;
  runCompletedAt?: number;
  lastActiveAt?: number;
  messageCount?: number;
};

export function isFastPathEventType(type: string): type is typeof FAST_MESSAGE_EVENT_TYPE | typeof FAST_SESSION_EVENT_TYPE {
  return type === FAST_MESSAGE_EVENT_TYPE || type === FAST_SESSION_EVENT_TYPE;
}

export function isFastMessagePatch(value: unknown): value is FastMessagePatch {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  if (typeof record.id !== 'string' || !record.id || typeof record.sessionKey !== 'string' || !record.sessionKey) return false;
  if (record.kind === 'deleted') return true;
  if (
    typeof record.role !== 'string'
    || typeof record.createdAt !== 'number' || !Number.isFinite(record.createdAt)
    || typeof record.textLength !== 'number' || !Number.isFinite(record.textLength) || record.textLength < 0
  ) return false;
  if (record.kind === 'delta') {
    return typeof record.baseLength === 'number' && Number.isFinite(record.baseLength) && record.baseLength >= 0
      && typeof record.delta === 'string';
  }
  if (record.kind === 'snapshot') {
    return typeof record.text === 'string';
  }
  return false;
}

export function isFastSessionPatch(value: unknown): value is FastSessionPatch {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  return typeof record.sessionKey === 'string' && record.sessionKey.length > 0 && typeof record.status === 'string';
}
