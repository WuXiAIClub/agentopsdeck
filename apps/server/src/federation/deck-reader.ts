import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { ChatMessage } from '@agentopsdeck/shared';
import type { DeckStore } from '../projection/deck-store.js';
import { bindingKey, identifier, type Binding } from './foundation.js';
import type { ConversationReader, ConversationRow } from './read-http.js';

export type RemoteDeckReader = {
  snapshot(key: string, signal: AbortSignal, knownRevision?: number): Promise<{
    ready: boolean;
    unchangedRevision?: true;
    session: ReturnType<DeckStore['getSession']>;
    messages: readonly ChatMessage[];
    revision: number;
  }>;
  waitChange(afterRevision: number, signal: AbortSignal, timeoutMs: number): Promise<void>;
};

const SESSION_KEY_RE = /^[a-z][a-z0-9_-]{0,31}:[^\x00-\x1f]{1,4096}$/;
const ALIAS_SEGMENT_RE = /^[a-zA-Z0-9_-][a-zA-Z0-9_.:-]{0,127}$/;

function deriveAlias(key: string, preferred?: string): string {
  if (preferred && ALIAS_SEGMENT_RE.test(preferred)) return preferred;
  const sanitized = key.replace(/[^a-zA-Z0-9_.:-]/g, '-').replace(/^-+/, '').slice(0, 80);
  if (sanitized && ALIAS_SEGMENT_RE.test(sanitized)) return sanitized;
  return 's-' + createHash('sha256').update(key).digest('hex').slice(0, 16);
}

// Connector-local aliases never resolve by treating the peer's input as a native key.
export class PublishedSessions {
  constructor(private readonly db: DatabaseSync) {
    db.exec(`CREATE TABLE IF NOT EXISTS federation_published_sessions (
      binding TEXT NOT NULL, alias TEXT NOT NULL, native_key TEXT NOT NULL,
      PRIMARY KEY(binding,alias)
    )`);
    try { db.exec("ALTER TABLE federation_published_sessions ADD COLUMN source_kind TEXT NOT NULL DEFAULT 'local'"); } catch { /* migrated */ }
    try { db.exec('ALTER TABLE federation_published_sessions ADD COLUMN upstream_mount_id TEXT'); } catch { /* migrated */ }
  }

  publish(binding: Binding, alias: string, key: string) {
    if (!SESSION_KEY_RE.test(key)) throw new Error('Invalid session');
    this.db.prepare(`INSERT INTO federation_published_sessions (binding, alias, native_key, source_kind, upstream_mount_id)
      VALUES(?,?,?,'local',NULL) ON CONFLICT DO NOTHING`)
      .run(bindingKey(binding), identifier(alias), key);
    if (this.resolve(binding, alias) !== key) throw new Error('Alias already assigned');
  }

  publishMount(binding: Binding, alias: string, mountId: string) {
    const cleanMount = identifier(mountId);
    this.db.prepare(`INSERT INTO federation_published_sessions (binding, alias, native_key, source_kind, upstream_mount_id)
      VALUES(?,?,?,'mount',?) ON CONFLICT DO NOTHING`)
      .run(bindingKey(binding), identifier(alias), `mount:${cleanMount}`, cleanMount);
    if (this.resolve(binding, alias) !== `mount:${cleanMount}`) throw new Error('Alias already assigned');
  }

  sourceOf(binding: Binding, alias: string): { kind: 'local'; nativeKey: string } | { kind: 'mount'; mountId: string } | undefined {
    const row = this.db.prepare('SELECT native_key, source_kind, upstream_mount_id FROM federation_published_sessions WHERE binding=? AND alias=?')
      .get(bindingKey(binding), identifier(alias));
    if (!row) return undefined;
    if (row.source_kind === 'mount' && typeof row.upstream_mount_id === 'string' && row.upstream_mount_id) {
      return { kind: 'mount', mountId: row.upstream_mount_id };
    }
    return { kind: 'local', nativeKey: String(row.native_key) };
  }

  publishDynamic(binding: Binding, key: string, preferredAlias?: string): string {
    if (!SESSION_KEY_RE.test(key)) throw new Error('Invalid session');
    const bKey = bindingKey(binding);
    const existing = this.db.prepare('SELECT alias FROM federation_published_sessions WHERE binding=? AND native_key=?')
      .get(bKey, key);
    if (typeof existing?.alias === 'string') return existing.alias;
    const base = deriveAlias(key, preferredAlias);
    let candidate = base;
    for (let attempt = 0; attempt < 32; attempt++) {
      const taken = this.resolve(binding, candidate);
      if (!taken || taken === key) {
        this.publish(binding, candidate, key);
        return candidate;
      }
      const suffix = '-' + createHash('sha256').update(key + ':' + attempt).digest('hex').slice(0, 6);
      candidate = base.slice(0, 128 - suffix.length) + suffix;
    }
    throw new Error('Could not allocate session alias');
  }

