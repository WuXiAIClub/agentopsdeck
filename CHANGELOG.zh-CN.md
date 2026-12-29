# 更新日志

**简体中文 · [English](CHANGELOG.md)**

本文件记录 AgentOpsDeck 遵循每周五周度发布列车（`1.0.0 → 1.0.1 → 1.0.2`，阶段性大更新升 `MINOR` —— 详见 [版本发布规范](docs/release-process.zh-CN.md)）的全部重要变更。

## [Unreleased]

## [1.0.10] - 2026-12-29

### 升级说明

- 向下兼容 `1.0.0`–`1.0.9`。升级时请一并替换 `shared`、`server` 与 `web` 构建产物（保证前后端 `AGENTOPSDECK_BUILD.revision` 完全一致）并重启 Hub / Connector 服务；保留上一版本目录以便随时回滚。
- 无需新增环境变量。管理页安全重启复用 `AOD_SELF_UPDATE_SYSTEMD_UNIT` 与现有排空/自动恢复机制；自动更新执行 `git`/`pnpm` 时现会自动透传已配置的代理与 CA 环境变量（`HTTP_PROXY`、`HTTPS_PROXY`、`ALL_PROXY`、`NO_PROXY`、`GIT_SSL_CAINFO`、`SSL_CERT_FILE`、`SSL_CERT_DIR`、`NODE_EXTRA_CA_CERTS`）。

### 核心亮点

- **控制平面安全重启 Hub / Connector 与自动更新代理透传**：新增 `AodSelfUpdateService.startRestart()`（支持优雅排空、可选自动恢复清单及清理陈旧 `targetCommit`），开放 `POST /api/system/update/restart`、`POST /api/connector/v1/self-update/restart` 与 Hub→Connector 代理控制（`selfUpdateRestart`），并在 `AodSelfUpdatePanel` 与 `NodeDetailWorkbench` 提供**重启 Hub / 重启 Connector** 按钮与排空期强制重启控件；同时在 `filteredCommandEnv()` 中透传代理与 CA 环境变量并继续剥离无关密钥，修复有代理环境下的 `git` 拉取失败（#379）。
- **跨 Hub 多会话卡片全面对齐、Input Map 与原生工具栏**：对齐跨 Hub 多会话卡片至单 Hub 原生 `PaneToolbarScope` / `PaneStatusControls` / 顶层 `AnchoredPanel` 并修复 SDK `thinking` 拒绝（#366、#368、#374）；补齐底部 `.session-activity-dock`（`RemoteRunStatus` + `SessionContextTokenPill`）、扩展会话轮询签名、新增 `<Mic />` 语音听写、接入 `SessionInputMap`（跳转与高亮）、通过 `LocalWorkspacePreferencesProvider` 支持按对端隔离的本地分组/标签/颜色、持久化 `cardConfig`，并新增 `localStorage` 会话/分组缓存实现断连兜底（#377、#378）。
- **Antigravity 额度卡极简纯圆环与单会话工具链精简度**：下调经典工作区（`96×108`）与桌面 OS 模式（`112×112`）最小尺寸，纯圆环模式下隐藏图例并在圆心显示 `5h` / `周` 百分比、消除极小尺寸滚动条（#377、#378）；新增按 `[scope, sessionKey]` 持久化的单会话工具链显示级别（`标准` / `精简` / `摘要` / `隐藏`）（#378）。
- **定时发送顶层弹层优化、分组内新建会话与 Codex/Antigravity 稳定性**：将定时发送弹层升级为原生顶层 `AnchoredPanel`（`placement="above"`）彻底避开会话框遮挡并重做队列条与快捷延时 UI（#376）；支持在自定义分组上直接新建会话（#378）；修复多会话卡片切换后无法输入/交互（#378）、预览批准按钮缺失与流式闪烁（#377）、新消息滚动回跳（#377）、Antigravity 额度恢复自动重试崩溃并新增单次取消（#365）以及 Codex 归档子线程排空 `-32600` 报错（#367）。

### 新增功能

- **update,web**：新增 Hub/Connector 安全重启接口（`POST /api/system/update/restart`、`POST /api/connector/v1/self-update/restart`、Hub 代理 `selfUpdateRestart`）及管理页按钮、二次确认与排空期强制重启控件（#379）
- **web**：新增按 `[scope, sessionKey]` 持久化的 `ToolChainVerbosityControl`（`standard` | `compact` | `summary` | `hidden`），同时覆盖本地与跨 Hub 会话（#378）
- **web**：`WorkspaceSessionHub` 分组标题与右键菜单支持直接在该自定义分组下新建会话（#378）
- **web**：跨 Hub 多会话卡片增加 `localStorage` 会话/分组快照缓存（`aod.fed-sessions:v1:`），断连时保留最后可用快照并自动重试 `hubConnections()`（#378）
- **web**：跨 Hub 多会话卡片接入 `SessionInputMap`、`.session-activity-dock`（`RemoteRunStatus` + `SessionContextTokenPill`）、`.newer-messages-pill` 与 `<Mic />` 语音听写（#377）
- **web**：重做定时发送弹层（顶层 `AnchoredPanel`、`placement="above"`）与 `ScheduledMessagesBar` 队列条（含消息预览、额度重置卡片、快捷延时与深色模式时间选择，#376）
- **antigravity**：额度恢复自动继续等待条新增单次取消按钮（#365）

### 问题修复

- **update**：`filteredCommandEnv()` 透传 `HTTP_PROXY`/`HTTPS_PROXY`/`ALL_PROXY`/`NO_PROXY`（含小写）、`GIT_SSL_CAINFO`、`SSL_CERT_FILE`、`SSL_CERT_DIR`、`NODE_EXTRA_CA_CERTS` 及 `npm_config_*proxy`，修复代理环境下自动更新 `git`/`pnpm` 拉取失败（#379）
- **web**：Antigravity 额度卡圆心显示 `5h`/`周` 百分比、支持缩小为极小纯圆环且不出现滚动条（#377、#378）
- **web**：修复多会话卡片切换会话后 `data-composer-reading`/`data-composer-collapsed` 残留及焦点卡在侧栏按钮导致无法输入的问题；为 `sessionHub` 面板启用 `hoverFocus.move`（#378）
- **web**：Cross-Hub 配对卡片 `Copy LAN card` / `Copy HTTPS card` 按钮改为单行 `whitespace-nowrap` 双列布局并对齐刷新按钮，缺失 `relayOrigin` 时禁用 HTTPS 复制（#378）
- **web**：修复 `SourcePreviewApprovalBar` lazy mount 订阅竞态与窄栏探测，流式未就绪引用改为紧凑 chip 避免卡片一闪而过，稳定滚动锚点恢复、阻止 `inputMapJumpId` 在新消息到来时再次滚动、避免跟底时应用旧锚点（#366、#377）
- **web**：对齐跨 Hub 多会话工具栏至原生 `PaneToolbarScope` / `PaneStatusControls` / `AnchoredPanel` 并修复 SDK `thinking` 拒绝，无待接收共享时隐藏右上角共享按钮，将 `scheduled`/`waiting`/`pending`/`deferred` 工具状态显示为 `Running`（#368、#374、#375、#377）
- **codex**：排空证明中容忍归档子线程精确的 `CodexRpcError(-32600)` 错误并在 `resume` 确认后保留 `loadedThreadIds`（#367）
- **antigravity,web**：修复额度恢复自动重试崩溃、远端历史消息加载及输入抖动（#365）

