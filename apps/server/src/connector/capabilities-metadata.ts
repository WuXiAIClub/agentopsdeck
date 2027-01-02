import path from 'node:path';
import type { ConnectorRuntimeCapability, ConnectorWorkspaceRoot } from '@agentopsdeck/shared';
import type { ServerConfig } from '../config.js';

type CapabilitiesConfigSlice = Pick<
  ServerConfig,
  'fileBrowserRoots' | 'fileBrowserLocalWrite' | 'codex' | 'claude' | 'copilot' | 'antigravity'
>;

function normalizeCompareKey(target: string): string {
  const resolved = path.resolve(target);
  return process.platform === 'darwin' || process.platform === 'win32'
    ? resolved.toLowerCase()
    : resolved;
}

/**
 * Collects authorized workspace roots that this Connector is permitted to expose
 * for Virtual Project directory slot mapping. Never includes private runtime HOMES
 * or credential paths.
 */
export function collectConnectorWorkspaceRoots(config: CapabilitiesConfigSlice): ConnectorWorkspaceRoot[] {
  const roots: ConnectorWorkspaceRoot[] = [];
  const seenIds = new Set<string>();
  const seenPaths = new Set<string>();

  const push = (id: string, rawPath: string | undefined, writable: boolean) => {
    if (!rawPath || !path.isAbsolute(rawPath)) return;
    const normalized = path.resolve(rawPath);
    const pathKey = normalizeCompareKey(normalized);
    if (seenIds.has(id) || seenPaths.has(pathKey)) return;
    seenIds.add(id);
    seenPaths.add(pathKey);
    roots.push({ id, path: normalized, writable });
  };

  for (const [id, rootPath] of Object.entries(config.fileBrowserRoots ?? {})) {
    push(id, rootPath, Boolean(config.fileBrowserLocalWrite));
  }
  if (config.codex?.enabled && config.codex.defaultCwd) {
    push('codex-default', config.codex.defaultCwd, true);
  }
  if (config.claude?.workspace) {
    push('claude-workspace', config.claude.workspace, config.claude.toolPolicy === 'workspace-edit' || config.claude.toolPolicy === 'trusted-exec');
    for (const [idx, extra] of (config.claude.authorizedWorkspaceRoots ?? []).entries()) {
      push(`claude-root-${idx + 1}`, extra, config.claude.toolPolicy === 'workspace-edit' || config.claude.toolPolicy === 'trusted-exec');
    }
  }
  if (config.copilot?.workspace) {
    push('copilot-workspace', config.copilot.workspace, config.copilot.toolPolicy === 'workspace-edit' || config.copilot.toolPolicy === 'trusted-exec');
    for (const [idx, extra] of (config.copilot.authorizedWorkspaceRoots ?? []).entries()) {
      push(`copilot-root-${idx + 1}`, extra, config.copilot.toolPolicy === 'workspace-edit' || config.copilot.toolPolicy === 'trusted-exec');
    }
  }
  if (config.antigravity?.workspace) {
    push('antigravity-workspace', config.antigravity.workspace, config.antigravity.permissionMode !== 'deny');
    for (const [idx, extra] of (config.antigravity.authorizedWorkspaceRoots ?? []).entries()) {
      push(`antigravity-root-${idx + 1}`, extra, config.antigravity.permissionMode !== 'deny');
    }
  }

  return roots;
}

/**
 * Reports structured per-runtime capabilities for Virtual Project multi-root
 * admission and A2A upstream tool injection.
 */
export function collectConnectorRuntimeCapabilities(
  availability: {
    codex?: boolean;
    claude?: boolean;
    copilot?: boolean;
    antigravity?: boolean;
    hermes?: boolean;
    openclaw?: boolean;
  },
): Record<string, ConnectorRuntimeCapability> {
  const result: Record<string, ConnectorRuntimeCapability> = {};
  if (availability.codex) {
    result.codex = {
      customCwd: true,
      multiRoot: 'sandbox_roots',
      permissionHooks: true,
      upstreamTools: 'dynamic_tools',
    };
  }
  if (availability.claude) {
    result['claude-code'] = {
      customCwd: true,
      multiRoot: 'native',
      permissionHooks: true,
      upstreamTools: 'mcp',
    };
  }
  if (availability.copilot) {
    result.ghcp = {
      customCwd: true,
      multiRoot: 'sandbox_roots',
      permissionHooks: true,
      upstreamTools: 'sdk_tools',
    };
  }
  if (availability.antigravity) {
    result.antigravity = {
      customCwd: true,
      multiRoot: 'context_only',
      permissionHooks: true,
      upstreamTools: 'mcp',
    };
  }
  if (availability.hermes) {
    result.hermes = {
      customCwd: true,
      multiRoot: 'context_only',
      permissionHooks: false,
      upstreamTools: 'directive_fallback',
    };
  }
  if (availability.openclaw) {
    result.openclaw = {
      customCwd: false,
      multiRoot: 'context_only',
      permissionHooks: false,
      upstreamTools: 'directive_fallback',
    };
  }
  return result;
}
