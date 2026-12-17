/**
 * Shared Wire DTO contracts unified across server and web clients (TYP-07).
 * Keeps API response envelopes, pagination, and health/status payloads
 * strictly typed from a single source of truth.
 */

export interface WireErrorEnvelope {
  error: string;
  code?: string;
  details?: Record<string, unknown>;
  requestId?: string;
}

export interface WireOkEnvelope<T = Record<string, unknown>> {
  ok: true;
  data?: T;
}

export interface WirePaginationMeta {
  total: number;
  offset: number;
  limit: number;
  hasMore: boolean;
  nextOffset?: number;
}

export interface WirePaginatedResponse<T> {
  items: T[];
  page: WirePaginationMeta;
}

export type WireHealthStatus = 'ok' | 'degraded' | 'error';

export interface WireHealthPayload {
  status: WireHealthStatus;
  version: string;
  uptimeSec: number;
  timestamp: string;
}

export function isWireErrorEnvelope(value: unknown): value is WireErrorEnvelope {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as WireErrorEnvelope).error === 'string' &&
    (value as WireErrorEnvelope).error.length > 0
  );
}
