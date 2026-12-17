# Read-only session sharing

[简体中文](federation.zh-CN.md) · [Documentation](README.md)

Each person stays on their Hub. A trusted all-in-one publisher exposes only explicitly listed local Codex sessions. A receiving Hub (hub or all role) mounts text under Sessions → Shared chats. There is no remote execution, file access or automatic export of other Connectors. Past and future conversation text can itself contain sensitive data; review before sharing. Trust the receiving Hub operator, who controls the paired client identity.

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

Use a unique binding ID per pair and stable, non-sensitive aliases. Never reuse a binding for a new recipient or reassign an alias to another session. Reload via a planned safe restart. Invalid configuration disables sharing without blocking personal connections.

## Use and stop

Open the conversation locally to prepare its history. In Shared chats an administrator selects the recipient, alias and duration (1 hour, 24 hours or one week), then creates an invitation. Send its ID privately. The designated member selects the paired source and accepts on their own Hub. Refresh status after an uncertain result; do not blindly repeat a change.

The visible transcript checks every five seconds and retains the latest 100 loaded messages. Only settled user text and final replies are eligible; tools and attachments are excluded. Revoke in the publisher's list to deny further reads. Previously copied text cannot be recalled. A publisher outage beyond the five-minute lease requires a new invitation. To stop, revoke first, disable the flags and safely restart. Keep the separate federation database with its original instance; do not copy it between Hubs.
