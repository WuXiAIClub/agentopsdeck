# 版本发布体系与周度发版规范

**简体中文 · [English](release-process.md)**

AgentOpsDeck 采用固定节奏的 **周度发布列车（Weekly Release Train）**，版本号遵循语义化版本（`MAJOR.MINOR.PATCH`），并与独立的构建时间戳（`AGENTOPSDECK_BUILD.buildNumber`）解耦。**每周五固定递增末位版本号（`1.0.0 → 1.0.1 → 1.0.2`）**，当出现重要阶段性大功能更新时由维护者显式递增中间位 **`MINOR`（`1.1.0`、`1.2.0`）**，重大不兼容架构换代时递增首位 **`MAJOR`（`2.0.0`）**。

## 1. 版本号规则与发布频率

| 级别 | 示例 | 发布频率 / 节奏 | 明确区分标准 | 兼容性与升级要求 |
| :--- | :--- | :--- | :--- | :--- |
| **周度版本 (`PATCH`)** | `1.0.1`、`1.0.2`、`1.0.3` | **每周五 18:00（北京时间 / 10:00 UTC）**（遇紧急问题周中也可随时加发） | 默认周度列车：只要本周 `main` 相比上个 Tag 有新提交（包含日常新特性、体验优化、Bug 修复、安全加固），周五固定递增末位 | 通过 capability 协商保持向下兼容，支持原地平滑升级与一键回滚 |
| **阶段性大更新 (`MINOR`)** | `1.1.0`、`1.2.0` | **重要功能里程碑驱动（人工选择）** | 推出核心大特性、新主干模块或重要阶段性升级时手动升中间位；升级后下周五继续按 `1.1.1 → 1.1.2` 递增 | 保持向下兼容，附带阶段性 **升级说明** |
| **跨代大版本 (`MAJOR`)** | `2.0.0` | **长期跨代演进（人工选择）** | `CONNECTOR_PROTOCOL` 破坏性升级、不兼容的存储/配置迁移、或重大架构重写 | 必须提供显式迁移指南；正式发布前可选发 `v2.0.0-rc.1` 预发布验证 |

- **空周自动跳过**：若某周自上个 Tag 以来 `main` 无业务提交（仅无变更或纯发布提交），周五任务会自动跳过，不产生空版本号。
- **5 处版本号强同步**：`scripts/release.mjs` 保证以下 5 处版本号严格一致：
  - `package.json`
  - `packages/shared/package.json`
  - `apps/server/package.json`
  - `apps/web/package.json`
  - `packages/shared/src/protocol.ts`（`AGENTOPSDECK_VERSION`）

## 2. Git Tag 规范

- **正式版本**：不可变附注标签（Annotated Tag），格式严格为 `vMAJOR.MINOR.PATCH`（例如 `v1.0.1`、`v1.0.2`、`v1.1.0`），**只能打在 `main` 分支上**。
- **大版本候选包**：可选使用 `vMAJOR.MINOR.PATCH-rc.N`（例如 `v2.0.0-rc.1`），在 GitHub Releases 标记为 Pre-release。
- **预览通道标签**：可选使用 `vMAJOR.MINOR.PATCH-preview.*` 或四段式 `vMAJOR.MINOR.PATCH.BUILD`（例如 `v1.0.7.001`），由 `.github/workflows/release.yml` 自动标记为 GitHub Pre-release，用于 `dev` 分支提前实机验证。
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
   - 每周五 `10:00 UTC`（北京时间 18:00）默认按 `bump: patch` 自动运行（`1.0.0 → 1.0.1 → 1.0.2`），也支持手动 `workflow_dispatch` 选择 `patch | minor | major | rc`。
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

本地准备周五常规版本（`1.0.x`，先用 `--dry-run` 预览）：

```sh
pnpm release:prepare -- --bump patch --dry-run
pnpm release:prepare -- --bump patch
```

有阶段性大功能更新时准备 `MINOR` 版本（`1.x.0`）：

```sh
pnpm release:prepare -- --bump minor
```

Release PR 合并进 `main` 后，创建并推送不可变附注 Tag：

```sh
pnpm release:tag -- --version 1.0.1 --push
```

本地构建并打包全套 Release 产物：

```sh
pnpm build
pnpm release:pack -- --out-dir /tmp/aod-release-assets
```

在自托管 systemd 宿主机上从校验通过的便携包原地升级（保留旧目录以便随时回滚）：

```sh
sha256sum -c SHA256SUMS.txt --ignore-missing
tar -xzf agentopsdeck-v1.0.1-linux-portable.tar.gz -C "$HOME/.local/share/agentopsdeck/releases"
ln -sfn "$HOME/.local/share/agentopsdeck/releases/agentopsdeck-v1.0.1" "$HOME/.local/share/agentopsdeck/releases/current"
systemctl --user restart agentopsdeck.service
```
