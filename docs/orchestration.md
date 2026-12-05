# Session Orchestration (Harness on Harness)

**English · [简体中文](orchestration.zh-CN.md)**

AgentOpsDeck (AOD) supports cross-connector, cross-agent **session role configuration and multi-session orchestration**. Within a multi-pane workspace layout, you can designate one session as a **Moderator** that delegates work to **Worker**, **Reviewer**, or **Observer** sessions—even when those sessions run on different Connectors and different agent runtimes (for example, Codex, Antigravity, Claude Code, or OpenClaw).

## Architecture Overview

Orchestration runs as a **Hub-level coordination layer ("harness on harness")** on top of existing AOD sessions and Connectors:

```text
                    +-------------------------------------------+
                    |           AOD Hub (Control Plane)         |
                    |  WorkspaceOrchestrationStore & Engine     |
                    |  - Roles, policies, hop/concurrency guard |
                    |  - Task ledger, event log, report buffer  |
                    +------+--------------------+--------+------+
                           |                    |        |
             Connector A   |      Connector B   |        |  Connector C
             (e.g. Codex)  |  (e.g. Antigravity)|        |  (e.g. Claude)
             +-------------+      +-------------+        +--------------+
             | Moderator   |----->| Worker 1    |        | Worker 2     |
             | Session     |<-----| (immediate) |<-------| (immediate)  |
             +-------------+      +-------------+        +--------------+
```

Because coordination lives in the Hub and communicates through standard session message dispatch, Connectors and agent runtimes do not need custom plugins to participate.

## Roles

Each member session in an orchestration group is assigned one role:

| Role | Purpose | Capabilities |
| --- | --- | --- |
| `moderator` | Lead coordinator | Splits goals into tasks, dispatches work to workers/reviewers, receives reports, and synthesizes results. |
| `worker` | Task executor | Receives dispatched tasks, executes work in its own repo/environment, and reports completion or failure back. |
| `reviewer` | Quality gate / auditor | Reviews worker deliverables, flags defects, and reports pass/fail verdicts. |
| `observer` | Read-only participant | Receives role context and stays visible on the topology overlay without executing dispatched tasks. |

Each member also supports a `displayName`, `capabilities` tags, `maxConcurrentTasks`, optional `systemPromptAddon`, and an `enabled` toggle.

## Policies and Safety Defaults

Every orchestration group carries explicit execution guardrails:

| Policy Field | Default | Description |
| --- | --- | --- |
| `dispatchMode` | `"auto"` | Automatically dispatches queued tasks and parsed directives. Can also be set to `"manual"` (requires explicit dispatch). |
| `reportMode` | `"immediate"` | Delivers each worker's report to the Moderator as soon as that worker finishes. Also supports `"batch"` (buffers reports until all active tasks finish) and `"hybrid"`. |
| `maxHops` | `4` | Maximum delegation chain depth to prevent recursive dispatch loops. |
| `maxConcurrentDispatches` | `4` | Maximum in-flight dispatched tasks across the group. |
| `idleTimeoutSeconds` | `1800` | Soft idle window for orchestration monitoring. |
| `autoPauseOnError` | `false` | Optionally pauses the group automatically when a task fails. |
| `allowCrossConnector` | `true` | Allows dispatching across different Connectors and runtimes. |

Operators can **Pause** a group at any time (blocking new dispatches while keeping current state) or trigger **Emergency Stop** (interrupting active worker runs and halting the group).

## Universal Agent Directive Protocol

Any LLM/agent runtime can participate in orchestration using the text-based directive protocol implemented in `packages/shared/src/orchestration-protocol.ts`.

When you inject role context (`POST /api/hub/v1/workspace/orchestrations/:groupId/roles/inject`), AOD sends each enabled session a concise prompt describing its role, teammates, and the directive format.

### Dispatch Directive (Moderator -> Worker/Reviewer)

The Moderator emits an `aod-dispatch` fenced JSON block (or inline `[[aod:dispatch to="..." title="..." prompt="..."]]` directive):