### 依赖更新

- 升级 `@hono/node-server` `2.1.11 → 2.2.0`（#371）
- 升级 `lucide-react` `1.91.0 → 1.96.0`（#370）
- 升级 `dev-dependencies` 依赖组（`@types/node`、`prettier` 等，#369）

**完整变更记录**：[v1.0.9...v1.0.10](https://github.com/WuXiAIClub/agentopsdeck/compare/v1.0.9...v1.0.10)

## [1.0.9] - 2026-12-28

### 升级说明

- 向下兼容 `1.0.0`–`1.0.8`，直接替换发布包并重启 Hub / Connector 服务即可；保留旧版本目录以便随时回滚。
- **跨 Hub 联邦安全默认行为变更**：动态配对的接收端现默认关闭完整代理（`allowFullProxy: false`，仅开放显式共享资源的只读白名单）。对于你本人同时拥有的自有 Hub 互连，请在 **Control Plane → Federation Mesh** 中对应接收端卡片勾选开启「允许完整代理（仅限自有 Hub）」（`PATCH /api/hub/v1/federation/pairing/recipients/:binding/proxy`）。
- 定时发送队列以原子文件持久化于 Hub 数据库旁（`<hub-db>-scheduled-messages.json`，权限 `0600`），定时闲置自动更新策略随自更新状态自动落盘，无需新增环境变量。

### 核心亮点

- **Control Plane 2.0 与 Dashboard 仪表盘统一改版**：重构 `/gateway` 为四标签 Master-Detail 控制平面（**Nodes & Runtimes** / **Federation Mesh** / **Access & Security** / **Hub & System**），支持 `#/tab/gateway/<section>` 子路由、弹窗式节点/配对向导与完整深色模式；同步改版 `/dashboard` 对齐紧凑页头、24 小时活跃趋势（Sessions / Messages / Tokens）、Agent/模型占比、可点击 KPI 卡片筛选与真实统计（#335、#336、#337、#339、#356）。
- **零功能妥协的前端性能优化**：彻底根治持续 3D GPU 占用（65%–77%）、>1 核心空转 CPU 与接近 100 次/秒的样式重算风暴（Chromium CDP 现网实测空载样式重算 `0 次/秒`、布局重排 `0 次/秒`、空载主线程 `<0.5 ms/s`、非合成无限动画 `0 个`）；通过启动并行预加载（`StartupAuth`、`UnlockScreen`、`SessionWorkspaceView`、`WorkspaceSessionHub`、`MessageRichMarkdown`）、移除人为解锁/启动/骨架延迟与跨 Hub 有界 SWR 缓存大幅削减 LCP 瀑布；并为全部 47 处遗漏的表单控件补齐 `name` 属性（#357、#361）。
- **Hub / Connector 定时闲置自动更新与定时发送消息**：支持为 Hub 与各 Connector 配置按 `main`/`dev` 分支定时检查并在满足洁净工作区与无活跃运行任务的闲置窗口时自动更新重启（#358）；新增 Hub 持久化定时/延迟发送消息功能，支持重启恢复、幂等投递、5xx 重试退避，并在本地与跨 Hub 输入区内置联动 Antigravity 5 小时/每周额度重置时间（`+1 分钟`）的一键预设（#359、#361）。
- **跨 Hub 体验全面优化、单卡添加与完整代理隔离**：落实按接收端显式授权 `allowFullProxy` 并加固对端传输（#354）；新增内网直连 mTLS / 外网 HTTPS 双模式配对卡片一键复制（#322）、右上角悬浮分享收件箱（#323、#333）、右键「添加其他 Hub 共享卡片」无需复制整套布局（#344、#346）、乐观气泡 + 非中止高频轮询的丝滑跨 Hub 发送体验（#356）、实时尾随工具时间线与自动滚底同步（#351、#352）、64 MiB 跨 Hub 代理下载（#348、#349）以及跨 Hub 合并式多文件预览审批栏（#341、#350、#356）。
- **Antigravity 额度治理、单会话周额度上限与 503 风暴根治**：将周额度保留保护严格限定为仅针对 Gemini 模型分组（#320）；新增单会话 Gemini 周额度上限（发送前/后采样周额度差值累加，超限自动入队等待，#325、#330、#334、#355、#356）；将隐藏 Claude/GPT 开关移至卡片工具栏并保持单组卡片纵向缩小时不坍缩为四小环（#328、#353）；修复周额度保留触发期间易变时间戳导致的投影冲突事件风暴与 HTTP 503（#338）。
- **持久化虚拟会话组、跨 Agent 交接与零配置产物下载**：在多会话切换器中新增可重命名、随账号与布局持久同步的虚拟会话组（#315、#317、#318、#319、#329、#333）、支持目标运行时/节点选择的跨 Agent 会话交接弹窗（#316），以及面向 `.apk`/`.zip`/`.pdf`/`.tar.gz` 等构建产物的管理员 1 小时临时授权下载、紧凑不可用文件标签与单栏集中预览审批（#340、#341、#345、#355）。

### 新增功能

- **self-update**：新增定时闲置自动更新策略（`AodAutoUpdateSchedulePolicy`）、定期洁净工作区与零活跃运行检测，开放 Hub（`PUT/POST /api/system/update/schedule`）、Connector（`PUT/POST /api/connector/v1/self-update/schedule`）及 Hub→Connector 代理接口，并在系统页与节点详情页挂载 `AutoUpdateScheduleControl`（#358）
- **hub,web**：新增 Hub 持久化定时/延迟发送消息接口（`GET/POST /api/hub/v1/sessions/:sessionId/scheduled-messages`、`DELETE .../scheduled-messages/:id`、`POST .../:id/send-now`），覆盖生产异步与传统双路径，并在本地及跨 Hub 输入区集成 `ScheduledMessageControls`（含 Antigravity 5h / 每周额度重置后 `+1m` 快捷预设，#359、#361）
- **web**：上线 Control Plane 2.0 四标签工作台（`#/tab/gateway/<section>` 子路由、Master-Detail `NodeDetailWorkbench`、`AddConnectionModal` 向导、双通道联邦网格卡片、深色模式系统与用量面板）与统一视觉的 Dashboard 仪表盘（#335、#336、#337、#339）
- **antigravity,web**：新增单会话 Gemini 周额度上限存储、消息前后额度差值采样、超额自动入队拦截、会话模型弹窗内的 `SessionQuotaBudgetControl` 设置控件，以及卡片工具栏内的 Claude/GPT 显隐眼睛图标（#325、#328、#330、#334、#355、#356）
- **web**：新增持久化虚拟会话组模式、卡片重命名、统一的 `card-config-sync` 账号+布局同步机制以及跨 Agent 会话交接目标选择弹窗（#315、#316、#317、#318、#319、#329、#333）
- **federation,web**：新增右上角 `FloatingShareInbox` 悬浮收件箱、内网 mTLS / 外网 HTTPS 双模式配对卡片快捷复制、右键「添加其他 Hub 共享卡片」单卡目录弹窗以及按接收端独立开关 `allowFullProxy`（#322、#323、#333、#344、#354）
- **artifacts**：新增免配置产物文件临时授权下载（`kind='artifact'`，支持 `.apk`/`.ipa`/`.zip`/`.dmg`/`.pdf` 等常见交付物，1 小时时效、拦截软链与敏感文件名，并支持跨 Hub 64 MiB 代理下载，#345、#349、#355）
- **web**：会话运行中修改模型或参数时改为后置队列，待当前回合结束后自动应用（#327）

### 问题修复

- **antigravity**：在周额度保留保护激活期间固定 `quotaWait` 时间锚点并在 `AsyncSdkOwnedRuntime` 快照指纹中归一化易变时间字段，彻底消除 `ExecutionProjectionChanged` 导致的 HTTP 503 事件风暴（#338）
- **antigravity**：将周额度保留保护范围限定为仅检测 Gemini 模型组，避免 Claude/GPT 额度偏低误暂停 Gemini 会话（#320）；加固单会话预算差值夹紧、并发回合锁与删除清理（#355）
- **federation**：落实 `allowFullProxy` 默认关闭与显式共享只读白名单、将 `/proxy` 管理员权限校验提前到 `bodyLimit` 之前（支持 64 MiB 代理下载）、对短暂挂载探测失败自动重试后再报不可用、上报 `shareDeck` 跳过的会话引用、跨异步 `historyReads`/`api` 保留 `federatedBinding`，并将 `registerHubScheduledMessages` 完整注册到生产 `registerAsyncHubRoutes`（#321、#342、#343、#348、#349、#354、#361）
- **web**：以乐观用户气泡、即时清空草稿、非中止轮询触发器与 25 秒高频轮询彻底解决跨 Hub 多会话卡片发送卡顿；在跨 Hub 窗格启用合并式 `SourcePreviewApprovalBar` 与代理媒体/视频地址改写；在远端会话与挂载视图补齐实时尾随 `toolGroup` 时间线并复用 `useChatAutoScroll` 实现新工具自动滚底；修复 `AddFederatedCardDialog` 与 `FederatedSessionsHost` 因 `t()` 不稳定导致的闪烁重刷循环；全面隔离各面板的联邦缓存与存储作用域（#341、#346、#347、#350、#351、#352、#356）
- **web**：不可用文件引用改为紧凑行内标签并合并每条消息的预览审批至单一操作栏、隐藏注入用户回合的 `<SYSTEM_MESSAGE>` 唤醒包、缺失回执的发送恢复提示支持自动过期与本地遗忘、隐藏 Claude/GPT 后单组额度卡片纵向缩小时保持横向双环展开，并修复 Rules-of-Hooks 及 1.0.8 后全量审查发现的 P0/P1 问题（#312、#313、#324、#331、#340、#353、#356）
- **server**：加固产物临时授权隔离、自更新工作区与排空守卫、SSE 快路径背压及 Codex 恢复边界（#355）

### 性能、安全与工程治理

- **perf(web)**：移除非合成无限 CSS 动画与隐藏/空载 `backdrop-filter`，为工作区窗格启用 `contain: layout style`，收窄 `WorkspaceOrchestrationOverlay` 的 `MutationObserver` 监听范围，消除 `WorkspaceOsDesktop` 渲染期同步 `getBoundingClientRect()`，页面后台时暂停 1 秒定时器，启动并行预加载工作区与鉴权 chunk，为跨 Hub 会话补充有界 SWR 缓存，为全部 47 处遗漏表单控件补齐 `name` 属性并新增 `perf-guard.test.ts` 回归守卫（#357、#361）
- **security**：升级 `hono`（`4.13.20 → 4.13.26`，#314 / #332）并将 `@babel/core` 与 `@babel/helper-compilation-targets` 下的传递依赖 `semver` 覆盖至 `^6.3.2`（修复 Dependabot GHSA-rfgr-cjwv-66j6，`pnpm audit --prod --audit-level=moderate` 0 漏洞，#360）
- **ci,hygiene**：为 `scripts/ci-dev-server-tests.mjs` 补充目录级回退映射，修复 `scripts/aod-doctor.mjs` Windows 入口路径判定，将 `tr()` 纳入 `scripts/check-i18n-catalog.mjs`（全量校验 5,590 处调用 0 缺失），拆分 `MountedTranscript.tsx` 清零全部 3 条 Vite 动静混引告警，脱敏 8 个测试文件并补齐 `card-config-sync.test.ts` 单测（#360）

**完整提交对比**：[v1.0.8...v1.0.9](https://github.com/WuXiAIClub/agentopsdeck/compare/v1.0.8...v1.0.9)

## [1.0.8] - 2026-12-21

### 升级说明

- 向下兼容 `1.0.0`–`1.0.7`，直接替换发布包并重启 Hub / Connector 服务即可，保留旧版本目录以便随时回滚。
- 跨 Hub 资源联邦默认保持关闭（`AOD_FEDERATION_ENABLED=true` 按需开启），使用独立 SQLite 数据库，既有单 Hub 部署无需修改配置。
- 后端 `@simplewebauthn/server`（`14.2.1`）与前端 `@simplewebauthn/browser`（`14.2.0`）已同步升至 v14，兼容既有 Passkey 凭据并新增 WebAuthn L3 标准 transport 白名单校验。

### 核心亮点

- **跨 Hub 资源联邦与免重启热配对**：提供完整的跨 Hub mTLS 会话共享与协作能力——支持全运行时本机会话动态分享（Codex / Claude Code / Antigravity / Hermes / OpenClaw）、联邦 SQLite 独立 Worker 线程隔离（`federation-owner-worker.ts`）、基于配对卡片的免重启热配对（发布端通过 `server.setSecureContext` 动态刷新受信叶证书上下文，接收端按对端叶证书做严格指纹钉扎，无需预合并 CA）、收件箱自动拉取待接受邀请、挂载目录富元数据展示、来源配对在线/离线状态与移除管理、可视化跨 Hub 联邦拓扑布局、带控制命令防护与 UTC 每日配额的原生协作、受限原生/隔离创建、多源故障自动回退、独立 Connector 冷会话按需水合，以及混合桌面共享布局（`a73b535`、`5830547`、`cc69ec1`、`8a02d04`、`215ff9a`、`af00fd6`、`540c917`）。
- **Hub / Connector / 联邦设置 UI/UX 与深色模式统一**：对齐 Tailwind v4 `@custom-variant dark` 与 `html[data-color-mode="dark"]`，全面优化设置页、Hub/Connector 管理页与执行环境向导的深色视觉与信息层级，新增独立的 **Cross-Hub Federation** 联邦拓扑页签，并修正 `AOD_FEDERATION_FILE` 环境变量与双端同 `bindingId` 热配对引导（`a7a6670`、`af00fd6`）。
- **Codex 恢复与队列解锁加固**：节流 `cleanup-unconfirmed` 队列重试并消除误报 `rollout-snapshot-wait` 循环；冷加载保留历史停止恢复证明，并在 `abandonUnboundUnknown` 中清理无绑定执行记录与过期排队，彻底解决会话假死卡队列问题（`3aef0f3`、`8563601`、`cf63efc`）。
- **Hub SSE 多页追赶卡顿修复与 CI/CD 体系治理**：修复 Hub SSE 持久事件多页补发（每页 16 条）在页间强制休眠 2 秒的线上缺陷；一次性修复 4 个长期红灯的 `server-source` 测试分片（3/5/6/11，GitHub Actions 12/12 全部转绿）、修复 Windows 跨平台 smoke 断言、补齐 `core:federation` 测试分类、优化 `.github/dependabot.yml`（指向 `dev`、分组管理 `@tiptap/*` 与 `@simplewebauthn/*`、屏蔽 TS 7 / Node 26 破坏性大版本）并新增变更文件定向服务端测试脚本 `scripts/ci-dev-server-tests.mjs`（`3999248`）。
- **前端包体积守卫与核心依赖现代化**：将 `MountedSessionsGroup` 改为懒加载，确保 `markdown-renderer` 不进入首屏 JS 预算；整组同步升级全部 8 个 `@tiptap/*` 包至 `3.35.3`、双端升级 `@simplewebauthn/*` 至 v14，并合入 `lucide-react`（`1.91.0`）、`@tailwindcss/vite`（`4.3.5`）与 `actions/setup-node`（`7.2.0`）更新（`8a02d04`、`b0cb261`、#301、#305、#306）。

### 新增功能

- **federation**：新增可选跨 Hub 会话共享、共享工作区布局、隔离参与/创建原语及架构 RFC 文档（`a73b535`、`5830547`）
- **federation**：支持全运行时本机会话动态分享、分享前范围预览、原生协作与创建桥接、配对卡片热配对与收件箱 UI（`cc69ec1`）
- **federation**：支持零预共享 CA 自签 Hub 动态刷新 mTLS 受信叶证书、`GET /mounts` 富元数据目录、已配对来源列表与离线提示、多源故障回退及独立 Connector 冷会话 `hydrate`（`8a02d04`）
- **federation**：支持默认「长期有效（直到取消）」（`hours: 0`，兼容 `30 天`/`7 天`/`24 小时`/`1 小时`），新增原子打包接口 `POST /sharing/:binding/share-deck`、命名共享布局（`federation_layouts.name`）、授权复用与自动开启协作，并在 `GET /layouts` 中返回 `pendingInvitations`
- **web**：在桌面布局菜单中新增 **一键分享当前卡片组**（勾选卡片、可选一起对话、长期默认、一键同步更新）与接收端 **一键接收并打开**，并在 `MountedSessionsGroup.tsx` 同步显示长期共享标识
- **web**：全面优化 Hub / Connector / Federation / Settings 页面 UI/UX 与深色模式（对齐 `@custom-variant dark`），新增独立的 **Cross-Hub Federation** 联邦拓扑布局页签并修正 `AOD_FEDERATION_FILE` 及双端同 `bindingId` 配对引导（`a7a6670`、`af00fd6`）
- **federation**：新增右键快捷分享会话、多会话切换器（`SessionHub`）内直接展示挂载会话、与原生统一的 `DesktopComposerDock` 以及全功能远端会话控制（模型切换、思考强度、重命名、用量、文件、技能、搜索）（`75852ba`、`57cd80e`、`4cd6f90`）
- **federation**：新增基于 HTTPS 应用层签名的联邦对端传输协议（`/api/federation/peer/v1/*`），支持直接经由 Cloudflare Tunnel 等 TLS 终结型 HTTP 隧道跨公网互联，无需四层直连透传（`91f58ae`）
- **codex**：支持实时拉取提供商 `/models` 接口并与显式 `model_catalog_json` 合并，会话模型下拉菜单可自动发现新模型（`0034fa3`）
- **security**：新增内存有界的内置 `TrafficGuard` 滑窗限流（每 IP / IPv6 `/64` `600 req/60s`、满载 `__overflow__` 桶防爆内存）与递增临时封禁（`60s` 内连续失败 20 次触发 `60s → 300s → 900s`），覆盖常规 Auth/Hub（`/api/*`、`/api/auth/*`）、Hub ↔ Hub 联邦（`/api/federation/peer/v1/*`）与 Hub ↔ Connector（`/api/connector/v1/*`）（`8fbce38`）
- **ci**：新增按变更文件挑选服务端单测的守卫脚本 `scripts/ci-dev-server-tests.mjs`，并在 `scripts/test-modules.mjs` 中新增 `core:federation` 子类（`3999248`）

### 问题修复

- **federation**：将联邦运行时 SQLite 独立至专用 Worker 线程（`federation-owner-worker.ts` / `async-federation-owner.ts`），满足生产数据库根审计约束并避免阻塞主事件循环（`215ff9a`）
- **federation**：修复 `createSurfaceNativeBridge.createSession()` 未解析 Connector 返回的 `{ key }` 字段导致 M4 原生创建误报 `outcome_unknown` 的问题，并补齐 `availableRuntimes()` 对启动前已配置 Hermes/SDK 运行时的识别（`540c917`）
- **antigravity**：移除 `apps/server/src/routes/connector.ts` 中过期的 `409 Antigravity attachments are not supported` 拦截，并在 `routes/connector.ts` 与 `async-connector-surface.ts` 将 `antigravity.features.attachments` 修正为 `true`（对齐 `agy acp` 的 `promptCapabilities.image: true`），恢复图片与文本附件发送
- **web**：修复 `.session-workspace-controls button`（`1.65rem` 方框）导致书签菜单中 `SharedLayouts` 全部文字按钮被挤压成竖排重叠的问题，并在打开共享卡片组副本后自动收起快捷布局菜单、优化表单排版与主按钮对比度（`418ca6c`、`d252a7d`）
- **federation**：跨 Hub 共享会话（`MountedSessionsGroup` `Transcript`）改用 AOD 原生消息气泡（`data-message-bubble`）、`MarkdownText`（标题、列表、表格、引用、行内代码、带复制按钮的代码块、编排消息卡片及远端链接安全处理）、`MessageReadingActions`（复制/专注阅读）以及自动滚动与「跳到最新消息」，替代原先缺少 `@tailwindcss/typography` 的裸 `prose` 文本渲染（`ea9cc55`）
- **federation**：新增联邦 mTLS `/snapshot`、`/media`、`/detail`、`/command` 路由与 Worker RPC，前端复用原生 `DesktopMessageWithTools`（工具时间线与点击加载完整输出、时间戳、媒体附件代理、运行状态与模型徽章、支持附件上传/粘贴/拖拽、`/stop`、`/compact` 的输入框以及上翻即显示的「跳到最新消息」），对旧版对端保留 `/messages` 自动回退（`701f757`）
- **federation**：多 Hub 共享布局与实时运行扩展至**全部 26 类卡片**（笔记本、笔记本组、任务看板、状态/自定义指标卡、白板、draw.io、网站、报告、文件浏览器/编辑器/图片查看、Git 目录树/仓库状态、Issue、研究、媒体库、Antigravity 额度、终端、浏览器、Docker、主持人控制台、编排舞台、子智能体、多会话切换器、卡片堆叠、总览），新增 `Slot.card` v2 元数据、`Pane.federation`、带严格路径拦截的 mTLS `/hub-proxy`（屏蔽 auth/federation/access/tokens/users/passkeys/pairing/connector 及路径穿越）、`scopedApi()` / `useScopedApi()` 与 `FederatedSessionsHost`（`b7f80e9`）
- **federation**：远端会话输入区统一为原生 `FederatedNativeComposer`（`Enter` 发送、`Shift+Enter` 换行、IME 安全 `isPlainEnter`、字数与附件统计、拖拽/粘贴、停止/压缩/队列/收起），覆盖 `MountedSessionsGroup` 与 `FederatedSessionsHost` 全部远端卡片；同时新增持久化来源审计（`federation_message_audit` 表、结构化 `federation-audit` 日志、管理员接口 `GET /api/hub/v1/federation/audit` 以及消息气泡上的 `ChatMessage.federationOrigin` 来源徽章）
- **federation**：全面加固 HTTP 隧道场景下的多 Hub 与 Connector 传输与性能——keep-alive mTLS、ETag 快照增量与媒体 `304`、Brotli/gzip 压缩（含 `POST /hub-proxy`）、增量 SSE、区分 `503`/`404`、关停立即中止 SSE、worker IPC 前预检签名信封与流式体限长超时、按 peer 分桶的 nonce 防重放、`45s` SSE 空闲看门狗、POST 请求体独立 `ArrayBuffer` 拷贝、`knownRevision` 未变化跳过 IPC/轮询拷贝与有界快照缓存、后台标签页暂停轮询、重连与 SSE 生命周期随机抖动，以及 Connector 幂等 GET/HEAD 断连单次重试（`93f894b`、`f69640c`、`0d941f9`、`409fe72`、`4d723fb`、`d9a85b0`、`4e289a4`、`745ae15`、`3e13440`）
- **self-update**：忽略已包含在 `currentRevision` 中的发布标签，避免误报更新提示（`60a03c7`）
- **web**：平滑发送延迟与排队提示、稳定焦点/滚动与 `SessionHub` 自动跟随、关闭窗格保留空位不自动挤占、终端支持复制粘贴与独立右键菜单、Antigravity 额度失败保留上次缓存、左侧导航栏精简为纯图标悬浮提示、`prefers-reduced-motion` 提示收拢至工具栏红点气泡并新增小尺寸四环同心圆额度仪表、停靠/浮动窗格均支持四角拖拽缩放、右侧 `#` 输入导航限定在可见高度内滚动并优先展示最新输入（`fc91ef0`、`3e13440`）
- **web**：修复粘贴超长文本（>4,000 字符）后输入框无法打字的问题——`LongTextReference` 可编辑模式改为仅在手动点击「折叠」时隐藏，跨阈值不丢焦点与 IME 状态；并在 `use-pane-hover-focus.ts` 中于 `paste` 与非组合态 `input` 时清理残留 `composing` 状态（`8fbce38`）
- **antigravity**：修复 `AntigravityOwnedRuntime` 漏传 `sdk_attachments` 与 `context` 的问题，恢复 Hub → 远端 Antigravity Connector 图片附件经 ACP `session/prompt` 转发（`d8c72b0`）
- **source-preview,federation**：`parseSourceReference` 支持解析本地 `file:///` 与 `file://localhost/` URI（继续拒绝远端主机）；跨 Hub 挂载会话支持经发布端联邦代理只读预览 `/api/hub/v1/federation/mounts/<uuid>/media/<messageId>/<sha256>`（禁用临时授权按钮、不读消费端本地磁盘），并将 `remote` 完整透传至 `DesktopMessageWithTools` / `DesktopMessageBubble`（`7f7c572`、`bf35188`）
- **security**：完成 `1.0.8` 发布前安全加固——`/proxy/:binding/*` 校验 Hub 管理员权限、`hub-proxy-path.ts` 规范化并拦截双重编码/百分号编码/大小写绕过、`hubProxy` 响应流式限长 8 MiB 且 `/proxy` 请求上限设为 5.5 MiB 并严格校验 `bodyBase64`、对端代理响应统一加 `X-Content-Type-Options: nosniff` 并对非白名单 MIME 强制 `attachment` + `sandbox`、修复压缩 IPv6 `/64` 前缀展开、`TrafficGuard` 共享溢出桶不触发封禁、已认证成员 `403` 不计入鉴权失败封禁、`isSensitiveSourcePath` 规范化 macOS `/private/etc` 与 `/private/var`
- **ci,i18n**：补齐 `MountedSessionControls`、`MountedSessionsGroup`、`SharedLayouts` 全部遗漏文案，更新 `application-local-hub-async.test.ts` 对 `pendingInvitations` 的断言，抽离零数据库依赖的 `hub-proxy-path.ts` 修复 `audit-production-database-roots.test.mjs`，并修复 `long-text-reference.test.ts` 在 `run-source-tests.mjs` 临时目录中的路径解析（`4c54d26`）
- **web**：为 `useLayoutSync('current')` 增加 `shouldAutoApplyRemote` 保护，避免其他标签页或设备同步过来时静默替换当前已打开的非空布局（改为弹出冲突提示由用户决定）
- **sse**：修复 `apps/server/src/hub/event-stream.ts` 持久事件多页补发在页间休眠 2 秒的问题，游标推进后立即连续读取下一页（`3999248`）
- **codex**：修复 `cleanup-unconfirmed` 高频空转重试、`rollout-snapshot-wait` 误报、冷加载丢失历史停止证明以及 `abandonUnboundUnknown` 未清理无绑定执行记录导致队列阻塞的问题（`3aef0f3`、`8563601`、`cf63efc`）
- **codex**：在 `retainAssistantOutput` 中落实单会话 `outputBudgetExceeded` 拦截并在回合/缓冲区重置时清理（`3999248`）
- **web**：将 `MountedSessionsGroup` 改为 `React.lazy` 懒加载，恢复首屏 JS gzip 包体积预算通过（`8a02d04`）
- **ci,tests**：修复 `scripts/run-script-tests.test.mjs` 与 `scripts/run-source-tests.test.mjs` 的 Windows 路径/平台断言，并同步修复 `codex/app-server-completion-security.test.ts`、`projection/deck-store.test.ts` 与 `lifecycle/process-entrypoint.test.ts`（`3999248`）

### 依赖与 CI 更新

- **web**：8 个 `@tiptap/*` 包同步升至 `3.35.3`，合入 `lucide-react`（`1.21.0 → 1.91.0`，#305）、`@tailwindcss/vite`（`4.3.1 → 4.3.5`，#306）与 `tailwindcss`（`4.3.1 → 4.3.5`，已替代 #309）（`b0cb261`、`43b8d5c`、`6366453`、`8fbce38`）
- **server,web**：同步升级 `@simplewebauthn/server`（`13.3.2 → 14.2.1`）与 `@simplewebauthn/browser`（`13.3.0 → 14.2.0`），并补齐 WebAuthn L3 `AuthenticatorTransport` 白名单清洗（`b0cb261`）
- **ci**：升级 `actions/setup-node`（`7.1.0 → 7.2.0`，#301），重构 `.github/dependabot.yml` 指向 `dev` 并为 `@tiptap/*` 与 `@simplewebauthn/*` 建组（`3d7ba23`、`3999248`）

**完整提交对比**：[v1.0.7...v1.0.8](https://github.com/WuXiAIClub/agentopsdeck/compare/v1.0.7...v1.0.8)

## [1.0.7] - 2026-12-17

### 升级说明

- 向下兼容 `1.0.0`–`1.0.6`。本版本基于全栈审查与优化报告，累计通过 **123 个独立 PR（#168–#290）** 完成了 P0/P1/P2 及工程类 P3 的全面加固与优化。

### 核心亮点

- **全栈安全与认证加固**：为前端 HTML 响应补齐 `X-Frame-Options: DENY`、`CSP frame-ancestors 'none'` 与 `Referrer-Policy`；新增 JSON 请求体字节上限守卫（HTTP 413）、敏感文件下载过滤器、IPv6 `/64` 限流分桶、Session Token 哈希落盘、全设备注销纪元、更新清单 HTTPS/跨盘路径校验及内网 SSRF 主机防护。
- **稳定性、流式传输与内存安全**：新增上游 SSE 空闲看门狗、带溢出计数的流式环形缓冲、带全抖动与离线感知的重连退避、前端 `lazyWithRetry` 分片重试、可重置重试门控、子进程帧纪元守卫以及带 TTL 的 `BoundedLruMap` 有界缓存。
- **前端设计系统、响应式与多媒体**：引入语义化设计 Token、暗色别名与 z-index 层级契约（`tokens.css`）、无障碍高对比度 `StatusBadge`、统一可关闭层栈 `DismissLayerStack`、700px 断点迟滞与 iPad 分屏回退/手动模式覆盖、图片 MIME/尺寸策略及语音/TTS 分片与静音检测工具。
- **新协议扩展、多 Agent 协作与跨平台**：增强 OSC 7501 rev 0.4 解析器（`?` 查询、`blocked`/`kind`/`progress`），新增 AHP 多版本与能力交集协商、Tunnel 客户端主体限流与主机管理操作保护、多 Agent 并发槽位池 `OrchestrationSlotPool` 及 Windows/macOS 跨平台路径与运行时工具。
- **测试体系、共享契约与 CI 规范**：支持 `AOD_TEST_COVERAGE=1` 覆盖率采集与孤立测试守卫、统一共享包 Wire DTO 契约与基础工具（`wire-contracts.ts` / `common-utils.ts`）、新增 Dependabot 自动更新配置及架构运维/术语文档。

## [1.0.6] - 2026-12-15

### 升级说明

- 自 `1.0.0`–`1.0.5` 向下兼容，直接替换发布包并重启服务即可；保留旧版本目录以便一键回滚。
- Hub 编排组现已支持通过事件驱动的 Connector SSE 订阅在后台自主运行，关闭浏览器也能持续派发与回报。

### 重点更新

- **事件驱动 Hub 后台自主编排**：彻底消除对浏览器轮询的依赖，Hub 改为按活跃编排组订阅 Connector SSE 事件流（`message.created` / `session.updated` / `turn.completed`）并即时精准收割单会话指令，配合 60 秒低频对账兜底、非阻塞任务列表与未转义引号容错解析器（#148、#160、#163、#164）。
- **堆叠卡片组（Card Stack）与笔记本组（Notebook Group）**：新增支持活动感知自动轮播、动态照片墙、悬停暂停、文件浏览/查看、智能尺寸阈值与单卡放大/还原的「堆叠卡片组」（#149、#151、#154、#157、#159），以及多标签「笔记本组」工作区卡片（#161）。
- **Codex 恢复与后台保护可见性**：为无 `runId` 绑定的 `send_unknown` 会话新增前端可点的「确认放弃并恢复队列」安全恢复入口，将 `send_unknown` 纳入快速恢复轮询，并在 `systemError` 线程存在活跃后台终端时保留后台工作保护提示（#155、#158、#162）。
- **布局同步与内嵌窗格稳定性**：修复账号布局冲突点击「使用账号中的布局」无响应的问题，支持切换包含不可用会话的已保存布局（以占位符展示），并增加 450ms 兜底拉取避免内嵌会话卡在 `Loading messages…`（#150、#152、#153）。

### 新增功能

- **server**：Hub 后台编排升级为事件驱动 Connector SSE 精准单会话收割 + 60 秒低频对账兜底（#163、#164）（`7b3ba0a`、`8883025`）
- **web**：新增多标签「笔记本组（Notebook Group）」工作区卡片（#161）（`6b65278`）
- **web**：新增「堆叠卡片组（Card Stack）」，支持自动轮播、动态照片墙、文件浏览/查看、智能阈值与单卡放大/还原（#149、#154、#159）（`9c8a737`、`1df0d11`、`47e5a3a`）
- **server,web**：为无绑定 `send_unknown` Codex 会话新增安全放弃并恢复队列能力（#158）（`184dd4e`）
- **web**：允许切换到包含不可用会话的已保存布局并以占位符呈现（#152）（`4f330fd`）

### 体验优化

- **server,web**：编排指令非阻塞收割与编排舞台加载渲染优化（#148、#151）（`fcc8ca4`、`8656212`）
- **web**：优化排队标签对比度与排队卡片高度上限、放宽发送去重时钟容差、展示等待执行者回报状态并补充 Compact 禁用提示（#146、#147）（`f94e02d`、`21c50ec`）

### 问题修复

- **codex**：修复 `systemError` 线程存在活跃后台终端时丢失后台工作保护提示的问题（#162，替代 #156）（`461e171`）
- **shared**：为包含未转义双引号的 `aod-dispatch` / `aod-report` 指令块增加线性时间容错解析器（#160）（`17e681e`）
- **web**：修复文件浏览器在堆叠卡片组中的紧凑布局问题（#157）（`92a0730`）
- **codex**：将 `send_unknown` 纳入快速恢复刷新间隔（#155）（`d1c26d4`）
- **web**：修复编排舞台与堆叠卡片组内嵌会话偶发卡在 `Loading messages…` 的问题（#153）（`7b56de2`）
- **web**：修复布局同步冲突快照过期时 `useRemote()` 无法重新拉取最新远端布局的问题（#150）（`865488b`）

## [1.0.5] - 2026-12-09

### 升级说明

- 自 `1.0.0` / `1.0.2` / `1.0.4` 向下兼容，支持直接替换为最新 Release 包并重启服务，保留旧版本目录以便一键回滚。
- 支持可选的零中断重启保护（独立运行时守护进程 `AOD_RUNTIME_DAEMON_AUTO_START=true`，详见 [独立运行时守护进程指南](docs/codex-daemon.md)）。

### 重点更新

- **零中断重启与独立运行时守护进程（Phase 3）**：新增升级优雅排空与重启自动续接账本，以及支持 Linux / macOS（Unix Socket）与 Windows（Named Pipe / Loopback TCP）的 Codex 与 Antigravity 独立守护进程桥接、重启空窗期双向 RPC 缓冲、一键自动启动，以及自更新面板运行保护状态联动（#124、#125、#134、#136）。
- **多 Connector 工作区与编排舞台卡片**：新增动态「编排舞台（Orchestration Stage）」工作区卡片、将编排信封与 `aod-dispatch` / `aod-report` 指令渲染为可折叠工具卡片、会话标题栏紧凑 Connector 徽章，以及 Antigravity 额度、终端、仪表盘、会话中心、子智能体与主持人卡片的全面多 Connector 适配（#122、#126、#127、#128、#129、#131）。
- **高分小屏与紧凑界面打磨**：针对 `<15"` 高分辨率笔记本屏幕优化密度，新增紧凑工具链首尾折叠、悬浮操作按钮、紧凑输入栏与自适应卡片缩放，并允许关闭布局中的最后一张卡片/会话窗格（#130、#133、#135）。
- **两轮全栈深度审查加固**：覆盖安全校验、跨平台兼容、热路径性能、内存与监听器清理、认证/SSRF 护栏、SSE 持久化与临时流拆分、图片魔数校验与过期清理、遗留死模块清理及 CI 稳定性修复（#137、#138）。

### 新增功能

- **phase3,runtime,ui**：跨平台多智能体独立守护进程桥接（Codex 与 Antigravity）、双向 RPC 缓冲、一键自动启动与自更新面板状态联动（#125、#134、#136）（`08075b5`、`00dd2cc`、`c5f2996`）
- **self-update**：新增优雅排空与重启后自动续接账本（#124）（`99ecd5d`）
- **web**：新增动态编排舞台（Orchestration Stage）工作区卡片，并将编排信封与 `aod-dispatch` / `aod-report` 渲染为可折叠工具卡片（#128、#131）（`b84807b`、`8e9bcea`）
- **web,antigravity**：为 Antigravity 额度、终端、仪表盘、会话中心、子智能体与主持人卡片补齐多 Connector 支持（#126、#127）（`216ce03`、`9da4886`）
- **web**：允许关闭布局中最后剩余的卡片或会话窗格（#130）（`418c192`）
- **web**：在会话卡片标题栏展示紧凑 Connector 徽章（#122）（`f474794`）

### 优化与体验改进

- **web**：优化高分小屏（`<15"`）界面密度，打磨紧凑工具链、悬浮操作、紧凑输入栏与响应式卡片自适应（#133、#135）（`a568549`、`40694c3`）

### 安全与可靠性加固

- **audit-wave-1**：完成首轮全栈深度审查加固，覆盖安全边界、Linux/macOS/Windows 跨平台兼容、热路径性能优化及内存与监听器生命周期清理（#137）（`c08b2b7`）
- **auth,hub**：加固 Cookie 与 Origin 校验，新增可选 `AOD_CONNECTOR_DENY_PRIVATE_NETS` SSRF 防护开关，并完善单会话/单 Agent 异常隔离与自动恢复，避免单个底层进程异常影响整个 Hub 或阻塞其他会话（#138）（`b6747d2`）。
- **media,web**：为消息与媒体接口增加请求体上限与超时控制（明确返回 413/408）、图片魔数校验（拦截伪装成图片的 SVG/HTML/XML）与 7 天过期入站媒体定时清理；前端放宽压缩前原图上限至 48 MiB、支持拖拽上传与入队前 502/503/504/网络瞬断重试，并为图片灯箱补齐背景滚动锁定、适应窗口 / 1:1 缩放切换与加载失败兜底（#138）（`b6747d2`）。
- **sse,web**：在 SSE 事件代理与流式推送中拆分持久化与临时修订以减少无效 SQLite 回放，前端接入 rAF 批处理的快路径消息/会话增量更新与重叠前缀恢复，合并工作区面板 `ResizeObserver`，修复暗黑模式编排徽章对比度与弹窗 z-index 层级，并清理无引用的遗留模块（#138）（`b6747d2`）。

### 问题修复

- **server**：优化重启后自动恢复与续跑链路，将重启中断的 SDK 运行态收口为中性 `interrupted`，并在 `unknown`/`409` 时自动触发恢复与有界重试续跑（#143）（`0e528a3`）
- **web**：稳定将编排消息渲染为可折叠卡片（#142）（`bba2581`）
- **web**：修复桌面端悬停消息底部操作栏在 `overflow-hidden` 气泡内的定位问题（#141）（`4429635`）
- **web**：将自更新弹窗挂载至 `document.body` Portal，避免 `inert` 导致页面卡死（#140）（`0d6afb4`）
- **server**：在 Codex 合批历史读取中先保留原生附件槽位再做可见性过滤，避免隐藏图片导致历史同步误报失败（#132）（`f242fc7`）
- **web**：收起编排舞台槽位中溢出的工具栏操作按钮（#129）（`62eac7a`）
- **web**：将更新提示浮窗挂载至 `document.body` Portal，避免被侧边栏裁剪遮挡（#121）（`1a82d32`）

### 文档与维护

- **ci**：修复 `scripts/run-source-tests.mjs` 中 `AOD_TEST_RETRY_FLAKY=1` 的重试次数放大问题，在 `cancel-in-progress` 中保留 `main` 分支流水线，在 `dev-fast-check` 中补充脚本与前端单测，并在 `release.yml` 中加入 `pnpm check:security`（#138）（`b6747d2`）
- **docs**：补充 Hub 角色与 Connector Token Scope 双语文档（#123）（`8ea1eee`）
- **api**：同步 `dev` 分支上的 `docs/api/openapi.json`（`676d8a7`）

**完整提交对比**: [v1.0.4...v1.0.5](https://github.com/WuXiAIClub/agentopsdeck/compare/v1.0.4...v1.0.5)

## [1.0.4] - 2026-12-08

### 升级说明

- 向下兼容的周度发布版本，支持直接替换为最新 Release 包并重启服务，保留旧版本目录以便一键回滚。

### 新增功能

- **web**: add floating focus lightbox for chat images (#116) (`ae23142`)
- **web**: compress image uploads, extend media timeout, and retry un-admitted timeouts (#114) (`8c6d36f`)
- **web**: make plain-message command recovery quiet and unobtrusive (#113) (`040c071`)
- **release**: add stable/preview release channels (main vs dev) with CI/CD, Web UI and CLI selector (#111) (`ca67d4f`)
- **hub,connector,web**: add remote Connector host info and Hub-controlled self-update (#110) (`8676c35`)
- **web**: unify right-click context menu UI and add release-aware NEW badges (#109) (`7693c01`)

### 优化与体验改进

- **web**: preload markdown renderer to eliminate raw markdown flash on refresh (#112) (`df6b317`)

### 问题修复

- **web,server**: optimize >500k px image compression, body buffering, and upload deadlines (#118) (`9a94365`)
- **web**: unify right-click context menu item styling (#117) (`1ea890d`)
- **antigravity**: support Linux, macOS, and Windows runtimes (#115) (`27a4bcd`)
- **release**: constrain SHARED_IMPORT_RE to single import block (#108) (`12bcbd6`)
- **orchestration**: auto-inject moderator role context and deduplicate replays across restarts (#107) (`0c006f8`)
- **web**: prioritize full session title width before action icons in caption overflow (#106) (`0d5d1ca`)

### 文档与维护

- run lightweight fast-check on dev and full matrix only on main (#119) (`2faa61b`)

**完整提交对比**: [v1.0.3...v1.0.4](https://github.com/WuXiAIClub/agentopsdeck/compare/v1.0.3...v1.0.4)

## [1.0.3] - 2026-12-06

### 升级说明

- 向下兼容的周度发布版本，支持直接替换为最新 Release 包并重启服务，保留旧版本目录以便一键回滚。

### 重点更新

- **orchestration**：完整落地跨 Connector 多会话角色编排（Phase 1–6），涵盖主持人/执行者契约与 REST API、派发与回报引擎、通用 Agent 协议与指令自动收口、工作区编排控制抽屉、行内角色徽章、仅在活跃派发/回报期间显示的画布拓扑动效、中英双语文档与端到端测试（#87、#88、#89、#90、#91、#92、#95、#96、#103）。
- **web,ui**：重构统一管理控制台与可视化仪表盘、重设计原生 Token 用量弹窗、推出悬浮液态玻璃设置面板、升级支持文件夹与标签的统一笔记本页、优化机器指标与用量汇总视图、改进桌面端工具链悬浮预览与链尾展开、新增上下文 Token 浮框与粒子动效、增强版本/服务更新醒目浮窗通知与布局同步冲突提示，并全面打磨移动端 Web 与 iOS/Android 体验（#77、#78、#79、#81、#83、#85、#86、#93、#97、#98、#99、#100、#103、#104）。
- **perf,accounting**：实现按模型精确统计的 Token 与工具上下文计量、按屏幕尺寸与 Hub 健康度自适应的会话缓存与预加载、切页后台静默同步消息、消除工具面板展开与输入框伸缩抖动，以及彻底解决浏览器窗口缩放 2–3 秒卡顿（#80、#82、#84、#94、#102）。
- **connector,ci**：补全 Windows 本机 Shell 探测与安全运行环境、`node-pty` 不可用时自动回退至 `python3` PTY，并加固 CI 审阅台账门禁与瞬态分片重试（#75、#76、#101）。

### 新增功能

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

### 优化与体验改进

- **web**: eliminate 2-3s freeze on browser window resize (#102) (`900c7c0`)
- **web**: silently sync open tab messages in background (#94) (`0909ec1`)

### 问题修复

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

### 文档与维护

- stabilize review-ledger PR gate and retry transient source shard flakes (#101) (`4f6fc42`)
- **orchestration**: add bilingual guide and cross-connector E2E tests (Phase 6) (#92) (`696b2cc`)

**完整提交对比**: [v1.0.2...v1.0.3](https://github.com/WuXiAIClub/agentopsdeck/compare/v1.0.2...v1.0.3)

## [1.0.2] - 2026-12-04

### 升级说明

- 向下兼容的周度发布版本，支持直接替换为最新 Release 包并重启服务，保留旧版本目录以便一键回滚。

### 重点更新

- **web,ui**：全面升级界面体验，重构左侧主导航、仪表盘、用户、渠道与代理/网关页（合并媒体至代理页并隐藏未使用的 OpenClaw 入口），新增独立的全局与会话笔记本管理页，优化经典暗黑模式与切换流畅度，统一右键菜单样式，并完善画布卡片交互（多会话切换卡片内新建会话不再弹出额外画布框、卡片新增「填充空余区域」按钮）（#62、#63、#64、#65、#72、#73）。
- **sse,terminal**：新增 SSE 消息与会话状态快路径流式推送以降低聊天延迟，支持工作区终端 OSC 7501 状态徽章，并新增管理员界面一键开关 Connector 终端授权（#60、#61、#72）。
- **perf,server,web**：将 Web 静态资源、自更新持久化及 Antigravity 额度保护/会话绑定 I/O 改造为异步，对 Hub 扇出循环做有界并行优化，停用空闲状态 1 Hz 进度定时器，并为内存缓存增加上限与已删会话清理（#66、#67、#68、#71）。
- **reliability,release,ci**：加速清除 Codex 回合结束后的后台任务保护态以避免误飘红，提升自更新构建 V8 堆内存下限并修复 `upToDate` 状态陈旧问题，在发布打包阶段增加 `@agentopsdeck/shared` 导出完整性校验，并加固 CI 接口/国际化/发布流水线检查（#58、#59、#69、#70、#73）。

### 新增功能

- **ui,server**: polish sidebar, settings, dark mode, context menus, and admin terminal toggle (#72) (`d7f3045`)
- **web**: add dedicated global and session notebooks management page (#64) (`391bc71`)
- **web**: overhaul primary navigation, dashboard, users, channels, and merge media into agents (#63) (`9d625e4`)
- **web**: optimize agents/gateway UI and hide unused OpenClaw surfaces (#62) (`573352f`)
- **sse**: add ephemeral message/session fast-path streaming (#61) (`879bf67`)
- **web**: support OSC 7501 status badges in workspace terminal (#60) (`f7eff44`)

### 优化与体验改进

- **server,web**: bound unbounded in-memory caches and clean deleted session state (#71) (`12e66c2`)
- **hub,web**: bound-parallelize Hub fan-out loops and gate idle 1Hz progress timer (#68) (`1a05b25`)
- **antigravity**: make quota-guard persistence and session-binding I/O async (#67) (`a5869c3`)
- **server**: make web-bundle serving and self-update persistence async (#66) (`a169698`)

### 问题修复

- **release,web**: verify staged shared exports and improve canvas card UX (#73) (`c3c40b7`)
- **web**: restore OSC 7501 translation keys dropped during merge (`2e9c292`)
- **codex,web**: fast-clear post-turn background-work protection and avoid red flash (#69) (`0d8fbae`)
- **web**: polish classic dark mode UI and eliminate theme toggle jank (#65) (`b0e3cdd`)
- **self-update**: raise build V8 heap floor and fix stale upToDate status (#59) (`2e70179`)

### 文档与维护

- **scripts**: harden check:api and check:i18n against line-shift and stale-exception breaks (#70) (`cd21593`)
- **release**: run workspace build before typecheck in release workflow (#58) (`78fe9e6`)

**完整提交对比**: [v1.0.1...v1.0.2](https://github.com/WuXiAIClub/agentopsdeck/compare/v1.0.1...v1.0.2)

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
