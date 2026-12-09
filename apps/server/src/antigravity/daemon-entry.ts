import { antigravityConfig } from './config.js';
import { antigravityEnvironment, verifyAntigravityEnvironment } from './environment.js';
import { parseRuntimeDaemonEndpoint, RuntimeDaemonBridge } from '../runtime/daemon-bridge.js';

async function main(): Promise<void> {
  const config = antigravityConfig(process.env);
  if (!config) {
    throw new Error('AOD_ANTIGRAVITY_ENABLED=true and Antigravity configuration are required to run the Antigravity daemon.');
  }
  const endpoint = parseRuntimeDaemonEndpoint(
    process.env.AOD_ANTIGRAVITY_DAEMON_SOCKET ?? config.daemonSocket,
    process.env.AOD_ANTIGRAVITY_DAEMON_URL ?? config.daemonUrl,
    'AOD_ANTIGRAVITY_DAEMON',
  );
  if (!endpoint) {
    throw new Error('Set AOD_ANTIGRAVITY_DAEMON_SOCKET (Unix socket or Windows named pipe) or AOD_ANTIGRAVITY_DAEMON_URL (tcp://127.0.0.1:<port>) to run the Antigravity daemon.');
  }
  verifyAntigravityEnvironment(config);
  const args = config.permissionMode === 'deny'
    ? ['acp', '--sandbox', '--disable-telemetry']
    : ['acp', '--disable-telemetry'];
  const bridge = new RuntimeDaemonBridge({
    runtime: 'antigravity',
    endpoint,
    command: config.command,
    args,
    cwd: config.workspace,
    env: antigravityEnvironment(config),
    flushOnInitializeResult: true,
  });
  await bridge.start();

  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`[antigravity-daemon] Received ${signal}; shutting down Antigravity daemon.`);
    await bridge.close();
    process.exit(0);
  };
  process.on('SIGTERM', () => { void shutdown('SIGTERM'); });
  process.on('SIGINT', () => { void shutdown('SIGINT'); });
  process.on('unhandledRejection', (reason) => {
    console.error(`[antigravity-daemon] Unhandled rejection: ${reason instanceof Error ? reason.message : String(reason)}`);
  });
  process.on('uncaughtException', (error) => {
    console.error(`[antigravity-daemon] Uncaught exception: ${error instanceof Error ? error.message : String(error)}`);
  });
}

main().catch((error) => {
  console.error('[antigravity-daemon] Fatal error:', error instanceof Error ? error.message : String(error));
  process.exit(1);
});
