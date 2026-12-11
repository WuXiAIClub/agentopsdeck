import type { SessionSummary } from '@agentopsdeck/shared';

export type CardStackItemKind =
  | 'session'
  | 'antigravity-quota'
  | 'git-repo-status'
  | 'docker'
  | 'browser'
  | 'terminal'
  | 'file-browser'
  | 'file-editor';

export type CardStackItem = {
  id: string;
  kind: CardStackItemKind;
  sessionKey?: string | undefined;
  title?: string | undefined;
  pinned?: boolean | undefined;
  addedAt: number;
};

export type CardStackDensity = 'compact' | 'comfortable' | 'spacious';
export type CardStackViewMode = 'auto' | 'stack' | 'wall';

export type CardStackConfig = {
  items: CardStackItem[];
  autoRotate: boolean;
  intervalSec: number;
  viewMode: CardStackViewMode;
  density: CardStackDensity;
};

export type CardStackGridPlan = {
  mode: 'stack' | 'wall';
  cols: number;
  rows: number;
  capacity: number;
};

export type CardStackActivity = {
  item: CardStackItem;
  session?: SessionSummary | undefined;
  isActive: boolean;
  updatedAt: number;
  score: number;
};

export const CARD_STACK_INTERVAL_OPTIONS = [5, 10, 15, 30, 60] as const;

export const DEFAULT_CARD_STACK_CONFIG: CardStackConfig = {
  items: [],
  autoRotate: true,
  intervalSec: 10,
  viewMode: 'auto',
  density: 'comfortable',
};

const DENSITY_THRESHOLDS: Record<CardStackDensity, { minTileWidth: number; minTileHeight: number; maxCols: number; maxRows: number }> = {
  compact: { minTileWidth: 340, minTileHeight: 280, maxCols: 3, maxRows: 2 },
  comfortable: { minTileWidth: 440, minTileHeight: 340, maxCols: 2, maxRows: 2 },
  spacious: { minTileWidth: 560, minTileHeight: 420, maxCols: 2, maxRows: 1 },
};

export function isLargeCardStackKind(kind: CardStackItemKind): boolean {
  return kind === 'session' || kind === 'file-browser' || kind === 'file-editor' || kind === 'terminal' || kind === 'browser';
}

export function normalizeCardStackInterval(value: unknown): number {
  const num = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(num) || num < 3) return DEFAULT_CARD_STACK_CONFIG.intervalSec;
  return Math.min(300, Math.round(num));
}

export function normalizeCardStackConfig(raw: unknown): CardStackConfig {
  if (!raw || typeof raw !== 'object') return { ...DEFAULT_CARD_STACK_CONFIG, items: [] };
  const record = raw as Record<string, unknown>;
  const validKinds = new Set<CardStackItemKind>([
    'session',
    'antigravity-quota',
    'git-repo-status',
    'docker',
    'browser',
    'terminal',
    'file-browser',
    'file-editor',
  ]);
  const items: CardStackItem[] = [];
  const seenIds = new Set<string>();
  const seenSessionKeys = new Set<string>();
  if (Array.isArray(record.items)) {
    for (const entry of record.items) {
      if (!entry || typeof entry !== 'object') continue;
      const item = entry as Record<string, unknown>;
      const id = typeof item.id === 'string' && item.id.trim() ? item.id.trim() : '';
      const kind = item.kind as CardStackItemKind;
      if (!id || !validKinds.has(kind) || seenIds.has(id)) continue;
      const sessionKey = kind === 'session' && typeof item.sessionKey === 'string' && item.sessionKey.trim()
        ? item.sessionKey.trim()
        : undefined;
      if (kind === 'session') {
        if (!sessionKey || seenSessionKeys.has(sessionKey)) continue;
        seenSessionKeys.add(sessionKey);
      }
      seenIds.add(id);
      items.push({
        id,
        kind,
        ...(sessionKey ? { sessionKey } : {}),
        ...(typeof item.title === 'string' && item.title.trim() ? { title: item.title.trim() } : {}),
        ...(item.pinned === true ? { pinned: true } : {}),
        addedAt: typeof item.addedAt === 'number' && Number.isFinite(item.addedAt) ? item.addedAt : Date.now(),
      });
    }
  }
  const viewMode: CardStackViewMode =
    record.viewMode === 'stack' || record.viewMode === 'wall' || record.viewMode === 'auto'
      ? record.viewMode
      : 'auto';
  const density: CardStackDensity =
    record.density === 'compact' || record.density === 'comfortable' || record.density === 'spacious'
      ? record.density
      : 'comfortable';
  return {
    items,
    autoRotate: typeof record.autoRotate === 'boolean' ? record.autoRotate : true,
    intervalSec: normalizeCardStackInterval(record.intervalSec),
    viewMode,
    density,
  };
}

