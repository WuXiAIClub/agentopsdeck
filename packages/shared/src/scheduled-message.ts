import { MAX_MESSAGE_CHARS } from './message-limits.js';

export type ScheduledMessageStatus = 'pending' | 'sending' | 'sent' | 'failed' | 'cancelled';

export type ScheduledMessageDeliveryMode = 'web-only' | 'mirror';

export type ScheduledMessageRecord = {
  id: string;
  ownerUserId: string;
  sessionKey: string;
  text: string;
  deliveryMode: ScheduledMessageDeliveryMode;
  sendAt: number;
  sourceLabel?: string;
  status: ScheduledMessageStatus;
  error?: string;
  attempts: number;
  createdAt: number;
  updatedAt: number;
  sentAt?: number;
};

export type CreateScheduledMessageInput = {
  text: string;
  sendAt: number;
  deliveryMode?: ScheduledMessageDeliveryMode;
  sourceLabel?: string;
};

export const SCHEDULED_MESSAGE_MAX_HORIZON_MS = 30 * 24 * 60 * 60 * 1000;
export const SCHEDULED_MESSAGE_MAX_LABEL_CHARS = 80;

export function parseCreateScheduledMessageInput(
  raw: unknown,
  now = Date.now(),
): CreateScheduledMessageInput | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;
  const allowed = new Set(['text', 'sendAt', 'deliveryMode', 'sourceLabel']);
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) return undefined;
  }
  if (typeof obj.text !== 'string') return undefined;
  const text = obj.text;
  if (!text.trim() || text.length > MAX_MESSAGE_CHARS) return undefined;
  if (typeof obj.sendAt !== 'number' || !Number.isFinite(obj.sendAt)) return undefined;
  const sendAt = Math.round(obj.sendAt);
  if (sendAt < now - 5_000 || sendAt > now + SCHEDULED_MESSAGE_MAX_HORIZON_MS) return undefined;
  let deliveryMode: ScheduledMessageDeliveryMode | undefined;
  if (obj.deliveryMode !== undefined) {
    if (obj.deliveryMode !== 'web-only' && obj.deliveryMode !== 'mirror') return undefined;
    deliveryMode = obj.deliveryMode;
  }
  let sourceLabel: string | undefined;
  if (obj.sourceLabel !== undefined) {
    if (typeof obj.sourceLabel !== 'string') return undefined;
    const trimmed = obj.sourceLabel.trim();
    if (trimmed.length > SCHEDULED_MESSAGE_MAX_LABEL_CHARS) return undefined;
    if (trimmed) sourceLabel = trimmed;
  }
  return {
    text,
    sendAt,
    ...(deliveryMode ? { deliveryMode } : {}),
    ...(sourceLabel ? { sourceLabel } : {}),
  };
}
