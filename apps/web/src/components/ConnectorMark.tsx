import type { CSSProperties } from 'react';
import type { SessionSummary } from '@agentopsdeck/shared';
import { Server } from 'lucide-react';
import { sessionTone } from '../lib/session-tone';
export function connectorIdentity(session: SessionSummary): { label: string; identity: string; accent: string } {
  const address = session as SessionSummary & { envConnectionId?: string; envConnectionLabel?: string };
  const label = address.envConnectionLabel || address.envConnectionId || 'Local Connector';
  const identity = address.envConnectionId || 'local';
  const tone = sessionTone('connector:' + identity);
  return { label, identity, accent: tone.accent };
}

export function ConnectorMark({ session, compact = false }: { session: SessionSummary; compact?: boolean }) {
  const { label, identity, accent } = connectorIdentity(session);
  if (compact) {
    return <span
      className="connector-mark is-pane-badge"
      data-connector-id={identity}
      title={`Connector: ${label} · ${identity}`}
      aria-label={`Connector: ${label}`}
      style={{ '--connector-accent': accent } as CSSProperties}
    >
      <span className="connector-mark-dot" aria-hidden="true" />
      <span className="connector-mark-text">{label}</span>
    </span>;
  }
  return <span className="connector-mark" title={`Connector: ${label} · ${identity}`} aria-label={`Connector: ${label}`}>
    <span className="connector-mark-icon" style={{ color: accent }}><Server size={12} /></span>
    <span className="truncate">{label}</span>
  </span>;
}

export function SessionIdentityRow({ session }: { session: SessionSummary }) {
  const runtime = session.sessionRef?.runtimeId ?? session.source;
  const labels: Record<string, string> = { codex: 'Codex', hermes: 'Hermes', openclaw: 'OpenClaw', cc: 'CC', 'claude-code': 'CC', ghcp: 'GHCP', antigravity: 'Antigravity' };
  const label = labels[runtime ?? ''] ?? 'Agent';
  return <span className="session-identity-row">
    <ConnectorMark session={session} />
    <span className="session-runtime-label" data-runtime={runtime ?? 'agent'} aria-label={`Agent: ${label}`} title={session.agentId ? `${label} · ${session.agentId}` : label}>{label}</span>
  </span>;
}
