# Session sharing and restricted creation

Standalone Connector (async mode): enable export only, with a separate publication identity and listener. Set `publication.offers` to a list of objects with `id` (fresh lowercase UUID), `binding` (recipient bindingId), `alias` (listed session), and `expires` (absolute Unix milliseconds). Deliver each ID privately to its recipient. On startup the Connector reconciles this entire list; removing an entry retires that ID on restart. Use an empty list to retire all. No creation profiles or remote administration. Configuration is not hot-reloaded.

[简体中文](federation.zh-CN.md) · [Documentation](README.md)

Each person stays on their Hub. Any local session across all runtimes (Codex, Claude Code, Antigravity, Hermes, OpenClaw) can be shared dynamically from the UI without editing JSON or restarting (permanent `hours: 0` default, or `30d`/`7d`/`24h`/`1h`); cold session histories hydrate on demand. Paired Hubs connect via **direct mTLS** or **HTTPS application-layer signed peer transport** (`/api/federation/peer/v1/*`, works directly through TLS-terminating HTTP tunnels such as Cloudflare Tunnel). A receiving Hub (`hub` or `all` role) sees incoming invitations automatically under Sessions → Shared chats, mounts accepted chats with native AOD bubbles, Markdown, tool timelines, proxied media/read-only file previews, model/thinking/rename/usage controls, and Hub/sender provenance audit logging (`federation_message_audit`). Trust the receiving Hub operator, who controls the paired client identity.

An all-in-one publisher supports two collaboration modes:
- **Native session collaboration (default when `executionProfiles` is omitted, or explicitly `allowNativeCollaboration: true`)**: Once the administrator enables collaboration (either when sending the invitation or afterwards via Manage sending), participant prompts are serialized through the federation `TurnQueue` with idempotent `commandId` receipts, optional `defaultBudget: {"payer":"host","turnsPerDay":100}` limits, and strict blocking of control slash commands (`/stop`, `/compact`, `/approve`, etc.).
- **External isolated execution (`publication.executionProfiles`)**: Optional high-isolation mode binding a specific `sessionKey` to an external Unix socket service (`id`, `generation`, `socket`, optional `budget`). Rotate `generation` when replacing a service.

For existing sessions provision an isolated service accepting JSON fields profile, generation, commandId, messageId, actorId and text at `POST /submit`. After durable admission deduplicated by commandId, return HTTP 200 with the first four fields unchanged and accepted=true. The service owns execution and reply projection. No confirmation within 3.5 seconds means unknown outcome without automatic replay. Confirmation does not prove Agent execution.

An execution profile may specify `budget: {"payer":"studio","turnsPerDay":100}`. The public payer label shares a single limit across profiles and requires a consistent limit. Each distinct admission counts once per UTC day. This measures admitted turns, not provider charges. Participants see the payer and remaining shared quota.

## Restricted creation (optional)

An administrator can invite 1–32 paired contacts to create one fresh conversation each. In Shared conversations → Creation invitations, select a profile, contacts and duration (1 or 24 hours). Paired receivers automatically see pending creation invitations in their **Incoming invitations** inbox (manual ID entry remains available as a fallback). Use the same ID to recover the mount after a refresh. An unknown outcome never triggers another creation.

Creation supports both:
- **Native runtime profiles (`publication.nativeCreationProfiles`, or auto-exposed `native-<runtime>` profiles for ready runtimes when `creationProfiles` is omitted / `allowNativeCreation: true`)**: creates real sessions on allowlisted runtimes (`codex`, `hermes`, `claude-code`, `antigravity`, `ghcp`) without exposing host paths or credentials.
- **External Unix socket workers (`publication.creationProfiles`)**: high-isolation mode with a separate OS account, private SQLite store, and dedicated Unix socket directory.

Access ends at the original deadline or revocation. Revoking does not delete the conversation or recall delivered text. Creation alone grants no execution, approval, file or account access.

New sessions default to read-only. Optionally set `AOD_ISOLATED_AGENT_SOCKET` on the creation worker to a dedicated Agent's absolute Unix socket path and set `allowParticipation: true` on the matching creationProfiles entry. Administrators then enable sending per invitation. The Agent accepts profile, generation, alias, commandId, messageId and text at `POST /reply`, deduplicates by commandId, isolates context by alias and returns the first five fields unchanged with final text in text within 120 seconds. The worker confirms after storing the reply. Unknown outcomes block subsequent turns pending manual reconciliation. Never attach a personal Agent.

For each profile provision a separate unprivileged service account, private database directory and dedicated Unix socket directory. Both directories must be owned by the service account; restrict socket group access to the publishing process. Do not reuse a personal database, home or credentials. Example entry point after building:

