# Changelog

**English · [简体中文](CHANGELOG.zh-CN.md)**

All notable changes to AgentOpsDeck are documented in this file following the weekly Friday release train (`1.0.0 -> 1.0.1 -> 1.0.2`, with `MINOR` bumps for major feature milestones — see [Release Process](docs/release-process.md)).

## [Unreleased]

## [1.0.10] - 2026-12-29

### Upgrade Notes

- Backward-compatible release from `1.0.0`–`1.0.9`. Replace the release archive (all `shared`, `server`, and `web` artifacts together so client and server `AGENTOPSDECK_BUILD.revision` match) and restart Hub / Connector services; keep the previous release directory for instant rollback.
- No new required environment variables. Safe UI restart reuses `AOD_SELF_UPDATE_SYSTEMD_UNIT` and existing drain/auto-resume guards; auto-update `git`/`pnpm` commands now automatically inherit configured proxy and CA environment variables (`HTTP_PROXY`, `HTTPS_PROXY`, `ALL_PROXY`, `NO_PROXY`, `GIT_SSL_CAINFO`, `SSL_CERT_FILE`, `SSL_CERT_DIR`, `NODE_EXTRA_CA_CERTS`).

### Highlights

- **Safe Hub & Connector Restart from Control Plane + Auto-Update Proxy Support**: Added `AodSelfUpdateService.startRestart()` with graceful drain, optional auto-resume ledger, and stale-`targetCommit` cleanup, exposed via `POST /api/system/update/restart`, `POST /api/connector/v1/self-update/restart`, and Hub → Connector proxy control (`selfUpdateRestart`), with **Restart Hub** / **Restart Connector** buttons and draining/force-restart controls in `AodSelfUpdatePanel` and `NodeDetailWorkbench`. Fixed proxy-environment `git` pull failures by forwarding proxy and CA env vars through `filteredCommandEnv()` while continuing to strip secrets (#379).
- **Cross-Hub Multi-Session Parity, Input Map & Native Stage Toolbar**: Aligned federated multi-session card controls with the single-Hub native `PaneToolbarScope` / `PaneStatusControls` / top-layer `AnchoredPanel` bar and fixed SDK `thinking` rejection (#366, #368, #374); restored bottom `.session-activity-dock` (`RemoteRunStatus` + `SessionContextTokenPill`), expanded session polling signatures, added `<Mic />` voice dictation, wired `SessionInputMap` with jump/highlight, enabled local-scoped grouping/tags/colors via `LocalWorkspacePreferencesProvider`, persisted `cardConfig` changes, and added `localStorage` session/group caching for resilient disconnect fallback (#377, #378).
- **Antigravity Quota Card Compact Rings & Per-Session Tool Chain Verbosity**: Lowered minimum resize bounds in classic workspace (`96×108`) and Desktop OS mode (`112×112`), added legend-free rings-only mode with centered `5h` / `W` percentage readout, eliminated tiny-card scrollbars (#377, #378), and introduced per-session tool chain display verbosity (`Standard` / `Compact` / `Summary` / `Hidden`) synced via `ToolChainVerbosityControl` (#378).
- **Scheduled Send Top-Layer Polish, Group New Session & Codex/Antigravity Reliability**: Redesigned the scheduled message popover and queue tray using native top-layer `AnchoredPanel` (`placement="above"`) so it is never obscured by session panes (#376); enabled creating new sessions directly inside custom groups (#378); fixed multi-session card switching focus/composer-hide bugs (#378), preview approval races and streaming flash (#377), incoming-message scroll jumps (#377), Antigravity quota auto-retry crash with single-shot cancel (#365), and Codex archived-child drain `-32600` errors (#367).

### Added

- **update,web**: safe Hub/Connector restart endpoints (`POST /api/system/update/restart`, `POST /api/connector/v1/self-update/restart`, Hub proxy `selfUpdateRestart`) and management UI buttons with confirmation and force-restart-during-drain controls (#379)
- **web**: per-session `ToolChainVerbosityControl` (`standard` | `compact` | `summary` | `hidden`) persisted per `[scope, sessionKey]` for both local and remote sessions (#378)
- **web**: inline `+` button and context-menu target group support to create new sessions directly inside custom groups in `WorkspaceSessionHub` (#378)
- **web**: `localStorage`-backed cross-Hub session/group snapshot caching (`aod.fed-sessions:v1:`) with disconnect fallback and `connections` recovery retries (#378)
- **web**: `SessionInputMap`, `.session-activity-dock` (`RemoteRunStatus` + `SessionContextTokenPill`), `.newer-messages-pill`, and `<Mic />` voice dictation in cross-Hub multi-session cards (#377)
- **web**: redesigned scheduled send popover (`AnchoredPanel` top layer, `placement="above"`) and `ScheduledMessagesBar` queue tray with message preview, quota reset cards, delay presets, and dark-mode datetime picker (#376)
- **antigravity**: single-shot cancel button for active quota-recovery auto-continue waits (#365)

### Fixed

- **update**: forward `HTTP_PROXY`/`HTTPS_PROXY`/`ALL_PROXY`/`NO_PROXY` (upper & lower case), `GIT_SSL_CAINFO`, `SSL_CERT_FILE`, `SSL_CERT_DIR`, `NODE_EXTRA_CA_CERTS`, and `npm_config_*proxy` in `filteredCommandEnv()` for auto-update `git`/`pnpm` commands (#379)
- **web**: Antigravity quota card center `5h`/`W` percentages, smaller minimum pane/window sizes, rings-only compact mode, and zero scrollbars when shrunk (#377, #378)
- **web**: fix multi-session card switching leaving `data-composer-reading`/`data-composer-collapsed` stuck or focus trapped on sidebar buttons; enable `hoverFocus.move` on `sessionHub` panes (#378)
- **web**: keep Cross-Hub pairing card `Copy LAN card` / `Copy HTTPS card` buttons single-line with `whitespace-nowrap`, align refresh button, and disable HTTPS copy when `relayOrigin` is missing (#378)
- **web**: fix `SourcePreviewApprovalBar` lazy-mount subscription race and narrow-pane discovery, eliminate streaming preview card flash by defaulting `!preview` to compact chips, stabilize scroll-anchor restoration, stop `inputMapJumpId` re-scrolling on new messages, and prevent `useMessageHistory` from applying stale anchors while following bottom (#366, #377)
- **web**: align cross-Hub multi-session toolbar with native `PaneToolbarScope` / `PaneStatusControls` / `AnchoredPanel`, fix SDK `thinking` rejection, hide `FloatingShareInbox` when empty, and map `scheduled`/`waiting`/`pending`/`deferred` tool states to `Running` (#368, #374, #375, #377)
- **codex**: tolerate exact archived-child `CodexRpcError(-32600)` during drain proof and retain `loadedThreadIds` after acknowledged resume (#367)
- **antigravity,web**: prevent quota auto-retry crash on recovery, fix remote history loading, and eliminate typing layout jitter (#365)

### Dependencies

- Bump `@hono/node-server` from `2.1.11` to `2.2.0` (#371)
- Bump `lucide-react` from `1.91.0` to `1.96.0` (#370)
- Bump `dev-dependencies` group (`@types/node`, `prettier`, etc.) (#369)

**Full Changelog**: [v1.0.9...v1.0.10](https://github.com/WuXiAIClub/agentopsdeck/compare/v1.0.9...v1.0.10)

## [1.0.9] - 2026-12-28

### Upgrade Notes

- Backward-compatible release from `1.0.0`–`1.0.8`. Replace the release archive and restart Hub / Connector services; retain the previous release directory for instant rollback.
- **Cross-Hub Federation security default change**: dynamic recipient pairings now default to `allowFullProxy: false` (restricted to explicitly shared sessions and read-only views). For Hubs you own and manage together, enable **Allow full Hub proxy (owned Hubs only)** on the recipient pairing in **Control Plane → Federation Mesh** (`PATCH /api/hub/v1/federation/pairing/recipients/:binding/proxy`).
- Scheduled message queues persist atomically alongside the Hub database (`<hub-db>-scheduled-messages.json`, mode `0600`), and scheduled idle auto-update policies persist alongside Hub/Connector self-update state with no additional environment variables required.

### Highlights

- **Control Plane 2.0 & Unified Analytics Dashboard**: Rebuilt `/gateway` into a cohesive 4-tab Master-Detail control plane (**Nodes & Runtimes**, **Federation Mesh**, **Access & Security**, **Hub & System**) with URL sub-routing (`#/tab/gateway/<section>`), modal add-node/pairing wizards, and full dark-mode token alignment, then aligned `/dashboard` with the same compact header, 24-hour activity trends (Sessions / Messages / Tokens), agent/model distribution, clickable KPI filters, and truthful telemetry (#335, #336, #337, #339, #356).
- **Zero-Feature-Loss Frontend Performance Overhaul**: Eliminated the continuous GPU/CPU idle burn and ~100/s style-recalculation storm (measured at `0` style recalcs/s, `0` layouts/s, `<0.5 ms/s` idle CPU, and `0` infinite non-composited animations in Chromium CDP acceptance), dismantled the multi-second LCP boot waterfall via parallel boot chunk preloading (`StartupAuth`, `UnlockScreen`, `SessionWorkspaceView`, `WorkspaceSessionHub`, `MessageRichMarkdown`), removed artificial unlock/boot/skeleton delays, added bounded SWR caching for cross-Hub sessions, and added `name` attributes across all 47 form controls (#357, #361).
- **Scheduled Idle Auto-Update & Hub-Persisted Scheduled Message Send**: Added scheduled idle auto-update policies (`stable`/`main` or `preview`/`dev`, check cadence, idle window, clean-tree & 0-active-runs guards) for both Hub and Connectors (#358), plus Hub-persisted delayed/scheduled message send with crash recovery, idempotent delivery, retry backoff, and dynamic Antigravity 5-hour / weekly quota reset (`+1m`) composer presets across both local and cross-Hub chats (#359, #361).
- **Cross-Hub Federation Polish, Single-Card Sharing & Full-Proxy Isolation**: Enforced explicit per-recipient `allowFullProxy` opt-in while hardening peer transport (#354); added LAN mTLS + HTTPS dual-channel pairing cards (#322), floating share inbox (#323, #333), right-click **Add shared Hub card** for individual cards without cloning full layouts (#344, #346), smooth optimistic cross-Hub sending with non-aborting burst polls (#356), live trailing tool timelines and auto-scroll parity (#351, #352), 64 MiB proxied artifact downloads (#348, #349), and consolidated cross-Hub multi-file preview approval bars (#341, #350, #356).
- **Antigravity Quotas, Per-Session Weekly Budgets & 503 Stability Fix**: Scoped weekly quota reserve protection strictly to Gemini model groups (#320), added per-session Gemini weekly quota budgets with pre/post-turn delta tracking and automatic queue gating (#325, #330, #334, #355, #356), moved the Claude/GPT visibility toggle into the card toolbar and kept single-group quota cards expanded on compact heights (#328, #353), and fixed the `.58` HTTP 503 projection-conflict event storm caused by volatile `quotaWait` timestamps (#338).
- **Virtual Session Groups, Cross-Agent Handoff & Zero-Config Deliverable Downloads**: Added persistent, renameable, layout-synced virtual session groups in `SessionHub` (#315, #317, #318, #319, #329, #333), cross-agent session handoff with target runtime/connector picker (#316), and zero-config 1-hour admin temporary approval downloads for deliverable build artifacts (`.apk`, `.zip`, `.pdf`, `.tar.gz`, etc.) alongside compact inline unavailable-file chips and consolidated single-bar preview approvals (#340, #341, #345, #355).

### Features

- **self-update**: add scheduled idle auto-update policy (`AodAutoUpdateSchedulePolicy`), periodic clean-tree/zero-active-run checker, Hub (`PUT/POST /api/system/update/schedule`), Connector (`PUT/POST /api/connector/v1/self-update/schedule`), and Hub→Connector proxy (`PUT/POST /api/hub/v1/connections/:id/self-update/schedule`) with reusable `AutoUpdateScheduleControl` UI (#358)
- **hub,web**: add Hub-persisted scheduled/delayed message send (`GET/POST /api/hub/v1/sessions/:sessionId/scheduled-messages`, `DELETE .../scheduled-messages/:id`, `POST .../:id/send-now`) across both async and legacy Hub compositions, with crash-safe atomic persistence, transient 5xx retry backoff, and `ScheduledMessageControls` (including dynamic Antigravity 5h/weekly reset `+1m` presets) in local and cross-Hub composers (#359, #361)
- **web**: deliver Control Plane 2.0 (4-tab IA, `#/tab/gateway/<section>` URL sub-routing, Master-Detail `NodeDetailWorkbench`, `AddConnectionModal` wizard, dual-channel Federation Mesh cards, dark-mode System/Usage panels) and unified Analytics Dashboard redesign (#335, #336, #337, #339)
- **antigravity,web**: add per-session Gemini weekly quota budget store, pre/post-message delta sampling, automatic queue waiting when budget is exhausted, `SessionQuotaBudgetControl` UI in Session Model settings, and a compact Eye/EyeOff toggle for Claude/GPT rings (#325, #328, #330, #334, #355, #356)
- **web**: add persistent virtual session group mode (`SessionHub`), card renaming, unified `card-config-sync` persistence across account & layouts, and cross-agent session handoff target selection (#315, #316, #317, #318, #319, #329, #333)
- **federation,web**: add `FloatingShareInbox` top-right quick-accept overlay, LAN mTLS / HTTPS pairing card quick-copy buttons, right-click **Add shared Hub card** catalog dialog, and per-recipient `allowFullProxy` opt-in toggle (#322, #323, #333, #344, #354)
- **artifacts**: add zero-config exact-file temporary approval downloads (`kind='artifact'`) for deliverable build files (`.apk`, `.ipa`, `.zip`, `.dmg`, `.pdf`, etc.) with 1-hour expiry, symlink/sensitive-name blocking, and 64 MiB cross-Hub proxy support (#345, #349, #355)
- **web**: add deferred session model/settings apply when a session is actively running, automatically applying once the turn settles (#327)

### Bug Fixes

- **antigravity**: anchor `quotaWait` timestamps during active weekly quota reserve protection and normalize volatile `quotaWait` fields in `AsyncSdkOwnedRuntime` snapshot fingerprints to eliminate `ExecutionProjectionChanged` 503 storms (#338)
- **antigravity**: restrict weekly quota reserve protection strictly to Gemini model groups so low Claude/GPT quota never pauses Gemini sessions (#320); harden session budget delta clamping, concurrent turn locking, and cleanup on delete (#355)
- **federation**: enforce per-recipient `allowFullProxy` (default `false`) with restricted read-only shared-session allowlist, verify Hub admin before `bodyLimit` on `/proxy` (supporting 64 MiB downloads without rejecting non-admins late), retry transient mount lookup errors before showing unavailable state, report skipped session refs from `shareDeck`, preserve `federatedBinding` across async `historyReads`/`api` helpers, and wire `registerHubScheduledMessages` into production `registerAsyncHubRoutes` (#321, #342, #343, #348, #349, #354, #361)
- **web**: fix cross-Hub multi-session card send stalls with optimistic user bubbles, instant draft clearing, non-aborting poll triggers, and 25s burst polling; enable consolidated `SourcePreviewApprovalBar` and proxied media/video URLs inside federated panes; render live trailing `toolGroup` timelines and reuse `useChatAutoScroll` so live tools follow bottom; stop `AddFederatedCardDialog` & `FederatedSessionsHost` unstable-`t()` refetch flicker; isolate federated caches/storage scopes across all panels (#341, #346, #347, #350, #351, #352, #356)
- **web**: render unavailable source references as compact inline chips instead of repeated alert banners, hide harness `<SYSTEM_MESSAGE>` wakeups injected into user turns, auto-expire stale queue recovery receipts with local forget, keep single-group Antigravity quota cards expanded when shrunk vertically, and fix React Rules-of-Hooks & post-1.0.8 audit P0/P1 findings (#312, #313, #324, #331, #340, #353, #356)
- **server**: harden deliverable artifact approval isolation, self-update clean-tree/drain checks, SSE fast-path backpressure, and Codex recovery edge cases (#355)

### Performance & Security

- **perf(web)**: remove infinite non-composited CSS animations, drop hidden/idle `backdrop-filter` passes, add `contain: layout style` on workspace panes, scope `WorkspaceOrchestrationOverlay` `MutationObserver` to direct panes, remove synchronous `getBoundingClientRect()` during render in `WorkspaceOsDesktop`, pause 1s timers when `document.hidden`, preload workspace/auth boot chunks in parallel, add bounded SWR cache for federated sessions, add `name` attributes to all 47 remaining form controls, and enforce regressions via `perf-guard.test.ts` (#357, #361)
- **security**: upgrade `hono` (`4.13.20 → 4.13.26`, #314 / #332) and override transitive `semver` under `@babel/core` and `@babel/helper-compilation-targets` to `^6.3.2` (resolving Dependabot GHSA-rfgr-cjwv-66j6; `pnpm audit --prod --audit-level=moderate` reports 0 vulnerabilities) (#360)
- **ci,hygiene**: add directory-level fallback suites in `scripts/ci-dev-server-tests.mjs`, fix Windows `fileURLToPath` entrypoint detection in `scripts/aod-doctor.mjs`, include `tr()` in `scripts/check-i18n-catalog.mjs` (5,590 calls verified), eliminate all 3 Vite static+dynamic mixed-import warnings (extracting `MountedTranscript.tsx`), sanitize test fixtures, and add unit tests for `card-config-sync.ts` (#360)

**Full Changelog**: [v1.0.8...v1.0.9](https://github.com/WuXiAIClub/agentopsdeck/compare/v1.0.8...v1.0.9)

## [1.0.8] - 2026-12-21

### Upgrade Notes

- Backward-compatible release from `1.0.0`–`1.0.7`. Replace the release archive and restart Hub / Connector services; retain the previous release directory for instant rollback.
- Cross-Hub Resource Federation remains opt-in (`AOD_FEDERATION_ENABLED=true`) with its own isolated SQLite database; existing single-Hub deployments require no configuration changes.
- `@simplewebauthn/server` (`14.2.1`) and `@simplewebauthn/browser` (`14.2.0`) upgraded together with existing Passkey credential storage compatibility and strict WebAuthn L3 transport sanitization.

### Highlights

- **Cross-Hub Resource Federation & Zero-Restart Hot Pairing**: Added full opt-in mTLS federation across independent Hubs — dynamic sharing for all local runtimes (Codex, Claude Code, Antigravity, Hermes, OpenClaw), isolated Worker-Thread SQLite ownership (`federation-owner-worker.ts`), zero-restart pairing card exchange with live mTLS trusted leaf-certificate refresh (`server.setSecureContext`) and strict per-peer fingerprint pinning, auto-pulled incoming invitations inbox, rich mounted-session directory metadata, paired import source management with online/offline indicators, a dedicated Cross-Hub Federation topology layout, bounded native collaboration (control slash-command guardrails + UTC daily turn budgets), restricted native/isolated session creation, multi-source failover, standalone Connector cold-session hydration, and shared workspace layouts (`a73b535`, `5830547`, `cc69ec1`, `8a02d04`, `215ff9a`, `af00fd6`, `540c917`).
- **Hub, Connector, Federation & Settings UI/UX + Dark Mode Polish**: Aligned Tailwind v4 `@custom-variant dark` with `html[data-color-mode="dark"]`, polished dark mode and layout ergonomics across `SettingsPage`, `AodManagementPage`, `hub-connections`, and `ExecutionSetup`, added the visual **Federated Hub Mesh** topology tab, and aligned `AOD_FEDERATION_FILE` / same-`bindingId` hot-pairing onboarding guidance (`a7a6670`, `af00fd6`).
- **Codex Recovery & Queue Unblocking Hardening**: Throttled `cleanup-unconfirmed` queue retries, eliminated false `rollout-snapshot-wait` failure loops, preserved historical stopped-recovery proofs on cold-load, and ensured `abandonUnboundUnknown` removes unbound execution rows and clears stale queues so queued turns unblock cleanly (`3aef0f3`, `8563601`, `cf63efc`).
- **Multi-Page Hub SSE Catch-Up & CI/CD Reliability**: Fixed a production stall in Hub SSE durable replay where multi-page catch-up (`LIMIT 16`) slept 2 seconds between consecutive pages; resolved all 4 recurring CI `server-source` shard regressions (shards 3, 5, 6, 11), fixed Windows cross-platform smoke test assertions, registered `core:federation` in the test taxonomy, hardened `.github/dependabot.yml` (targeting `dev`, grouping `@tiptap/*` & `@simplewebauthn/*`, ignoring TS 7 / Node 26 major jumps), and added a changed-file targeted server test runner (`scripts/ci-dev-server-tests.mjs`) (`3999248`).
- **Frontend Bundle Budget & Dependency Modernization**: Lazy-loaded `MountedSessionsGroup` to keep `markdown-renderer` out of the initial JS bundle budget, upgraded all 8 `@tiptap/*` packages together to `3.35.3`, upgraded `@simplewebauthn/*` to v14, and merged Dependabot updates for `lucide-react` (`1.91.0`), `@tailwindcss/vite` (`4.3.5`), and `actions/setup-node` (`7.2.0`) (`8a02d04`, `b0cb261`, #301, #305, #306).

### Features

- **federation**: add opt-in cross-Hub shared sessions, shared workspace layouts, isolated participation/creation primitives, and RFC specification (`a73b535`, `5830547`)
- **federation**: add all-runtime dynamic session sharing, share preview, native collaboration/creation bridge, hot pairing cards, and incoming invitations inbox UI (`cc69ec1`)
- **federation**: dynamically refresh mTLS trusted leaf certs on hot-paired self-signed Hubs, enrich `GET /mounts` directory metadata, expose paired `imports` management & offline binding warnings in UI, add multi-source failover, and pass `hydrate` on standalone Connectors (`8a02d04`)
- **federation**: add permanent sharing (`hours: 0`, until manually revoked) as the default alongside `30d`/`7d`/`24h`/`1h`, add atomic `POST /sharing/:binding/share-deck` endpoint with named shared layouts (`federation_layouts.name`), auto-collaboration grant reuse, and `pendingInvitations` metadata on `GET /layouts`
- **web**: add 1-click **Share current cards** deck composer (pick cards, optional collaboration toggle, permanent default, sync updates) and **Accept & open all** flow inside Saved Layouts (`SharedLayouts.tsx`), with permanent-share badges across `MountedSessionsGroup.tsx`
- **web**: optimize Hub, Connector, Federation, and Settings UI/UX and dark mode (`@custom-variant dark` alignment), and add a dedicated **Cross-Hub Federation** topology layout tab with accurate `AOD_FEDERATION_FILE` and shared-`bindingId` pairing guidance (`a7a6670`, `af00fd6`)
- **federation**: add right-click quick session sharing, mounted session entries inside `SessionHub`, shared `DesktopComposerDock` parity, and full-parity mounted session controls (model, thinking, rename, usage, files, skills, search) (`75852ba`, `57cd80e`, `4cd6f90`)
- **federation**: add HTTPS application-layer signed peer transport (`/api/federation/peer/v1/*`) so multi-Hub federation works natively behind TLS-terminating HTTP tunnels (e.g., Cloudflare Tunnel) without L4 passthrough (`91f58ae`)
- **codex**: merge live provider `/models` discovery with explicit `model_catalog_json` so newly available models appear automatically in session dropdowns (`0034fa3`)
- **security**: add built-in memory-bounded `TrafficGuard` sliding-window rate limiting (`600 req/60s`, IPv6 `/64` bucketing, overflow bucket) and escalating temporary bans (`60s → 300s → 900s` after 20 auth failures/60s) across regular Auth/Hub (`/api/*`, `/api/auth/*`), Hub-to-Hub federation (`/api/federation/peer/v1/*`), and Hub-to-Connector (`/api/connector/v1/*`) (`8fbce38`)
- **ci**: add changed-file targeted server test selector (`scripts/ci-dev-server-tests.mjs`) and register `core:federation` in `scripts/test-modules.mjs` (`3999248`)

### Bug Fixes

- **federation**: isolate federation runtime SQLite into a dedicated Worker Thread (`federation-owner-worker.ts` / `async-federation-owner.ts`) to satisfy production database root audits without blocking the main event loop (`215ff9a`)
- **federation**: parse Connector `{ key }` creation responses in `createSurfaceNativeBridge.createSession()` and detect pre-start configured Hermes/SDK runtimes in `availableRuntimes()` so cross-Hub M4 native creation and M3 collaboration work across all configured runtimes (`540c917`)
- **antigravity**: remove the stale `409 Antigravity attachments are not supported` rejection in `apps/server/src/routes/connector.ts` and advertise `features.attachments: true` in both `routes/connector.ts` and `async-connector-surface.ts` so image/text uploads work end-to-end (matching `agy acp` `promptCapabilities.image: true`)
- **web**: fix `.session-workspace-controls button` (`1.65rem` square) crushing text buttons inside `SharedLayouts` / `SavedLayouts` into overlapping vertical columns, auto-close the Saved Layouts popover when opening a shared deck copy, and clean up `Share current cards` field stacking (`418ca6c`, `d252a7d`)
- **federation**: render mounted cross-Hub session transcripts with native AOD chat bubbles (`data-message-bubble`), `MarkdownText` (headings, lists, tables, blockquotes, inline code, copyable code blocks, orchestration cards, safe remote-link handling), `MessageReadingActions` (copy/focus), and auto-scroll + jump-to-latest instead of unstyled `prose` fallback text (`ea9cc55`)
- **federation**: upgrade mounted cross-Hub sessions to full native parity via additive mTLS `/snapshot`, `/media`, `/detail`, and `/command` routes (Worker RPC + `DesktopMessageWithTools` tool timeline/details, timestamps, proxied image/file media, live running badge, model badge, image/file composer attachments with paste/drag-and-drop, `/stop`, `/compact`, and always-available jump-to-latest), falling back cleanly to legacy `/messages` for older peers (`701f757`)
- **federation**: extend multi-Hub layout sharing and live execution to **all 26 workspace card kinds** (notebooks, notebook groups, task boards, status/metric cards, whiteboards, native draw.io, websites, reports, files/editor/image viewer, git tree, git repo status, issues, research, media library, Antigravity quota, terminal, browser, Docker, moderator, orchestration stage, sub-agents, session hub, card stack, dashboard) via `Slot.card` v2 metadata, `Pane.federation`, allowlisted mTLS `/hub-proxy` (blocking `/api/auth`, `/api/hub/v1/federation`, `/api/hub/v1/access`, tokens/users/passkeys/pairing/connector and path traversal), `scopedApi()` / `useScopedApi()`, and `FederatedSessionsHost` (`b7f80e9`)
- **federation**: unify remote session composers with native `FederatedNativeComposer` (`Enter` to send, `Shift+Enter` newline, IME-safe `isPlainEnter`, char counter, attachment preview/size, drag/paste, Stop/Compact/Queue/collapse) across both `MountedSessionsGroup` and `FederatedSessionsHost`, and add persistent Hub/sender provenance audit logging (`federation_message_audit`, structured `federation-audit` logs, admin `GET /api/hub/v1/federation/audit`, and `ChatMessage.federationOrigin` bubble badges)
- **federation**: harden multi-Hub & Connector transports over HTTP tunnels — keep-alive mTLS, ETag snapshot delta & media `304`, Brotli/gzip compression (including `POST /hub-proxy`), delta SSE streaming, `503` vs `404` separation, immediate SSE abort on shutdown, pre-auth signature envelope check, bounded peer body + timeout, per-peer partitioned nonce replay buckets, `45s` SSE idle watchdog, standalone `ArrayBuffer` worker IPC body copy, `knownRevision` unchanged-poll fast path + bounded snapshot cache, hidden-tab poll pausing, jittered reconnect/SSE lifetimes, and single idempotent GET/HEAD retry on Connector socket resets (`93f894b`, `f69640c`, `0d941f9`, `409fe72`, `4d723fb`, `d9a85b0`, `4e289a4`, `745ae15`, `3e13440`)
- **self-update**: ignore release tags already contained in `currentRevision` to prevent false downgrade/update banners (`60a03c7`)
- **web**: smooth delayed send notices, stabilize focus/scroll and `SessionHub` auto-scroll, preserve layout slots on pane close, add terminal copy/paste and dedicated context menu, retain cached Antigravity quota on fetch failures, refine icon-only sidebar controls, move `prefers-reduced-motion` notice to a toolbar warning tooltip with compact 4-ring quota gauge, enable bottom-left/4-corner resize on docked & floating panes, and bound the `#` input map to a scrollable rail prioritizing latest entries (`fc91ef0`, `3e13440`)
- **web**: fix post-paste input lockup by keeping editable `LongTextReference` composers visible and focused across the 4,000-character threshold (collapsing only on explicit action) and clearing stale IME `composing` state on `paste` / non-composing `input` (`8fbce38`)
- **antigravity**: forward `sdk_attachments` and `context` inside legacy `AntigravityOwnedRuntime` so remote Antigravity Connectors deliver uploaded images over ACP `session/prompt` instead of only `[Attachments]` text (`d8c72b0`)
- **source-preview,federation**: parse local `file:///` and `file://localhost/` URIs (rejecting remote hosts) in `parseSourceReference`, allow read-only publisher-proxied `/api/hub/v1/federation/mounts/<uuid>/media/<messageId>/<sha256>` source previews without local disk reads or approval controls, and propagate `remote` through `DesktopMessageWithTools` / `DesktopMessageBubble` (`7f7c572`, `bf35188`)
- **security**: harden `1.0.8` pre-release boundaries — require Hub admin on `/proxy/:binding/*`, canonicalize and block double-encoded/percent-encoded/case-bypassed paths in `hub-proxy-path.ts`, cap `/hub-proxy` response buffering at 8 MiB and request `bodyLimit` at 5.5 MiB with strict `bodyBase64` validation, sanitize peer `Content-Type` with `X-Content-Type-Options: nosniff` and `attachment` + `sandbox` fallback, expand compressed IPv6 addresses to exact `/64` prefixes in `normalizeRateLimitSubject`, never ban `TrafficGuard`'s shared overflow bucket, exclude authenticated member `403` denials from auth-failure bans, and normalize macOS `/private/etc` / `/private/var` in `isSensitiveSourcePath`
- **ci,i18n**: translate remaining strings in `MountedSessionControls`, `MountedSessionsGroup`, and `SharedLayouts`, update `application-local-hub-async.test.ts` for `pendingInvitations`, extract pure `hub-proxy-path.ts` out of `federation/runtime.ts` to keep `audit-production-database-roots.test.mjs` green, and fix `long-text-reference.test.ts` path resolution under `run-source-tests.mjs` (`4c54d26`)
- **web**: guard `useLayoutSync('current')` with `shouldAutoApplyRemote` so background sync from another tab/device never silently replaces a non-empty open layout (shows the conflict banner instead)
- **sse**: drain consecutive durable replay pages immediately (`durableMore`) in `apps/server/src/hub/event-stream.ts` instead of stalling 2 seconds per 16 missed events (`3999248`)
- **codex**: throttle `cleanup-unconfirmed` queue retries, avoid false `rollout-snapshot-wait` failures, preserve historical stopped-recovery proofs on cold-load, and delete unbound execution rows in `abandonUnboundUnknown` (`3aef0f3`, `8563601`, `cf63efc`)
- **codex**: enforce per-session `outputBudgetExceeded` inside `retainAssistantOutput` and clear it on turn/buffer reset (`3999248`)
- **web**: lazy-load `MountedSessionsGroup` in `apps/web/src/main.tsx` to preserve the initial JS gzip bundle budget (`8a02d04`)
- **ci,tests**: fix Windows path/platform assertions in `scripts/run-script-tests.test.mjs` and `scripts/run-source-tests.test.mjs`, and align `codex/app-server-completion-security.test.ts`, `projection/deck-store.test.ts`, and `lifecycle/process-entrypoint.test.ts` with hardened runtime contracts (`3999248`)

### Dependencies

- **web**: upgrade all 8 `@tiptap/*` packages in lockstep (`3.31.3 → 3.35.3`), `lucide-react` (`1.21.0 → 1.91.0`, #305), `@tailwindcss/vite` (`4.3.1 → 4.3.5`, #306), and `tailwindcss` (`4.3.1 → 4.3.5`, superseding #309) (`b0cb261`, `43b8d5c`, `6366453`, `8fbce38`)
- **server,web**: upgrade `@simplewebauthn/server` (`13.3.2 → 14.2.1`) and `@simplewebauthn/browser` (`13.3.0 → 14.2.0`) with WebAuthn L3 `AuthenticatorTransport` sanitization (`b0cb261`)
- **ci**: bump `actions/setup-node` (`7.1.0 → 7.2.0`, #301) and update `.github/dependabot.yml` to target `dev` with `@tiptap/*` and `@simplewebauthn/*` groups (`3d7ba23`, `3999248`)

**Full Changelog**: [v1.0.7...v1.0.8](https://github.com/WuXiAIClub/agentopsdeck/compare/v1.0.7...v1.0.8)

## [1.0.7] - 2026-12-17

### Upgrade Notes

- Backward-compatible release from `1.0.0`–`1.0.6`. Includes comprehensive P0/P1/P2/P3 hardening across security, resilience, design system, protocols, and developer tooling (123 isolated PRs, #168–#290).

### Highlights

- **Security & Auth Hardening**: Enforced `X-Frame-Options: DENY`, `Content-Security-Policy: frame-ancestors 'none'`, and `Referrer-Policy` on HTML responses; added bounded JSON body reader (HTTP 413), sensitive artifact path filter, IPv6 `/64` rate-limit bucketing, hashed session token storage, revoke-all-devices epoch, HTTPS manifest checks, and SSRF host guards (#168–#290).
- **Resilience, Memory & Streaming**: Added upstream SSE idle watchdog, overflow-aware stream ring buffer, jittered reconnect backoff with offline awareness, `importWithRetry` / `lazyWithRetry` chunk recovery, resettable retry gates, frame epoch guards, and TTL-backed `BoundedLruMap` caches.
- **Frontend Design System, RWD & Media**: Introduced semantic `--aod-*` design tokens, dark aliases, and z-index layering contract (`tokens.css`), accessible `StatusBadge`, unified `DismissLayerStack`, breakpoint hysteresis with iPad Split View fallback and layout override, image MIME/size policy, and voice/TTS pipeline helpers.
- **Protocols, Multi-Agent & Cross-Platform**: Extended OSC 7501 rev 0.4 parser (`?` query, `blocked`/`kind`/`progress`), added AHP multi-version & capability negotiation, dedicated tunnel subject rate limiter & host-admin action guard, multi-agent `OrchestrationSlotPool`, and Windows/macOS cross-platform path/runtime helpers.
- **Testing, Shared Contracts & CI**: Added `AOD_TEST_COVERAGE=1` coverage support, orphan test guard, unified shared wire DTO contracts (`wire-contracts.ts`), canonical `common-utils.ts`, Dependabot configuration, and architecture/glossary operational documentation.

## [1.0.6] - 2026-12-15

### Upgrade Notes

- Backward-compatible release from `1.0.0`–`1.0.5`. Replace the release archive and restart the service; retain the previous directory for instant rollback.
- Hub orchestration groups now run autonomously in the background via event-driven Connector SSE subscriptions even when no browser tab is open.

### Highlights

- **Event-Driven Autonomous Hub Orchestration**: Replaced browser-polling dependency with Connector SSE event-driven single-session directive harvesting (`message.created` / `session.updated` / `turn.completed`) plus a 60s fallback reconcile, non-blocking task listing, and a tolerant fallback parser for `aod-dispatch`/`aod-report` blocks with unescaped inner quotes (#148, #160, #163, #164).
- **Card Stack & Notebook Group Workspace Cards**: Added the **Card Stack** composite card with activity-aware auto-rotation, dynamic photo-wall layout, hover/focus pause, file browser/editor support, smart tile sizing, and per-tile expand/restore (#149, #151, #154, #157, #159), plus the **Notebook Group** multi-tab workspace card (#161).
- **Codex Recovery & Protection Visibility**: Added safe **Abandon & resume queue** recovery for unbound `send_unknown` sessions, included `send_unknown` in fast recovery refresh intervals, and preserved background-work protection notices on `systemError` threads (#155, #158, #162).
- **Layout Sync & Embedded Pane Reliability**: Fixed stale remote conflict deadlocks on `useRemote()`, enabled switching to layouts containing unavailable sessions as placeholders, and added a 450ms safety-net initial fetch so embedded stage/stack panes never stall on `Loading messages…` (#150, #152, #153).

### Features

- **server**: event-driven Connector SSE background orchestration harvesting with targeted single-session harvest and 60s fallback reconcile (#163, #164) (`7b3ba0a`, `8883025`)
- **web**: add Notebook Group multi-tab workspace card (#161) (`6b65278`)
- **web**: add Card Stack composite pane with auto-rotate, photo-wall grid, file browser/editor support, smart tile sizing, and per-tile expand/restore (#149, #154, #159) (`9c8a737`, `1df0d11`, `47e5a3a`)
- **server,web**: add safe abandon-and-resume recovery for unbound `send_unknown` Codex sessions (#158) (`184dd4e`)
- **web**: allow switching to saved layouts with unavailable sessions rendered as placeholders (#152) (`4f330fd`)

### Improvements & UI Polish

- **server,web**: non-blocking orchestration directive harvesting and Orchestration Stage loading/render optimizations (#148, #151) (`fcc8ca4`, `8656212`)
- **web**: improve queueing label contrast, cap queued message card height, widen sending dedup clock tolerance, show worker-wait state, and clarify compact disabled reason (#146, #147) (`f94e02d`, `21c50ec`)

### Bug Fixes

- **codex**: preserve background-work protection notice on `systemError` threads with active background terminals (#162, supersedes #156) (`461e171`)
- **shared**: add linear-time tolerant fallback parser for orchestration directives containing unescaped quotes (#160) (`17e681e`)
- **web**: fix file browser compact layout in Card Stack (#157) (`92a0730`)
- **codex**: include `send_unknown` in fast recovery refresh interval (#155) (`d1c26d4`)
- **web**: ensure embedded stage/stack session panes never stall on `Loading messages…` (#153) (`7b56de2`)
- **web**: refetch latest remote layout when `useRemote()` fails on stale conflict snapshot (#150) (`865488b`)

## [1.0.5] - 2026-12-09

### Upgrade Notes

- Backward-compatible release from `1.0.0` / `1.0.2` / `1.0.4`. Replace the release archive and restart the service; retain the previous directory for instant rollback.
- Optional zero-interruption restart protection is available via detached runtime daemons (`AOD_RUNTIME_DAEMON_AUTO_START=true`, see [Detached Runtime Daemons](docs/codex-daemon.md)).

### Highlights

- **Zero-Interruption Restarts & Detached Runtime Daemons (Phase 3)**: Graceful drain with post-restart auto-resume ledger plus cross-platform detached runtime daemons for Codex and Antigravity (Unix socket on Linux/macOS, Named Pipe / loopback TCP on Windows), bidirectional RPC buffering across restarts, one-click auto-start, and live restart-protection status badges in the Self-Update panel (#124, #125, #134, #136).
- **Multi-Connector Workspace & Orchestration Stage**: Dynamic Orchestration Stage workspace card, collapsible tool-card rendering for orchestration envelopes and `aod-dispatch`/`aod-report` directives, compact connector badges in session headers, and full multi-connector support across Antigravity Quota, Terminal, Dashboard, Session Hub, Subagents, and Moderator cards (#122, #126, #127, #128, #129, #131).
- **HiDPI & Compact Screen Polish**: Compact laptop (`<15"`) layout density, condensed head/tail tool chains, hover-revealed message actions, smaller composer controls, responsive card scaling without unnecessary scrollbars, and support for closing the last remaining pane in a layout (#130, #133, #135).
- **Two-Wave Full-Stack Audit Hardening**: Security, cross-platform compatibility, performance, memory, auth/SSRF guardrails, SSE durable/ephemeral fast-path separation, bounded media uploads with magic-byte validation, dead-module cleanup, and CI reliability fixes (#137, #138).

### Features

- **phase3,runtime,ui**: cross-platform multi-agent detached daemon bridge (Codex & Antigravity), bidirectional RPC buffering, one-click auto-start, and Self-Update UI linkage (#125, #134, #136) (`08075b5`, `00dd2cc`, `c5f2996`)
- **self-update**: add graceful drain and post-restart auto-resume ledger (#124) (`99ecd5d`)
- **web**: add dynamic Orchestration Stage workspace card and collapsible orchestration envelope / `aod-dispatch` / `aod-report` tool cards (#128, #131) (`b84807b`, `8e9bcea`)
- **web,antigravity**: support multi-connector across Antigravity quota, terminal, dashboard, session-hub, subagents, and moderator cards (#126, #127) (`216ce03`, `9da4886`)
- **web**: allow closing the last remaining card or session pane in layout (#130) (`418c192`)
- **web**: show compact connector badge in session card captions (#122) (`f474794`)

### Improvements & UI Polish

- **web**: optimize UI/UX density for HiDPI compact laptop screens (`<15"`) and polish compact tool chains, hover actions, composer controls, and responsive cards (#133, #135) (`a568549`, `40694c3`)

### Security & Reliability Hardening

- **audit-wave-1**: full-stack hardening across security headers/validation, Linux/macOS/Windows path & process portability, hot-path performance, and bounded memory / listener cleanup (#137) (`c08b2b7`)
- **auth,hub**: Harden cookie/origin handling, add opt-in `AOD_CONNECTOR_DENY_PRIVATE_NETS` SSRF guardrail for Hub→Connector traffic, and tighten error/fault isolation so single-agent or malformed RPC failures recover cleanly without taking down the Hub or blocking unrelated sessions (#138) (`b6747d2`).
- **media,web**: Bound message and media HTTP request bodies with explicit 413/408 responses, verify image payload signatures (rejecting SVG/HTML/XML smuggling), sweep stale inbound media automatically, allow up to 48 MiB raw images before client compression, add drag-and-drop composer uploads, retry transient pre-admission 502/503/504/network upload errors, and add scroll lock + fit/1:1 zoom + load-failure fallback to `ChatImageLightbox` (#138) (`b6747d2`).
- **sse,web**: Separate durable vs. ephemeral revisions in the SSE event broker/stream to skip redundant SQLite replays on ephemeral ticks, wire rAF-batched `FAST_MESSAGE_EVENT_TYPE` / `FAST_SESSION_EVENT_TYPE` updates with overlap-prefix delta recovery, share a single `ResizeObserver` per workspace pane, fix dark-mode orchestration pill contrast and modal z-index layering, and remove dead server/web modules (#138) (`b6747d2`).

### Bug Fixes

- **server**: auto-recover restarted SDK/Codex sessions to neutral `interrupted`, trigger automatic recovery on `unknown`/`409`, and retry post-update auto-resume (#143) (`0e528a3`)
- **web**: reliably render orchestration messages as collapsible cards (#142) (`bba2581`)
- **web**: keep desktop hover message footer inside overflow-hidden bubble (#141) (`4429635`)
- **web**: portal self-update dialog to `document.body` to prevent inert freeze (#140) (`0d6afb4`)
- **server**: preserve native attachment slots before visibility filtering in Codex batch history (#132) (`f242fc7`)
- **web**: collapse overflowing toolbar actions in orchestration stage slots (#129) (`62eac7a`)
- **web**: portal update floating banner to `document.body` so sidebar clipping does not hide it (#121) (`1a82d32`)

### Documentation & Maintenance

- **ci**: fix `AOD_TEST_RETRY_FLAKY=1` retry multiplier in `scripts/run-source-tests.mjs`, preserve `main` runs in `cancel-in-progress`, run script and web unit tests in `dev-fast-check`, and run `pnpm check:security` in `release.yml` (#138) (`b6747d2`)
- **docs**: document Hub roles and Connector token scopes (EN/ZH) (#123) (`8ea1eee`)
- **api**: sync `docs/api/openapi.json` on `dev` (`676d8a7`)

**Full Changelog**: [v1.0.4...v1.0.5](https://github.com/WuXiAIClub/agentopsdeck/compare/v1.0.4...v1.0.5)

## [1.0.4] - 2026-12-08

### Upgrade Notes

- Backward-compatible weekly release. Replace the release archive and restart the service; retain the previous directory for instant rollback.

### Features

- **web**: add floating focus lightbox for chat images (#116) (`ae23142`)
- **web**: compress image uploads, extend media timeout, and retry un-admitted timeouts (#114) (`8c6d36f`)
- **web**: make plain-message command recovery quiet and unobtrusive (#113) (`040c071`)
- **release**: add stable/preview release channels (main vs dev) with CI/CD, Web UI and CLI selector (#111) (`ca67d4f`)
- **hub,connector,web**: add remote Connector host info and Hub-controlled self-update (#110) (`8676c35`)
- **web**: unify right-click context menu UI and add release-aware NEW badges (#109) (`7693c01`)

### Improvements & UI Polish

- **web**: preload markdown renderer to eliminate raw markdown flash on refresh (#112) (`df6b317`)

### Bug Fixes

- **web,server**: optimize >500k px image compression, body buffering, and upload deadlines (#118) (`9a94365`)
- **web**: unify right-click context menu item styling (#117) (`1ea890d`)
- **antigravity**: support Linux, macOS, and Windows runtimes (#115) (`27a4bcd`)
- **release**: constrain SHARED_IMPORT_RE to single import block (#108) (`12bcbd6`)
- **orchestration**: auto-inject moderator role context and deduplicate replays across restarts (#107) (`0c006f8`)
- **web**: prioritize full session title width before action icons in caption overflow (#106) (`0d5d1ca`)

### Documentation & Maintenance

- run lightweight fast-check on dev and full matrix only on main (#119) (`2faa61b`)

**Full Changelog**: [v1.0.3...v1.0.4](https://github.com/WuXiAIClub/agentopsdeck/compare/v1.0.3...v1.0.4)

## [1.0.3] - 2026-12-06

### Upgrade Notes

- Backward-compatible weekly release. Replace the release archive and restart the service; retain the previous directory for instant rollback.

### Highlights

- **orchestration**: Full multi-session role & cross-connector orchestration (Phases 1–6) with host/worker contracts, dispatch & report engine, universal agent protocol & directive auto-harvesting, workspace control drawer, inline role badges, active-only live canvas topology overlay, bilingual docs, and E2E tests (#87, #88, #89, #90, #91, #92, #95, #96, #103).
- **web,ui**: Unified AOD management console, redesigned analytics dashboard & Native Token Usage dialog, floating liquid-glass settings panel, unified notebooks page with folders/tags, polished machine metrics & usage panels, desktop tool hover preview & after-chain detail view, floating context token pill with particle FX, prominent update/release notification banners, layout sync conflict visibility, and mobile web/iOS/Android UI polish (#77, #78, #79, #81, #83, #85, #86, #93, #97, #98, #99, #100, #103, #104).
- **perf,accounting**: Model-aware token & tool-context accounting, adaptive screen/Hub-aware session caching & preloading, silent background tab message syncing, zero scroll/layout jitter on tool toggle & composer resize, and elimination of 2–3s browser window resize freezes (#80, #82, #84, #94, #102).
- **connector,ci**: Complete Windows local shell detection & safe runtime env, `python3` PTY fallback when `node-pty` is unavailable, and stabilized CI review-ledger PR gate with transient shard retries (#75, #76, #101).

### Features

- **web,shared**: unify notebooks page with folders, tags, and demoted legacy session notes (#100) (`6570627`)
- **web**: redesign Native Token Usage dialog UI (#99) (`87d18f3`)
- **web**: add live canvas orchestration topology overlay (Phase 5) (#91) (`7ce3194`)
- **web**: add workspace orchestration control drawer and role badges (Phase 4) (#90) (`3a3b62b`)
- **orchestration**: phase 3 universal agent protocol and role context injection (#89) (`264d2a1`)
- **hub**: add cross-connector orchestration dispatch & report engine (Phase 2) (#88) (`acec0cb`)
- **hub,shared**: session orchestration contracts, store, and REST API (Phase 1) (#87) (`12df851`)
- **web**: add desktop floating context token pill with particle FX (#83) (`f68e90f`)
- **mobile,ios,android**: polish mobile web and native app UI/UX (#85) (`46b3852`)
- **shared,server,web**: accurate model-aware token and tool-context accounting (#82) (`4ae08e8`)
- **web**: render desktop tool detail after chain and add hover preview (#81) (`9423429`)
- **web**: adapt session cache, preload, and read concurrency to screen size and Hub health (#80) (`0ff8ace`)
- **web**: render settings as a floating liquid-glass overlay panel (#79) (`bf57976`)
- **web**: polish machine metrics and usage aggregation panels (#78) (`ef5da77`)
- **web**: unify AOD management console, redesign analytics dashboard, and add adjustable terminal font size (#77) (`55d2f6f`)

### Improvements & UI Polish

- **web**: eliminate 2-3s freeze on browser window resize (#102) (`900c7c0`)
- **web**: silently sync open tab messages in background (#94) (`0909ec1`)

### Bug Fixes

- **web**: show prominent floating banner for server updates and new releases (#104) (`99372ea`)
- **web**: highlight layout sync conflicts and show orchestration lines only during active dispatch/report (#103) (`e455d44`)
- **web**: render LayoutSyncStatus popover in portal with clean layout and dark-mode styling (#98) (`e3ba9fe`)
- **web**: render tool hover popover in fixed portal above stacking contexts (#97) (`dadd0ff`)
- **web**: keep orchestration role badge inline with session pane title (#96) (`f46dd77`)
- **server**: auto-harvest orchestration directives and allowlist action routes (#95) (`46c437a`)
- **web**: suppress token growth particle FX on completed/idle sessions (#93) (`c5d77bc`)
- **web**: redesign desktop tool hover preview popover (#86) (`4a8a320`)
- **web**: eliminate session scroll and layout jitter on tool toggle and composer resize (#84) (`af8d717`)
- **connector**: complete Windows local shell detection and safe runtime env (#76) (`b919be1`)
- **connector**: fall back to python3 pty when node-pty native addon is unavailable (#75) (`0eac864`)

### Documentation & Maintenance

- stabilize review-ledger PR gate and retry transient source shard flakes (#101) (`4f6fc42`)
- **orchestration**: add bilingual guide and cross-connector E2E tests (Phase 6) (#92) (`696b2cc`)

**Full Changelog**: [v1.0.2...v1.0.3](https://github.com/WuXiAIClub/agentopsdeck/compare/v1.0.2...v1.0.3)

## [1.0.2] - 2026-12-04

### Upgrade Notes

- Backward-compatible weekly release. Replace the release archive and restart the service; retain the previous directory for instant rollback.

### Highlights

- **web,ui**: Major UI overhaul covering primary navigation, Dashboard, Users, Channels, Agents/Gateway (merging Media into Agents and hiding unused OpenClaw surfaces), a dedicated Global & Session Notebooks management page, classic dark mode polish with smooth theme switching, unified context menus, and canvas card UX improvements (in-place session creation inside the multi-session switcher and a `Fill free space` card button) (#62, #63, #64, #65, #72, #73).
- **sse,terminal**: Add ephemeral SSE message/session fast-path streaming for lower-latency chat updates, OSC 7501 terminal status badges, and an admin UI toggle for connector terminal authorization (#60, #61, #72).
- **perf,server,web**: Convert synchronous web-bundle, self-update, and Antigravity quota-guard/session-binding I/O to async, bound-parallelize Hub fan-out loops, gate idle 1 Hz progress timers, and bound in-memory caches with deleted-session cleanup (#66, #67, #68, #71).
- **reliability,release,ci**: Fast-clear post-turn Codex background-work protection to prevent false red flashes, raise self-update build V8 heap floor and fix stale `upToDate` status, verify staged `@agentopsdeck/shared` exports during release packaging, and harden CI API/i18n/release checks (#58, #59, #69, #70, #73).

### Features

- **ui,server**: polish sidebar, settings, dark mode, context menus, and admin terminal toggle (#72) (`d7f3045`)
- **web**: add dedicated global and session notebooks management page (#64) (`391bc71`)
- **web**: overhaul primary navigation, dashboard, users, channels, and merge media into agents (#63) (`9d625e4`)
- **web**: optimize agents/gateway UI and hide unused OpenClaw surfaces (#62) (`573352f`)
- **sse**: add ephemeral message/session fast-path streaming (#61) (`879bf67`)
- **web**: support OSC 7501 status badges in workspace terminal (#60) (`f7eff44`)

### Improvements & UI Polish

- **server,web**: bound unbounded in-memory caches and clean deleted session state (#71) (`12e66c2`)
- **hub,web**: bound-parallelize Hub fan-out loops and gate idle 1Hz progress timer (#68) (`1a05b25`)
- **antigravity**: make quota-guard persistence and session-binding I/O async (#67) (`a5869c3`)
- **server**: make web-bundle serving and self-update persistence async (#66) (`a169698`)

### Bug Fixes

- **release,web**: verify staged shared exports and improve canvas card UX (#73) (`c3c40b7`)
- **web**: restore OSC 7501 translation keys dropped during merge (`2e9c292`)
- **codex,web**: fast-clear post-turn background-work protection and avoid red flash (#69) (`0d8fbae`)
- **web**: polish classic dark mode UI and eliminate theme toggle jank (#65) (`b0e3cdd`)
- **self-update**: raise build V8 heap floor and fix stale upToDate status (#59) (`2e70179`)

### Documentation & Maintenance

- **scripts**: harden check:api and check:i18n against line-shift and stale-exception breaks (#70) (`cd21593`)
- **release**: run workspace build before typecheck in release workflow (#58) (`78fe9e6`)

**Full Changelog**: [v1.0.1...v1.0.2](https://github.com/WuXiAIClub/agentopsdeck/compare/v1.0.1...v1.0.2)

## [1.0.1] - 2026-12-04

### Upgrade Notes

- Backward-compatible weekly release. Replace the release archive and restart the service; retain the previous directory for instant rollback.

### Highlights

- **antigravity,connector,web**: Add Google Antigravity CLI connector over ACP with isolated private homes, model switching, account quota card with collapsible weekly quota reserve guard, manual compaction, subagent projection, Codex-aligned tool classification/diff rendering, quota-wait auto-resume, optimized history pagination, and session token/message/compaction metrics (#5, #15, #20, #22, #40, #48, #51, #54).
- **server,web**: Add one-click web AOD self-update panel with background SemVer release-tag auto-check (`AOD_SELF_UPDATE_AUTO_CHECK_MINUTES`, default 30m) and UI badge alert for newer tags (#51, #54).
- **server**: Add 4-phase SDK resilience with lane isolation, automatic recovery, stale lease reclaim, and V2 session fairness / idle residency cleanup (#35, #49).
- **codex**: Add paginated history reading, reconnect reconciliation, 32 MiB rollout limit, context-window overflow recovery (`thread/revert` + cold thread resume for Codex 0.172+), and terminal `systemError` / background-work hardening (#14, #19, #24, #39, #46, #56).
- **web**: Add Multi-Session Switcher (`session-hub`), hide left session rail in workspace mode, expose session handoff toolbar icon button, add `SessionInputMap` & code copy button, make delivery recovery quiet/collapsible, and add Git repository status card (#17, #22, #33, #40, #44, #45, #48, #51, #52).
- **codeql**: Resolve all 47 open CodeQL code-scanning alerts on `main` and eliminate `release.py` clear-text storage false positive (#26, #34).

### Features

- **web,server**: make weekly quota reserve collapsible and add tag-based update auto-check (#54) (`4b9e945`)
- **web**: make delivery recovery quiet, collapsible, and auto-retire stale missing receipts (#52) (`a27cecd`)
- **antigravity,web,server**: optimize Antigravity history pagination, add session-hub grouping/context menus, and add web AOD self-update (#51) (`c51b1a7`)
- **codex**: add paginated history reading, reconnect reconciliation, 32 MiB rollout limit, and context-window overflow recovery (#46) (`20e68fc`)
- **server**: add 4-phase SDK resilience, lane isolation, auto-recovery, and stale lease reclaim (#49) (`2f370a8`)
- **web,server,antigravity**: hide left session rail, polish notebook co-bound caption, add weekly quota reserve guard, and fix session-hub live refresh (#48) (`7d9a43d`)
- **web**: expose session handoff as toolbar icon button (#44) (`010637d`)
- **web,server,antigravity**: add InputMap, code copy, Antigravity token/subagent/PR35 parity, and UX fixes (#40) (`baf0efc`)
- **web,docs**: add reduced-motion UI hints and bilingual OS animation guides (#33) (`9e2a3e4`)
- **release**: add weekly Friday 1.0.x release train, milestone minor bumps, bilingual changelogs, and packaging workflows (#31) (`6486c40`)
- **ahp,codex**: support VS Code Agent Host chat binding and fix cold unmanaged queue refresh (#28) (`7d0eb8e`)
- **web,antigravity,git**: polish workspace cards, session hub, and Antigravity connector UX (#22) (`d7d468c`)
- **antigravity,connector,web**: support manual compaction over ACP (#20) (`61f9181`)
- **antigravity**: project ACP subagent tool calls to CodexSubagentObservation (#15) (`ce46c72`)
- **git,web**: add standalone Git repository status card (#17) (`1800fd4`)
- **antigravity,web**: cache usage data and auto-refresh quota card (#10) (`e507b95`)
- **antigravity,web**: dynamic model discovery via agy models and standalone quota card (#8) (`c6531fc`)
- merge Antigravity CLI connector, systemError recovery hardening, and flaky test fix (#5) (`9dc761b`)
- **codex,web**: add owner-authorized background terminal stop and live active tool progress (#4) (`feb5584`)

### Improvements & UI Polish

- **web**: refine Antigravity quota card UI and inline check time (#16) (`379a088`)
- **web**: scale Antigravity quota with card size (#9) (`cc272b0`)

### Bug Fixes

- **codex**: resume cold threads and use thread/revert for 0.172+ overflow recovery (#56) (`1ccc072`)
- **antigravity**: refresh lastActiveAt and lastEventAt during active tool loops (#53) (`8a8fcc2`)
- **ci**: prevent shallow-clone identity false positives and make dev-only audit advisory (#50) (`4f9aff1`)
- **antigravity,connector**: allow and persist validated codexSubagent on tool transcript rows (#47) (`ebdbb65`)
- **connector**: retry initial projection.refresh on ExecutionProjectionChanged during startup (#43) (`a6ba414`)
- **antigravity**: raise ACP frame limit and settle cleaned disconnects as failed (#42) (`640b887`)
- **codex**: recover terminal systemError when thread still accepts direct input (#39) (`6149677`)
- **ci**: resolve validate failures for legacy brand, contributor history, and review ledger (#38) (`212f699`)
- **server,web**: port V2 session fairness, idle residency cleanup, and hook-order fix (#35) (`1077cc8`)
- **server**: enable Windows ACL media uploads and cross-model Vekil Gemini history compat (#32) (`ef8c632`)
- **web**: restore api.gitAccounts and api.gitRepoStatus dropped during PR #27 merge (#30) (`720158a`)
- **android**: support manual trusted LAN Hub configuration (#29) (`cfcc842`)
- **hub,web**: use idle-timeout streaming downloads, raise media proxy ceiling, and rewrite Connector artifact links (#25) (#27) (`b20884d`)
- **codex**: normalize Responses/MCP schemas, recover cold reconnect state, and honor approvalPolicy never for MCP (#24) (`f1db9d5`)
- **codex,antigravity,connector,web**: harden background-work, recovery, drain cleanup, and Antigravity/direct-SDK parity (#19) (`178af6c`)
- **antigravity,hub,web**: preserve Connector history order and trigger top-edge scroll-up pagination (#18) (`b8d2727`)
- **codex**: avoid rollout re-reads for queued background-work continuations and allow terminal-active stop (#14) (`d550c27`)
- **connector,codex**: isolate SDK turn failures, add unknown session recovery, and unblock Codex turn sync (#13) (`b541f6a`)
- **codex**: honor native model catalogs and document Windows setup (#12) (`0b75fa8`)
- **web**: preserve hook order before early returns in RunProgressNotice (#11) (`28d8dea`)
- **codex**: retry cross-connection stale Responses items via compatibility relay (#7) (`6cd5669`)
- **codex**: preserve unfinished stream drafts on failed or interrupted turns (#3) (`79d6a6b`)
- **codex**: normalize reasoning effort and clear sticky effort on reset (#2) (`a6df42e`)
- **connector,ci**: coalesce projection bursts, defer startup worker until initial refresh, and pin PR checkout SHA (`8994a43`)
- **server**: release empty commentary retention in Codex turns (`e60a36d`)
- **server**: stabilize remaining CI server-source shard tests (`db8d4d1`)
- **ci**: resolve remaining server-source shard failures and web production bundle mode (`ab2b420`)

### Security

- **security**: eliminate CodeQL clear-text storage false positive in release.py (#34) (`ac7512f`)
- **security**: resolve all 47 open CodeQL code-scanning alerts on main (#26) (`37507bc`)

### Documentation & Maintenance

- **changelog**: update bilingual Unreleased notes for PRs #31-#54 (#55) (`9b5152c`)
- **web**: reveal SessionInputMap on hover/focus instead of always opaque (#45) (`1ef5589`)
- **ci**: lower GitHub server shard test concurrency to 2 and add sync:review script (#6) (`448851b`)
- **connector**: settle pause request and extend poll budget in runtime-ownership test (`a6586cc`)
- upgrade checkout and setup-node to Node 24 action releases (`8917167`)
- **server**: await explicit entry gate instead of bounded tick loop in openclaw message owner test (`9489d7e`)
- **server**: stabilize CI timing and UUID redaction assertions in shards 8, 10, 11 (`8404550`)
- **api**: sync openapi route line inventory after auth route fix (`1bcaaef`)
- Fix CI validation gates and server test suite regressions (`ba5bae3`)
- Improve out-of-the-box Codex provider env and local config setup (`1c7f6aa`)
- initial open-source release 1.0.0 (`b9978fb`)

## [1.0.0] - 2026-11-24

### Features
- Initial open-source release of AgentOpsDeck (AOD) 1.0.0: bilingual self-hosted agent operations deck with Hub/Connector architecture, Codex/Claude/Copilot/Hermes runtimes, workspace cards, notebooks, taskboards, drawings, media library, and passkey/access-key authentication.
