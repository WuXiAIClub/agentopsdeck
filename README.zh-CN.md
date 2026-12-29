# AgentOpsDeck（AOD）

**简体中文 · [English](README.md)**

面向多智能体、多主机协同的自托管双语运维工作台。
当前目标版本：**v1.0.10**（遵循周度发布列车，详见
[CHANGELOG.zh-CN.md](CHANGELOG.zh-CN.md) 与 [许可状态](LICENSE-STATUS.md)）。

**版本说明与审查记录：**详见 [CHANGELOG.zh-CN.md](CHANGELOG.zh-CN.md) 与
[docs/open-source-review-1.0.0.zh-CN.md](docs/open-source-review-1.0.0.zh-CN.md) 了解历史审查结论与后续跟踪项。

**从这里开始：**[安装](docs/installation.zh-CN.md) · [使用](docs/user-guide.zh-CN.md) ·
[配置](docs/configuration.zh-CN.md) · [跨 Hub 联邦共享](docs/federation.zh-CN.md) ·
[全部文档](docs/README.zh-CN.md)

## 官网与联系

- 官网：[agentopsdeck.com](https://agentopsdeck.com)
- 项目联系邮箱：[AOD@wuxiaiclub.com](mailto:AOD@wuxiaiclub.com)

## 包含的能力

- **多 Hub 与多 Connector 架构**：支持 Hub / Connector / `all` 一体化部署角色、按需懒加载的响应式 React PWA 与中英文双语界面。
- **跨 Hub 资源联邦与热配对**（[指南](docs/federation.zh-CN.md)）：可选开启的跨 Hub 会话共享，同时支持**直连 mTLS** 与 **HTTPS 应用层签名对端传输**（`/api/federation/peer/v1/*`，可直接穿过 Cloudflare Tunnel 等 TLS 终结型 HTTP 隧道）；支持内网直连 / 外网 HTTPS 双模式配对卡片、按接收端显式授权完整代理（默认仅开放共享资源白名单）、默认长期共享（`hours: 0`）、全 26 类卡片单卡添加与整组分享、右上角悬浮分享收件箱、原生输入区/实时工具时间线/64MB 附件下载/多文件预览审批对等体验、带 Hub/发送者来源审计的协作及多源故障回退。
- **Control Plane 2.0、定时闲置自动更新与定时发送消息**：全新统一四标签 Hub/Connector/联邦管理工作台与仪表盘，支持 Hub 与各 Connector 按 `main`/`dev` 分支定期检查并在闲置窗口自动更新，支持 Hub 持久化定时/延迟发送消息（联动 Antigravity 5 小时/每周额度重置时间一键预设）、持久化虚拟会话组、跨 Agent 会话交接与 Antigravity 单会话 Gemini 周额度上限保护。
- **内置流量防护**：内存有界的 `TrafficGuard` 滑窗限流（IPv6 `/64` 精确展开分桶、共享溢出桶不连坐封禁）与递增临时封禁，覆盖常规 Auth/Hub、Hub ↔ Hub 联邦与 Hub ↔ Connector 三层边界。
- **会话运维与高可靠恢复**：会话历史、消息与工具时间线、排队控制、工作区看板、TipTap `3.35` 富文本 Markdown 笔记、文件浏览（含本地 `file://` URI 预览）、Antigravity 图片附件转发、WebAuthn Passkey（`@simplewebauthn` v14）与权限管理；内置执行身份恢复、冷启动历史停止证明与 `outcome_unknown` 队列保护。
- **后台自主多智能体编排**（[指南](docs/orchestration.zh-CN.md)）：事件驱动的 Connector SSE 精准指令收割、主持人 / 执行者 / 评审者 / 观察者角色、动态编排舞台、堆叠卡片组与笔记本组工作区卡片，并针对高分小屏优化紧凑布局。
- **零中断升级与守护进程**：升级优雅排空、重启后自动续接账本及跨平台[独立运行时守护进程](docs/codex-daemon.md)（Codex 与 Antigravity）。
- **低延迟流式传输与多媒体**：支持连续多页无卡顿追赶的持久 SSE + 临时快路径推送、拖拽图片压缩上传与悬浮预览灯箱（适应窗口 / 1:1 缩放）。
- **可选原生适配器**：支持 Codex、Claude Code、Antigravity、Hermes、OpenClaw 与 VS Code Agent Host（AHP），源码不包含任何供应商账号、凭据、历史或本机工作区。

核心包名、协议头、cookie和Connector令牌采用独立AOD命名空间；剩余隔离及验收
缺口见审查报告。上游补丁移植前需规范化并审查。产品版本与协议版本独立，
当前版本遵循周度发布列车（`main` 稳定版 / `dev` 预览版，详见 [更新日志](CHANGELOG.zh-CN.md)
与 [升级与回退](docs/operations.zh-CN.md#升级与回退)），自 `1.0.0` / `1.0.2` 起保持
SQLite 数据库、外部配置与 Hub/Connector `v1` 协议向下兼容。

## 开发环境启动

使用已审查的源码检出／压缩包，在其根目录执行命令；当前不承诺已有公开
clone 地址或预编译安装包。Linux 源码启动已验证，其他平台及容器需另行验收。

需要 Node.js 22.16+、pnpm 9.15.0，以及现有终端依赖需要的 C++ 构建工具。
原生智能体需另行安装和配置，默认不启用。

```sh
corepack enable
corepack prepare pnpm@9.15.0 --activate
pnpm install --frozen-lockfile --prod=false
```

生成独立访问密钥并直接写入被忽略的 `.env`，不打印密钥：

```sh
node scripts/create-local-config.mjs
pnpm dev
```

工具在需要时读取 `.env.example`，保留已有设置，拒绝替换非空密钥。
不要覆盖已有 `.env`；登录密钥仅用本机私有编辑器查看，不能放进支持日志。

工具用独占的 `.env.aod-config.lock` 拒绝并发生成。如果进程被终止，先私下核对
已没有生成器运行，才能移除残留锁；工具不会抢占已有锁。

打开 `127.0.0.1:5180`，API 默认绑定 `127.0.0.1:8890`。登录时使用自己的
私有访问密钥。这些是 AgentOpsDeck 的开发默认端口；此命令不会创建系统服务。

编译后运行：

```sh
pnpm --workspace-concurrency=1 -r build
pnpm --filter @agentopsdeck/server start
```

编译后访问 `http://127.0.0.1:8890`，API 与网页由同一服务提供。

开启适配器或远程访问前，先阅读 [独立实例配置](docs/configuration.zh-CN.md)。
界面沿用现有语言切换；未设置偏好时，按浏览器语言选择 `en` 或 `zh-CN`。

详细环境要求、健康检查及实验性本机 Docker 示例见
[安装指南](docs/installation.zh-CN.md)。仓库不会安装守护服务或修改现有服务。

## 架构与安全操作

```text
浏览器 → Hub A（会话、工作区、权限）⇄ mTLS 跨 Hub 联邦 ⇄ Hub B
            ↘ Connectors（本机与远端主机 / 原生智能体）
```

默认 `all` 将 Hub 与 Connector 一体化运行；拆分部署需要独立状态、授权和
验收，见 [集成指南](docs/integrations.zh-CN.md)。原生执行需主动开启，使用
操作者权限，不是不可信用户沙箱。凭据、原生 HOME 和历史保留在源码外。

执行失败、历史同步失败和后台工作是不同状态。恢复不能把超时当停止证明，
不能重放 `outcome_unknown`。维护活跃实例前先读
[使用指南](docs/user-guide.zh-CN.md)、[故障排查](docs/troubleshooting.zh-CN.md)
及 [运维指南](docs/operations.zh-CN.md)。

### 动态视觉效果与系统“减少动态效果”设置

AgentOpsDeck 自动遵循操作系统与浏览器的 `prefers-reduced-motion: reduce`（减少动态效果）偏好。
如果操作系统关闭了动画/视觉效果，部分动效功能——包括 **Antigravity 额度消耗粒子流**、
**会话运行中（Running）边框流光**、**未读呼吸高亮**、**任务完成膨胀/跳动（heartbeat）与闪烁（flash）提醒**
以及**卡片连线流动效果**——会自动暂停并降级为静态样式，不影响核心会话执行。
如需恢复动效，请参阅 [使用指南：动态视觉效果与系统动画设置](docs/user-guide.zh-CN.md#动态视觉效果与系统动画设置)
或 [故障排查：动态视觉效果与系统减少动态效果](docs/troubleshooting.zh-CN.md#动态视觉效果与系统减少动态效果)
中的 Windows 11/10、系统性能选项、macOS、Linux 与浏览器 DevTools 排查步骤。

## 验证与贡献

```sh
pnpm check:publication
pnpm check:i18n
pnpm --filter @agentopsdeck/shared build
node scripts/run-source-tests.mjs server config-agentopsdeck.test.ts config-portability.test.ts connector/version.test.ts
node scripts/run-source-tests.mjs web lib/i18n.test.ts
node scripts/run-script-tests.mjs documentation.test.mjs publication-check.test.mjs upstream-patch.test.mjs write-build-info.test.mjs create-local-config.test.mjs
pnpm --workspace-concurrency=1 -r build
```

测试选择器、文档测试及全量边界见 [开发指南](docs/development.zh-CN.md)，
实际执行结果见 [验证记录](docs/validation-1.0.0.md)。

## 许可证

AgentOpsDeck 自有代码采用 [Apache-2.0](LICENSE)。第三方代码和资源保留各自
许可证及声明。公开分发前仍需确认继承源码的分发权并审核发行物中的第三方
声明，详见 [许可状态](LICENSE-STATUS.md)。

参阅 [贡献规范](CONTRIBUTING.md)、[安全规范](SECURITY.md)、
[上游移植与双远端同步](docs/upstream-sync.md) 和 [1.0.0 范围](docs/release-1.0.0.md)。
验证结果与未验证边界见 [本地验证记录](docs/validation-1.0.0.md)。
本地验证不代表远端 CI 已通过，也不代表旧故障业务会话已验收。

主要使用 [GitHub测试CI](docs/ci.zh-CN.md)，另提供可移植GitLab测试镜像；不部署、不上传产物。
代码导航参阅 [模块图](docs/modules.zh-CN.md)、[API/OpenAPI](docs/api.zh-CN.md)、
[安全审查](docs/security-review.zh-CN.md)、[双语指南](docs/i18n.zh-CN.md)。
OpenAPI由代码生成，但不虚称完整的正文或授权schema。

当前提取不会配置 GitHub 远端、登录、创建初始提交或标签，也不会部署新实例。
首次公开推送前需要维护者确认分发权、第三方合规和发布仓库。
