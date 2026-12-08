# AgentOpsDeck Release Channels (`stable` vs `preview`)

AgentOpsDeck uses a two-branch release model so users can choose between vetted production releases and faster preview builds.

## Channels & Branches

| Channel | Git Branch | Tag Formats | Cadence | Target Audience |
| --- | --- | --- | --- | --- |
| **Stable** (`stable`) | `main` | `v1.x.y` (e.g. `v1.0.3`, `v1.1.0`) | Weekly / stabilized milestones | Production Hubs & Connectors |
| **Preview** (`preview`) | `dev` | `v1.x.y.NNN` (e.g. `v1.0.4.001`) or `v1.x.y-preview.YYYYMMDD.N` | Multiple times per week (Mon/Wed/Fri + manual dispatch) | Early adopters, staging, dogfooding |

## Lifecycle & Promotion Flow

1. **Feature & Fix Development (PRs into `dev` only)**:
   - All new features (`feat/*`) and routine fixes (`fix/*`, `perf/*`) must target `dev` first — never directly to `main` (except emergency hotfixes).
   - PRs targeting `dev` run only the lightweight `dev-fast-check` job (security/i18n/API checks + workspace build + typecheck) and do **not** block merge on the 12-shard full server test matrix.
2. **Preview Releases on `dev`**:
   - Multiple times per week (automated Mon/Wed/Fri via `.github/workflows/preview-release.yml` or manual `workflow_dispatch`), `dev` is tagged with a preview tag (`v1.x.y.NNN` or `v1.x.y-preview.YYYYMMDD.N`).
   - `.github/workflows/release.yml` builds, verifies, packages portable Linux/web tarballs + `SHA256SUMS.txt`, and publishes a GitHub **Pre-release** (`--prerelease`).
3. **Stabilization & Promotion to `main` (Stable)**:
   - Once preview builds on `dev` are verified stable, open a promotion PR from `dev` to `main`.
   - PRs targeting `main` run the full CI suite (`validate` + all 12 `server-source` shards + CodeQL) and enforce `main` branch protection. Repository Admins retain bypass permissions in Rulesets so maintainers can merge without self-approval friction.
   - Prepare the stable release with `node scripts/release.mjs prepare --bump patch|minor|major`, merge to `main`, and push the `vX.Y.Z` tag.
   - `.github/workflows/release.yml` publishes the official GitHub Release (non-prerelease).

## Switching Channels

### 1. Web UI (Settings → AgentOpsDeck Update)
- Open the **AgentOpsDeck Update** panel and select **Stable (`main`)** or **Preview (`dev`)**.
- Checking or applying updates persists the active channel choice and tracks the corresponding branch (`main` for `stable`, `dev` for `preview`) and release tags.

### 2. CLI (`aod-update`)
Run from the repository root:

```bash
# Check latest stable release (main)
pnpm aod:update:stable --check

# Switch to and install latest preview release (dev)
pnpm aod:update:preview --apply

# Or use explicit flags
node scripts/aod-update.mjs --channel preview --check --json
node scripts/aod-update.mjs --channel stable --apply
```

### 3. Environment Configuration (Server / Connector)
Set the default channel in the service environment file:

```dotenv
AOD_SELF_UPDATE_ENABLED=true
AOD_SELF_UPDATE_CHANNEL=stable   # or "preview"
# Optional override; defaults to "main" for stable and "dev" for preview
# AOD_SELF_UPDATE_BRANCH=main
```
