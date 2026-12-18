import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { ChatMessage } from '@agentopsdeck/shared';
import type { DeckStore } from '../projection/deck-store.js';
import { bindingKey, identifier, type Binding } from './foundation.js';
import type { ConversationReader, ConversationRow } from './read-http.js';

// Connector-local aliases never resolve by treating the peer's input as a native key.
export class PublishedSessions {
  constructor(private readonly db: DatabaseSync) {
    db.exec(`CREATE TABLE IF NOT EXISTS federation_published_sessions (
      binding TEXT NOT NULL, alias TEXT NOT NULL, native_key TEXT NOT NULL,
      PRIMARY KEY(binding,alias)
    )`);
  }

  publish(binding: Binding, alias: string, key: string) {
    if (!/^codex:[^\x00-\x1f]{1,4096}$/.test(key)) throw new Error('Invalid session');
    this.db.prepare('INSERT INTO federation_published_sessions VALUES(?,?,?) ON CONFLICT DO NOTHING')
      .run(bindingKey(binding), identifier(alias), key);
    if (this.resolve(binding, alias) !== key) throw new Error('Alias already assigned');
  }

  resolve(binding: Binding, alias: string) {
    const row = this.db.prepare('SELECT native_key FROM federation_published_sessions WHERE binding=? AND alias=?')
      .get(bindingKey(binding), identifier(alias));
    return typeof row?.native_key === 'string' ? row.native_key : undefined;
  }
}

function visible(m: ChatMessage) {
  if (m.parentToolUseId !== undefined || m.codexSubagent || m.contentTruncated || m.media?.length
    || m.toolName !== undefined || m.toolPhase !== undefined || m.toolCallId !== undefined
    || m.toolPreview !== undefined || m.toolDetailAvailable || m.sourceFiles?.length
    || (m.status !== undefined && m.status !== 'sent') || m.queueDisposition || m.failureReason) return;
  if (m.role === 'user' && !m.phase) return 'user';
  if (m.role === 'assistant' && m.phase === 'final_answer') return 'assistant';
}

// Only read a complete, settled projection. Never trigger native hydration or fallback reads.
export function deckReader(deck: DeckStore, aliases: PublishedSessions,
  ready: (nativeKey: string) => boolean): ConversationReader {
  const snapshot: ConversationReader = async (target, after, limit, signal, checkpoint) => {
    signal.throwIfAborted();
    const key = aliases.resolve(target.binding, target.resource.alias);
    if (!key || !ready(key) || !deck.getSession(key)) throw new Error('Projection unavailable');
    const rows: ConversationRow[] = [];
    const hash = createHash('sha256').update(JSON.stringify([target.grantId, target.resource.alias]));
    let sequence = 0;
    for (const message of deck.getMessages(key)) {
      if (message.sessionKey !== key) throw new Error('Mismatched projection');
      const role = visible(message);
      if (!role) continue;
      sequence++;
      hash.update(JSON.stringify([message.id, role, message.text]));
      if (sequence === after && hash.copy().digest('hex') !== checkpoint) return 'reset';
      if (sequence > after) rows.push({ sequence, role, text: message.text });
      if (rows.length === limit) break;
    }
    if (sequence < after) return 'reset';
    return { rows, checkpoint: hash.digest('hex') };
  };
  return async (target, after, limit, signal, checkpoint, wait) => {
    const until = performance.now() + 3000;
    for (;;) {
      const revision = deck.changes.revision;
      const page = await snapshot(target, after, limit, signal, checkpoint);
      const remaining = until - performance.now();
      if (!wait || remaining <= 0 || page === 'reset' || !('rows' in page) || page.rows.length) return page;
      // A private change can wake the projection, never the remote subscriber.
      await deck.changes.wait(revision, signal, remaining);
    }
  };
}
