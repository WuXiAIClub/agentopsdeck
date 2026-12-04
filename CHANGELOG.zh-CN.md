# 更新日志

**简体中文 · [English](CHANGELOG.md)**

本文件记录 AgentOpsDeck 遵循每周五周度发布列车（`1.0.0 → 1.0.1 → 1.0.2`，阶段性大更新升 `MINOR` —— 详见 [版本发布规范](docs/release-process.zh-CN.md)）的全部重要变更。

## [Unreleased]

## [1.0.1] - 2026-12-04

### 升级说明

- 向下兼容的周度发布版本，支持直接替换为最新 Release 包并重启服务，保留旧版本目录以便一键回滚。

### 重点更新

- **antigravity,connector,web**：新增基于 ACP 的 Google Antigravity CLI 连接器，支持私有目录隔离、模型切换、账号额度卡片与可折叠周额度保留保护、手动上下文压缩、子代理观测、对齐 Codex 的工具分类与 Diff 展示、额度耗尽等待自动续跑、历史分页优化以及会话消息数/压缩次数/累计 Token 指标（#5、#15、#20、#22、#40、#48、#51、#54）。
- **server,web**：新增网页端 AOD 一键自更新面板，并支持基于远端 SemVer Tag 的后台自动更新检测（`AOD_SELF_UPDATE_AUTO_CHECK_MINUTES`，默认 30 分钟）与界面新版本角标提示（#51、#54）。
- **server**：落地 4 阶段 SDK 弹性容错机制（通道隔离、自动恢复、陈旧租约回收）与 V2 会话公平调度/空闲驻留清理（#35、#49）。
- **codex**：新增历史消息分页读取、断线重连状态对账、32 MiB rollout 上限、上下文窗口溢出自动恢复（含 Codex 0.172+ 冷线程唤醒与 `thread/revert` 回退）以及 `systemError`/后台任务恢复加固（#14、#19、#24、#39、#46、#56）。
- **web**：新增多会话切换卡片（`session-hub`）、工作区隐藏左侧会话栏、工具栏「续接」图标按钮、`SessionInputMap` 与代码块复制、静默可折叠发送恢复，以及独立 Git 仓库状态卡片（#17、#22、#33、#40、#44、#45、#48、#51、#52）。
- **codeql**：修复 `main` 分支全部 47 条 CodeQL 安全告警并消除 `release.py` 明文存储误报（#26、#34）。

### 新增功能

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

### 优化与体验改进

- **web**: refine Antigravity quota card UI and inline check time (#16) (`379a088`)
- **web**: scale Antigravity quota with card size (#9) (`cc272b0`)

### 问题修复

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

### 安全加固

- **security**: eliminate CodeQL clear-text storage false positive in release.py (#34) (`ac7512f`)
- **security**: resolve all 47 open CodeQL code-scanning alerts on main (#26) (`37507bc`)

### 文档与维护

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

### 新增功能
- AgentOpsDeck（AOD）1.0.0 首次开源发布：中英双语自托管智能体运维工作台，包含 Hub/Connector 架构、Codex/Claude/Copilot/Hermes 运行时、工作区卡片、笔记本、任务板、绘图、媒体库以及 Passkey/访问密钥鉴权。
