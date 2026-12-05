# 会话角色与多会话编排（Harness on Harness）

**简体中文 · [English](orchestration.md)**

AgentOpsDeck（AOD）支持跨 Connector、跨底层智能体的**会话角色设定与会话间协同编排**。在多窗格工作区布局（Layout）中，你可以指定一个会话担任**主持人（Moderator）**负责拆解与派发任务，其余会话担任**执行者（Worker）**、**评审者（Reviewer）**或**观察者（Observer）**接收任务并回报结果——即使这些会话运行在不同机器的 Connector 和不同 Agent 运行时（如 Codex、Antigravity、Claude Code、OpenClaw）上。

## 架构概览

编排能力作为 **Hub 级控制平面（Harness on Harness）** 构建在现有 AOD 会话与 Connector 之上：

```text
                    +-------------------------------------------+
                    |           AOD Hub（编排控制面）            |
                    |  WorkspaceOrchestrationStore & Engine     |
                    |  - 角色、策略、最大跳数与并发上限护栏     |
                    |  - 任务台账、事件日志、回报缓冲队列       |
                    +------+--------------------+--------+------+
                           |                    |        |
             Connector A   |      Connector B   |        |  Connector C
             (如 Codex)    |  (如 Antigravity)  |        |  (如 Claude)
             +-------------+      +-------------+        +--------------+
             | 主持人会话   |----->| 执行者 1    |        | 执行者 2     |
             | Moderator   |<-----| (立即回报)  |<-------| (立即回报)   |
             +-------------+      +-------------+        +--------------+
```

所有协调状态由 Hub 统一托管，并通过标准会话消息通道进行派发与回报，各 Connector 和底层智能体无需额外插件即可直接参与编排。

## 角色定义

编排组内的每个成员会话分配一个角色：

| 角色 | 定位 | 职责 |
| --- | --- | --- |
| `moderator` | 主持人 | 拆解总目标、向 Worker/Reviewer 派发任务、接收回报并汇总决策。 |
| `worker` | 执行者 | 接收派发的任务，在各自项目与环境中执行并回报完成或失败结果。 |
| `reviewer` | 评审者 | 审查 Worker 的产出，指出问题并返回通过/失败结论。 |
| `observer` | 观察者 | 接收角色上下文并在画布拓扑上展示，但不承担派发任务执行。 |

每个成员还可配置 `displayName`（显示别名）、`capabilities`（能力标签）、`maxConcurrentTasks`（单会话最大并发）、可选 `systemPromptAddon`（附加系统提示词）以及 `enabled` 启用开关。

## 策略与安全默认值

每个编排组默认启用安全护栏：

| 策略字段 | 默认值 | 说明 |
| --- | --- | --- |
| `dispatchMode` | `"auto"` | 自动派发新建任务和解析出的派发指令；也可切换为 `"manual"`（手动确认后派发）。 |
| `reportMode` | `"immediate"` | 谁先完成谁立刻向主持人回报；也支持 `"batch"`（等待同批活跃任务全部完成后统一汇总回报）与 `"hybrid"`。 |
| `maxHops` | `4` | 最大委派跳数上限，防止会话间递归死循环。 |
| `maxConcurrentDispatches` | `4` | 编排组内同时在途派发任务的最大并发数。 |
| `idleTimeoutSeconds` | `1800` | 编排空闲监控窗口（秒）。 |
| `autoPauseOnError` | `false` | 可选：任一任务失败时自动暂停编排组。 |
| `allowCrossConnector` | `true` | 允许跨不同 Connector 与不同智能体运行时派发。 |

运维人员可随时一键**暂停（Pause）**编排组（阻止新派发但保留状态），或触发**急停（Emergency Stop）**立即中断在途 Worker 执行并停止编排组。

## 通用 Agent 指令协议

任意底层模型/Agent 均可通过 `packages/shared/src/orchestration-protocol.ts` 定义的文本指令协议参与编排。

调用角色注入接口（`POST /api/hub/v1/workspace/orchestrations/:groupId/roles/inject`）后，AOD 会自动向各启用成员下发其角色、同伴列表与指令格式说明。

### 派发指令（主持人 -> 执行者/评审者）

主持人在回复中输出 `aod-dispatch` JSON 代码块（或行内指令 `[[aod:dispatch to="..." title="..." prompt="..."]]`）：

