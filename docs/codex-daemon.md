# Detached Runtime Daemons & Zero-Interruption Restarts (Codex / Antigravity / GHCP / Claude Code)

By default, AgentOpsDeck spawns agent runtimes as direct child processes. When the AOD server restarts during an upgrade, in-flight turns are protected by two complementary mechanisms across **Linux, macOS (`darwin`), and Windows (`win32`)**:

1. **Detached Runtime Daemons** (**Codex** & **Antigravity**): Long-lived NDJSON JSON-RPC daemons keep `codex app-server` and `antigravity acp` running while AOD restarts, with bidirectional RPC buffering (notifications, server requests/approvals, and in-flight responses).
2. **Graceful Drain + Restart-Resume Ledger** (**GHCP / Copilot** & **Claude Code**, plus Codex/Antigravity when daemon mode is off): Self-update drains active turns and automatically resumes interrupted sessions after restart across Linux, macOS, and Windows.

## How It Works

1. **Persistent Process Ownership**: `apps/server/dist/codex/daemon-entry.js` and `apps/server/dist/antigravity/daemon-entry.js` own the child process and expose a local-only endpoint:
   - **Linux / macOS**: owner-only `0600` Unix domain socket (e.g. `/run/user/1000/agentopsdeck-codex.sock` or `/tmp/agentopsdeck-codex.sock`)
   - **Windows**: Windows Named Pipe (`\\.\pipe\agentopsdeck-codex`) or loopback TCP (`tcp://127.0.0.1:19890`)
2. **One-Click Auto-Start**: Set `AOD_RUNTIME_DAEMON_AUTO_START=true` (or per-runtime `AOD_CODEX_DAEMON_AUTO_START=true` / `AOD_ANTIGRAVITY_DAEMON_AUTO_START=true`) so AOD automatically probes and launches the detached daemon on startup — no separate service unit required.
3. **Bidirectional RPC Buffering**: While AOD is restarting, the daemon buffers notifications, server-to-client requests (such as approval prompts), and in-flight responses, replaying them cleanly after reconnect.
4. **UI Status Linkage**: The Self-Update panel displays per-runtime restart protection badges (`Daemon (auto-start)`, `Detached daemon`, or `Drain & auto-resume`).

## Configuration

Set the endpoint variables in the AOD environment (and in the daemon service unit if you run daemons separately):

```dotenv
# Optional: automatically launch detached daemons when AOD starts
AOD_RUNTIME_DAEMON_AUTO_START=true

# Codex detached daemon
# Recommended on Linux/macOS (owner-only 0600 Unix domain socket)
AOD_CODEX_DAEMON_SOCKET=/run/user/1000/agentopsdeck-codex.sock
# Windows Named Pipe or loopback TCP alternative:
# AOD_CODEX_DAEMON_SOCKET=\\.\pipe\agentopsdeck-codex
# AOD_CODEX_DAEMON_URL=tcp://127.0.0.1:19890

# Antigravity detached daemon
AOD_ANTIGRAVITY_DAEMON_SOCKET=/run/user/1000/agentopsdeck-antigravity.sock
# Windows Named Pipe or loopback TCP alternative:
# AOD_ANTIGRAVITY_DAEMON_SOCKET=\\.\pipe\agentopsdeck-antigravity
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
- **With Daemon**: Hub/Web upgrades restart immediately without terminating Codex or Antigravity turns; on startup AOD reattaches to the running daemon instances.
- **Cross-Platform Service Restart**: Self-update automatically uses `systemctl --user restart` on Linux, `launchctl kickstart -k gui/<uid>/<label>` on macOS, and `Restart-Service` / `schtasks` on Windows (with directory junctions on Windows for release pointer swaps).
