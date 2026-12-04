import { settleCodexNativeNotification, type CodexNativeNotification, type CodexNativeNotificationResult } from '../codex/native-notification.js';
import type { ConnectorUserStore } from './connector-user-store.js';
import { validConnectorExecutionOutput } from './connector-execution-domain.js';

export type ConnectorCodexNotificationCommands = {
  codexNativeNotification: { input: CodexNativeNotification; output: CodexNativeNotificationResult };
};
export type ConnectorCodexNotificationKind = keyof ConnectorCodexNotificationCommands;
export const connectorCodexNotificationSteps = Object.freeze({ codexNativeNotification: 217 });
export const isConnectorCodexNotificationKind = (kind: string): kind is ConnectorCodexNotificationKind => Object.hasOwn(connectorCodexNotificationSteps, kind);
const fields = (v: unknown, keys: string[]): v is Record<string, any> => !!v && typeof v === 'object' && !Array.isArray(v)
  && keys.every(key => Object.hasOwn(v, key)) && Object.keys(v).length === keys.length;
const id = (v: unknown, max: number): v is string => typeof v === 'string' && !!v.trim()
  && !/[\x00-\x1f\x7f]/.test(v) && Buffer.byteLength(JSON.stringify(v)) <= max;
export function validConnectorCodexNotificationInput(_kind: ConnectorCodexNotificationKind, v: unknown): v is CodexNativeNotification {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return false;
  const required = ['sessionKey', 'connectionId', 'runId', 'kind', 'phase', 'successorItemTurnId', 'projectable', 'tool'];
  const keys = Object.keys(v);
  if (!required.every(key => Object.hasOwn(v, key))) return false;
  if (!keys.every(key => required.includes(key) || key === 'backgroundStream')) return false;
  const rec = v as Record<string, any>;
  return id(rec.sessionKey, 4096) && rec.sessionKey.startsWith('codex:')
    && (rec.connectionId === null || id(rec.connectionId, 128)) && (rec.runId === null || id(rec.runId, 512))
    && ['start', 'complete', 'turn', 'item', 'goal', 'status', 'other'].includes(rec.kind)
    && (rec.phase === null || ['running', 'completed', 'failed', 'interrupted'].includes(rec.phase))
    && (rec.kind === 'start' ? rec.phase === 'running' : rec.kind === 'complete' ? rec.phase !== 'running' : rec.phase === null)
    && (rec.successorItemTurnId === null || rec.kind === 'item' && id(rec.successorItemTurnId, 512))
    && typeof rec.projectable === 'boolean' && (rec.tool === null || rec.kind === 'item'
      && fields(rec.tool, ['id', 'event']) && id(rec.tool.id, 512) && ['started', 'completed', 'unsettled'].includes(rec.tool.event))
    && (rec.backgroundStream === undefined || (typeof rec.backgroundStream === 'boolean' && (!rec.backgroundStream || rec.kind === 'item')));
}
export function validConnectorCodexNotificationOutput(_kind: ConnectorCodexNotificationKind, v: unknown): v is CodexNativeNotificationResult {
  return fields(v, ['kind', 'invalidate', 'wake', 'execution']) && ['ignore', 'successor', 'project', 'late_tool'].includes(v.kind)
    && typeof v.invalidate === 'boolean' && typeof v.wake === 'boolean' && (!v.wake || v.kind === 'successor')
    && (v.execution === null || validConnectorExecutionOutput('codexExecutionRead', v.execution))
    && (v.kind !== 'late_tool' || !!v.execution?.runId && ['completed', 'failed', 'interrupted'].includes(v.execution.phase));
}
export function executeConnectorCodexNotification(_kind: ConnectorCodexNotificationKind, input: CodexNativeNotification,
  owner: ConnectorUserStore): CodexNativeNotificationResult {
  if (!validConnectorCodexNotificationInput(_kind, input)) throw Error('connector_storage_unavailable');
  const result = settleCodexNativeNotification(owner.codexExecutions, input);
  if (!validConnectorCodexNotificationOutput(_kind, result)) throw Error('connector_storage_unavailable');
  return result;
}
