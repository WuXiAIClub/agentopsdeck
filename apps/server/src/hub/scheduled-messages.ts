import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type {
  CreateScheduledMessageInput,
  ScheduledMessageRecord,
} from '@agentopsdeck/shared';
import type { AsyncConnectorClientResolver } from './async-connector-client.js';
import type { ConnectorClient, ConnectorClientResolver } from './connector-client.js';
import { decodeHubSessionId } from './session-id.js';
import { durableRenameSync } from '../utils/durable-rename.js';

const MAX_PENDING_PER_USER = 64;
const MAX_TOTAL_RECORDS = 512;
const MAX_DELIVERY_ATTEMPTS = 3;
const RETRY_BACKOFF_MS = 30_000;
const DEFAULT_POLL_INTERVAL_MS = 5_000;
const DELIVERY_TIMEOUT_MS = 45_000;

export class ScheduledMessageError extends Error {
  constructor(
    readonly status: 400 | 403 | 404 | 409 | 429 | 503,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

type PersistedScheduledMessagesFile = {
  version: 1;
  records: ScheduledMessageRecord[];
};

type ConnectorSendClient = Pick<ConnectorClient, 'jsonResponse'>;

export type ScheduledMessageServiceOptions = {
  snapshotFile?: string | undefined;
  asyncConnectorClient?: AsyncConnectorClientResolver | undefined;
  connectorClient?: ConnectorClientResolver | undefined;
  now?: (() => number) | undefined;
  pollIntervalMs?: number | undefined;
  sendDirect?: ((record: ScheduledMessageRecord, signal: AbortSignal) => Promise<{ status: number; error?: string }>) | undefined;
};

export function resolveScheduledMessagesSnapshotFile(hubDatabaseFile?: string): string | undefined {
  if (!hubDatabaseFile || hubDatabaseFile === ':memory:') return undefined;
  return hubDatabaseFile.endsWith('.sqlite')
    ? `${hubDatabaseFile.slice(0, -'.sqlite'.length)}-scheduled-messages.json`
    : `${hubDatabaseFile}-scheduled-messages.json`;
}

export class HubScheduledMessageService {
  private readonly snapshotFile: string | undefined;
  private readonly asyncConnectorClient: AsyncConnectorClientResolver | undefined;
  private readonly connectorClient: ConnectorClientResolver | undefined;
  private readonly sendDirect: ScheduledMessageServiceOptions['sendDirect'];
  private readonly now: () => number;
  private readonly pollIntervalMs: number;
  private records: ScheduledMessageRecord[] = [];
  private timer: NodeJS.Timeout | undefined;
  private tickInFlight: Promise<number> | undefined;
  private readonly closeAbort = new AbortController();
  private closed = false;

  constructor(options: ScheduledMessageServiceOptions = {}) {
    this.snapshotFile = options.snapshotFile;
    this.asyncConnectorClient = options.asyncConnectorClient;
    this.connectorClient = options.connectorClient;
    this.sendDirect = options.sendDirect;
    this.now = options.now ?? Date.now;
    this.pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
    this.load();
    if (this.pollIntervalMs > 0) {
      this.timer = setInterval(() => {
        if (this.closed) return;
        void this.tickDue().catch(() => undefined);
      }, this.pollIntervalMs);
      this.timer.unref?.();
    }
  }

  private load(): void {
    if (!this.snapshotFile || !existsSync(this.snapshotFile)) return;
    try {
      const parsed = JSON.parse(readFileSync(this.snapshotFile, 'utf8')) as Partial<PersistedScheduledMessagesFile>;
      if (!parsed || !Array.isArray(parsed.records)) return;
      const now = this.now();
      let recovered = false;
      this.records = parsed.records
        .filter((item): item is ScheduledMessageRecord =>
          Boolean(item && typeof item.id === 'string' && typeof item.ownerUserId === 'string'
            && typeof item.sessionKey === 'string' && typeof item.text === 'string'
            && typeof item.sendAt === 'number'),
        )
        .map(item => {
          if (item.status === 'sending') {
            recovered = true;
            return { ...item, status: 'pending' as const, updatedAt: now };
          }
          return item;
        })
        .slice(-MAX_TOTAL_RECORDS);
      if (recovered) this.persist();
    } catch {
      this.records = [];
    }
  }

  private persist(): void {
    if (!this.snapshotFile) return;
    try {
      mkdirSync(dirname(this.snapshotFile), { recursive: true, mode: 0o700 });
      const tmp = `${this.snapshotFile}.${randomUUID()}.tmp`;
      const payload: PersistedScheduledMessagesFile = { version: 1, records: this.records };
      writeFileSync(tmp, JSON.stringify(payload, null, 2), { mode: 0o600 });
      durableRenameSync(tmp, this.snapshotFile);
    } catch {
      /* Best-effort durable persistence */
    }
  }

  private prune(): void {
    if (this.records.length <= MAX_TOTAL_RECORDS) return;
    const active = this.records.filter(r => r.status === 'pending' || r.status === 'sending');
    const finished = this.records
      .filter(r => r.status !== 'pending' && r.status !== 'sending')
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .slice(0, Math.max(0, MAX_TOTAL_RECORDS - active.length));
    this.records = [...active, ...finished].sort((a, b) => a.sendAt - b.sendAt);
  }

  list(ownerUserId: string, sessionKey?: string): ScheduledMessageRecord[] {
    return this.records
      .filter(r => r.ownerUserId === ownerUserId && (!sessionKey || r.sessionKey === sessionKey))
      .sort((a, b) => a.sendAt - b.sendAt)
      .map(r => ({ ...r }));
  }

  create(ownerUserId: string, sessionKey: string, input: CreateScheduledMessageInput): ScheduledMessageRecord {
    if (!decodeHubSessionId(sessionKey)) {
      throw new ScheduledMessageError(400, 'invalid_session_key', 'Invalid session key');
    }
    const pendingCount = this.records.filter(
      r => r.ownerUserId === ownerUserId && (r.status === 'pending' || r.status === 'sending'),
    ).length;
    if (pendingCount >= MAX_PENDING_PER_USER) {
      throw new ScheduledMessageError(429, 'scheduled_message_limit_reached', 'Too many pending scheduled messages');
    }
    const now = this.now();
    const record: ScheduledMessageRecord = {
      id: randomUUID(),
      ownerUserId,
      sessionKey,
      text: input.text,
      deliveryMode: input.deliveryMode ?? 'web-only',
      sendAt: input.sendAt,
      ...(input.sourceLabel ? { sourceLabel: input.sourceLabel } : {}),
      status: 'pending',
      attempts: 0,
      createdAt: now,
      updatedAt: now,
    };
    this.records.push(record);
    this.prune();
    this.persist();
    if (record.sendAt <= now) {
      void this.tickDue().catch(() => undefined);
    }
    return { ...record };
  }

  cancel(ownerUserId: string, sessionKey: string, id: string): ScheduledMessageRecord {
    const idx = this.records.findIndex(
      r => r.id === id && r.ownerUserId === ownerUserId && r.sessionKey === sessionKey,
    );
    if (idx === -1) {
      throw new ScheduledMessageError(404, 'scheduled_message_not_found', 'Scheduled message not found');
    }
    const existing = this.records[idx]!;
    if (existing.status !== 'pending') {
      throw new ScheduledMessageError(409, 'scheduled_message_not_pending', 'Scheduled message is no longer pending');
    }
    const updated: ScheduledMessageRecord = {
      ...existing,
      status: 'cancelled',
      updatedAt: this.now(),
    };
    this.records[idx] = updated;
    this.persist();
    return { ...updated };
  }

  async sendNow(ownerUserId: string, sessionKey: string, id: string, request?: Request): Promise<ScheduledMessageRecord> {
    const idx = this.records.findIndex(
      r => r.id === id && r.ownerUserId === ownerUserId && r.sessionKey === sessionKey,
    );
    if (idx === -1) {
      throw new ScheduledMessageError(404, 'scheduled_message_not_found', 'Scheduled message not found');
    }
    const existing = this.records[idx]!;
    if (existing.status !== 'pending') {
      throw new ScheduledMessageError(409, 'scheduled_message_not_pending', 'Scheduled message is no longer pending');
    }
    return this.deliverRecord(existing.id, request);
  }

  async tickDue(): Promise<number> {
    if (this.closed) return 0;
    if (this.tickInFlight) return this.tickInFlight;
    const run = (async () => {
      const now = this.now();
      const dueIds = this.records
        .filter(r => r.status === 'pending' && r.sendAt <= now)
        .sort((a, b) => a.sendAt - b.sendAt)
        .map(r => r.id);
      let delivered = 0;
      for (const id of dueIds) {
        if (this.closed) break;
        const result = await this.deliverRecord(id).catch(() => undefined);
        if (result?.status === 'sent') delivered += 1;
      }
      return delivered;
    })().finally(() => {
      if (this.tickInFlight === run) this.tickInFlight = undefined;
    });
    this.tickInFlight = run;
    return run;
  }

  private async resolveClient(ownerUserId: string, connectionId: string, request?: Request): Promise<ConnectorSendClient> {
    if (this.asyncConnectorClient && request) {
      return this.asyncConnectorClient(request, connectionId, { expectedUserId: ownerUserId });
    }
    if (this.connectorClient) {
      return this.connectorClient(connectionId, false, ownerUserId);
    }
    throw new ScheduledMessageError(503, 'connector_transport_unavailable', 'Connector transport unavailable');
  }

  private async deliverRecord(id: string, request?: Request): Promise<ScheduledMessageRecord> {
    const idx = this.records.findIndex(r => r.id === id);
    if (idx === -1) {
      throw new ScheduledMessageError(404, 'scheduled_message_not_found', 'Scheduled message not found');
    }
    const target = this.records[idx]!;
    if (target.status !== 'pending') return { ...target };

    const startedAt = this.now();
    target.status = 'sending';
    target.attempts += 1;
    target.updatedAt = startedAt;
    delete target.error;
    this.persist();

    const timeoutSignal = AbortSignal.timeout(DELIVERY_TIMEOUT_MS);
    const signal = AbortSignal.any([this.closeAbort.signal, timeoutSignal]);
    try {
      let status: number;
      let errText: string | undefined;
      if (this.sendDirect) {
        const res = await this.sendDirect({ ...target }, signal);
        status = res.status;
        errText = res.error;
      } else {
        const decoded = decodeHubSessionId(target.sessionKey);
        if (!decoded) {
          status = 400;
          errText = 'Invalid session key';
        } else {
          const client = await this.resolveClient(target.ownerUserId, decoded.connectionId, request);
          const idempotencyKey = `sched:${target.id}`;
          const res = await client.jsonResponse<Record<string, unknown>>(
            `/sessions/${encodeURIComponent(decoded.remoteSessionKey)}/messages`,
            {
              method: 'POST',
              signal,
              headers: {
                'content-type': 'application/json',
                'idempotency-key': idempotencyKey,
              },
              body: JSON.stringify({
                message: target.text,
                deliveryMode: target.deliveryMode,
                idempotencyKey,
              }),
            },
          );
          status = res.status;
          if (status >= 400 && res.body && typeof res.body === 'object' && typeof res.body.error === 'string') {
            errText = res.body.error;
          }
        }
      }

      const finishedAt = this.now();
      if (status >= 200 && status < 300) {
        target.status = 'sent';
        target.sentAt = finishedAt;
        target.updatedAt = finishedAt;
        delete target.error;
      } else if (status >= 400 && status < 500) {
        target.status = 'failed';
        target.updatedAt = finishedAt;
        target.error = errText || `HTTP ${status}`;
      } else {
        this.handleTransientFailure(target, finishedAt, errText || `HTTP ${status}`);
      }
    } catch (error) {
      const finishedAt = this.now();
      const message = error instanceof Error ? error.message : String(error);
      this.handleTransientFailure(target, finishedAt, message);
    }

    this.persist();
    return { ...target };
  }

  private handleTransientFailure(target: ScheduledMessageRecord, now: number, reason: string): void {
    target.updatedAt = now;
    if (target.attempts < MAX_DELIVERY_ATTEMPTS && !this.closed) {
      target.status = 'pending';
      target.sendAt = now + RETRY_BACKOFF_MS;
      target.error = reason;
    } else {
      target.status = 'failed';
      target.error = reason;
    }
  }

  close(): void {
    this.closed = true;
    this.closeAbort.abort();
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
  }
}
