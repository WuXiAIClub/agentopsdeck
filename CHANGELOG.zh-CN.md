# 更新日志

**简体中文 · [English](CHANGELOG.md)**

本文件记录 AgentOpsDeck 遵循每周五周度发布列车（`1.0.0 → 1.0.1 → 1.0.2`，阶段性大更新升 `MINOR` —— 详见 [版本发布规范](docs/release-process.zh-CN.md)）的全部重要变更。

## [Unreleased]

### 新增功能
- **antigravity,connector,web**：新增基于 ACP 的 Google Antigravity CLI 连接器，支持私有目录隔离、模型切换、账号额度卡片与可折叠周额度保留保护、手动上下文压缩、子代理观测、对齐 Codex 的工具分类与 Diff 展示、额度耗尽等待自动续跑、历史分页优化以及会话消息数/压缩次数/累计 Token 指标（#5、#15、#20、#22、#40、#48、#51、#54）。
- **server,web**：新增网页端 AOD 一键自更新面板，并支持基于远端 SemVer Tag 的后台自动更新检测（`AOD_SELF_UPDATE_AUTO_CHECK_MINUTES`，默认 30 分钟）与界面新版本角标提示（#51、#54）。
- **server**：落地 4 阶段 SDK 弹性容错机制（通道隔离、自动恢复、陈旧租约回收）与 V2 会话公平调度/空闲驻留清理（#35、#49）。
- **codex**：新增历史消息分页读取、断线重连状态对账、32 MiB rollout 上限与上下文窗口溢出自动恢复（#46）。
- **web**：多会话切换卡片（`session-hub`）支持分组/右键菜单与实时刷新，工作区隐藏左侧会话栏，新增工具栏「续接」图标按钮、悬停/聚焦显示的 `SessionInputMap` 与代码块一键复制，优化发送恢复为静默可折叠并自动清理陈旧回执，支持笔记本共绑展示与双击改名、减弱动态效果引导提示及 Antigravity 微光粒子动效开关（#22、#33、#40、#44、#45、#48、#51、#52）。
- **git,web**：新增独立的 Git 仓库状态卡片，支持紧凑布局、设置按钮折叠输入栏与 GitHub 限流退避（#17、#22）。
- **ahp,codex**：支持 VS Code Agent Host（AHP）对话绑定并修复冷启动未托管队列刷新（#28）。
- **android**：支持手动配置受信局域网 Hub 与 HTTPS 自动回退（#29）。
- **release**：建立每周五固定 `1.0.x` 发布列车（重要阶段性大更新升 `MINOR`），配套自动化 Release PR 与构建打包工作流、双语更新日志与不可变 Tag 规范（#31）。

### 问题修复
- **hub,web**：前端下载改为基于流式分片的空闲超时机制，提升媒体代理体积上限并重写 Connector 产物链接（#27）。
- **codex**：规范化 Responses/MCP Schema、修复冷重连状态恢复、支持线程可直连输入时自动从 `systemError` 恢复并加固后台任务恢复链路（#14、#19、#24、#39）。
- **antigravity,connector**：修复长工具循环期间 `lastActiveAt`/`lastEventAt` 不刷新、提高 ACP 帧上限并将清理断开标记为失败、持久化工具转录行 `codexSubagent`、启动阶段遇到 `ExecutionProjectionChanged` 时自动重试 `projection.refresh`、修复 Connector 历史向上翻页顺序并恢复 `api.gitAccounts`/`api.gitRepoStatus`（#18、#30、#42、#43、#47、#53）。
- **server**：支持 Windows ACL 媒体上传并修复跨模型 Vekil Gemini 历史兼容（#32）。
- **ci**：修复遗留品牌检查、贡献者历史、审阅台账与浅克隆身份误报，并将仅开发依赖审计调整为提示级（#38、#50）。

### 安全加固
- **codeql**：修复 `main` 分支全部 47 条 CodeQL 安全告警并消除 `release.py` 明文存储误报（SSRF 环回锁定、HTML 多字符清洗、CLI 转义加固、加密安全随机 ID、URL 协议白名单、无 DOM 的 draw.io XML 校验以及 STT API Key 仅存内存）（#26、#34）。

## [1.0.0] - 2026-11-24

### 新增功能
- AgentOpsDeck（AOD）1.0.0 首次开源发布：中英双语自托管智能体运维工作台，包含 Hub/Connector 架构、Codex/Claude/Copilot/Hermes 运行时、工作区卡片、笔记本、任务板、绘图、媒体库以及 Passkey/访问密钥鉴权。
