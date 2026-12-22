# 跨 Hub 会话共享与受限创建

独立 Connector（异步模式）：只开启发布，使用独立发布身份和监听地址。`publication.offers` 是对象数组，每项包含 `id`（新的小写 UUID）、`binding`（接收方 bindingId）、`alias`（已列出的会话别名）、`expires`（Unix 绝对毫秒时间戳）。单独向对应接收人传递编号。启动时按完整列表核对，移除条目后重启将永久停用该编号，空数组表示全部停用。不支持创建配置或远程管理，配置不热加载。

[English](federation.md) · [文档](README.zh-CN.md)

每人继续使用自己的 Hub。支持在 UI 中动态选择任意运行时的本机会话（Codex、Claude Code、Antigravity、Hermes、OpenClaw）发起分享（默认长期有效 `hours: 0`，也支持 `30d`/`7d`/`24h`/`1h`），无需修改 JSON 或重启服务，冷会话历史支持按需加载。双端 Hub 支持**直连 mTLS** 与 **HTTPS 应用层签名对端传输**（`/api/federation/peer/v1/*`，可直接穿透 Cloudflare Tunnel 等 TLS 终结型 HTTP 隧道）。接收端（`hub` 或 `all` 角色）会在「会话 → 共享会话 → 收到的邀请」自动拉取待接受邀请，接受后复用原生气泡、Markdown、工具时间线、媒体与只读文件引用代理、模型/思考/重命名/用量控制以及 Hub/发送者来源审计日志（`federation_message_audit`），并支持全部 26 类工作区卡片打包分享。接收端管理员控制配对客户端身份，必须可信。

一体化发布端支持两种协作执行模式：
- **原生会话协作（默认在未配置 `executionProfiles` 时启用，或显式设置 `allowNativeCollaboration: true`）**：管理员在分享时勾选「参与协作」或在已接受的邀请上开启发送后，协作者的普通提示词会经由联邦 `TurnQueue` 串行投递到真实会话，保留 `commandId` 幂等去重、可选 `defaultBudget: {"payer":"host","turnsPerDay":100}` 每日轮次配额，并严格拦截 `/stop`、`/compact`、`/approve` 等控制类斜杠命令。
- **外部隔离执行（`publication.executionProfiles`）**：可选高隔离模式，将指定 `sessionKey` 绑定到独立非特权 Unix 套接字服务（`id`、`generation`、`socket` 及可选 `budget`）。替换服务需更换代次。

已有会话需自行部署隔离服务，在 `POST /submit` 接收 JSON 字段 profile、generation、commandId、messageId、actorId、text。按 commandId 幂等持久接收后返回 HTTP 200、原样的前四个字段及 accepted=true。服务负责执行和投影回复。3.5 秒内未确认则结果未知，不自动重发。回执不表示 Agent 已执行。

执行配置可用 `budget: {"payer":"studio","turnsPerDay":100}` 设置公开的承担方标签与每日轮次上限。相同标签共享额度且必须配置相同上限。按 UTC 日在入队时计数，重复请求只计一次，不代表供应商的实际账单。协作者可看到标签和共享剩余额度。

## 受限创建（可选）

管理员在「共享会话 → 创建邀请管理」选择运行配置、1–32 位已配对联系人和时长（1 或 24 小时）。已配对的接收人会在自己 Hub 的**收到的邀请**中自动看到待使用的创建邀请，一键点击即可创建会话（也保留手动输入编号作为兜底）；刷新后可用同一编号恢复挂载。创建结果待确认时不会再次创建。

支持两种创建配置：
- **原生运行时配置（`publication.nativeCreationProfiles`，或在未配置 `creationProfiles` / 设置 `allowNativeCreation: true` 时自动为就绪运行时暴露 `native-<runtime>`）**：在白名单运行时（`codex`、`hermes`、`claude-code`、`antigravity`、`ghcp`）上创建真实会话，不暴露宿主机目录或账号凭据。
- **外部 Unix 套接字隔离进程（`publication.creationProfiles`）**：高隔离模式，使用独立非特权服务账号、私有 SQLite 目录和专用 Unix 套接字目录。

读取权限在原截止时间或撤销时终止。撤销不会删除会话或收回已交付的内容。创建本身不授予执行、审批、文件或账号权限。

新建会话默认只读。可选：在独立创建进程设置 `AOD_ISOLATED_AGENT_SOCKET` 指向专用 Agent 的绝对 Unix 套接字路径，发布端对应 creationProfiles 项设 `allowParticipation: true`。管理员再为具体邀请开启发送。Agent 须接受 `POST /reply` 的 profile、generation、alias、commandId、messageId 和 text；按 commandId 去重，按 alias 隔离上下文，120 秒内原样返回前五项并以 text 返回最终正文。创建服务保存回复后确认，超时或结果未知时停止该会话后续执行，需人工核对。不要连接个人 Agent。

每个配置使用独立的非特权服务账号、私有数据库目录和专用 Unix 套接字目录。两个目录必须归服务账号所有，套接字组权限仅开放给发布进程，不得复用个人数据库、主目录或凭证。构建后的入口示例：