export function computeCardStackGrid(params: {
  width: number;
  height: number;
  itemCount: number;
  viewMode: CardStackViewMode;
  density: CardStackDensity;
}): CardStackGridPlan {
  const { width, height, itemCount, viewMode, density } = params;
  if (itemCount <= 1 || viewMode === 'stack') {
    return { mode: 'stack', cols: 1, rows: 1, capacity: 1 };
  }
  const spec = DENSITY_THRESHOLDS[density];
  const safeW = Math.max(0, width);
  const safeH = Math.max(0, height);
  const maxColsFit = Math.max(1, Math.min(spec.maxCols, Math.floor(safeW / spec.minTileWidth)));
  const maxRowsFit = Math.max(1, Math.min(spec.maxRows, Math.floor(safeH / spec.minTileHeight)));

  if (viewMode === 'auto' && maxColsFit <= 1 && maxRowsFit <= 1) {
    return { mode: 'stack', cols: 1, rows: 1, capacity: 1 };
  }

  const cols = viewMode === 'wall'
    ? Math.max(1, Math.min(itemCount, Math.max(2, maxColsFit)))
    : Math.max(1, Math.min(itemCount, maxColsFit));
  const neededRows = Math.ceil(itemCount / cols);
  const rows = Math.max(1, Math.min(neededRows, maxRowsFit));
  const capacity = Math.min(itemCount, cols * rows);
  return {
    mode: capacity > 1 ? 'wall' : 'stack',
    cols,
    rows,
    capacity,
  };
}

function sessionActivityTimestamp(session: SessionSummary | undefined): { isActive: boolean; updatedAt: number } {
  if (!session) return { isActive: false, updatedAt: 0 };
  const phase = session.runtime?.phase;
  const isActive = Boolean(
    session.hasActiveRun
      || phase === 'running'
      || phase === 'starting'
      || phase === 'waiting'
      || phase === 'finalizing',
  );
  const updatedAt = Math.max(
    session.lastActiveAt ?? 0,
    session.runCompletedAt ?? 0,
    session.runtime?.lastEventAt ?? 0,
  );
  return { isActive, updatedAt };
}

export function rankCardStackItems(
  items: readonly CardStackItem[],
  sessionsByKey: ReadonlyMap<string, SessionSummary>,
  customUpdatedAt?: ReadonlyMap<string, number>,
): CardStackActivity[] {
  return items
    .map((item, index) => {
      const session = item.kind === 'session' && item.sessionKey ? sessionsByKey.get(item.sessionKey) : undefined;
      const fromSession = sessionActivityTimestamp(session);
      const customTs = customUpdatedAt?.get(item.id) ?? 0;
      const updatedAt = Math.max(fromSession.updatedAt, customTs, item.addedAt);
      const isActive = fromSession.isActive;
      const pinnedBoost = item.pinned ? 1e15 : 0;
      const activeBoost = isActive ? 1e14 : 0;
      const score = pinnedBoost + activeBoost + updatedAt - index * 0.001;
      return { item, session, isActive, updatedAt, score };
    })
    .sort((a, b) => b.score - a.score);
}

export function selectVisibleCardStackItems(params: {
  ranked: readonly CardStackActivity[];
  capacity: number;
  pageOffset: number;
  focusedItemId?: string | undefined;
}): CardStackActivity[] {
  const { ranked, capacity, pageOffset, focusedItemId } = params;
  if (ranked.length === 0 || capacity <= 0) return [];
  if (ranked.length <= capacity) return [...ranked];

  const pinned = ranked.filter(entry => entry.item.pinned);
  const unpinned = ranked.filter(entry => !entry.item.pinned);

  const selected: CardStackActivity[] = [];
  const used = new Set<string>();

  for (const entry of pinned) {
    if (selected.length >= capacity) break;
    selected.push(entry);
    used.add(entry.item.id);
  }

  if (focusedItemId && !used.has(focusedItemId) && selected.length < capacity) {
    const focused = ranked.find(entry => entry.item.id === focusedItemId);
    if (focused) {
      selected.push(focused);
      used.add(focused.item.id);
    }
  }

  const remainingSlots = capacity - selected.length;
  if (remainingSlots > 0 && unpinned.length > 0) {
    const pool = unpinned.filter(entry => !used.has(entry.item.id));
    if (pool.length > 0) {
      const start = ((pageOffset % pool.length) + pool.length) % pool.length;
      for (let i = 0; i < Math.min(remainingSlots, pool.length); i += 1) {
        selected.push(pool[(start + i) % pool.length]!);
      }
    }
  }

  return selected;
}
