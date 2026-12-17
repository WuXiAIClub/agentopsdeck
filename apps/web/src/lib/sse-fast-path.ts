import {
  isFastMessagePatch,
  isFastSessionPatch,
  type ChatMessage,
  type FastMessagePatch,
  type FastSessionPatch,
  type SessionSummary,
  type SessionsState,
} from '@agentopsdeck/shared';

export type FastMessageApplyResult = {
  items: ChatMessage[];
  applied: boolean;
  needsReconcile: boolean;
};

function buildMessageFromPatch(existing: ChatMessage | undefined, patch: Extract<FastMessagePatch, { kind: 'delta' | 'snapshot' }>, text: string): ChatMessage {
  const base: ChatMessage = existing
    ? { ...existing }
    : {
        id: patch.id,
        sessionKey: patch.sessionKey,
        role: patch.role,
        text,
        createdAt: patch.createdAt,
      };
  base.role = patch.role;
  base.text = text;
  base.createdAt = patch.createdAt;
  if (patch.updatedAt !== undefined) base.updatedAt = patch.updatedAt;
  if (patch.kind === 'snapshot') {
    if (patch.status !== undefined) base.status = patch.status;
    else delete base.status;
    if (patch.phase !== undefined) base.phase = patch.phase;
    else delete base.phase;
    if (patch.failureReason !== undefined) base.failureReason = patch.failureReason;
    else delete base.failureReason;
  } else {
    if (patch.status !== undefined) base.status = patch.status;
    if (patch.phase !== undefined) base.phase = patch.phase;
    if (patch.failureReason !== undefined) base.failureReason = patch.failureReason;
  }
  if (patch.turnId !== undefined) base.turnId = patch.turnId;
  if (patch.parentToolUseId !== undefined) base.parentToolUseId = patch.parentToolUseId;
  if (patch.toolName !== undefined) base.toolName = patch.toolName;
  if (patch.toolPhase !== undefined) base.toolPhase = patch.toolPhase;
  if (patch.toolCallId !== undefined) base.toolCallId = patch.toolCallId;
  if (patch.toolPreview !== undefined) base.toolPreview = patch.toolPreview;
  if (patch.toolDetailAvailable !== undefined) base.toolDetailAvailable = patch.toolDetailAvailable;
  if (patch.toolLineCount !== undefined) base.toolLineCount = patch.toolLineCount;
  if (patch.toolContextTokens !== undefined) base.toolContextTokens = patch.toolContextTokens;
  if (patch.contentTruncated !== undefined) base.contentTruncated = patch.contentTruncated;
  return base;
}

export function applyFastMessagePatch(
  items: readonly ChatMessage[],
  sessionKey: string,
  rawPatch: unknown,
): FastMessageApplyResult {
  if (!isFastMessagePatch(rawPatch) || rawPatch.sessionKey !== sessionKey) {
    return { items: items as ChatMessage[], applied: false, needsReconcile: false };
  }
  if (rawPatch.kind === 'deleted') {
    const next = items.filter(item => item.id !== rawPatch.id);
    if (next.length === items.length) {
      return { items: items as ChatMessage[], applied: false, needsReconcile: true };
    }
    return { items: next, applied: true, needsReconcile: true };
  }

  let index = -1;
  for (let i = items.length - 1, end = Math.max(0, items.length - 16); i >= end; i -= 1) {
    if (items[i]!.id === rawPatch.id) { index = i; break; }
  }
  if (index < 0) index = items.findIndex(item => item.id === rawPatch.id);
  // Deduplicate fast-path vs durable-path messages that represent the same
  // recent message under different IDs (prevents temporary double rendering).
  if (index < 0) {
    const incomingText = rawPatch.kind === 'delta' ? rawPatch.delta : rawPatch.text;
    const trimmedIncoming = typeof incomingText === 'string' ? incomingText.trim() : '';
    if (trimmedIncoming.length > 0) {
      for (let i = items.length - 1, end = Math.max(0, items.length - 4); i >= end; i -= 1) {
        const candidate = items[i]!;
        if (candidate.role !== rawPatch.role) continue;
        if (Math.abs(candidate.createdAt - rawPatch.createdAt) > 60_000) continue;
        const candidateText = typeof candidate.text === 'string' ? candidate.text.trim() : '';
        if (!candidateText) continue;
        if (
          candidateText === trimmedIncoming ||
          (rawPatch.kind === 'snapshot' && (trimmedIncoming.startsWith(candidateText) || candidateText.startsWith(trimmedIncoming)))
        ) {
          index = i;
          break;
        }
      }
    }
  }
  const existing = index >= 0 ? items[index] : undefined;

  if (rawPatch.kind === 'delta') {
    if (!existing) {
      if (rawPatch.baseLength === 0) {
        const created = buildMessageFromPatch(undefined, rawPatch, rawPatch.delta);
        const next = insertMessageOrdered(items, created);
        return { items: next, applied: true, needsReconcile: false };
      }
      return { items: items as ChatMessage[], applied: false, needsReconcile: true };
    }
    const existingText = typeof existing.text === 'string' ? existing.text : '';
    if (existingText.length !== rawPatch.baseLength) {
      if (existingText.length >= rawPatch.textLength) {
        return { items: items as ChatMessage[], applied: false, needsReconcile: false };
      }
      // Overlap-prefix recovery: if our local text already contains part of
      // this delta (baseLength < existingText.length < textLength), append only
      // the unseen suffix instead of dropping the delta and forcing a REST pull.
      if (existingText.length > rawPatch.baseLength && existingText.length < rawPatch.textLength) {
        const overlap = existingText.length - rawPatch.baseLength;
        if (overlap < rawPatch.delta.length && existingText.endsWith(rawPatch.delta.slice(0, overlap))) {
          const updated = buildMessageFromPatch(existing, rawPatch, existingText + rawPatch.delta.slice(overlap));
          const next = items.slice();
          next[index] = updated;
          return { items: next, applied: true, needsReconcile: false };
        }
      }
      return { items: items as ChatMessage[], applied: false, needsReconcile: true };
    }
    const updated = buildMessageFromPatch(existing, rawPatch, existingText + rawPatch.delta);
    const next = items.slice();
    next[index] = updated;
    return { items: next, applied: true, needsReconcile: false };
  }

  // Snapshot patch
  if (rawPatch.textTruncated) {
    const existingTextLength = typeof existing?.text === 'string' ? existing.text.length : 0;
    if (existing && existingTextLength >= rawPatch.text.length) {
      return { items: items as ChatMessage[], applied: false, needsReconcile: true };
    }
    const truncatedMessage = buildMessageFromPatch(existing, rawPatch, rawPatch.text);
    const next = index >= 0 ? replaceAt(items, index, truncatedMessage) : insertMessageOrdered(items, truncatedMessage);
    return { items: next, applied: true, needsReconcile: true };
  }

  const updated = buildMessageFromPatch(existing, rawPatch, rawPatch.text);
  if (index >= 0) {
    const next = replaceAt(items, index, updated);
    return { items: next, applied: true, needsReconcile: false };
  }
  return { items: insertMessageOrdered(items, updated), applied: true, needsReconcile: false };
}

