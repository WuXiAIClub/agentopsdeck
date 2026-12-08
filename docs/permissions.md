# Permissions & Connector Token Scopes

**English · [简体中文](permissions.zh-CN.md)**

AgentOpsDeck separates authority into two independent layers:

1. **Connector Token Scopes** — what a Hub (or operator) is allowed to call on a specific Connector node.
2. **Hub Roles & Node Grants** — what each Hub user is allowed to see, operate, or manage inside the Hub.

A remote feature (such as listing Antigravity models, reading machine metrics, opening a Connector terminal, or triggering remote Connector updates) only works when **both** the Hub user has permission **and** the Connector token stored for that connection includes the required scope.

---

## 1. Connector Token Scopes

All valid scopes are defined in `apps/server/src/auth/connector-token.ts` (`CONNECTOR_SCOPES`).

### Default / Bootstrap Scopes (`DEFAULT_SCOPES`)

When a Connector starts with `AOD_CONNECTOR_BOOTSTRAP_TOKEN` or creates a token without an explicit `scopes` array, the token receives **only** these 9 default scopes:

| Scope | What it allows |
| --- | --- |
| `sessions:read` | List sessions, read session state, inspect Connector capabilities |
| `sessions:create` | Create new sessions (Codex / Claude / Copilot / Antigravity / Hermes) |
| `messages:read` | Read session messages, history, attachments, skills, and token usage |
| `messages:send` | Send messages, compact/stop/recover sessions, handle interactions |
| `events:read` | Subscribe to Connector SSE event streams |
| `media:read` | List and stream media library items |
| `agents:read` | Read available Agent runtimes and catalog metadata |
| `users:read` | Read Connector-side user/grant metadata |
| `users:write` | Manage Connector-side user/grant metadata |

> **Important:** `DEFAULT_SCOPES` intentionally excludes model listing/control (`models:read`, `models:write`), remote updates (`connector:update`), machine metrics (`system:metrics:read`), local shell terminals (`terminals:use`), workspace file access (`files:read`, `files:write`), and high-privilege operations.

### Opt-in Scopes (Must Be Explicitly Granted)

To enable any capability below on a remote Connector, issue a token with the corresponding scope(s) via `POST /api/connector/v1/tokens` on that Connector, then update the connection token in the Hub.

| Scope | Required For | Notes |
| --- | --- | --- |
| `models:read` | `GET /models/*` (e.g. Antigravity / Codex / Claude model lists), Gateway status visibility | Missing this scope causes `403 Forbidden` (`missing models:read scope`) on `/api/hub/v1/connections/:id/models/antigravity` etc. |
| `models:write` | Modifying model configuration / Gateway write operations | Never included in default/bootstrap tokens |
| `queue:manage` | Managing queued messages and execution queue operations | |
| `messages:mirror` | Mirroring messages to channel-scoped external routes | |
| `connector:update` | Checking and triggering remote Connector self-updates from Hub | Also requires `AOD_CONNECTOR_UPDATE_ENABLED=true` on the Connector |
| `connector:lifecycle` | Opt-in node lifecycle authority (pause/drain/maintenance) | Never included in default/bootstrap tokens |
| `system:metrics:read` | Reading host CPU / memory / disk metrics (`Machine Metrics` panel) | Separate from `sessions:read`; never default |
| `terminals:use` | Opening interactive OS shells (`Connector Terminal` card) | Requires explicit terminal config (`AOD_TERMINALS_JSON`) + scope; never default |
| `files:read` | Reading workspace files within configured `AOD_FILE_ROOTS_JSON` | |
| `files:write` | Editing text files within configured roots | Never default/bootstrap |
| `boards:bind` | Private per-session task board tools | Never default/bootstrap |
| `boards:files` | Whole-board file storage access | Separate from `boards:bind` and `files:read` |
| `automation:manage` | Managing bounded automation rules | Never default/bootstrap |
| `issues:read` | Read-only issue provider access | Never default/bootstrap |
| `websites:read` | Read-only website snapshots | Never default/bootstrap |
| `websites:browse` | Configured website resource browsing | Not implied by `websites:read` |
| `websites:act` | Configured website write actions | Not implied by `websites:read` or `websites:browse` |
| `websites:connect` | Bidirectional configured WebSocket paths | Separate opt-in |
| `source:approve` | Operator delegation within `SOURCE_APPROVAL_ROOTS` | Not bootstrap |
| `source:approve:admin` | Connector-admin exact-file preview approval | Never default/bootstrap |
| `execution:delegate` | Delegated execution token (requires `delegationHubId` + `messages:send`) | Restricted from owner-only endpoints (token usage, skills, SDK creation) |