  list(binding: Binding): Array<{ alias: string; sessionKey: string }> {
    return this.db.prepare('SELECT alias, native_key FROM federation_published_sessions WHERE binding=? ORDER BY alias')
      .all(bindingKey(binding))
      .map(row => ({ alias: String(row.alias), sessionKey: String(row.native_key) }));
  }

  aliasFor(binding: Binding, key: string): string | undefined {
    const row = this.db.prepare('SELECT alias FROM federation_published_sessions WHERE binding=? AND native_key=?')
      .get(bindingKey(binding), key);
    return typeof row?.alias === 'string' ? row.alias : undefined;
  }

  resolve(binding: Binding, alias: string) {
    const row = this.db.prepare('SELECT native_key FROM federation_published_sessions WHERE binding=? AND alias=?')
      .get(bindingKey(binding), identifier(alias));
    return typeof row?.native_key === 'string' ? row.native_key : undefined;
  }
}

function visible(m: ChatMessage, sessionKey: string) {
  if (m.parentToolUseId !== undefined || m.codexSubagent || m.contentTruncated || m.media?.length
    || m.toolName !== undefined || m.toolPhase !== undefined || m.toolCallId !== undefined
    || m.toolPreview !== undefined || m.toolDetailAvailable || m.sourceFiles?.length
    || (m.status !== undefined && m.status !== 'sent') || m.queueDisposition || m.failureReason) return;
  if (m.role === 'user' && !m.phase) return 'user';
  if (m.role === 'assistant') {
    if (m.phase === 'final_answer') return 'assistant';
    // Non-Codex runtimes (Claude, Antigravity, Hermes, OpenClaw) emit settled replies without a phase tag.
    if (!sessionKey.startsWith('codex:') && m.phase === undefined && m.text.trim().length > 0) return 'assistant';
  }
}

// Reads finalized conversation text across all runtimes. When an optional hydrate
// callback is supplied, loads cold session history on demand instead of failing closed.
export function readSessionFromDeck(deck: DeckStore,
  resolveKey: (target: Parameters<ConversationReader>[0]) => string | undefined,
  ready: (nativeKey: string) => boolean,
  hydrate?: (nativeKey: string, signal: AbortSignal) => Promise<void>,
  remoteDeck?: RemoteDeckReader): ConversationReader {
  const project = (
    target: Parameters<ConversationReader>[0],
    key: string,
    messages: readonly ChatMessage[],
    after: number,
    limit: number,
    checkpoint?: string,
  ): ReturnType<ConversationReader> extends Promise<infer R> ? R : never => {
    const rows: ConversationRow[] = [];
    const hash = createHash('sha256').update(JSON.stringify([target.grantId, target.resource.alias]));
    let sequence = 0;
    for (const message of messages) {
      if (message.sessionKey !== key) throw new Error('Mismatched projection');
      const role = visible(message, key);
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
  if (remoteDeck) {
    return async (target, after, limit, signal, checkpoint, wait) => {
      const until = performance.now() + 3000;
      for (;;) {
        signal.throwIfAborted();
        const key = resolveKey(target);
        if (!key) throw new Error('Projection unavailable');
        const snap = await remoteDeck.snapshot(key, signal);
        signal.throwIfAborted();
        if (!snap.ready || !snap.session) throw new Error('Projection unavailable');
        const page = project(target, key, snap.messages, after, limit, checkpoint);
        const remaining = until - performance.now();
        if (!wait || remaining <= 0 || page === 'reset' || !('rows' in page) || page.rows.length) return page;
        await remoteDeck.waitChange(snap.revision, signal, remaining);
      }
    };
  }
  const snapshot: ConversationReader = async (target, after, limit, signal, checkpoint) => {
    signal.throwIfAborted();
    const key = resolveKey(target);
    if (!key) throw new Error('Projection unavailable');
    if (!ready(key) && hydrate) {
      try { await hydrate(key, signal); }
      catch { /* Fall through to readiness check below. */ }
      signal.throwIfAborted();
    }
    const session = deck.getSession(key);
    if (!ready(key) || !session) throw new Error('Projection unavailable');
    return project(target, key, deck.getMessages(key), after, limit, checkpoint);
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

export function deckReader(deck: DeckStore, aliases: PublishedSessions,
  ready: (nativeKey: string) => boolean,
  hydrate?: (nativeKey: string, signal: AbortSignal) => Promise<void>,
  remoteDeck?: RemoteDeckReader): ConversationReader {
  return readSessionFromDeck(deck, target => aliases.resolve(target.binding, target.resource.alias), ready, hydrate, remoteDeck);
}
