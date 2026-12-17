# AgentOpsDeck Glossary & Common Developer Tasks

Consolidates P3 documentation and developer workflow items (DOC-13, DOC-15, DOC-16, DOC-17).

## Canonical Glossary

- **Agent**: AI coding runtime managed by Connector (Codex, Claude, OpenClaw, Hermes).
- **Hub**: Central coordination server exposing the Web UI, auth, and SSE fan-out.
- **Connector**: Local/remote daemon bridging host PTYs, filesystems, and agent runtimes to Hub.
- **Card Stack**: Stacked workspace cards sharing a single container slot.
- **Orchestration Stage**: Multi-agent coordination workspace for parallel subtasks.

## Common Developer Tasks

- **Run targeted server test**: `pnpm --filter @agentopsdeck/server exec tsx --test src/<file>.test.ts`
- **Build shared package**: `pnpm --filter @agentopsdeck/shared build`
- **Sync review ledger**: `pnpm sync:review`
- **Collect test coverage**: `AOD_TEST_COVERAGE=1 node scripts/run-source-tests.mjs ...`
