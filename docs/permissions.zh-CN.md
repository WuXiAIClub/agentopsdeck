# 权限模型与 Connector Token Scope 说明

**简体中文 · [English](permissions.md)**

AgentOpsDeck 将权限清晰拆分为两层独立边界：

1. **Connector Token Scope（连接器令牌权限范围）**：决定 Hub（或运维调用方）被允许在某个远端 Connector 节点上调用哪些接口与能力。
2. **Hub 角色与节点授权（Hub Roles & Node Grants）**：决定 Hub 内部每个用户可以看到、操作或管理哪些连接、会话与资源。

任何远端能力（例如拉取 Antigravity 模型列表、读取机器指标、打开 Connector 终端、触发远端 Connector 自动更新）生效的前提是：**Hub 用户自身有权限，且 Hub 为该连接保存的 Connector Token 同时具备对应 scope**。

---

## 1. Connector Token Scopes 全量清单

全部合法 scope 定义在 `apps/server/src/auth/connector-token.ts`（`CONNECTOR_SCOPES`）。

### 默认 / 引导 Scope（`DEFAULT_SCOPES`）

当 Connector 使用 `AOD_CONNECTOR_BOOTSTRAP_TOKEN` 启动，或签发 Token 时未显式传入 `scopes` 数组，系统**仅授予**以下 9 个基础 scope：

| Scope | 允许的操作 |
| --- | --- |
| `sessions:read` | 列出会话、读取会话状态、查询 Connector 能力 |
| `sessions:create` | 新建会话（Codex / Claude / Copilot / Antigravity / Hermes） |
| `messages:read` | 读取会话消息、历史记录、附件、Skills 与 Token 用量 |
| `messages:send` | 发送消息、压缩/停止/恢复会话、响应交互请求 |
| `events:read` | 订阅 Connector SSE 实时事件流 |
| `media:read` | 浏览和播放媒体库内容 |
| `agents:read` | 读取可用 Agent 运行时与目录元数据 |
| `users:read` | 读取 Connector 侧用户与授权元数据 |
| `users:write` | 管理 Connector 侧用户与授权元数据 |

> **注意**：`DEFAULT_SCOPES` 出于最小权限原则，**默认不包含**模型目录/写入（`models:read`、`models:write`）、远端更新（`connector:update`）、主机监控指标（`system:metrics:read`）、本机终端（`terminals:use`）、工作区文件读写（`files:read`、`files:write`）等高权限能力。

### 按需显式授予的 Opt-in Scopes

如需在远端 Connector 上启用以下任一功能，必须在目标 Connector 上通过 `POST /api/connector/v1/tokens` 签发包含对应 scope 的新 Token，并在 Hub 中更新该连接的 Token。

| Scope | 对应功能 / 接口 | 说明 |
| --- | --- | --- |
| `models:read` | `GET /models/*`（如 Antigravity / Codex / Claude 模型列表）、Gateway 状态可见性 | 缺少该 scope 时，访问 `/api/hub/v1/connections/:id/models/antigravity` 等接口会返回 `403 Forbidden`（`missing models:read scope`） |
| `models:write` | 修改模型配置 / Gateway 写操作 | 永不默认授予 |
| `queue:manage` | 管理排队消息与执行队列操作 | |
| `messages:mirror` | 向外部频道路由镜像发送消息 | |
| `connector:update` | 从 Hub 检查并触发远端 Connector 自动更新 | 同时需在 Connector 配置 `AOD_CONNECTOR_UPDATE_ENABLED=true` |
| `connector:lifecycle` | 节点生命周期控制（暂停/排空/维护） | 永不默认授予 |
| `system:metrics:read` | 读取主机 CPU / 内存 / 磁盘指标（机器指标面板） | 独立于 `sessions:read`，永不默认授予 |
| `terminals:use` | 打开交互式本机 Shell（Connector 终端卡片） | 需同时配置 `AOD_TERMINALS_JSON` 并授予该 scope；永不默认授予 |
| `files:read` | 读取 `AOD_FILE_ROOTS_JSON` 白名单内的工作区文件 | |
| `files:write` | 编辑白名单内的文本文件 | 永不默认授予 |
| `boards:bind` | 会话级私有任务看板工具 | 永不默认授予 |
| `boards:files` | 整板文件存储读写 | 独立于 `boards:bind` 与 `files:read` |
| `automation:manage` | 管理受限自动化规则 | 永不默认授予 |
| `issues:read` | 只读 Issue 提供方查询 | 永不默认授予 |
| `websites:read` | 只读网页快照 | 永不默认授予 |
| `websites:browse` | 浏览已配置的网页资源 | 不会由 `websites:read` 自动推导 |
| `websites:act` | 执行已配置的网页写操作 | 不会由 `websites:read` / `websites:browse` 自动推导 |
| `websites:connect` | 连接已配置的双向 WebSocket 路径 | 需单独显式开启 |
| `source:approve` | 在 `SOURCE_APPROVAL_ROOTS` 内进行运维委托审批 | 非 bootstrap 默认权限 |
| `source:approve:admin` | Connector 管理员精确文件预览审批 | 永不默认授予 |
| `execution:delegate` | 委托执行 Token（须同时指定 `delegationHubId` 且包含 `messages:send`） | 受限于非 Owner 身份，无法调用仅限 Owner 的接口（用量统计、Skill 发现、SDK 创建） |

