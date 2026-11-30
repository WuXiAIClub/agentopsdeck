import { translate, type Locale } from './i18n.js';

// Translate known protocol labels, never operator-provided error text.
const label = (text: string, locale: Locale) => translate(text, locale);

/**
 * Pure maintenance-control helpers extracted from HubConnectionsPanel.
 *
 * These operate on structural shapes compatible with the shared
 * `ConnectorUpdateStatus` / `GatewayModelSetStatus` types. They are kept
 * dependency-free (no `@agentopsdeck/shared` import) so they can be unit-tested
 * under the web test tsconfig's `rootDir` without pulling package sources in.
 */

export type UpdateStatusLike = {
  state: string;
  targetVersion?: string | undefined;
  targetRevision?: string | undefined;
  manifestSha256?: string | undefined;
  rollbackAvailable: boolean;
  restartRequired?: boolean | undefined;
  lastError?: string | undefined;
};

export type ModelSetStatusLike = {
  converged: boolean;
  missing: string[];
  restartRequired?: boolean | undefined;
};

export function compactResponseNotice(result: { status: string; message?: string }, fallback: string): string {
  if (result.status === 'compacting') return 'Compaction admitted · waiting for native confirmation';
  if (result.status === 'outcome_unknown') return 'Compact outcome unknown. It may already be running; check the session before submitting again. This request was not automatically resent.';
  return result.message || fallback;
}

export const COMPACT_NOTICE_IDLE_CLEAR_MS = 8_000;

export type CompactNoticeSessionLike = {
  status?: string;
  hasActiveRun?: boolean;
  lastActiveAt?: number;
  compactionCount?: number;
  contextSampleBasis?: string;
  runtime?: {
    phase?: string;
    operation?: string;
    turnId?: string;
  };
};

export type CompactNoticeState = {
  text: string;
  pendingConfirmation: boolean;
  runId?: string;
  startedAt: number;
  sawCompacting: boolean;
  initialCompactionCount?: number;
  initialLastActiveAt?: number;
};

const COMPACT_ACTIVE_PHASES = new Set(['starting', 'running', 'finalizing']);
const COMPACT_TERMINAL_PHASES = new Set(['completed', 'failed', 'interrupted']);

function isSessionActivelyCompacting(session: CompactNoticeSessionLike): boolean {
  const phase = session.runtime?.phase;
  const busy = phase ? COMPACT_ACTIVE_PHASES.has(phase) : Boolean(session.hasActiveRun || session.status === 'running');
  return busy && session.runtime?.operation === 'compact';
}

function isSessionBusyNonCompact(session: CompactNoticeSessionLike): boolean {
  const phase = session.runtime?.phase;
  const busy = phase ? COMPACT_ACTIVE_PHASES.has(phase) : Boolean(session.hasActiveRun || session.status === 'running');
  return busy && session.runtime?.operation !== 'compact';
}

export function createCompactNoticeState(
  result: { status: string; message?: string; runId?: string },
  fallback: string,
  session: CompactNoticeSessionLike,
  now = Date.now(),
): CompactNoticeState {
  const pendingConfirmation = result.status === 'compacting';
  return {
    text: compactResponseNotice(result, fallback),
    pendingConfirmation,
    ...(typeof result.runId === 'string' && result.runId ? { runId: result.runId } : {}),
    startedAt: now,
    sawCompacting: isSessionActivelyCompacting(session),
    ...(typeof session.compactionCount === 'number' ? { initialCompactionCount: session.compactionCount } : {}),
    ...(typeof session.lastActiveAt === 'number' ? { initialLastActiveAt: session.lastActiveAt } : {}),
  };
}

