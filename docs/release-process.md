# Release Process & Weekly Versioning

**English · [简体中文](release-process.zh-CN.md)**

AgentOpsDeck uses a predictable **weekly release train** built on Semantic Versioning (`MAJOR.MINOR.PATCH`) paired with an independent build stamp (`AGENTOPSDECK_BUILD.buildNumber`). Every scheduled Friday release advances the third segment (`1.0.0 -> 1.0.1 -> 1.0.2`), while the middle `MINOR` segment (`1.1.0`, `1.2.0`) is bumped explicitly when shipping a major feature update or milestone.

## 1. Versioning Rules & Cadence

| Level | Example | Cadence | When to Bump | Compatibility Contract |
| --- | --- | --- | --- | --- |
| **Weekly Release (`PATCH`)** | `1.0.1`, `1.0.2`, `1.0.3` | **Every Friday at 18:00 Asia/Shanghai (10:00 UTC)** (plus on-demand urgent hotfixes) | Default weekly release train whenever `main` has new commits since the last tag (features, polish, fixes, security) | Backward-compatible via capability negotiation; safe in-place upgrade and rollback |
| **Major Feature Milestone (`MINOR`)** | `1.1.0`, `1.2.0` | **Milestone-driven (manual selection)** | Major new product capability, new core runtime/UI milestone, or significant phase update; subsequent Fridays resume `1.1.1 -> 1.1.2` | Backward-compatible; includes milestone **Upgrade Notes** |
| **Breaking Generation (`MAJOR`)** | `2.0.0` | **Long-term generational shift (manual selection)** | Breaking `CONNECTOR_PROTOCOL` changes, incompatible storage/config migrations, or full architectural rewrite | Must include an explicit migration guide; optional `v2.0.0-rc.1` pre-release before GA |

- **Empty weeks are skipped**: if `main` has no non-release commits since the previous tag, Friday preparation exits without creating an empty release.
- **Version synchronization**: `scripts/release.mjs` keeps all 5 version locations identical:
  - `package.json`
  - `packages/shared/package.json`
  - `apps/server/package.json`
  - `apps/web/package.json`
  - `packages/shared/src/protocol.ts` (`AGENTOPSDECK_VERSION`)

## 2. Git Tag Policy

- **Stable releases**: immutable annotated tags matching `vMAJOR.MINOR.PATCH` (for example `v1.0.1`, `v1.0.2`, `v1.1.0`), created strictly on `main`.
- **Major pre-releases**: optional `vMAJOR.MINOR.PATCH-rc.N` (for example `v2.0.0-rc.1`), published as GitHub Pre-releases.
- **Preview channel tags**: optional `vMAJOR.MINOR.PATCH-preview.*` or 4-segment `vMAJOR.MINOR.PATCH.BUILD` (for example `v1.0.7.001`), published as GitHub Pre-releases by `.github/workflows/release.yml` for early field testing on `dev`.
- All `refs/tags/v*` tags are protected by the repository `tag-release-protection` ruleset and must never be deleted or moved after publication.

## 3. Bilingual Changelog Policy

- Repository changelogs are maintained in both [CHANGELOG.md](../CHANGELOG.md) and [CHANGELOG.zh-CN.md](../CHANGELOG.zh-CN.md) following Keep a Changelog.
- Commits since the previous tag are automatically grouped by Conventional Commit prefix:
  - `Breaking Changes` (`!:` or `BREAKING CHANGE:`)
  - `Features` (`feat`)
  - `Improvements & UI Polish` (`polish`, `perf`, `refactor`)
  - `Bug Fixes` (`fix`)
  - `Security` (`fix(security)`, CodeQL/security remediations)
  - `Documentation & Maintenance` (`docs`, `chore`, `test`, `ci`)
- `.github/release.yml` mirrors the same categories for GitHub's native release notes generator.

## 4. Weekly Release Workflow

1. **Friday automated preparation (`.github/workflows/release-prepare.yml`)**:
   - Runs every Friday at `10:00 UTC` with `bump: patch` (`1.0.0 -> 1.0.1 -> 1.0.2`), or via `workflow_dispatch` with `bump: patch | minor | major | rc`.
   - Runs `node scripts/release.mjs prepare`, updates all 5 version files, bilingual changelogs, and `docs/review/file-review.json`, and opens/updates a Release PR (`chore(release): prepare vX.Y.Z`) without pushing directly to `main`.
2. **Maintainer review & merge**:
   - Review the generated bilingual changelog and merge the Release PR into `main` once CI passes.
3. **Tag & automated packaging (`.github/workflows/release.yml`)**:
   - Pushing the annotated tag `vX.Y.Z` triggers validation, full production build, `scripts/stage-candidate-release.mjs` + `verifyCandidateRelease`, and publishes a GitHub Release with:
     - `agentopsdeck-vX.Y.Z-linux-portable.tar.gz` (verified server + web + runtime dependencies + `candidate-manifest.json`)
     - `agentopsdeck-vX.Y.Z-web-dist.tar.gz` (static frontend bundle)
     - `release-manifest.json` (version, commit SHA, buildNumber, candidateManifestSha256, artifact checksums)
     - `SHA256SUMS.txt`

## 5. Operator CLI Commands

Prepare the weekly Friday release (`1.0.x`, preview first with `--dry-run`):

```sh
pnpm release:prepare -- --bump patch --dry-run
pnpm release:prepare -- --bump patch
```

Prepare a milestone feature release (`1.x.0`):

```sh
pnpm release:prepare -- --bump minor
```

After the Release PR is merged into `main`, create and push the immutable annotated tag:

```sh
pnpm release:tag -- --version 1.0.1 --push
```

Build and verify release archives locally into a staging directory:

```sh
pnpm build
pnpm release:pack -- --out-dir /tmp/aod-release-assets
```

Upgrade a self-hosted systemd instance from a verified portable tarball (retaining the previous directory for instant rollback):

```sh
sha256sum -c SHA256SUMS.txt --ignore-missing
tar -xzf agentopsdeck-v1.0.1-linux-portable.tar.gz -C "$HOME/.local/share/agentopsdeck/releases"
ln -sfn "$HOME/.local/share/agentopsdeck/releases/agentopsdeck-v1.0.1" "$HOME/.local/share/agentopsdeck/releases/current"
systemctl --user restart agentopsdeck.service
```