---

## 2. 如何签发或升级远端 Connector Token

Connector Token 签发接口 `/api/connector/v1/tokens` 属于**仅限本机运维管理员**的接口，由目标 Connector 自己的 `AOD_ACCESS_KEY`（或已登录的本机管理员会话）鉴权，普通 Connector Token 无法自我提权。

### 第一步：在目标 Connector 主机签发带完整 scope 的新 Token

在目标 Connector 所在机器执行（将 `<CONNECTOR_PORT>` 与 `<AOD_ACCESS_KEY>` 替换为该主机配置中的实际值；切勿将密钥提交到仓库或明文发到聊天/日志）：

```bash
curl -sS -X POST "http://127.0.0.1:<CONNECTOR_PORT>/api/connector/v1/tokens" \
  -H "Authorization: Bearer <AOD_ACCESS_KEY>" \
  -H "Content-Type: application/json" \
  -d '{
    "label": "Hub full operator token",
    "scopes": [
      "sessions:read",
      "sessions:create",
      "messages:read",
      "messages:send",
      "queue:manage",
      "events:read",
      "media:read",
      "agents:read",
      "users:read",
      "users:write",
      "models:read",
      "models:write",
      "system:metrics:read",
      "connector:update"
    ]
  }'
```

如需在 Hub 上使用该主机的终端、文件浏览/编辑、任务板或节点维护功能，再按需追加 `"terminals:use"`、`"files:read"`、`"files:write"`、`"boards:bind"`、`"boards:files"` 或 `"connector:lifecycle"`。

### 第二步：在 Hub 中更新连接凭据

1. 打开 Hub 网页端 → **管理（Management / Connections）**。
2. 选中目标 Connector（例如 `mac-codex-214`）。
3. 将其保存的 Connector Token 替换为第一步返回的新 Token，点击 **保存并校验（Verify / Save）**。
4. 确认校验结果中已出现新授予的 scope（如 `models:read`、`connector:update`、`system:metrics:read`）。

### 第三步：吊销旧 Token（建议）

可通过 `GET /api/connector/v1/tokens` 查看已有 Token 列表，并用 `DELETE /api/connector/v1/tokens/:id` 吊销不再使用的旧 Token。

---

## 3. Hub 角色与访问边界

Hub 侧权限控制定义在 `apps/server/src/hub/role-access.ts`：

- **Hub 管理员（`admin`）**：拥有完整 Hub 管理权限（用户、角色、连接管理、全局配置、一键自更新）；不允许将自己降级。
- **Hub 成员（`member`）**：仅可访问自己名下的连接以及明确被授权共享的会话/资源。
- **Connector 成员角色**（按连接粒度，受 `nodeVersion` 版本约束）：
  - `admin`：可管理该连接的成员与委托授权。
  - `developer`：可在授权上限内操作允许的运行时（如 `developer` 模式的 `codex`）。
  - `observer`：只读权限（`sessions:read`、`messages:read`、`events:read`、`media:read`）。
  - `none`：无委托成员权限。

**Owner 专属限制**：部分高敏感接口（如原始 Token 用量导出、Skill 发现、SDK 会话创建）要求 Owner 权限，即便 Token 带有 `messages:read` / `sessions:create`，只要带有 `execution:delegate` 或委托执行标记就会返回 `403`。

---

## 4. 常见 `403 Forbidden` 快速排查表

| 接口 / 现象 | 常见原因 | 解决方法 |
| --- | --- | --- |
| `GET /api/hub/v1/connections/:id/models/antigravity` 返回 `403` | Connector Token 缺少 `models:read` | 在目标 Connector 签发包含 `models:read` 的新 Token 并在 Hub 中替换 |
| 机器指标卡片提示缺少权限 | Connector Token 缺少 `system:metrics:read` | 为该 Connector Token 增加 `system:metrics:read` |
| Connector 终端提示未获准使用 | 缺少 `terminals:use` 或未配置 `AOD_TERMINALS_JSON` | 在目标 Connector 配置 `AOD_TERMINALS_JSON` 并授予 `terminals:use` |
| 远端 Connector 更新返回 `403` | 缺少 `connector:update` 或未开启 `AOD_CONNECTOR_UPDATE_ENABLED=true` | 开启更新开关并授予 `connector:update` |
| `Token usage requires owner authority`（`403`） | 使用了包含 `execution:delegate` 的委托 Token | 更换为非委托的 Owner Connector Token |
