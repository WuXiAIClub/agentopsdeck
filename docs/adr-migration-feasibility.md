# ADR: Rust / SolidJS / Electron Migration Feasibility

Covers migration evaluation items (MIG-01, MIG-02, MIG-03, MIG-04, MIG-05, MIG-07, MIG-09, MIG-12).

## Decision Summary

1. **Incremental Modularization First**: Decompose monolithic UI/server modules (`WorkspaceOsDesktop.tsx`, `main.tsx`, `CodexAppServer`) behind strict TypeScript interfaces before considering any runtime or framework rewrite.
2. **Backend (Node.js -> Rust)**: Keep Node.js/TypeScript for Hub/Connector orchestration; only extract isolated CPU-bound hot paths (e.g. log/diff indexing) if profiling demonstrates sustained bottlenecks.
3. **Frontend (React -> SolidJS)**: Retain React 19 with targeted render-budgeting and design-token cleanup; full framework migration cost outweighs marginal gains.
4. **Desktop Shell (PWA -> Electron/Tauri)**: Continue prioritizing web/PWA + native connector daemon; evaluate lightweight Tauri wrapper only if OS-level tray/deep-link requirements outgrow PWA capabilities.
