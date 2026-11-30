# 更新日志

**简体中文 · [English](CHANGELOG.md)**

本文件记录 AgentOpsDeck 遵循每周五周度发布列车（`1.0.0 → 1.0.1 → 1.0.2`，阶段性大更新升 `MINOR` —— 详见 [版本发布规范](docs/release-process.zh-CN.md)）的全部重要变更。

## [Unreleased]

### 新增功能
- **antigravity,connector,web**：新增基于 ACP 的 Google Antigravity CLI 连接器，支持私有目录隔离、模型切换、账号额度卡片、手动上下文压缩、子代理观测、对齐 Codex 的工具分类与 Diff 展示、额度耗尽等待自动续跑以及会话消息数/压缩次数/累计 Token 指标（#5、#15、#20、#22）。
- **web**：普通 UI 模式新增多会话切换卡片（`session-hub`）、会话笔记本右上角共绑展示、已放置笔记本双击改名、以及可开关的 Antigravity 会话 ↔ 额度卡片微光粒子动效（#22）。
- **git,web**：新增独立的 Git 仓库状态卡片，支持紧凑布局、设置按钮折叠输入栏与 GitHub 限流退避（#17、#22）。
- **ahp,codex**：支持 VS Code Agent Host（AHP）对话绑定并修复冷启动未托管队列刷新（#28）。
- **android**：支持手动配置受信局域网 Hub 与 HTTPS 自动回退（#29）。
- **release**：建立每周五固定 `1.0.x` 发布列车（重要阶段性大更新升 `MINOR`），配套自动化 Release PR 与构建打包工作流、双语更新日志与不可变 Tag 规范。

### 问题修复
- **hub,web**：前端下载改为基于流式分片的空闲超时机制，提升媒体代理体积上限并重写 Connector 产物链接（#27）。
- **codex**：规范化 Responses/MCP Schema、修复冷重连状态恢复并加固后台任务与 `systemError` 恢复链路（#14、#19、#24）。
- **antigravity,web**：修复 Connector 历史向上翻页顺序、恢复 `api.gitAccounts`/`api.gitRepoStatus` 并将额度粒子动效改为按消息 ID 追踪（#18、#30）。

### 安全加固
- **codeql**：修复 `main` 分支全部 47 条 CodeQL 安全告警（SSRF 环回锁定、HTML 多字符清洗、CLI 转义加固、加密安全随机 ID、URL 协议白名单、无 DOM 的 draw.io XML 校验以及 STT API Key 仅存内存）（#26）。

## [1.0.0] - 2026-11-24

### 新增功能
- AgentOpsDeck（AOD）1.0.0 首次开源发布：中英双语自托管智能体运维工作台，包含 Hub/Connector 架构、Codex/Claude/Copilot/Hermes 运行时、工作区卡片、笔记本、任务板、绘图、媒体库以及 Passkey/访问密钥鉴权。
