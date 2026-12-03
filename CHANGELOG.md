# Changelog

**English · [简体中文](CHANGELOG.zh-CN.md)**

All notable changes to AgentOpsDeck are documented in this file following the weekly Friday release train (`1.0.0 -> 1.0.1 -> 1.0.2`, with `MINOR` bumps for major feature milestones — see [Release Process](docs/release-process.md)).

## [Unreleased]

### Features
- **antigravity,connector,web**: Add Google Antigravity CLI connector over ACP with isolated private homes, model switching, account quota card with collapsible weekly quota reserve guard, manual compaction, subagent projection, Codex-aligned tool classification/diff rendering, quota-wait auto-resume, optimized history pagination, and session token/message/compaction metrics (#5, #15, #20, #22, #40, #48, #51, #54).
- **server,web**: Add one-click web AOD self-update panel with background SemVer release-tag auto-check (`AOD_SELF_UPDATE_AUTO_CHECK_MINUTES`, default 30m) and UI badge alert for newer tags (#51, #54).
- **server**: Add 4-phase SDK resilience with lane isolation, automatic recovery, stale lease reclaim, and V2 session fairness / idle residency cleanup (#35, #49).
- **codex**: Add paginated history reading, reconnect reconciliation, 32 MiB rollout limit, and context-window overflow recovery (#46).
- **web**: Add Multi-Session Switcher (`session-hub`) with grouping/context menus and live refresh, hide left session rail in workspace mode, expose session handoff as a toolbar icon button, add `SessionInputMap` (hover/focus reveal) and code copy button, make delivery recovery quiet/collapsible with stale receipt auto-retirement, add notebook caption co-bound pills & double-click rename, reduced-motion UI hints, and toggleable Antigravity floating spark animation (#22, #33, #40, #44, #45, #48, #51, #52).
- **git,web**: Add standalone Git repository status workspace card with compact layout, collapsible settings bar, and rate-limit backoff (#17, #22).
- **ahp,codex**: Support VS Code Agent Host Protocol (AHP) chat binding and cold unmanaged queue refresh (#28).
- **android**: Support manual trusted LAN Hub configuration with HTTPS fallback (#29).
- **release**: Establish weekly Friday `1.0.x` release train (with `MINOR` bumps for major feature milestones), automated Release PR & packaging workflows, bilingual changelogs, and SemVer tag policy (#31).

### Bug Fixes
- **hub,web**: Use idle-timeout streaming downloads, raise media proxy ceiling, and rewrite Connector artifact links (#27).
- **codex**: Normalize Responses/MCP schemas, recover cold reconnect state, recover terminal `systemError` when thread still accepts direct input, and harden background-work recovery (#14, #19, #24, #39).
- **antigravity,connector**: Refresh `lastActiveAt`/`lastEventAt` during active tool loops, raise ACP frame limit and settle cleaned disconnects as failed, persist validated `codexSubagent` on tool transcript rows, retry initial `projection.refresh` on `ExecutionProjectionChanged` during startup, preserve Connector history pagination order, and restore `api.gitAccounts`/`api.gitRepoStatus` (#18, #30, #42, #43, #47, #53).
- **server**: Enable Windows ACL media uploads and cross-model Vekil Gemini history compatibility (#32).
- **ci**: Resolve validate failures for legacy brand, contributor history, review ledger, shallow-clone identity false positives, and make dev-only audit advisory (#38, #50).

### Security
- **codeql**: Resolve all 47 open CodeQL code-scanning alerts on `main` and eliminate clear-text storage false positive in `release.py` (SSRF hardening, HTML sanitization, backslash escaping, crypto-random IDs, URL protocol validation, pure-JS draw.io XML validation, and in-memory STT API key storage) (#26, #34).

## [1.0.0] - 2026-11-24

### Features
- Initial open-source release of AgentOpsDeck (AOD) 1.0.0: bilingual self-hosted agent operations deck with Hub/Connector architecture, Codex/Claude/Copilot/Hermes runtimes, workspace cards, notebooks, taskboards, drawings, media library, and passkey/access-key authentication.