```sh
node apps/server/dist/federation/creation-worker-main.js review v1 /var/lib/aod-review/store.sqlite /run/aod-review/worker.sock
```

在私有配置的 `publication` 对象内添加 `"creationProfiles":[{"id":"review","generation":"v1","socket":"/run/aod-review/worker.sock"}]`。不配置则关闭创建入口。配置 ID 必须唯一，更换环境时更新 generation，旧邀请会变为不可用。禁止其他账号访问套接字及其父目录。服务离线时不会回退到个人会话。

## 混合桌面与共享布局

在桌面端选择「在我的桌面打开」，即可将只读会话与个人窗口并排，照常移动、缩放和保存。管理员在「已保存布局 → 共享布局」可发布当前排布（1–16 个窗格，每对最多 32 个有效布局）、发布新版或撤销。布局对配对成员可见，直到撤销。发布布局不授予会话权限，各会话仍需单独分享并接受。

「打开为个人副本」会创建新布局。若当前排布未保存，会先保留原桌面，请在 50 个布局限额内留足位置。菜单打开时每 30 秒检查新版，采用新版会另存副本。跨 Hub 只传分屏结构、归一化位置和有权访问的引用。无权限的会话、导入的会话、非会话卡片都变成空位，可填入个人会话或在接受授权后重新打开布局。撤销布局会停止后续获取，不删除已保存的排布。撤销最后一份会话授权后，各打开副本中的对应正文会在下次权限检查时清空。

## 配对

默认关闭。使用独立数据目录，设置 `AOD_FEDERATION_ENABLED=true`，通过 `AOD_FEDERATION_FILE` 指向私有 JSON 文件的绝对路径。发布端设置 `AOD_FEDERATION_EXPORT_ENABLED=true`，接收端设置 `AOD_FEDERATION_IMPORT_ENABLED=true`，两个方向独立。首次可仅写入 `{"setup":true}`，在「我的配对信息」查看编号，不启动共享监听。交换接收方 Hub 和成员编号、发布方管理员可见的 Connector 节点编号，不交换登录密钥。

各机器只保留适用的配置段。替换占位符，文件使用仓库外绝对路径。每个接收账号单独配置客户端证书，通过独立渠道核对双方公开叶证书，私钥只保留在各自机器。CA 文件须信任对端。跨机器时把回环地址改为受限内网监听 IP 和服务器证书覆盖的 HTTPS 来源地址，不带路径或尾部斜杠。仅允许配对主机访问。

```json
{
  "publication": {
    "host": "127.0.0.1", "port": 9443,
    "cert": "/private/server.pem", "key": "/private/server.key", "ca": "/private/client-ca.pem",
    "recipients": [{
      "bindingId": "design", "hubId": "RECEIVER_HUB_ID", "subject": "MEMBER_ID",
      "certificate": "/private/client.pem", "sessions": { "review": "codex:SESSION_ID" }
    }]
  },
  "imports": [{
    "bindingId": "design", "nodeId": "PUBLISHER_NODE_ID", "subject": "MEMBER_ID",
    "origin": "https://127.0.0.1:9443", "certificate": "/private/server.pem",
    "cert": "/private/client.pem", "key": "/private/client.key", "ca": "/private/server-ca.pem"
  }]
}
```

每对使用唯一绑定编号，别名应稳定且不含敏感信息。除静态 JSON 外，也支持在「管理配对关系」中**复制我的配对卡片**（仅含公开 ID 与叶证书，不含私钥）并在对端粘贴热添加接收方或来源配对，无需修改 JSON、预合并 CA 或重启服务（发布端会动态刷新 mTLS 受信叶证书上下文，接收端会按来源叶证书做严格指纹钉扎；发布端需开启 `publication` 监听，接收端需配置 `clientIdentity` 或已有 `imports` 客户端证书）。配置无效时共享不可用，个人连接仍可用。

## 使用和停用

管理员在「共享会话 → 分享本机会话」中直接搜索并选择任意本机会话（Codex / Claude / Antigravity / Hermes / OpenClaw），选定对象、时长（1 小时、24 小时或一周）及权限（仅查看或参与协作），点击「预览对方所见」核对范围后发出邀请。接收方在自己的 Hub「收到的邀请」中自动看到邀请并点击「接受」（也保留手动输入邀请编号作为兜底）。结果不确定时先刷新状态，勿盲目重复提交。

正文可见时保留最近加载的 100 条。本机投影按变更通知增量更新，每次请求最多等待三秒，其他来源定期刷新。只显示已稳定的用户文字及最终回复，不含工具和附件。

「退出共享会话」解除本人账号对此会话的所有现有来源，再次加入需要新邀请。发布者可撤销单份邀请或批量撤销配对中列出的邀请。请核对确认数量，其他配对独立保留。已复制内容无法收回。发布端离线超过五分钟租期需重新邀请。停用前先撤销，关闭开关并安全重启。独立共享数据库应随原实例保留，不要在 Hub 间复制。