function replaceAt(items: readonly ChatMessage[], index: number, value: ChatMessage): ChatMessage[] {
  const next = items.slice();
  next[index] = value;
  return next;
}

function insertMessageOrdered(items: readonly ChatMessage[], message: ChatMessage): ChatMessage[] {
  if (items.length === 0 || items[items.length - 1]!.createdAt <= message.createdAt) {
    return [...items, message];
  }
  const next = [...items, message];
  next.sort((a, b) => a.createdAt - b.createdAt);
  return next;
}

export function applyFastSessionPatchToSummary(session: SessionSummary, patch: FastSessionPatch): SessionSummary {
  if (session.sessionKey !== patch.sessionKey) return session;
  return {
    ...session,
    status: patch.status,
    ...(patch.title !== undefined ? { title: patch.title } : {}),
    ...(patch.recent !== undefined ? { recent: patch.recent } : {}),
    ...(patch.structuredStatus !== undefined ? { structuredStatus: patch.structuredStatus } : {}),
    ...(patch.runtime !== undefined ? { runtime: patch.runtime } : {}),
    ...(patch.hasActiveRun !== undefined ? { hasActiveRun: patch.hasActiveRun } : {}),
    ...(patch.runStartedAt !== undefined ? { runStartedAt: patch.runStartedAt } : {}),
    ...(patch.runCompletedAt !== undefined ? { runCompletedAt: patch.runCompletedAt } : {}),
    ...(patch.lastActiveAt !== undefined ? { lastActiveAt: patch.lastActiveAt } : {}),
    ...(patch.messageCount !== undefined ? { messageCount: patch.messageCount } : {}),
  };
}

export function applyFastSessionPatchToState<T extends SessionsState>(state: T, rawPatch: unknown): { state: T; applied: boolean } {
  if (!isFastSessionPatch(rawPatch)) return { state, applied: false };
  let matched = false;
  const groups = state.groups.map(group => {
    let groupChanged = false;
    const sessions = group.sessions.map(session => {
      if (session.sessionKey !== rawPatch.sessionKey) return session;
      matched = true;
      groupChanged = true;
      return applyFastSessionPatchToSummary(session, rawPatch);
    });
    return groupChanged ? { ...group, sessions } : group;
  });
  if (!matched) return { state, applied: false };
  return { state: { ...state, groups }, applied: true };
}

export function applyFastSessionPatchToSelected(
  selected: SessionSummary | undefined,
  rawPatch: unknown,
): SessionSummary | undefined {
  if (!selected || !isFastSessionPatch(rawPatch) || selected.sessionKey !== rawPatch.sessionKey) {
    return selected;
  }
  return applyFastSessionPatchToSummary(selected, rawPatch);
}

/** Unwrap a Hub/Connector SSE fast-path envelope (or accept a bare patch) into a patch payload. */
export function unwrapFastFrame(data: string): { sessionKey?: string; patch: unknown } | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(data);
  } catch {
    return undefined;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined;
  const envelope = parsed as { payload?: unknown; sessionKey?: unknown };
  const patch = envelope.payload !== undefined ? envelope.payload : envelope;
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) return undefined;
  const patchRecord = patch as { sessionKey?: unknown };
  const sessionKey = typeof patchRecord.sessionKey === 'string'
    ? patchRecord.sessionKey
    : typeof envelope.sessionKey === 'string'
      ? envelope.sessionKey
      : undefined;
  return { ...(sessionKey !== undefined ? { sessionKey } : {}), patch };
}
