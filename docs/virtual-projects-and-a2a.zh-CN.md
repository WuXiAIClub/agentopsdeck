# 虚拟项目与跨 Agent A2A 协同

**简体中文 · [English](virtual-projects-and-a2a.md)**

AgentOpsDeck（AOD）提供**虚拟项目（Virtual Projects）**与**无缝跨 Agent / 跨 Connector A2A（Agent-to-Agent）**委派能力，使智能体能够在多个目录、不同操作系统与不同运行时之间协同工作，同时保持原有的运行时隔离边界。

## 虚拟项目（`Slots` × `Environments`）

虚拟项目通过**槽位（Slots）**与**环境（Environments）**的组合，将逻辑工作区结构与物理主机路径解耦：

- **Slots × Environments**：每个槽位（如 `app`、`infra`、`docs`）映射到目标 Connector/环境上的具体目录。例如：
  - Linux 构建主机：`/srv/repos/app`
  - Linux 沙箱环境：`/opt/workspaces/app`
  - Windows 工作站：`C:\Work\app`
- **跨系统路径转换（`project://<slotId>/<rel>`）**：Agent 与工具使用统一的 `project://<slotId>/<rel>` URI 引用文件。AOD 在运行时将其解析为目标环境的原生路径与分隔符，避免在提示词或工具调用中硬编码操作系统路径。
- **保持私有 `HOME` 隔离不变**：虚拟项目不会合并或放宽运行时隔离边界。每个 Connector/会话仍维持独立的私有 `HOME`、凭据与沙箱边界。
- **多根文件树与运行时 `cwd`/伴随目录**：工作区文件树以多根目录展示所有已绑定槽位。会话启动或委派时，AOD 将主槽位设为运行时 `cwd`，并传入伴随槽位目录，方便智能体无缝浏览整个项目。

## 无缝跨 Agent / 跨 Connector A2A

在同一个虚拟项目内，智能体可通过以下四个 A2A 工具发现同伴并委派有界子任务（即使对方位于不同 Connector 或运行时）：

| 工具 | 用途 |
| --- | --- |
| `aod_project_peers` | 发现当前虚拟项目下可用的同伴 Agent/Connector 及其能力与权限级别。 |
| `aod_delegate_task` | 向同伴 Agent 委派子任务，可选附带有界上下文打包（bundle）。 |
| `aod_send_subagent_input` | 向运行中的子 Agent 发送补充输入、澄清说明或审批决策。 |
| `aod_manage_subagent` | 查看状态、取消、提升为持久化会话或结算子 Agent 任务。 |

### 回环租约安全（Loopback Lease Security）

A2A 委派调用通过本地回环接口 `/api/workspace-agent/v1/a2a` 执行，并使用短期、作用域受限的租约（lease）。租约绑定调用方会话、目标同伴、虚拟项目范围与允许的权限层级，防止智能体越权调用 Hub 其他接口或提升权限。

### 三级权限模型

每次 A2A 委派均运行在以下三级权限之一：

| 权限级别 | 能力范围 |
| --- | --- |
| `read-only` | 仅可读取文件、搜索代码与分析状态，不可修改工作区。 |
| `workspace-auto` | 可在已绑定的虚拟项目槽位内读写文件；敏感或外部操作仍会上浮请求审批。 |
| `full-auto` | 在 Connector 配置的安全边界内自主执行工作区与运行时操作。 |

### 双模式结算与 `outcome_unknown` 不重放保证

- **双模式内联 / 唤醒结算（Inline / Wakeup Settlement）**：快速子任务可在当前轮次内**内联（inline）**完成结算；耗时较长的子任务会立即返回，并在完成、失败或等待输入时通过**唤醒（wakeup）**机制异步通知父会话。
- **`outcome_unknown` 不重放保证**：如果带有副作用的委派在发出后遭遇网络中断、超时或重启，且无法确认最终结果，AOD 会将其状态标记为 `outcome_unknown`，并**绝不自动重放（non-replay）**。运维人员或父 Agent 可在确认实际状态后再决定是否重试。

### 有界 `staging` / `slot_overlay` 打包传输

在没有共享文件系统的跨环境委派中，AOD 通过有界的 `staging` 或 `slot_overlay` bundle 传输上下文，单次上限为 **64 MiB** 与 **2000 个文件**。打包内容默认排除私有 `HOME` 与未授权凭据，确保跨主机传输安全可控。

## 后端事务性移交与前端控制

### 事务性移交（Transactional Handover）

为了在不同运行时、环境或归属上下文之间一致地移交活跃会话，AOD 提供事务性接口：

`POST /api/hub/v1/sessions/:hubSessionId/handover`

该移交以事务方式执行，确保消息历史、虚拟项目槽位绑定与会话状态原子切换；若任一步骤失败则完整回滚。

### 前端 UI 控制

- **临时子 Agent 侧边栏隐藏**：短生命周期的委派子 Agent 默认不在顶层侧边栏展开，保持主会话列表清爽。
- **状态徽章（Badges）**：父会话与子 Agent 窗格均会展示委派徽章，标识运行中、等待输入或 `outcome_unknown` 等状态。
- **审批上浮（Approval Bubbling）**：子 Agent 触发权限拦截时，审批请求会上浮至父会话及运维界面统一处理。
- **提升为持久化会话（Promote to Persistent Session）**：任意临时子 Agent 运行记录均可一键提升为侧边栏中的独立持久化会话，便于后续交互。
- **渐进式项目选择器（Progressive Project Selector）**：新建会话与工作区工具栏提供渐进式项目选择器，默认聚焦当前虚拟项目，按需展开槽位映射与环境绑定详情。

## 与多会话编排（Orchestration）的区别

虚拟项目与 A2A 是对[会话编排指南](orchestration.zh-CN.md)中长生命周期多角色编排能力的补充，而非替代：

| 维度 | 虚拟项目与 A2A | 会话编排（Orchestration） |
| --- | --- | --- |
| 生命周期 | 临时、按需的子任务委派 | 布局内长期存在的多会话编排组 |
| 协同方式 | 基于回环租约的同伴工具（`aod_delegate_task` 等） | Hub 级 `moderator` / `worker` / `reviewer` / `observer` 角色与指令协议 |
| 核心目标 | 无缝跨系统/跨 Connector 子任务执行与会话移交 | 持久化多角色流程治理、画布拓扑浮层与全局急停 |
