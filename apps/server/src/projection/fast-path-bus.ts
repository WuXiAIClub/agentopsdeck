import {
  FAST_MESSAGE_EVENT_TYPE,
  FAST_MESSAGE_MAX_DELTA_CHARS,
  FAST_MESSAGE_MAX_TEXT_CHARS,
  FAST_SESSION_EVENT_TYPE,
  type ChatMessage,
  type DeckEvent,
  type FastMessagePatch,
  type FastSessionPatch,
  type SessionSummary,
} from '@agentopsdeck/shared';
import { ChangeSignal } from '../utils/change-signal.js';

export type EphemeralDeckFrame = {
  seq: number;
  event: DeckEvent;
};

const DEFAULT_MAX_BUFFER = 128;

export type FastMessageAppendHint = { baseLength: number; appendedText: string };

export function buildFastMessagePatch(previous: ChatMessage | undefined, next: ChatMessage, hint?: FastMessageAppendHint): FastMessagePatch | undefined {
  if (!next.id || !next.sessionKey) return undefined;
  const text = typeof next.text === 'string' ? next.text : '';
  const common = {
    id: next.id,
    sessionKey: next.sessionKey,
    role: next.role,
    textLength: text.length,
    createdAt: next.createdAt,
    ...(next.updatedAt !== undefined ? { updatedAt: next.updatedAt } : {}),
    ...(next.status !== undefined ? { status: next.status } : {}),
    ...(next.phase !== undefined ? { phase: next.phase } : {}),
    ...(next.turnId !== undefined ? { turnId: next.turnId } : {}),
    ...(next.parentToolUseId !== undefined ? { parentToolUseId: next.parentToolUseId } : {}),
    ...(next.toolName !== undefined ? { toolName: next.toolName } : {}),
    ...(next.toolPhase !== undefined ? { toolPhase: next.toolPhase } : {}),
    ...(next.toolCallId !== undefined ? { toolCallId: next.toolCallId } : {}),
    ...(next.toolPreview !== undefined ? { toolPreview: next.toolPreview } : {}),
    ...(next.toolDetailAvailable !== undefined ? { toolDetailAvailable: next.toolDetailAvailable } : {}),
    ...(next.toolLineCount !== undefined ? { toolLineCount: next.toolLineCount } : {}),
    ...(next.toolContextTokens !== undefined ? { toolContextTokens: next.toolContextTokens } : {}),
    ...(next.contentTruncated !== undefined ? { contentTruncated: next.contentTruncated } : {}),
    ...(next.failureReason !== undefined ? { failureReason: next.failureReason } : {}),
  };
  if (
    hint
    && previous
    && typeof previous.text === 'string'
    && previous.text.length === hint.baseLength
    && text.length === hint.baseLength + hint.appendedText.length
    && hint.appendedText.length <= FAST_MESSAGE_MAX_DELTA_CHARS
  ) {
    return {
      kind: 'delta',
      ...common,
      baseLength: hint.baseLength,
      delta: hint.appendedText,
    };
  }
  if (previous && typeof previous.text === 'string' && text.length >= previous.text.length && text.startsWith(previous.text)) {
    const delta = text.slice(previous.text.length);
    if (delta.length <= FAST_MESSAGE_MAX_DELTA_CHARS) {
      return {
        kind: 'delta',
        ...common,
        baseLength: previous.text.length,
        delta,
      };
    }
  }
  const truncated = text.length > FAST_MESSAGE_MAX_TEXT_CHARS;
  return {
    kind: 'snapshot',
    ...common,
    text: truncated ? text.slice(0, FAST_MESSAGE_MAX_TEXT_CHARS) : text,
    ...(truncated ? { textTruncated: true } : {}),
  };
}

export function buildFastSessionPatch(session: SessionSummary): FastSessionPatch {
  return {
    sessionKey: session.sessionKey,
    ...(session.agentId !== undefined ? { agentId: session.agentId } : {}),
    title: session.title,
    ...(session.recent !== undefined ? { recent: session.recent } : {}),
    status: session.status,
    ...(session.structuredStatus ? { structuredStatus: session.structuredStatus } : {}),
    ...(session.runtime ? { runtime: session.runtime } : {}),
    ...(session.hasActiveRun !== undefined ? { hasActiveRun: session.hasActiveRun } : {}),
    ...(session.runStartedAt !== undefined ? { runStartedAt: session.runStartedAt } : {}),
    ...(session.runCompletedAt !== undefined ? { runCompletedAt: session.runCompletedAt } : {}),
    ...(session.lastActiveAt !== undefined ? { lastActiveAt: session.lastActiveAt } : {}),
    ...(session.messageCount !== undefined ? { messageCount: session.messageCount } : {}),
  };
}

