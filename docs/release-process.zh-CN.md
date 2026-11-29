# 版本发布体系与周度发版规范

**简体中文 · [English](release-process.md)**

AgentOpsDeck 采用固定节奏的 **周度发布列车（Weekly Release Train）**，版本号遵循语义化版本（`MAJOR.MINOR.PATCH`），并与独立的构建时间戳（`AGENTOPSDECK_BUILD.buildNumber`）解耦。鉴于当前版本处于快速演进阶段、每周均包含持续的功能与体验改动，**每周五常规发布固定递增 `MINOR`**，周中紧急热修递增 `PATCH`。

## 1. 版本号规则与发布频率

| 级别 | 示例 | 发布频率 / 节奏 | 明确区分标准 | 兼容性与升级要求 |
| :--- | :--- | :--- | :--- | :--- |
| **大版本 (`MAJOR`)** | `2.0.0` | **里程碑驱动**（人工显式决策，不按日历硬升） | `CONNECTOR_PROTOCOL` 破坏性升级、不兼容的存储/配置迁移、或重大架构换代 | Release Notes 顶部必须提供 **升级说明 / 迁移指南**；正式发布前可先发 `v2.0.0-rc.1` 预发布验证 |
| **中版本 (`MINOR`)** | `1.1.0`、`1.2.0` | **每周五 18:00（北京时间 / 10:00 UTC）** | 周度默认发版列车：只要本周 `main` 相比上个 Tag 有新提交，周五统一发一个 `MINOR` | 通过 capability 协商保持向下兼容，支持原地平滑升级与一键回滚 |
| **小版本 (`PATCH`)** | `1.1.1`、`1.1.2` | **周中按需热修**（周六至周四随时触发） | 两个周五之间的紧急回归修复、稳定性或安全热修 | 零破坏性变更；下周五仍正常递增至下一个 `MINOR`（如 `1.1.1 -> 1.2.0`） |

- **空周自动跳过**：若某周自上个 Tag 以来 `main` 无业务提交（仅无变更或纯发布提交），周五任务会自动跳过，不产生空版本号。
- **5 处版本号强同步**：`scripts/release.mjs` 保证以下 5 处版本号严格一致：
  - `package.json`
  - `packages/shared/package.json`
  - `apps/server/package.json`
  - `apps/web/package.json`
  - `packages/shared/src/protocol.ts`（`AGENTOPSDECK_VERSION`）

## 2. Git Tag 规范

- **正式版本**：不可变附注标签（Annotated Tag），格式严格为 `vMAJOR.MINOR.PATCH`（例如 `v1.1.0`、`v1.1.1`），**只能打在 `main` 分支上**。
- **大版本候选包**：可选使用 `vMAJOR.MINOR.PATCH-rc.N`（例如 `v2.0.0-rc.1`），在 GitHub Releases 标记为 Pre-release。
- 所有 `refs/tags/v*` 均受仓库 `tag-release-protection` 规则集保护，发布后严禁删除或强制改写。

## 3. 双语更新日志规范

- 仓库根目录同时维护 [CHANGELOG.md](../CHANGELOG.md)（英文）与 [CHANGELOG.zh-CN.md](../CHANGELOG.zh-CN.md)（简体中文），遵循 Keep a Changelog 格式。
- 发布脚本自动解析上个 Tag 到 `HEAD` 的 Conventional Commits 并归类：
  - `破坏性变更`（`!:` 或 `BREAKING CHANGE:`）
  - `新增功能`（`feat`）
  - `优化与体验改进`（`polish`、`perf`、`refactor`）
  - `问题修复`（`fix`）
  - `安全加固`（`fix(security)`、CodeQL / 安全修复）
  - `文档与维护`（`docs`、`chore`、`test`、`ci`）
- `.github/release.yml` 保持相同分类映射，作为 GitHub 网页端自动生成说明的兜底配置。

## 4. 周度自动化发布流水线

1. **周五自动准备 Release PR（`.github/workflows/release-prepare.yml`）**：
   - 每周五 `10:00 UTC`（北京时间 18:00）自动触发，也支持手动 `workflow_dispatch` 选择 `minor | patch | major | rc`。
   - 执行 `node scripts/release.mjs prepare`，同步 5 处版本号、双语更新日志与 `docs/review/file-review.json`，推送 `release/vX.Y.Z` 分支并创建/更新 Release PR（`chore(release): prepare vX.Y.Z`），不绕过 `main` 分支保护。
2. **人工审阅并合并 Release PR**：
   - 审阅双语更新日志、确认 CI 通过后，将 Release PR 合入 `main`。
3. **打 Tag 并自动打包发布（`.github/workflows/release.yml`）**：
   - 推送附注标签 `vX.Y.Z` 后自动执行全量校验、构建、`scripts/stage-candidate-release.mjs` 打包与 `verifyCandidateRelease` 校验，并创建 GitHub Release，附带 4 件标准产物：
     - `agentopsdeck-vX.Y.Z-linux-portable.tar.gz`（含校验通过的 server + web + 运行时依赖 + `candidate-manifest.json`）
     - `agentopsdeck-vX.Y.Z-web-dist.tar.gz`（纯前端静态包）
     - `release-manifest.json`（版本号、Commit SHA、构建号、manifest 校验和及产物清单）
     - `SHA256SUMS.txt`（全部产物的 SHA-256 校验文件）

## 5. 常用发布与升级命令

本地准备周五 `MINOR` 版本（先用 `--dry-run` 预览）：

```sh
pnpm release:prepare -- --bump minor --dry-run
pnpm release:prepare -- --bump minor
```

周中紧急热修准备 `PATCH` 版本：

```sh
pnpm release:prepare -- --bump patch
```

Release PR 合并进 `main` 后，创建并推送不可变附注 Tag：

```sh
pnpm release:tag -- --version 1.1.0 --push
```

本地构建并打包全套 Release 产物：

```sh
pnpm build
pnpm release:pack -- --out-dir /tmp/aod-release-assets
```

在自托管 systemd 宿主机上从校验通过的便携包原地升级（保留旧目录以便随时回滚）：

```sh
sha256sum -c SHA256SUMS.txt --ignore-missing
tar -xzf agentopsdeck-v1.1.0-linux-portable.tar.gz -C "$HOME/.local/share/agentopsdeck/releases"
ln -sfn "$HOME/.local/share/agentopsdeck/releases/agentopsdeck-v1.1.0" "$HOME/.local/share/agentopsdeck/releases/current"
systemctl --user restart agentopsdeck.service
```
