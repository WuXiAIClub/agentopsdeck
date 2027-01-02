# Documentation

**English · [简体中文](README.zh-CN.md)**

AgentOpsDeck (AOD) **1.0.8** is a source-first, self-hosted operations deck for
multi-agent, multi-host sessions. Start with the all-in-one instance; enable
native execution or cross-Hub federation only after reviewing their permissions.

| Goal | Guide |
| --- | --- |
| Understand the project | [Project README](../README.md) |
| Install and run from source | [Installation](installation.md) |
| Log in and use the workspace | [User guide](user-guide.md) |
| Configure an independent instance | [Configuration](configuration.md) |
| Share sessions across Hubs, hot-pair mTLS peers, collaborate & issue restricted creation invitations | [Session sharing & federation](federation.md) |
| Enable agents or separate Hub/Connector | [Integrations](integrations.md) |
| Understand permissions & Connector token scopes | [Permissions & scopes](permissions.md) |
| Coordinate multi-session roles across Connectors | [Session orchestration](orchestration.md) |
| Work across hosts with Virtual Projects & A2A | [Virtual Projects & Cross-Agent A2A](virtual-projects-and-a2a.md) |
| Keep agent turns alive across restarts (Phase 3) | [Detached runtime daemons](codex-daemon.md) |
| VS Code Agent Host integration status | [AHP](integrations.md#vs-code-agent-host-ahp) |
| Review the unfinished Antigravity CLI connector | [Antigravity CLI development](antigravity-cli.md) |
| Open the standalone Antigravity account quota card | [Antigravity account quota card](antigravity-cli.md#account-quota-card) |
| Review native isolation and installer gates | [Native security](native-security.md) |
| Configure Android LAN priority and HTTPS fallback | [Android Hub connections](../apps/android/README.md#configure-your-hub) |
| Plan remote access, backup and upgrades | [Operations](operations.md) |
| Diagnose installation or session problems | [Troubleshooting](troubleshooting.md) |
| Fix missing particles, running borders, or completion animations | [Visual animations and reduced motion](user-guide.md#visual-animations-and-reduced-motion) |
| Change code and run tests | [Development](development.md) |
| Navigate every source module | [Module map](modules.md) |
| Integrate with the API / OpenAPI inventory | [API reference](api.md) |
| Review security safeguards and limits | [Security review](security-review.md) |
| Apply file-by-file publication review rules | [Open-source review standard](open-source-review-standard.md) |
| Understand dependency versions and the stack | [Technology stack](technology-stack.md) |
| Read the detailed review, blockers and file ledger | [1.0.0 open-source audit](open-source-review-1.0.0.md) |
| Close release blockers without inventing approval | [Release blocker workflow](release-blockers.md) |
| Plan weekly releases, versioning, changelogs and tags | [Release process](release-process.md), [Changelog](../CHANGELOG.md) |
| Maintain English and Chinese | [i18n](i18n.md) |
| Understand hosted testing | [CI](ci.md) |
| Port later upstream changes without their history | [Upstream synchronization](upstream-sync.md) |
| Review security and contribution rules | [Security](../SECURITY.md), [Contributing](../CONTRIBUTING.md) |
| Understand license and third-party obligations | [License status](../LICENSE-STATUS.md), [Licensing review](licensing-review.md) |
| Check release scope and actual verification | [1.0.0 scope](release-1.0.0.md), [Validation record](validation-1.0.0.md) |

## Reading routes

- First-time operator: installation → user guide → configuration → troubleshooting.
- Execution operator: security → integrations → operations, before enabling tools.
- Contributor: development → contributing → upstream synchronization.
- Release maintainer: license status → validation record → operations; publication
  and deployment each require explicit authorization.

Commands assume the repository root unless stated otherwise. Examples contain no
credentials. Runtime settings, native homes, histories and backups belong outside
publishable source. English and Simplified Chinese guides describe the same scope.