export class EphemeralFastPathBus {
  readonly changes = new ChangeSignal();
  private readonly buffer: EphemeralDeckFrame[] = [];
  private seq = 0;
  private droppedThrough = 0;

  constructor(private readonly maxBuffer = DEFAULT_MAX_BUFFER) {}

  get head(): number {
    return this.seq;
  }

  emitMessage(previous: ChatMessage | undefined, next: ChatMessage, hint?: FastMessageAppendHint): void {
    const patch = buildFastMessagePatch(previous, next, hint);
    if (!patch) return;
    this.push({
      id: '',
      type: FAST_MESSAGE_EVENT_TYPE,
      ts: Date.now(),
      sessionKey: next.sessionKey,
      payload: patch,
    });
  }

  emitMessageDeleted(sessionKey: string, messageId: string): void {
    if (!sessionKey || !messageId) return;
    this.push({
      id: '',
      type: FAST_MESSAGE_EVENT_TYPE,
      ts: Date.now(),
      sessionKey,
      payload: { kind: 'deleted', id: messageId, sessionKey } satisfies FastMessagePatch,
    });
  }

  emitSession(session: SessionSummary): void {
    if (!session.sessionKey) return;
    this.push({
      id: '',
      type: FAST_SESSION_EVENT_TYPE,
      ts: Date.now(),
      sessionKey: session.sessionKey,
      ...(session.agentId ? { agentId: session.agentId } : {}),
      payload: buildFastSessionPatch(session),
    });
  }

  push(event: DeckEvent): void {
    const nextSeq = ++this.seq;
    if (this.buffer.length > 0 && event.type === FAST_MESSAGE_EVENT_TYPE) {
      const incoming = event.payload as FastMessagePatch;
      const last = this.buffer[this.buffer.length - 1]!;
      if (last.event.type === FAST_MESSAGE_EVENT_TYPE) {
        const prev = last.event.payload as FastMessagePatch;
        if (
          prev.kind === 'delta'
          && incoming.kind === 'delta'
          && prev.sessionKey === incoming.sessionKey
          && prev.id === incoming.id
          && incoming.baseLength >= prev.baseLength
          && incoming.baseLength <= prev.baseLength + prev.delta.length
        ) {
          const overlap = prev.baseLength + prev.delta.length - incoming.baseLength;
          const mergedDelta = overlap === 0
            ? prev.delta + incoming.delta
            : (prev.delta.endsWith(incoming.delta.slice(0, overlap)) ? prev.delta + incoming.delta.slice(overlap) : undefined);
          if (mergedDelta !== undefined && mergedDelta.length <= FAST_MESSAGE_MAX_DELTA_CHARS) {
            last.seq = nextSeq;
            last.event = {
              ...event,
              payload: {
                ...incoming,
                baseLength: prev.baseLength,
                delta: mergedDelta,
              },
            };
            this.changes.notify();
            return;
          }
        }
      }
    }
    if (this.buffer.length > 0 && event.type === FAST_SESSION_EVENT_TYPE) {
      const last = this.buffer[this.buffer.length - 1]!;
      if (last.event.type === FAST_SESSION_EVENT_TYPE && last.event.sessionKey === event.sessionKey) {
        last.seq = nextSeq;
        last.event = event;
        this.changes.notify();
        return;
      }
    }
    this.buffer.push({ seq: nextSeq, event });
    if (this.buffer.length > this.maxBuffer) {
      const removed = this.buffer.splice(0, this.buffer.length - this.maxBuffer);
      const maxRemoved = removed[removed.length - 1]?.seq ?? 0;
      if (maxRemoved > this.droppedThrough) this.droppedThrough = maxRemoved;
    }
    this.changes.notify();
  }

  since(afterSeq: number): { cursor: number; frames: EphemeralDeckFrame[]; overflowed: boolean } {
    if (afterSeq >= this.seq || this.buffer.length === 0) {
      return { cursor: this.seq, frames: [], overflowed: afterSeq < this.droppedThrough };
    }
    const frames = this.buffer.filter(frame => frame.seq > afterSeq);
    return { cursor: this.seq, frames, overflowed: afterSeq < this.droppedThrough };
  }
}
