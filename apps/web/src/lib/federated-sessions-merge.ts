import type { ChatMessage, SessionSummary } from '@agentopsdeck/shared';
import type { HubSessionSourceState } from '../api.js';

export const FEDERATED_MSG_CACHE_LIMIT = 20;
export const FEDERATED_MSG_CACHE_MAX_BYTES = 128_000;

export type MergedFederatedSessionsResult = {
  sessions: SessionSummary[];
  degraded: boolean;
  preservedCount: number;
};

function sessionConnectionId(session: SessionSummary): string | undefined {
  const explicit = (session as SessionSummary & { envConnectionId?: string }).envConnectionId;
  if (explicit) return explicit;
  const colon = session.sessionKey.indexOf(':');
  return colon > 0 ? session.sessionKey.slice(0, colon) : undefined;
}

/**
 * Merge an incoming Hub `/sessions/state` response with the last-good list.
 *
 * Security / revocation invariant:
 * - Only connections reporting `state === 'unavailable'` (transient transport
 *   or Connector restart hiccup) retain their previous display-only snapshot.
 * - `denied`, `disabled`, and `changed` are authoritative removals/changes and
 *   always discard stale rows.
 */
export function mergeFederatedSessionsState(
  previous: readonly SessionSummary[],
  incoming: {
    groups?: ReadonlyArray<{ sessions?: readonly SessionSummary[] }> | undefined;
    sourceStates?: ReadonlyArray<HubSessionSourceState> | undefined;
  },
): MergedFederatedSessionsResult {
  const flat: SessionSummary[] = [];
  const seenKeys = new Set<string>();
  for (const group of incoming.groups ?? []) {
    for (const session of group.sessions ?? []) {
      if (!seenKeys.has(session.sessionKey)) {
        seenKeys.add(session.sessionKey);
        flat.push(session);
      }
    }
  }

  const unavailableIds = new Set<string>();
  for (const row of incoming.sourceStates ?? []) {
    if (row.state === 'unavailable') unavailableIds.add(row.connectionId);
  }

  if (unavailableIds.size === 0 || previous.length === 0) {
    return { sessions: flat, degraded: unavailableIds.size > 0, preservedCount: 0 };
  }

  const preserved: SessionSummary[] = [];
  for (const session of previous) {
    if (seenKeys.has(session.sessionKey)) continue;
    const connId = sessionConnectionId(session);
    if (connId && unavailableIds.has(connId)) {
      seenKeys.add(session.sessionKey);
      preserved.push(session);
    }
  }

  return {
    sessions: preserved.length > 0 ? [...flat, ...preserved] : flat,
    degraded: true,
    preservedCount: preserved.length,
  };
}

/**
 * Serialize a bounded tail of messages for localStorage fallback caching.
 *
 * - Returns `undefined` for empty lists so callers never wipe a healthy cache
 *   during a transient empty response.
 * - Strips inline `data:` media URLs.
 * - Progressively drops older messages when the slice exceeds `maxBytes` so
 *   large/active sessions still retain their newest messages offline.
 */
export function selectMessagesToCache(
  messages: readonly ChatMessage[],
  limit = FEDERATED_MSG_CACHE_LIMIT,
  maxBytes = FEDERATED_MSG_CACHE_MAX_BYTES,
): string | undefined {
  if (!messages.length) return undefined;
  const trimmed = messages.slice(-limit).map(msg => ({
    ...msg,
    ...(msg.media?.length ? { media: msg.media.filter(item => !item.url.startsWith('data:')) } : {}),
  }));
  for (let start = 0; start < trimmed.length; start++) {
    const serialized = JSON.stringify(start === 0 ? trimmed : trimmed.slice(start));
    if (serialized.length <= maxBytes) return serialized;
  }
  return undefined;
}
