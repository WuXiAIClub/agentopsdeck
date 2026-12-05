import type { SessionSummary } from '@agentopsdeck/shared';

const LIVE_SESSION_PHASES = new Set(['starting', 'running', 'waiting']);
const LIVE_SESSION_STATUSES = new Set(['running', 'busy', 'pending_subagent']);

export function isSessionActivelyRunning(session: SessionSummary): boolean {
  const phase = session.runtime?.phase;
  if (phase) return LIVE_SESSION_PHASES.has(phase);
  const status = session.status;
  return status ? LIVE_SESSION_STATUSES.has(status) : false;
}

export function shouldEmitTokenGrowthFx(params: {
  initialized: boolean;
  loading?: boolean | undefined;
  sessionActive: boolean;
  wasSessionActive: boolean;
  delta: number;
  countIncreased: boolean;
  reducedMotion: boolean;
  documentHidden: boolean;
}): boolean {
  if (!params.initialized || params.loading || params.reducedMotion || params.documentHidden) return false;
  if (params.delta <= 0 && !params.countIncreased) return false;
  return params.sessionActive || params.wasSessionActive;
}