````markdown
```aod-dispatch
{
  "to": "Worker-Backend",
  "title": "实现接口参数校验",
  "prompt": "为 POST /items 补充参数校验并运行单元测试。",
  "priority": "high"
}
```
````

`to` 可匹配成员的 `sessionId`、`displayLabel` 或专业领域/角色别名。

### 回报指令（执行者/评审者 -> 主持人）

Worker 完成或失败后输出 `aod-report` JSON 代码块（或行内指令 `[[aod:report taskId="..." status="completed" summary="..."]]`）：

````markdown
```aod-report
{
  "taskId": "<task-id>",
  "status": "completed",
  "summary": "已补充 Zod 校验，14 个单元测试全部通过。"
}
```
````

`status` 支持 `"completed"`（及 `"done"` / `"ok"` / `"success"`）或 `"failed"`（及 `"error"`）。

## Hub REST API

所有编排接口挂载在 `/api/hub/v1/workspace/orchestrations` 下：

| 方法 | 路径 | 用途 |
| --- | --- | --- |
| `GET` | `/api/hub/v1/workspace/orchestrations` | 列出编排组（支持 `?layoutId=` 过滤）。 |
| `POST` | `/api/hub/v1/workspace/orchestrations` | 创建新的编排组。 |
| `GET` | `/api/hub/v1/workspace/orchestrations/:groupId` | 获取编排组详情、成员与当前摘要。 |
| `PATCH` | `/api/hub/v1/workspace/orchestrations/:groupId` | 更新编排组名称、描述或策略配置。 |
| `DELETE` | `/api/hub/v1/workspace/orchestrations/:groupId` | 删除编排组。 |
| `POST` | `/api/hub/v1/workspace/orchestrations/:groupId/state` | 切换编排状态（`start`、`pause`、`resume`、`stop`；其中 `stop` 即急停，会取消在途任务并尝试中断活跃执行者）。 |
| `PUT` | `/api/hub/v1/workspace/orchestrations/:groupId/members` | 添加或更新会话成员及其角色配置。 |
| `DELETE` | `/api/hub/v1/workspace/orchestrations/:groupId/members/:sessionId` | 从编排组移除成员。 |
| `GET` | `/api/hub/v1/workspace/orchestrations/:groupId/tasks` | 列出编排任务（支持 `?status=` 过滤）。 |
| `POST` | `/api/hub/v1/workspace/orchestrations/:groupId/tasks` | 创建任务（`dispatchMode === "auto"` 且组处于活跃态时自动派发）。 |
| `PATCH` | `/api/hub/v1/workspace/orchestrations/:groupId/tasks/:taskId` | 更新任务状态或元数据。 |
| `POST` | `/api/hub/v1/workspace/orchestrations/:groupId/tasks/:taskId/dispatch` | 手动派发待执行任务。 |
| `POST` | `/api/hub/v1/workspace/orchestrations/:groupId/tasks/:taskId/report` | 记录执行者完成/失败回报并触发向主持人回报。 |
| `GET` | `/api/hub/v1/workspace/orchestrations/:groupId/events` | 获取编排事件流历史。 |
| `POST` | `/api/hub/v1/workspace/orchestrations/:groupId/roles/inject` | 向所有启用成员（或指定 `sessionId`）注入角色上下文。 |
| `POST` | `/api/hub/v1/workspace/orchestrations/:groupId/directives/ingest` | 解析会话消息中的 `aod-dispatch` / `aod-report` 指令并执行派发/回报。 |

## 前端控制与画布拓扑可视化

1. **编排抽屉面板（Orchestration Drawer）**：在工作区工具栏打开抽屉，可创建/切换编排组、为当前布局中的窗格分配角色、调整策略默认值（`auto`/`manual`、`immediate`/`batch`/`hybrid`、跳数与并发上限）、一键注入角色上下文、手动派发任务以及触发暂停或急停。
2. **窗格角色徽章**：参与编排的会话窗格标题栏会展示对应颜色的角色徽章（主持人 / 执行者 / 评审者 / 观察者）。
3. **实时画布拓扑浮层**：在工作区工具栏切换拓扑开关（`workspace-orchestration-overlay-toggle`），即可在画布上以贝塞尔连线展示主持人与各成员的关系，配合派发/回报动态流光与中点状态胶囊，并自动遵循系统 `prefers-reduced-motion` 无障碍设置。