````markdown
```aod-dispatch
{
  "to": "Worker-Backend",
  "title": "Implement API validation",
  "prompt": "Add request validation for POST /items and run unit tests.",
  "priority": "high"
}
```
````

`to` may match a member's `sessionId`, `displayLabel`, or specialty/role alias.

### Report Directive (Worker/Reviewer -> Moderator)

When a Worker finishes or fails a task, it emits an `aod-report` fenced JSON block (or inline `[[aod:report taskId="..." status="completed" summary="..."]]` directive):

````markdown
```aod-report
{
  "taskId": "<task-id>",
  "status": "completed",
  "summary": "Added Zod schema validation and verified 14 passing unit tests."
}
```
````

`status` accepts `"completed"` (or `"done"` / `"ok"` / `"success"`) and `"failed"` (or `"error"`).

## Hub REST API

All orchestration endpoints live under `/api/hub/v1/workspace/orchestrations`:

| Method | Path | Purpose |
| --- | --- | --- |
| `GET` | `/api/hub/v1/workspace/orchestrations` | List orchestration groups (optional `?layoutId=` filter). |
| `POST` | `/api/hub/v1/workspace/orchestrations` | Create a new orchestration group. |
| `GET` | `/api/hub/v1/workspace/orchestrations/:groupId` | Fetch group details, members, and active summary. |
| `PATCH` | `/api/hub/v1/workspace/orchestrations/:groupId` | Update group name, description, or policy settings. |
| `DELETE` | `/api/hub/v1/workspace/orchestrations/:groupId` | Delete an orchestration group. |
| `POST` | `/api/hub/v1/workspace/orchestrations/:groupId/state` | Transition group state (`start`, `pause`, `resume`, `stop`; `stop` acts as emergency stop, cancelling active tasks and interrupting running workers). |
| `PUT` | `/api/hub/v1/workspace/orchestrations/:groupId/members` | Add or update a session member and its role. |
| `DELETE` | `/api/hub/v1/workspace/orchestrations/:groupId/members/:sessionId` | Remove a member from the group. |
| `GET` | `/api/hub/v1/workspace/orchestrations/:groupId/tasks` | List tasks (optional `?status=` filter). |
| `POST` | `/api/hub/v1/workspace/orchestrations/:groupId/tasks` | Create a task (auto-dispatches when `dispatchMode === "auto"` and group is active). |
| `PATCH` | `/api/hub/v1/workspace/orchestrations/:groupId/tasks/:taskId` | Update task metadata or status. |
| `POST` | `/api/hub/v1/workspace/orchestrations/:groupId/tasks/:taskId/dispatch` | Manually dispatch a pending task. |
| `POST` | `/api/hub/v1/workspace/orchestrations/:groupId/tasks/:taskId/report` | Record a worker completion/failure report and trigger Moderator notification. |
| `GET` | `/api/hub/v1/workspace/orchestrations/:groupId/events` | Fetch orchestration event history. |
| `POST` | `/api/hub/v1/workspace/orchestrations/:groupId/roles/inject` | Inject role prompts into all enabled members (or a single `sessionId`). |
| `POST` | `/api/hub/v1/workspace/orchestrations/:groupId/directives/ingest` | Parse `aod-dispatch` / `aod-report` directives from a session message and execute them. |

## Web UI Controls and Canvas Topology Overlay

1. **Orchestration Drawer**: Open from the workspace toolbar to create/select a group, assign roles to panes in the current layout, adjust policy defaults (`auto` / `manual`, `immediate` / `batch` / `hybrid`, hop & concurrency caps), inject role prompts, dispatch tasks, or trigger Pause / Emergency Stop.
2. **Pane Role Badges**: Each participating session pane displays a color-coded role badge (Moderator, Worker, Reviewer, Observer) in its header.
3. **Live Canvas Topology Overlay**: Toggle the topology overlay from the workspace toolbar (`workspace-orchestration-overlay-toggle`) to visualize directional cubic-bezier edges between the Moderator and assigned sessions, with animated flow beams for active dispatches/reports and midpoint status chips. Animations automatically respect `prefers-reduced-motion`.
