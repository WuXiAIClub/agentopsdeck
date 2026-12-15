import type { ChatMessage } from '@agentopsdeck/shared';
import { shareMessageRows } from './message-sharing.js';

type Page = { messages: ChatMessage[]; hiddenCount?: number };

// Keep explicitly loaded older pages, but let the latest snapshot replace its
// own suffix (including removals). No overlap means a reset, not an invented gap.
/** A snapshot captured before already-applied fast deltas must not shorten a
 * streaming row. Same id/role, append-only and not newer only; terminal or
 * server-truncated snapshots always win. */
export function keepNewerStreamingText(current: readonly ChatMessage[], next: ChatMessage[]) {
  const live = new Map<string, ChatMessage>();
  for (let i = current.length - 1, end = Math.max(0, current.length - 32); i >= end; i -= 1) {
    live.set(current[i]!.id, current[i]!);
  }
  let kept = false;
  const messages = next.map(snap => {
    const local = live.get(snap.id);
    if (!local || local.role !== snap.role || typeof local.text !== 'string' || typeof snap.text !== 'string') return snap;
    if (local.text.length <= snap.text.length || !local.text.startsWith(snap.text)) return snap;
    if ((local.updatedAt ?? local.createdAt) < (snap.updatedAt ?? snap.createdAt)) return snap;
    if (snap.status === 'failed' || snap.contentTruncated) return snap;
    kept = true;
    return { ...snap, text: local.text, ...(local.updatedAt !== undefined ? { updatedAt: local.updatedAt } : {}) };
  });
  return { messages: kept ? messages : next, kept };
}

export function refreshHistory(
  current: { items: ChatMessage[]; historyExpanded?: boolean; historyLoading?: boolean },
  page: Page,
  options: { streaming?: boolean } = {},
) {
  const merged = options.streaming ? keepNewerStreamingText(current.items, page.messages) : { messages: page.messages, kept: false };
  const pageMessages = merged.messages;
  const preserveOlder = current.historyExpanded || current.historyLoading || current.items.length > pageMessages.length;
  let index = -1;
  let pageMatchIndex = 0;
  if (preserveOlder && pageMessages.length > 0) {
    const firstPosById = new Map<string, number>();
    for (let c = 0; c < current.items.length; c += 1) {
      const id = current.items[c]!.id;
      if (!firstPosById.has(id)) firstPosById.set(id, c);
    }
    for (let i = 0; i < pageMessages.length; i += 1) {
      const found = firstPosById.get(pageMessages[i]!.id);
      if (found !== undefined && found > 0) { index = found; pageMatchIndex = i; break; }
    }
  }
  const latestIds = new Set(pageMessages.map(item => item.id));
  // Pending rows can move across the page anchor when dispatched. Only retain
  // older transcript, never a stale queued copy or an id supplied by this page.
  const prefix = index > 0 ? current.items.slice(0, index).filter(item =>
    !latestIds.has(item.id) && !(item.role === 'user' && (item.status === 'queued' || item.status === 'sending'))) : [];
  return { items: shareMessageRows(current.items, [...prefix, ...pageMessages]), hiddenCount: Math.max(0, (page.hiddenCount ?? 0) + pageMatchIndex - prefix.length),
    historyExpanded: prefix.length > 0, keptLiveText: merged.kept };
}

export function prependHistory(current: ChatMessage[], page: Page, before: string) {
  // A late page must not reintroduce messages after a session reset/deletion.
  if (current[0]?.id !== before) return undefined;
  const ids = new Set(current.map(item => item.id));
  if (page.messages.some(item => ids.has(item.id))) return undefined;
  return { items: [...page.messages, ...current], hiddenCount: page.hiddenCount ?? 0, historyExpanded: true };
}

export function shouldTriggerHistoryLoadAtTop(input: {
  scrollTop: number;
  visibleCount: number;
  totalCount: number;
  hiddenCount: number;
  hasLoadMore: boolean;
  pending: boolean;
  loading: boolean;
}) {
  if (input.scrollTop > 0) return { trigger: false, pauseFollowing: false };
  const hasOlder = input.visibleCount < input.totalCount || (input.hasLoadMore && input.hiddenCount > 0);
  if (!hasOlder) return { trigger: false, pauseFollowing: false };
  return { trigger: true, pauseFollowing: !input.pending && !input.loading };
}