export function reconcileCompactNoticeState(
  current: CompactNoticeState | undefined,
  session: CompactNoticeSessionLike,
  now = Date.now(),
): CompactNoticeState | undefined {
  if (!current) return undefined;
  if (!current.pendingConfirmation) return current;

  const activelyCompacting = isSessionActivelyCompacting(session);
  if (activelyCompacting) {
    return current.sawCompacting ? current : { ...current, sawCompacting: true };
  }

  // If the tracked compaction run reached any terminal phase, clear the waiting banner.
  if (current.runId && session.runtime?.turnId === current.runId && session.runtime.phase && COMPACT_TERMINAL_PHASES.has(session.runtime.phase)) {
    return undefined;
  }
  // If we observed compaction running and it is no longer running, compaction has settled.
  if (current.sawCompacting) {
    return undefined;
  }
  // A newer compaction count or post-compaction context sample proves compaction completed.
  if (
    typeof session.compactionCount === 'number'
    && typeof current.initialCompactionCount === 'number'
    && session.compactionCount > current.initialCompactionCount
  ) {
    return undefined;
  }
  if (
    session.contextSampleBasis === 'post-compaction'
    && typeof session.lastActiveAt === 'number'
    && session.lastActiveAt > (current.initialLastActiveAt ?? current.startedAt)
  ) {
    return undefined;
  }
  // A new non-compact turn or completed idle turn supersedes the compaction banner.
  if (isSessionBusyNonCompact(session)) {
    return undefined;
  }
  if (
    session.runtime?.operation === 'compact'
    && session.runtime.phase
    && COMPACT_TERMINAL_PHASES.has(session.runtime.phase)
    && typeof session.lastActiveAt === 'number'
    && session.lastActiveAt >= current.startedAt
  ) {
    return undefined;
  }
  // Safety net: if fast compaction completed between SSE ticks and the session remains idle,
  // clear the waiting banner once the grace window elapses.
  if (now - current.startedAt >= COMPACT_NOTICE_IDLE_CLEAR_MS) {
    return undefined;
  }
  return current;
}

export type ConnectorUpdateApplyPayload = {
  version: string;
  revision?: string | undefined;
  manifestSha256: string;
};

export function canApplyConnectorUpdate(busy: boolean, update?: UpdateStatusLike): boolean {
  return !busy && !!update?.targetVersion && !!update.manifestSha256?.trim();
}

export function canRollbackConnectorUpdate(busy: boolean, update?: UpdateStatusLike): boolean {
  return !busy && !!update?.rollbackAvailable;
}

export function buildConnectorUpdateApplyPayload(update: UpdateStatusLike): ConnectorUpdateApplyPayload | undefined {
  const manifestSha256 = update.manifestSha256?.trim();
  if (!update.targetVersion || !manifestSha256) return undefined;
  return {
    version: update.targetVersion,
    revision: update.targetRevision,
    manifestSha256,
  };
}

export function formatModelSetStatus(model?: ModelSetStatusLike, locale: Locale = 'en'): string {
  if (!model) return label('not loaded', locale);
  return `${model.converged ? label('Converged', locale) : translate('Missing {count}', locale, { count: model.missing.length })}${model.restartRequired ? ` · ${label('restart required', locale)}` : ''}`;
}

export function formatConnectorUpdateStatus(update?: UpdateStatusLike, locale: Locale = 'en'): string {
  if (!update) return label('not loaded', locale);
  return `${label(update.state, locale)}${update.restartRequired ? ` · ${label('restart required', locale)}` : ''}${update.lastError ? ` · ${update.lastError}` : ''}`;
}
import type { ConnectorUpdateStatus } from '@agentopsdeck/shared';

export type ConnectorAdmissionStatus = {
  state: 'paused' | 'resuming' | 'released';
  boundary: 'admission_only';
  nativeQuiescent: false;
  fenceId?: string;
  resumeInterrupted?: true;
};
export type ConnectorMaintenanceResult = ConnectorUpdateStatus | ConnectorAdmissionStatus;

export function readConnectorAdmissionStatus(value: unknown): ConnectorAdmissionStatus | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const body = value as Record<string, unknown>;
  const state = body.state;
  if ((state !== 'paused' && state !== 'resuming' && state !== 'released') || body.boundary !== 'admission_only' || body.nativeQuiescent !== false
    || (body.fenceId !== undefined && (typeof body.fenceId !== 'string' || !/^[a-f0-9-]{36}$/.test(body.fenceId)))
    || (state !== 'released' && body.fenceId === undefined)
    || (body.resumeInterrupted !== undefined && (body.resumeInterrupted !== true || state !== 'paused'))) return undefined;
  return { state, boundary: 'admission_only', nativeQuiescent: false,
    ...(typeof body.fenceId === 'string' ? { fenceId: body.fenceId } : {}), ...(body.resumeInterrupted === true ? { resumeInterrupted: true } : {}) };
}

export function formatMaintenanceResult(status: ConnectorMaintenanceResult, locale: Locale = 'en'): string {
  return 'boundary' in status ? `${label(status.state, locale)} · ${label('admission only', locale)} · ${label('native idle not verified', locale)}${status.resumeInterrupted ? ` · ${label('resume interrupted; still paused', locale)}` : ''}`
    : formatConnectorUpdateStatus(status, locale);
}
