# Detached Codex Runtime Daemon (Zero-Interruption Restarts)

By default, AgentOpsDeck spawns `codex app-server` as a direct child process over stdio. When the AOD server restarts during an upgrade, the child process exits as well.

To keep in-flight Codex turns running seamlessly across AOD Hub/Web upgrades and restarts, you can run `codex app-server` inside a dedicated **Codex Runtime Daemon** (`agentopsdeck-codex-daemon.service`) that bridges NDJSON JSON-RPC over a local Unix domain socket (or loopback TCP socket).

## How It Works

1. **Persistent Process Ownership**: `apps/server/dist/codex/daemon-entry.js` owns the `codex app-server` child process and exposes a local-only Unix socket (`0600`) or loopback TCP endpoint.
2. **Client Detach Without Killing**: When `AOD_CODEX_DAEMON_SOCKET` or `AOD_CODEX_DAEMON_URL` is set, `CodexAppServer` connects to the daemon instead of spawning its own child process. When AOD stops or restarts, it only closes its client socket — the Codex child keeps executing in-flight turns.
3. **Handshake Caching & Event Replay**: On reconnect, the daemon serves the cached `initialize` handshake response and replays buffered notifications emitted while AOD was restarting.

## Configuration

Set one of the following environment variables in **both** the daemon unit and the main AOD service:

```dotenv
# Recommended on Linux/macOS (owner-only 0600 Unix domain socket)
AOD_CODEX_DAEMON_SOCKET=/run/user/1000/agentopsdeck-codex.sock

# Alternative loopback-only TCP endpoint (also works on Windows)
# AOD_CODEX_DAEMON_URL=tcp://127.0.0.1:19890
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