```sh
node apps/server/dist/federation/creation-worker-main.js review v1 /var/lib/aod-review/store.sqlite /run/aod-review/worker.sock
```

Add `"creationProfiles":[{"id":"review","generation":"v1","socket":"/run/aod-review/worker.sock"}]` inside the private `publication` object. Omit this field to disable creation. Profile IDs must be unique. Change the generation when replacing an environment; old invitations become unavailable. Keep the private socket and its parent inaccessible to other accounts. A missing worker never routes requests to personal sessions.

## Mixed desktops and shared layouts

On desktop, choose Open on my desktop to place a read-only chat beside personal panes. Move, resize and save as usual. In Saved layouts → Shared layouts, administrators can publish the current arrangement (1–16 panes, up to 32 active publications per pairing), publish a revision or revoke it. The layout is visible to the paired member until revoked. It does not grant chat access. Share and accept each chat separately.

Open as personal copy creates a new saved layout. Unsaved arrangements are preserved first; leave enough space within the 50-layout limit. The open menu checks for revisions every 30 seconds. Applying a revision creates another copy. Only split geometry, normalized positions and eligible references cross Hubs. Unavailable chats, imported chats and non-chat cards become empty slots; fill one with a personal chat or reopen the layout after accepting access. Revoking a layout prevents future retrieval, not use of saved geometry. Revoking the last chat grant clears the corresponding text on the next access check in every open copy.

## Pairing

Off by default. Use isolated data directories. Set `AOD_FEDERATION_ENABLED=true`, an absolute private JSON path in `AOD_FEDERATION_FILE`, and `AOD_FEDERATION_EXPORT_ENABLED=true` on the publisher or `AOD_FEDERATION_IMPORT_ENABLED=true` on the receiver. Both directions are optional. Start with `{"setup":true}` alone to show My pairing details without a listener. Exchange the receiving Hub and member IDs and publishing administrator's Connector node ID, not login keys.

Use only the applicable section on each host. Replace placeholders and use absolute paths outside the repository. Provision a separate client certificate per recipient, verify public leaf certificates out of band, and keep private keys on their original machines. The CA files must trust the opposite endpoint. For separate machines replace loopback with a restricted private listener IP and matching HTTPS origin covered by the server certificate. No URL path or trailing slash. Restrict network access to the paired host.

```json
{
  "publication": {
    "host": "127.0.0.1", "port": 9443,
    "cert": "/private/server.pem", "key": "/private/server.key", "ca": "/private/client-ca.pem",
    "recipients": [{
      "bindingId": "design", "hubId": "RECEIVER_HUB_ID", "subject": "MEMBER_ID",
      "certificate": "/private/client.pem", "sessions": { "review": "codex:SESSION_ID" }
    }]
  },
  "imports": [{
    "bindingId": "design", "nodeId": "PUBLISHER_NODE_ID", "subject": "MEMBER_ID",
    "origin": "https://127.0.0.1:9443", "certificate": "/private/server.pem",
    "cert": "/private/client.pem", "key": "/private/client.key", "ca": "/private/server-ca.pem"
  }]
}
```

Use a unique binding ID per pair and stable, non-sensitive aliases. Dynamic pairings can also be exchanged and added live without pre-sharing a central CA or restarting via **Manage pairings → Copy my pairing card** (public metadata and leaf certificate only, never private keys) and pasting the partner's card on each Hub (the publisher dynamically refreshes its mTLS trusted leaf set and the receiver strictly pins each peer's leaf fingerprint; requires `publication` listener on the publisher and `clientIdentity` or an existing `imports` TLS identity on the receiver). Invalid configuration disables sharing without blocking personal connections.

## Use and stop

In Shared chats → **Share a local chat**, an administrator filters and picks any local session (across Codex, Claude, Antigravity, Hermes, or OpenClaw), selects recipient, duration (1 hour, 24 hours or one week), and permission level (read-only or collaborate), previews what the recipient will see, and sends the invitation. The recipient sees it automatically in **Incoming invitations** and clicks **Accept** (manual invitation ID entry remains available as a fallback). Refresh status after an uncertain result; do not blindly repeat a change.

Visible chats retain the last 100 loaded messages. For local projections the browser requests incremental updates with a bounded wait of three seconds. Other sources fall back to periodic refresh. Only settled user text and final replies are eligible; tools and attachments are excluded.

Leave shared chat removes all current sources for your account. Rejoining requires a new invitation. Publishers can revoke one invitation or the listed invitations on a pairing. Check the confirmed count; other pairings are independent. Previously copied text cannot be recalled. A publisher outage beyond the five-minute lease requires a new invitation. To stop, revoke first, disable the flags and safely restart. Keep the separate federation database with its original instance; do not copy it between Hubs.
