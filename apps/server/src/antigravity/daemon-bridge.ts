import {
  connectRuntimeDaemon,
  ensureDetachedRuntimeDaemon,
  formatRuntimeDaemonEndpoint,
  parseRuntimeDaemonEndpoint,
  probeRuntimeDaemonStatus,
  RuntimeDaemonBridge,
  type RuntimeDaemonBridgeOptions,
  type RuntimeDaemonClientHandle,
  type RuntimeDaemonEndpoint,
  type RuntimeDaemonStatus,
} from '../runtime/daemon-bridge.js';

export type AntigravityDaemonEndpoint = RuntimeDaemonEndpoint;
export type AntigravityDaemonClientHandle = RuntimeDaemonClientHandle;
export type AntigravityDaemonStatus = RuntimeDaemonStatus;

export function parseAntigravityDaemonEndpoint(
  rawSocket?: string,
  rawUrl?: string,
): AntigravityDaemonEndpoint | undefined {
  return parseRuntimeDaemonEndpoint(rawSocket, rawUrl, 'AOD_ANTIGRAVITY_DAEMON');
}

export function connectAntigravityDaemon(
  endpoint: AntigravityDaemonEndpoint,
  connectTimeoutMs = 5_000,
): Promise<AntigravityDaemonClientHandle> {
  return connectRuntimeDaemon(endpoint, connectTimeoutMs, 'Antigravity');
}

export async function probeAntigravityDaemon(
  endpoint: AntigravityDaemonEndpoint,
  timeoutMs = 1_500,
): Promise<boolean> {
  return Boolean(await probeRuntimeDaemonStatus(endpoint, timeoutMs));
}

export function describeAntigravityDaemonEndpoint(endpoint: AntigravityDaemonEndpoint): string {
  return endpoint.kind === 'unix'
    ? `unix://${endpoint.socketPath}`
    : formatRuntimeDaemonEndpoint(endpoint);
}

export {
  ensureDetachedRuntimeDaemon as ensureAntigravityDaemon,
  probeRuntimeDaemonStatus as probeAntigravityDaemonStatus,
};

export type AntigravityDaemonBridgeOptions = Omit<RuntimeDaemonBridgeOptions, 'runtime' | 'flushOnInitializeResult'>;

export class AntigravityDaemonBridge extends RuntimeDaemonBridge {
  constructor(options: AntigravityDaemonBridgeOptions) {
    super({ ...options, runtime: 'antigravity', flushOnInitializeResult: true });
  }
}