---

## 2. How to Provision or Upgrade a Connector Token

Connector token provisioning is an **operator-only** endpoint protected by the Connector's own `AOD_ACCESS_KEY` (or an authenticated Connector operator session), never by a normal Connector token.

### Step 1 — Issue a scoped token on the Connector host

Run on the target Connector machine (replace `<CONNECTOR_PORT>` and `<AOD_ACCESS_KEY>` from that host's config; never commit or paste secrets into chat/logs):

```bash
curl -sS -X POST "http://127.0.0.1:<CONNECTOR_PORT>/api/connector/v1/tokens" \
  -H "Authorization: Bearer <AOD_ACCESS_KEY>" \
  -H "Content-Type: application/json" \
  -d '{
    "label": "Hub full operator token",
    "scopes": [
      "sessions:read",
      "sessions:create",
      "messages:read",
      "messages:send",
      "queue:manage",
      "events:read",
      "media:read",
      "agents:read",
      "users:read",
      "users:write",
      "models:read",
      "models:write",
      "system:metrics:read",
      "connector:update"
    ]
  }'
```

Add `"terminals:use"`, `"files:read"`, `"files:write"`, `"boards:bind"`, `"boards:files"`, or `"connector:lifecycle"` only if you explicitly want the Hub to use those capabilities on that host.

### Step 2 — Update the token in the Hub

1. Open the Hub web UI → **Management / Connections** (Admin tab).
2. Select the target Connector (e.g. `mac-codex-214`).
3. Replace its stored Connector token with the newly issued token and click **Verify / Save**.
4. Confirm the verified scope list now includes the newly granted scopes (e.g. `models:read`, `connector:update`, `system:metrics:read`).

### Step 3 — Revoke the old token (optional, recommended)

List existing tokens with `GET /api/connector/v1/tokens` and revoke unused ones with `DELETE /api/connector/v1/tokens/:id`.

---

## 3. Hub Roles & Access Boundaries

Inside the Hub (`apps/server/src/hub/role-access.ts`):

- **Hub Administrator (`admin`)**: Full Hub management (users, roles, connections, global settings, self-update). Cannot demote self.
- **Hub Member (`member`)**: Access is restricted to their own connections and explicitly granted sessions/resources.
- **Connector Membership Roles** (per connection, bounded by `nodeVersion`):
  - `admin` — can manage memberships and delegated grants on that connection.
  - `developer` — can operate allowed runtimes (e.g. `codex` in `developer` mode) within grant ceilings.
  - `observer` — read-only (`sessions:read`, `messages:read`, `events:read`, `media:read`).
  - `none` — no delegated membership.

**Owner-only restrictions:** Certain endpoints (such as raw token usage exports, skill discovery, and SDK creation) require owner authority and reject `execution:delegate` tokens or delegated execution grants even if `messages:read` / `sessions:create` are present.

---

## 4. Common `403 Forbidden` Quick Lookup

| Endpoint / Symptom | Likely Cause | Fix |
| --- | --- | --- |
| `GET /api/hub/v1/connections/:id/models/antigravity` → `403` | Connector token lacks `models:read` | Issue a new token on that Connector with `models:read` and update it in Hub |
| Machine Metrics shows permission error | Connector token lacks `system:metrics:read` | Add `system:metrics:read` to the Connector token |
| Connector Terminal says not authorized | Missing `terminals:use` scope or `AOD_TERMINALS_JSON` not configured | Configure `AOD_TERMINALS_JSON` on Connector and grant `terminals:use` |
| Remote Connector update button returns `403` | Missing `connector:update` scope or `AOD_CONNECTOR_UPDATE_ENABLED` is `false` | Enable `AOD_CONNECTOR_UPDATE_ENABLED=true` and grant `connector:update` |
| `Token usage requires owner authority` (`403`) | Token has `execution:delegate` scope | Use a non-delegated owner Connector token |
