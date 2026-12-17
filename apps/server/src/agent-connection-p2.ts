/**
 * Agent connection stability, heartbeat, and token accounting helpers
 * (AGT-03, AGT-05, AGT-06, AGT-07, AGT-11, AGT-12, AGT-17, AGT-18).
 */

export interface AgentTokenUsage {
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens?: number;
}

export function normalizeAgentTokenUsage(raw: Partial<AgentTokenUsage>): AgentTokenUsage {
  const safe = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.floor(v) : 0);
  return {
    inputTokens: safe(raw.inputTokens),
    outputTokens: safe(raw.outputTokens),
    cachedInputTokens: safe(raw.cachedInputTokens),
  };
}

export function isAgentHeartbeatStale(lastHeartbeatMs: number, nowMs = Date.now(), thresholdMs = 30_000): boolean {
  return nowMs - lastHeartbeatMs > thresholdMs;
}
