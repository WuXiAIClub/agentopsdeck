# Antigravity CLI 连接器开发

**简体中文 · [English](antigravity-cli.md) · [文档导航](README.zh-CN.md)**

## 当前状态

本开发工作继续使用 AOD **1.0.0**。Linux ACP 传输层、隔离配置解析器、执行归属编排、
Connector 运行时接线与 Web UI 入口已在 `apps/server/src/antigravity/`、
`apps/server/src/connector/`、`apps/server/src/routes/connector.ts` 与
`apps/web/src/` 中实现。
配置 `AOD_ANTIGRAVITY_ENABLED=true`、`AOD_ANTIGRAVITY_DEDICATED=true`、
`AOD_ANTIGRAVITY_COMMAND`、`AOD_ANTIGRAVITY_HOME` 与 `AOD_ANTIGRAVITY_WORKSPACE`
即可在 Connector 与界面中启用 owner-only 的 `antigravity` 运行时。
已支持图片/文本附件（`attachments`）、对齐 Codex 的结构化工具分类与展示
（`read_file`、`edit_file`、`write_file`、`search_files`、`git`、`commandExecution`、
差异对比视图与 `sourceFiles` 文件变更追踪）、完整的会话状态指标（消息条数、压缩次数、
单轮精确 token 与累计 session 总消耗，支持打开原生 Token 用量面板）、额度耗尽提示
重置时间后的自动等待模式与定时继续（如 `Individual quota reached ... Resets in ...`）、
通过 `agy models` 动态发现模型目录与按会话切模型
（支持可选的 `AOD_ANTIGRAVITY_MODEL` 默认模型与 `AOD_ANTIGRAVITY_MODEL_CHOICES` 白名单覆盖 + `session/set_model`）
以及看板上下文透传，并已支持专用的手动上下文压缩能力（通过 `POST .../compact`
在 `session/resume` 后执行 ACP `/compact`，支持 `AOD_ANTIGRAVITY_COMPACT_TIMEOUT_MS`
超时配置与 `/stop` 取消，且不向对话历史注入额外消息）。尚未支持的能力（`interactions`）
保持禁用并明确返回 `409`。
不分发原生可执行程序。

## 账号额度卡片

