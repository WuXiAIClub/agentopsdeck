# Virtual Projects & Cross-Agent A2A

**English · [简体中文](virtual-projects-and-a2a.zh-CN.md)**

AgentOpsDeck (AOD) provides **Virtual Projects** and **Seamless Cross-Agent / Cross-Connector A2A (Agent-to-Agent)** delegation so agents can work across multiple directories, operating systems, and runtimes while preserving strict runtime isolation.

## Virtual Projects (`Slots` × `Environments`)

A Virtual Project decouples logical workspace structure from physical machine paths by combining **Slots** (named logical roots) with **Environments** (per-host or per-Connector bindings):

- **Slots × Environments**: Each slot (for example, `app`, `infra`, or `docs`) maps to a concrete directory on a target Connector/environment. For example:
  - Linux build host: `/srv/repos/app`
  - Linux sandbox environment: `/opt/workspaces/app`
  - Windows workstation: `C:\Work\app`
- **Cross-OS Path Translation (`project://<slotId>/<rel>`)**: Agents and tools reference files using canonical `project://<slotId>/<rel>` URIs. AOD resolves each URI to the target environment's native path and separators at runtime, avoiding hardcoded OS-specific paths in prompts or tool calls.
- **Private `HOME` Isolation Unchanged**: Virtual Projects do not merge or relax agent runtime isolation. Each connector/session keeps its existing private `HOME`, credentials, and sandbox boundaries.
- **Multi-Root File Tree & Runtime `cwd`/Companion Directories**: The workspace file tree displays all bound slots as roots. At session launch or delegation, AOD sets the runtime `cwd` to the primary slot and mounts/passes companion slot directories so agents can navigate the full project cleanly.

## Seamless Cross-Agent / Cross-Connector A2A

Within a Virtual Project, agents can discover peer agents and delegate bounded subtasks across different Connectors and runtimes using four A2A tools:

| Tool | Purpose |
| --- | --- |
| `aod_project_peers` | Discover available peer agents/connectors bound to the current Virtual Project, along with their capabilities and permission tier. |
| `aod_delegate_task` | Delegate a subtask to a peer agent, optionally attaching a bounded context bundle. |
| `aod_send_subagent_input` | Send follow-up input, clarifications, or approval decisions to an active delegated subagent. |
| `aod_manage_subagent` | Inspect status, cancel, promote, or settle a delegated subagent run. |

### Loopback Lease Security

Delegated A2A calls flow through the loopback endpoint `/api/workspace-agent/v1/a2a` using short-lived, scoped leases. Leases bind the caller session, target peer, Virtual Project scope, and permitted action tier so agents cannot invoke arbitrary Hub endpoints or escalate privileges outside the delegation.

### Three-Tier Permission Model

Every A2A delegation runs under one of three explicit permission tiers:

| Tier | Capabilities |
| --- | --- |
| `read-only` | Inspect files, search code, and analyze state without mutating the workspace. |
| `workspace-auto` | Read and modify files inside the bound Virtual Project slots, while bubbling sensitive/external actions for approval. |
| `full-auto` | Execute workspace and runtime operations autonomously within the connector's configured safety bounds. |

### Dual-Mode Settlement & `outcome_unknown` Non-Replay Guarantee

- **Dual-Mode Inline / Wakeup Settlement**: Fast subtasks can settle **inline** within the caller's turn. Longer-running subtasks return immediately and settle asynchronously via **wakeup** notification when the subagent completes, fails, or needs input.
- **`outcome_unknown` Non-Replay Guarantee**: If a transport drop, timeout, or restart occurs after a side-effecting delegation is dispatched and the final outcome cannot be verified, AOD records the task as `outcome_unknown` and **never automatically replays** it. Operators or the parent agent can inspect the state explicitly before deciding whether to retry.

### Bounded `staging` / `slot_overlay` Bundles

When delegating across environments that do not share a filesystem, AOD transfers context using bounded `staging` or `slot_overlay` bundles capped at **64 MiB** and **2000 files** per transfer. Bundles exclude private `HOME` data and unapproved secrets, keeping cross-host delegation predictable and safe.

## Backend Transactional Handover & UI Controls

### Transactional Handover

To transfer an active session cleanly between runtimes, environments, or ownership contexts without losing consistency, AOD exposes:

`POST /api/hub/v1/sessions/:hubSessionId/handover`

The handover executes transactionally so message history, Virtual Project slot bindings, and active state transition atomically—or roll back cleanly on failure.

### Web UI Controls

- **Ephemeral Subagent Sidebar Hiding**: Short-lived delegated subagents are hidden from the top-level sidebar by default to keep navigation focused on primary sessions.
- **Badges**: Parent and subagent panes display status and delegation badges indicating active, waiting, or `outcome_unknown` runs.
- **Approval Bubbling**: When a delegated subagent encounters a permission gate, the approval prompt bubbles up to the parent session and operator UI.
- **Promote to Persistent Session**: Any ephemeral subagent run can be promoted into a standalone, persistent session in the sidebar for continued interactive work.
- **Progressive Project Selector**: The session creation and workspace toolbar provide a progressive Project selector that starts with the active Virtual Project and lets you expand into slot mappings and environment bindings on demand.

## Relationship to Session Orchestration

Virtual Projects & A2A complement—rather than replace—the long-lived multi-role **Session Orchestration** stage documented in [Session orchestration](orchestration.md):

| Dimension | Virtual Projects & A2A | Session Orchestration |
| --- | --- | --- |
| Lifecycle | Ephemeral, on-demand task delegation | Long-lived multi-session group in a layout |
| Coordination | Peer tools (`aod_delegate_task`, etc.) over loopback lease | Hub-level `moderator` / `worker` / `reviewer` / `observer` roles & directive protocol |
| Primary Goal | Seamless cross-OS/cross-connector subtask execution and handover | Persistent multi-role workflow governance, topology overlay, and emergency stop |
