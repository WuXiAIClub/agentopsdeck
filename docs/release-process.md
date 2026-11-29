# Release Process & Weekly Versioning

**English · [简体中文](release-process.zh-CN.md)**

AgentOpsDeck uses a predictable **weekly release train** built on Semantic Versioning (`MAJOR.MINOR.PATCH`) paired with an independent build stamp (`AGENTOPSDECK_BUILD.buildNumber`). Because AgentOpsDeck iterates rapidly with weekly feature and UX improvements, every scheduled Friday release increments `MINOR`, while urgent mid-week fixes increment `PATCH`.

## 1. Versioning Rules & Cadence

| Level | Example | Cadence | When to Bump | Compatibility Contract |
| --- | --- | --- | --- | --- |
| **Major (`MAJOR`)** | `2.0.0` | Milestone-driven (manual decision) | Breaking `CONNECTOR_PROTOCOL` changes, incompatible storage/config migrations, or major architectural shifts | Must include an explicit **Upgrade Notes** migration guide; optional `v2.0.0-rc.1` pre-release before GA |
| **Minor (`MINOR`)** | `1.1.0`, `1.2.0` | **Every Friday at 18:00 Asia/Shanghai (10:00 UTC)** | Default weekly release train whenever `main` has new commits since the last tag | Backward-compatible via capability negotiation; safe in-place upgrade and rollback |
| **Patch (`PATCH`)** | `1.1.1`, `1.1.2` | **On-demand mid-week hotfix** (Saturday–Thursday) | Urgent regression, stability, or security fixes shipped between Friday minor releases | Zero breaking changes; next Friday still advances `MINOR` (`1.1.1 -> 1.2.0`) |

- **Empty weeks are skipped**: if `main` has no non-release commits since the previous tag, Friday preparation exits without creating an empty release.
- **Version synchronization**: `scripts/release.mjs` keeps all 5 version locations identical:
  - `package.json`
  - `packages/shared/package.json`
  - `apps/server/package.json`
  - `apps/web/package.json`
  - `packages/shared/src/protocol.ts` (`AGENTOPSDECK_VERSION`)

## 2. Git Tag Policy

- **Stable releases**: immutable annotated tags matching `vMAJOR.MINOR.PATCH` (for example `v1.1.0`, `v1.1.1`), created strictly on `main`.
- **Major pre-releases**: optional `vMAJOR.MINOR.PATCH-rc.N` (for example `v2.0.0-rc.1`), published as GitHub Pre-releases.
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
   - Runs every Friday at `10:00 UTC` (or via `workflow_dispatch` with `bump: minor | patch | major | rc`).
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

Prepare the weekly Friday minor release locally (preview first with `--dry-run`):

```sh
pnpm release:prepare -- --bump minor --dry-run
pnpm release:prepare -- --bump minor
```

Prepare an urgent mid-week patch hotfix:

```sh
pnpm release:prepare -- --bump patch
```

After the Release PR is merged into `main`, create and push the immutable annotated tag:

```sh
pnpm release:tag -- --version 1.1.0 --push
```

Build and verify release archives locally into a staging directory:

```sh
pnpm build
pnpm release:pack -- --out-dir /tmp/aod-release-assets
```

Upgrade a self-hosted systemd instance from a verified portable tarball (retaining the previous directory for instant rollback):

```sh
sha256sum -c SHA256SUMS.txt --ignore-missing
tar -xzf agentopsdeck-v1.1.0-linux-portable.tar.gz -C "$HOME/.local/share/agentopsdeck/releases"
ln -sfn "$HOME/.local/share/agentopsdeck/releases/agentopsdeck-v1.1.0" "$HOME/.local/share/agentopsdeck/releases/current"
systemctl --user restart agentopsdeck.service
```
