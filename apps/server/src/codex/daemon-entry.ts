import { loadConfig } from '../config.js';
import { prepareExecutionHome } from '../execution/private-environment.js';
import { readPrivateCodexHomeEnv } from './app-server.js';
import { CodexDaemonBridge, parseCodexDaemonEndpoint } from './daemon-bridge.js';

async function main(): Promise<void> {
  const config = loadConfig(process.env);
  const endpoint = parseCodexDaemonEndpoint(
    process.env.AOD_CODEX_DAEMON_SOCKET ?? config.codex.daemonSocket,
    process.env.AOD_CODEX_DAEMON_URL ?? config.codex.daemonUrl,
  );
  if (!endpoint) {
    throw new Error('Set AOD_CODEX_DAEMON_SOCKET (Unix socket path) or AOD_CODEX_DAEMON_URL (tcp://127.0.0.1:<port>) to run the Codex daemon.');
  }
  if (!config.codex.homeDirectory) {
    throw new Error('AOD_CODEX_HOME must be configured for the Codex daemon.');
  }
  const baseEnv = prepareExecutionHome(config.codex.homeDirectory, [config.codex.defaultCwd, config.codex.command]);
  const homeEnv = readPrivateCodexHomeEnv(config.codex.homeDirectory);
  const env: NodeJS.ProcessEnv = {
    ...baseEnv,
    ...(config.codex.modelProviderEnvironment ?? {}),
    ...(homeEnv ?? {}),
    CODEX_HOME: config.codex.homeDirectory,
    NO_PROXY: 'localhost,127.0.0.1,::1',
  };
  const args = [
    '--sandbox', 'danger-full-access',
    '--ask-for-approval', config.codex.approvalPolicy,
    ...(config.codex.disableRemoteCompaction ? ['--disable', 'remote_compaction_v2'] : []),
    ...(config.codex.autoCompactTokenLimit ? ['-c', `model_auto_compact_token_limit=${config.codex.autoCompactTokenLimit}`] : []),
    'app-server',
  ];
  const bridge = new CodexDaemonBridge({
    endpoint,
    command: config.codex.command,
    args,
    cwd: config.codex.defaultCwd,
    env,
  });
  await bridge.start();

  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`[codex-daemon] Received ${signal}; shutting down Codex daemon.`);
    await bridge.close();
    process.exit(0);
  };
  process.on('SIGTERM', () => { void shutdown('SIGTERM'); });
  process.on('SIGINT', () => { void shutdown('SIGINT'); });
  process.on('unhandledRejection', (reason) => {
    console.error(`[codex-daemon] Unhandled rejection: ${reason instanceof Error ? reason.message : String(reason)}`);
  });
  process.on('uncaughtException', (error) => {
    console.error(`[codex-daemon] Uncaught exception: ${error instanceof Error ? error.message : String(error)}`);
  });
}

main().catch((error) => {
  console.error('[codex-daemon] Fatal error:', error instanceof Error ? error.message : String(error));
  process.exit(1);
});
