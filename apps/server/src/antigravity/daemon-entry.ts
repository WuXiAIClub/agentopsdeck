import { antigravityConfig } from './config.js';
import { AntigravityDaemonBridge, parseAntigravityDaemonEndpoint } from './daemon-bridge.js';
import { antigravityEnvironment, verifyAntigravityEnvironment } from './environment.js';

async function main(): Promise<void> {
  const config = antigravityConfig(process.env);
  if (!config) {
    throw new Error('AOD_ANTIGRAVITY_ENABLED=true and AOD_ANTIGRAVITY_DEDICATED=true must be configured for the Antigravity daemon.');
  }
  const endpoint = parseAntigravityDaemonEndpoint(
    process.env.AOD_ANTIGRAVITY_DAEMON_SOCKET ?? config.daemonSocket,
    process.env.AOD_ANTIGRAVITY_DAEMON_URL ?? config.daemonUrl,
  );
  if (!endpoint) {
    throw new Error('Set AOD_ANTIGRAVITY_DAEMON_SOCKET (Unix socket path) or AOD_ANTIGRAVITY_DAEMON_URL (tcp://127.0.0.1:<port>) to run the Antigravity daemon.');
  }
  verifyAntigravityEnvironment(config);
  const args = config.permissionMode === 'deny'
    ? ['acp', '--sandbox', '--disable-telemetry']
    : ['acp', '--disable-telemetry'];
  const bridge = new AntigravityDaemonBridge({
    endpoint,
    command: config.command,
    args,
    cwd: config.workspace,
    env: antigravityEnvironment(config),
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
}

main().catch((error) => {
  console.error('[antigravity-daemon] Fatal error:', error instanceof Error ? error.message : String(error));
  process.exit(1);
});
