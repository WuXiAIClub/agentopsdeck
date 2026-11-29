# Changelog

**English · [简体中文](CHANGELOG.zh-CN.md)**

All notable changes to AgentOpsDeck are documented in this file following the weekly Friday release train (`1.0.0 -> 1.0.1 -> 1.0.2`, with `MINOR` bumps for major feature milestones — see [Release Process](docs/release-process.md)).

## [Unreleased]

### Features
- **antigravity,connector,web**: Add Google Antigravity CLI connector over ACP with isolated private homes, model switching, account quota card, manual compaction, subagent projection, Codex-aligned tool classification/diff rendering, quota-wait auto-resume, and session token/message/compaction metrics (#5, #15, #20, #22).
- **web**: Add Multi-Session Switcher (`session-hub`) workspace card for standard UI mode, notebook caption co-bound pills, double-click notebook rename, and toggleable Antigravity session-to-quota floating spark animation (#22).
- **git,web**: Add standalone Git repository status workspace card with compact layout, collapsible settings bar, and rate-limit backoff (#17, #22).
- **ahp,codex**: Support VS Code Agent Host Protocol (AHP) chat binding and cold unmanaged queue refresh (#28).
- **android**: Support manual trusted LAN Hub configuration with HTTPS fallback (#29).
- **release**: Establish weekly Friday `1.0.x` release train (with `MINOR` bumps for major feature milestones), automated Release PR & packaging workflows, bilingual changelogs, and SemVer tag policy.

### Bug Fixes
- **hub,web**: Use idle-timeout streaming downloads, raise media proxy ceiling, and rewrite Connector artifact links (#27).
- **codex**: Normalize Responses/MCP schemas, recover cold reconnect state, and harden background-work & systemError recovery (#14, #19, #24).
- **antigravity,web**: Preserve Connector history pagination order, restore `api.gitAccounts`/`api.gitRepoStatus`, and track quota flow pulses by message ID (#18, #30).

### Security
- **codeql**: Resolve all 47 open CodeQL code-scanning alerts on `main` (SSRF hardening, HTML sanitization, backslash escaping, crypto-random IDs, URL protocol validation, pure-JS draw.io XML validation, and in-memory STT API key storage) (#26).

## [1.0.0] - 2026-11-24

### Features
- Initial open-source release of AgentOpsDeck (AOD) 1.0.0: bilingual self-hosted agent operations deck with Hub/Connector architecture, Codex/Claude/Copilot/Hermes runtimes, workspace cards, notebooks, taskboards, drawings, media library, and passkey/access-key authentication.
