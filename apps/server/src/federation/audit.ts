import type { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';

export type FederationAuditEntry = {
  id: string;
  ts: number;
  event: 'remote_command' | 'remote_submit' | 'hub_proxy';
  bindingId: string;
  hubId: string;
  hubLabel?: string;
  actorSubject: string;
  senderLabel?: string;
  grantId?: string;
  sessionKey?: string;
  action: string;
  textChars: number;
  mediaCount: number;
  textPreview?: string;
  status?: number;
};

export type MessageFederationOrigin = {
  bindingId: string;
  hubId: string;
  hubLabel?: string;
  subject: string;
  senderLabel?: string;
  receivedAt: number;
};

export function sanitizeSenderLabel(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const cleaned = value.replace(/[\p{Cc}\p{Cf}]/gu, '').trim().slice(0, 128);
  return cleaned || undefined;
}

export class FederationAuditLog {
  constructor(private readonly db: DatabaseSync) {
    db.exec(`CREATE TABLE IF NOT EXISTS federation_message_audit (
      id TEXT PRIMARY KEY,
      ts INTEGER NOT NULL,
      event TEXT NOT NULL,
      binding_id TEXT NOT NULL,
      hub_id TEXT NOT NULL,
      hub_label TEXT,
      actor_subject TEXT NOT NULL,
      sender_label TEXT,
      grant_id TEXT,
      session_key TEXT,
      action TEXT NOT NULL,
      text_chars INTEGER NOT NULL,
      media_count INTEGER NOT NULL,
      text_preview TEXT,
      status INTEGER
    );
    CREATE INDEX IF NOT EXISTS federation_message_audit_ts ON federation_message_audit(ts DESC);
    CREATE INDEX IF NOT EXISTS federation_message_audit_session ON federation_message_audit(session_key, ts DESC)`);
  }

  record(input: Omit<FederationAuditEntry, 'id' | 'ts'> & { id?: string; ts?: number }): FederationAuditEntry {
    const hubLabel = sanitizeSenderLabel(input.hubLabel);
    const senderLabel = sanitizeSenderLabel(input.senderLabel);
    const entry: FederationAuditEntry = {
      id: input.id || randomUUID(),
      ts: input.ts ?? Date.now(),
      event: input.event,
      bindingId: input.bindingId,
      hubId: input.hubId,
      ...(hubLabel ? { hubLabel } : {}),
      actorSubject: input.actorSubject,
      ...(senderLabel ? { senderLabel } : {}),
      ...(input.grantId ? { grantId: input.grantId } : {}),
      ...(input.sessionKey ? { sessionKey: input.sessionKey } : {}),
      action: input.action,
      textChars: Math.max(0, Math.trunc(input.textChars)),
      mediaCount: Math.max(0, Math.trunc(input.mediaCount)),
      ...(input.textPreview ? { textPreview: input.textPreview.slice(0, 120) } : {}),
      ...(typeof input.status === 'number' ? { status: input.status } : {}),
    };
    this.db.prepare(`INSERT OR REPLACE INTO federation_message_audit
      (id, ts, event, binding_id, hub_id, hub_label, actor_subject, sender_label, grant_id, session_key, action, text_chars, media_count, text_preview, status)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(
        entry.id,
        entry.ts,
        entry.event,
        entry.bindingId,
        entry.hubId,
        entry.hubLabel ?? null,
        entry.actorSubject,
        entry.senderLabel ?? null,
        entry.grantId ?? null,
        entry.sessionKey ?? null,
        entry.action,
        entry.textChars,
        entry.mediaCount,
        entry.textPreview ?? null,
        entry.status ?? null,
      );
    console.info(JSON.stringify({ component: 'federation-audit', ...entry }));
    return entry;
  }

  recent(options: { limit?: number; sessionKey?: string } = {}): FederationAuditEntry[] {
    const limit = Math.max(1, Math.min(200, Math.trunc(options.limit ?? 50)));
    const rows = options.sessionKey
      ? this.db.prepare('SELECT * FROM federation_message_audit WHERE session_key=? ORDER BY ts DESC LIMIT ?')
          .all(options.sessionKey, limit)
      : this.db.prepare('SELECT * FROM federation_message_audit ORDER BY ts DESC LIMIT ?')
          .all(limit);
    return rows.map(row => ({
      id: String(row.id),
      ts: Number(row.ts),
      event: String(row.event) as FederationAuditEntry['event'],
      bindingId: String(row.binding_id),
      hubId: String(row.hub_id),
      ...(typeof row.hub_label === 'string' && row.hub_label ? { hubLabel: row.hub_label } : {}),
      actorSubject: String(row.actor_subject),
      ...(typeof row.sender_label === 'string' && row.sender_label ? { senderLabel: row.sender_label } : {}),
      ...(typeof row.grant_id === 'string' && row.grant_id ? { grantId: row.grant_id } : {}),
      ...(typeof row.session_key === 'string' && row.session_key ? { sessionKey: row.session_key } : {}),
      action: String(row.action),
      textChars: Number(row.text_chars),
      mediaCount: Number(row.media_count),
      ...(typeof row.text_preview === 'string' && row.text_preview ? { textPreview: row.text_preview } : {}),
      ...(typeof row.status === 'number' ? { status: row.status } : {}),
    }));
  }

  originsForSession(sessionKey: string): FederationAuditEntry[] {
    return this.recent({ limit: 160, sessionKey }).filter(entry => entry.action === 'send');
  }
}

export function attachFederationOrigins<T extends { id?: unknown; role?: unknown; text?: unknown; createdAt?: unknown }>(
  messages: readonly T[],
  auditEntries: readonly FederationAuditEntry[],
): Array<T & { federationOrigin?: MessageFederationOrigin }> {
  if (!auditEntries.length) return [...messages];
  const byId = new Map(auditEntries.map(entry => [entry.id, entry]));
  return messages.map(msg => {
    if (msg.role !== 'user') return msg;
    const msgId = typeof msg.id === 'string' ? msg.id : '';
    const msgText = typeof msg.text === 'string' ? msg.text.slice(0, 120) : '';
    const msgTs = typeof msg.createdAt === 'number' ? msg.createdAt : 0;
    let matched = msgId ? byId.get(msgId) : undefined;
    if (!matched && msgText && msgTs > 0) {
      matched = auditEntries.find(entry =>
        entry.textPreview === msgText
        && msgTs >= entry.ts - 15_000
        && msgTs <= entry.ts + 120_000,
      );
    }
    if (!matched) return msg;
    const origin: MessageFederationOrigin = {
      bindingId: matched.bindingId,
      hubId: matched.hubId,
      ...(matched.hubLabel ? { hubLabel: matched.hubLabel } : {}),
      subject: matched.actorSubject,
      ...(matched.senderLabel ? { senderLabel: matched.senderLabel } : {}),
      receivedAt: matched.ts,
    };
    return { ...msg, federationOrigin: origin };
  });
}
