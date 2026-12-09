# Detached Runtime Daemons (Codex & Antigravity Zero-Interruption Restarts)

By default, AgentOpsDeck spawns `codex app-server` and `antigravity acp` as direct child processes over stdio. When the AOD server restarts during an upgrade, those child processes exit as well.

To keep in-flight Codex and Antigravity turns running seamlessly across AOD Hub/Web upgrades and restarts, run them inside dedicated **Detached Runtime Daemons** (`agentopsdeck-codex-daemon.service` and `agentopsdeck-antigravity-daemon.service`) that bridge NDJSON JSON-RPC over local Unix domain sockets (`0600`) or loopback TCP sockets.

## How It Works

1. **Persistent Process Ownership**: `apps/server/dist/codex/daemon-entry.js` (Codex) and `apps/server/dist/antigravity/daemon-entry.js` (Antigravity) own the underlying runtime child processes and expose local-only Unix sockets (`0600`) or loopback TCP endpoints.
2. **Client Detach Without Killing**: When `AOD_CODEX_DAEMON_SOCKET` / `AOD_CODEX_DAEMON_URL` or `AOD_ANTIGRAVITY_DAEMON_SOCKET` / `AOD_ANTIGRAVITY_DAEMON_URL` is set, AOD connects to the daemon instead of spawning its own child process. When AOD stops or restarts, it only closes its client socket — in-flight turns keep running.
3. **Handshake Caching & Bidirectional RPC Replay**: On reconnect, each daemon serves the cached `initialize` handshake response and replays both buffered notifications **and** unanswered server-initiated JSON-RPC requests (such as approval / `session/request_permission` prompts) emitted while AOD was restarting.
4. **Self-Update & UI Linkage**: When a runtime's detached daemon is connected, AOD self-update skips graceful drain and post-restart auto-resume for that runtime's active sessions, and displays a **Detached** status badge in the self-update panel.

## One-Click Setup CLI

Install and start both detached daemons (systemd `--user` on Linux or `launchd` LaunchAgents on macOS), wire the `agentopsdeck.service` drop-in (`Wants=` / `After=`), and update `~/.config/agentopsdeck/env` in one command:

```bash
pnpm aod:daemons:install
# Inspect current daemon unit/env/socket status:
pnpm aod:daemons:status
# Preview generated units without writing:
node scripts/aod-runtime-daemons.mjs --render
# Or include daemon installation during CLI update:
node scripts/aod-update.mjs --channel preview --apply --with-daemons
```

## Configuration

Set one of the following environment variables in **both** the daemon unit and the main AOD service:

```dotenv
# Recommended on Linux/macOS (owner-only 0600 Unix domain socket)
AOD_CODEX_DAEMON_SOCKET=/run/user/1000/agentopsdeck-codex.sock
AOD_ANTIGRAVITY_DAEMON_SOCKET=/run/user/1000/agentopsdeck-antigravity.sock

# Alternative loopback-only TCP endpoint (also works on Windows)
# AOD_CODEX_DAEMON_URL=tcp://127.0.0.1:19890
# AOD_ANTIGRAVITY_DAEMON_URL=tcp://127.0.0.1:19891
```

## Example `systemd --user` Unit

Save as `~/.config/systemd/user/agentopsdeck-codex-daemon.service`:

```ini
[Unit]
Description=AgentOpsDeck Detached Codex Runtime Daemon
After=network-online.target

[Service]
Type=simple
EnvironmentFile=%h/.config/agentopsdeck/env
Environment=AOD_CODEX_DAEMON_SOCKET=%t/agentopsdeck-codex.sock
ExecStart=/usr/bin/node %h/.local/share/agentopsdeck/releases/current/apps/server/dist/codex/daemon-entry.js
Restart=on-failure
RestartSec=3

[Install]
WantedBy=default.target
```

Enable and start the daemon, then point `agentopsdeck.service` to the same `AOD_CODEX_DAEMON_SOCKET`:

```bash
systemctl --user daemon-reload
systemctl --user enable --now agentopsdeck-codex-daemon.service
systemctl --user restart agentopsdeck.service
```

## Graceful Drain + Auto-Resume Synergy

- **Without Daemon**: Self-update waits in `draining` phase (`AOD_SELF_UPDATE_DRAIN_TIMEOUT_MS`, default 10 minutes) for active turns to finish; if timed out or force-restarted, interrupted sessions are persisted in `.agentopsdeck-restart-resume.json` and auto-resumed on startup.
- **With Daemon**: Hub/Web upgrades restart immediately without terminating Codex turns; on startup AOD reattaches to the same running `codex app-server` instance.
