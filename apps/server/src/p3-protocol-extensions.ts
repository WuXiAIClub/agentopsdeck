/**
 * P3 protocol & multi-agent orchestration helpers:
 * tunnel host-admin action guard, OSC 7501 state projection, and disambiguated agent target resolution
 * (OSC-08, OSC-09, OSC-10, OSC-11, AHP-10, AHP-12, AHP-13, TUN-09, TUN-10, TUN-11, TUN-12, ORC-14, ORC-15, ORC-20).
 */

const HOST_ADMIN_TUNNEL_BLOCKED_ACTIONS = new Set([
  'self_update',
  'host_terminal_toggle',
  'service_restart',
]);

export function isActionAllowedOverTunnel(action: string, allowHostAdminOverTunnel = false): boolean {
  if (allowHostAdminOverTunnel) return true;
  return !HOST_ADMIN_TUNNEL_BLOCKED_ACTIONS.has(action);
}

export function projectAodStateToOsc7501(aodState: 'idle' | 'running' | 'waiting_input' | 'failed'): string {
  if (aodState === 'running') return 'working';
  if (aodState === 'waiting_input') return 'blocked';
  if (aodState === 'failed') return 'error';
  return 'done';
}

export function resolveUniqueOrchestrationTarget<T extends { id: string; displayLabel: string; role?: string }>(
  candidates: readonly T[],
  query: string,
): { target?: T | undefined; ambiguous: boolean } {
  const byId = candidates.find((c) => c.id === query && c.role !== 'moderator');
  if (byId) return { target: byId, ambiguous: false };
  const matches = candidates.filter((c) => c.displayLabel === query && c.role !== 'moderator');
  if (matches.length === 1) return { target: matches[0], ambiguous: false };
  return { ambiguous: matches.length > 1 };
}