在运行 CLI 的 AOD 实例中，打开工作区的 **布局预设 → Antigravity 账号额度**，
或在桌面工具中打开 **Antigravity 账号额度**。无需创建任务板。
独立卡片在配置好的 AOD Antigravity 目录中执行 `agy --output-format json -p '/usage'`，
展示各模型组和额度周期的剩余百分比及直观的相对重置倒计时（如 `3 天 4 小时后`、`5 小时 20 分钟后`，并附带精确本地时间）。卡片直接展示各模型组
（不重复渲染顶部标题横幅），并将额度查询时间放在 Gemini 模型分组标题行内
（若未返回 Gemini 模型分组则回退到首个分组标题行）。这里显示的是账号额度，
不是单会话 token 用量或账单。打开卡片即可查询，也可点击 **刷新**；卡片可见时每
60 秒自动刷新，服务端最多复用 30 秒内的成功快照。卡片右上角工具栏提供可开关的
**额度消耗动效**，开启后当工作区中的 Antigravity 会话完成工具调用或回复消息时，会有
轻柔的微光粒子飘向额度表盘；该动效仅作视觉展示、自动遵循系统减少动态效果设置，可随时关闭且不影响任何会话功能。
若开关已开启但未看到粒子流动，请检查操作系统是否关闭了动画效果（参见
[动态视觉效果与系统动画设置](user-guide.zh-CN.md#动态视觉效果与系统动画设置) 与
[故障排查](troubleshooting.zh-CN.md#动态视觉效果与系统减少动态效果)）。

本机管理员接口 `GET /api/antigravity/usage` 不接受 Connector 传输授权，也不能指定远程
Connector。未启用时返回 `{ "usage": null }`，无权访问时返回 `403`，无法查询额度时
返回 `503`（例如需要登录或 CLI 未返回结构化 `/usage` JSON）。启用 Antigravity 时，
响应同时包含 `quotaGuard`（`{ policy, status }`）。浏览器不缓存响应。

### 周额度保留保护

你可以为 Antigravity Connector 设置保留周额度百分比：当周额度重置剩余时间大于
24 小时（`resetAt - now > 24h`）且周剩余额度触及保留阈值（`remainingPercent <= reservePercent`）时，
Antigravity Connector 会自动暂停当前运行中的任务，并按策略将新输入保留在持久化队列中等待
（`action: "queue"`，默认）或直接拒绝新输入（`action: "reject"`）。当周剩余时间降至
`<= 24h`、额度重置或调低保留百分比时，排队任务会自动恢复执行。

- 环境变量默认值：`AOD_ANTIGRAVITY_WEEKLY_QUOTA_RESERVE_PERCENT`（`0`–`100` 整数，
  默认 `0` 表示关闭）与 `AOD_ANTIGRAVITY_WEEKLY_QUOTA_RESERVE_ACTION`（`queue` 或
  `reject`，默认 `queue`）。
- 运行时配置：可直接在 **Antigravity 账号额度** 卡片中调整，或通过本机管理员接口
  `GET /api/antigravity/quota-guard` 与 `PUT /api/antigravity/quota-guard` 更新
  （以原子写入持久化到专属 Antigravity HOME 下的 `data/weekly-quota-guard.json`）。

## 已实现的契约

- 使用明确配置的绝对路径启动 `agy acp --disable-telemetry`（当设置
  `AOD_ANTIGRAVITY_PERMISSION_MODE=deny` 时附加 `--sandbox`），不经过 shell。
- 协商 ACP 版本 1，然后新建会话，或恢复经过独立归属校验的会话。
  不通过列举或加载其他会话来恢复执行。
- 发送提示前要求调用方持久化执行意图。每个子进程只发送一次提示；
  失败或断连后不自动重试未知投递。
- 在帧大小限制内解码分片 UTF-8 和逐行 JSON-RPC；拒绝无效响应、
  其他会话的更新以及不兼容的协议版本。
- 通过 `AOD_ANTIGRAVITY_PERMISSION_MODE` 控制工具权限（默认 `allow`，响应
  ACP `session/request_permission` 选择允许项以支持本地读写与命令执行；设为
  `deny` 时启用 `--sandbox` 并拒绝权限请求）。不声明客户端侧文件系统或终端能力，
  绝不传入 `--dangerously-skip-permissions`。
- 使用环境变量白名单，以及专属 HOME、XDG 目录和临时目录；不继承 API Key、
  ADC、供应商配置或代理变量。认证必须在专属 HOME 中独立准备。
- 要求规范路径、服务账号持有的 `0700` HOME 和私有子目录。解析器默认关闭，
  要求 `DEDICATED=true`，以及绝对路径 `COMMAND`、`HOME`、`WORKSPACE` 和
  有界的 `STARTUP_TIMEOUT_MS`；所有字段使用 `AOD_ANTIGRAVITY_` 前缀。
  尚未实现 Windows 原生执行。
- 复用 `PrivateAgentHomeLease`，使用 Antigravity 专用 owner 和 binding 标记，
  将专属 HOME 绑定到精确的 Connector 数据库和节点；即使 Claude/Copilot 已正常退出，
  也拒绝复用其 HOME。同次启动内的遗留 owner 标记绝不自动回收；在 Linux 上，仅当
  owner 标记记录了先前的内核 `boot_id` 且持久 binding 与 `nodeId` 均精确匹配时，
  才会在跨系统重启后自动回收。
- 使用不可变的 AOD 会话/执行/owner epoch 标识约束执行。在异步初始化后重新验证
  恢复会话的归属，先绑定并持久化意图再投递，拒绝其他会话及收尾后的转录更新。
- 在持久化终态及释放 HOME 前排空 worker。无法证明物理清理或结算失败时，保留 owner
  防护标记。在 `AntigravitySdkTurn` 中，一旦 ACP 返回已校验终态或干净的
  `AntigravityAcpError` 且 `stopAndDrain()` 证明整个进程组已清空（`cleaned === true`），
  即完成正常结算而不卡死会话。硬断连或结果未确认的回合仍保留 `unknown`，可通过
  owner 显式触发的进程内恢复（`POST .../recovery`）在校验清理与原生绑定后解除阻塞；
  初始化或持久化期间取消不会伪造供应商停止证明，也不触发重放。
- Hub 消息代理、工作区同步及共享会话读取路由保持 Connector 的规范分页顺序（按
  `sequence` 排序的持久化消息，其后依次为活跃流式消息与排队消息），不再按
  `createdAt` 重排，避免长工具调用回合或存在排队消息时破坏 `before` 翻页锚点；
  服务端在工具调用前按时间顺序持久化分段助手回复（不再把整轮中间文本拼到结尾），
  Web 端在翻页请求期间保护 `before` 头部锚点免受实时刷新偏移、支持悬浮滚动条向上拖动触发，
  并在存在更早历史时同时提供顶部上滑加载与显式 **加载更早历史消息** 按钮。

`assertOwnership` 和 `persistIntent` 是集成边界，不是已经实现的日志或权限系统。
ACP 取消结果及 `inspectTransportClosed()` 都不能证明历史已持久化，
也不能证明后代进程已经退出。CLI 权限规则和沙箱行为独立于 AOD 授权。
此模块不是不可信用户执行沙箱。

`AntigravityOwnedExecution` 协同 `AntigravityJournal`（基于 `DatabaseSync` 与
`observedSavepoint`）和 `AntigravityProcessWorker`（封装 `AntigravityAcpClient` 与进程组排空）。
日志原子校验精确的执行/owner epoch，约束会话归属，并在确认意图之前完成持久化。
结算必须把确认结果不明的意图按 `unknown` 对账，对同一执行保持单调且幂等，拒绝过期
owner 或相互冲突的终态。确认失败后不自动重试。尚未投递的结果省略原生会话 ID 时，
绝不能清除或重新绑定现有持久会话。

`AntigravityProcessWorker.stopAndDrain()` 提供独立且有界的进程树清理证据。`cleaned` 只允许在
结算后物理释放 HOME；已知终态还要求 `quiescent`，即没有强制清理。原始
`AntigravityAcpClient` 有意不实现执行 worker 接口：不能用其 `finished` 或
`inspectTransportClosed()` 填充此证据端口。worker 分配失败时保留 HOME 防护标记，
因为分配失败不能证明没有子进程启动。测试不使用活动数据库或真实供应商。

## 剩余验收

1. 使用独立安装的 `agy` 可执行程序、专属 `AOD_ANTIGRAVITY_HOME` 与
   `AOD_ANTIGRAVITY_WORKSPACE` 完成无害实机端到端验收。
2. 在公开发布前完成开源审查与发布检查（`pnpm check:review` 与 `pnpm check:publication`）。

协议夹具测试不登录 Google，也不调用真实供应商。因此不能据此确认原生兼容性、
运行验收、许可证权利或发布批准。

## 验证

在仓库根目录使用现有源码测试运行器：

```bash
pnpm test:module agent:antigravity
pnpm test:scripts documentation.test.mjs test-modules.test.mjs
```

夹具仅在临时目录中启动合成本地程序。禁止将私有业务历史、共享凭据或失败的
生产会话作为验收输入。

## Subagent 观测兼容

Antigravity CLI 通过 ACP 上报的 subagent 工具调用（`invoke_subagent`、`define_subagent`、`send_message`、`manage_subagents`，兼容带或不带 `Run ` 前缀的标题）由 `AntigravitySubagentTracker` 完整跟踪并投影为 `ChatMessage['codexSubagent']`（`CodexSubagentObservation`）。跟踪器会自动提取角色、类型与委派任务，跨后续消息与终止操作（`kill` / `kill_all`）关联子会话 `conversationId` 并维护执行步骤时间线，在 Web UI 子智能体伴随面板中以专属 **Antigravity** 运行时标识展示。同时，Antigravity 原生 Token 用量已适配为 `includes-cache` 口径，支持将独立的 `thoughtTokens` 折入输出计数、自动捕获 ACP 活跃模型 `currentModelId` 并在手动 `/compact` 时回写压缩后上下文读数。

## 协议参考

- [Google Antigravity CLI ACP](https://antigravity.google/docs/cli/acp)
- [Google Antigravity ACP 集成](https://antigravity.google/docs/ide/extensions/acp)
- [ACP 版本 1 schema](https://github.com/agentclientprotocol/agent-client-protocol/tree/main/schema/v1)

这些链接仅用于协议参考，不代表已经锁定兼容性矩阵，也不代表 AOD 分发第三方
源码或原生二进制。
