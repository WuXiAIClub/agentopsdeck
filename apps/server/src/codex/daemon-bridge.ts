import {
  connectRuntimeDaemon,
  ensureDetachedRuntimeDaemon,
  parseRuntimeDaemonEndpoint,
  probeRuntimeDaemonStatus,
  RuntimeDaemonBridge,
  type RuntimeDaemonBridgeOptions,
  type RuntimeDaemonClientHandle,
  type RuntimeDaemonEndpoint,
  type RuntimeDaemonStatus,
} from '../runtime/daemon-bridge.js';

export type CodexDaemonEndpoint = RuntimeDaemonEndpoint;
export type CodexDaemonClientHandle = RuntimeDaemonClientHandle;
export type CodexDaemonStatus = RuntimeDaemonStatus;

export function parseCodexDaemonEndpoint(rawSocket?: string, rawUrl?: string): CodexDaemonEndpoint | undefined {
  return parseRuntimeDaemonEndpoint(rawSocket, rawUrl, 'AOD_CODEX_DAEMON');
}

export function connectCodexDaemon(
  endpoint: CodexDaemonEndpoint,
  connectTimeoutMs = 5_000,
): Promise<CodexDaemonClientHandle> {
  return connectRuntimeDaemon(endpoint, connectTimeoutMs, 'Codex');
}

export { ensureDetachedRuntimeDaemon as ensureCodexDaemon, probeRuntimeDaemonStatus as probeCodexDaemonStatus };

export type CodexDaemonBridgeOptions = Omit<RuntimeDaemonBridgeOptions, 'runtime'>;

export class CodexDaemonBridge extends RuntimeDaemonBridge {
  constructor(options: CodexDaemonBridgeOptions) {
    super({ ...options, runtime: 'codex' });
  }
}
