/**
 * Unified per-card configuration helper for syncing card preferences
 * (connector selection, virtual session group members, custom title,
 * and quota ring visibility) with account + layout card.config.
 */
export type SyncedCardConfig = {
  connectorId?: string | undefined;
  customTitle?: string | undefined;
  virtualMode?: boolean | undefined;
  virtualMembers?: string[] | undefined;
  showOtherModels?: boolean | undefined;
};

const MAX_CONFIG_STRING = 128;
const MAX_VIRTUAL_MEMBERS = 64;

export function normalizeSyncedCardConfig(raw: unknown): SyncedCardConfig {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const record = raw as Record<string, unknown>;
  const out: SyncedCardConfig = {};
  if (typeof record.connectorId === 'string' && record.connectorId.trim()) {
    out.connectorId = record.connectorId.trim().slice(0, MAX_CONFIG_STRING);
  }
  if (typeof record.customTitle === 'string') {
    out.customTitle = record.customTitle.trim().slice(0, MAX_CONFIG_STRING);
  }
  if (typeof record.virtualMode === 'boolean') {
    out.virtualMode = record.virtualMode;
  }
  if (Array.isArray(record.virtualMembers)) {
    out.virtualMembers = record.virtualMembers
      .filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
      .slice(0, MAX_VIRTUAL_MEMBERS);
  }
  if (typeof record.showOtherModels === 'boolean') {
    out.showOtherModels = record.showOtherModels;
  }
  return out;
}

export function cardConfigStorageKey(scope: string, cardId: string): string {
  return `agentopsdeck.card-config:${JSON.stringify([scope || 'default', cardId])}`;
}

export function readCardConfig(
  scope: string,
  cardId: string,
  layoutConfig?: unknown,
): SyncedCardConfig {
  const fromLayout = normalizeSyncedCardConfig(layoutConfig);
  if (Object.keys(fromLayout).length > 0) return fromLayout;
  try {
    const raw = window.localStorage.getItem(cardConfigStorageKey(scope, cardId));
    if (!raw) return {};
    return normalizeSyncedCardConfig(JSON.parse(raw));
  } catch {
    return {};
  }
}

export function writeCardConfig(
  scope: string,
  cardId: string,
  patch: Partial<SyncedCardConfig>,
  current?: SyncedCardConfig,
  onLayoutConfigChange?: (next: SyncedCardConfig) => void,
): SyncedCardConfig {
  const base = current ?? readCardConfig(scope, cardId);
  const next = normalizeSyncedCardConfig({ ...base, ...patch });
  try {
    window.localStorage.setItem(cardConfigStorageKey(scope, cardId), JSON.stringify(next));
  } catch {
    // Ignore storage quota or private browsing errors.
  }
  onLayoutConfigChange?.(next);
  return next;
}
