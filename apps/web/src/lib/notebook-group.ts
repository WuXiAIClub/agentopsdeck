export type NotebookGroupViewMode = "tabs" | "split";

export type NotebookGroupConfig = {
  title: string;
  notebookIds: string[];
  openIds: string[];
  activeId?: string | undefined;
  viewMode: NotebookGroupViewMode;
};

export const DEFAULT_NOTEBOOK_GROUP_CONFIG: NotebookGroupConfig = {
  title: "",
  notebookIds: [],
  openIds: [],
  viewMode: "tabs",
};

function uniqueValidIds(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string") continue;
    const trimmed = item.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

export function normalizeNotebookGroupConfig(raw: unknown): NotebookGroupConfig {
  if (!raw || typeof raw !== "object") {
    return { ...DEFAULT_NOTEBOOK_GROUP_CONFIG, notebookIds: [], openIds: [] };
  }
  const obj = raw as Record<string, unknown>;
  const title = typeof obj.title === "string" ? obj.title.slice(0, 80) : "";
  const notebookIds = uniqueValidIds(obj.notebookIds);
  const memberSet = new Set(notebookIds);
  const openIds = uniqueValidIds(obj.openIds).filter(id => memberSet.has(id));
  const rawActive = typeof obj.activeId === "string" ? obj.activeId.trim() : "";
  const activeId = rawActive && openIds.includes(rawActive) ? rawActive : openIds[0];
  const viewMode: NotebookGroupViewMode = obj.viewMode === "split" ? "split" : "tabs";
  return {
    title,
    notebookIds,
    openIds,
    ...(activeId ? { activeId } : {}),
    viewMode,
  };
}

export function addNotebookToGroup(config: NotebookGroupConfig, notebookId: string): NotebookGroupConfig {
  const id = notebookId.trim();
  if (!id) return config;
  const notebookIds = config.notebookIds.includes(id) ? config.notebookIds : [...config.notebookIds, id];
  const openIds = config.openIds.includes(id) ? config.openIds : [...config.openIds, id];
  return {
    ...config,
    notebookIds,
    openIds,
    activeId: id,
  };
}

export function removeNotebookFromGroup(config: NotebookGroupConfig, notebookId: string): NotebookGroupConfig {
  const notebookIds = config.notebookIds.filter(id => id !== notebookId);
  const openIds = config.openIds.filter(id => id !== notebookId);
  const activeId = config.activeId === notebookId ? openIds[0] : config.activeId;
  return {
    ...config,
    notebookIds,
    openIds,
    ...(activeId ? { activeId } : { activeId: undefined }),
  };
}

export function openNotebookInGroup(config: NotebookGroupConfig, notebookId: string): NotebookGroupConfig {
  if (!config.notebookIds.includes(notebookId)) return config;
  const openIds = config.openIds.includes(notebookId) ? config.openIds : [...config.openIds, notebookId];
  return {
    ...config,
    openIds,
    activeId: notebookId,
  };
}

export function closeNotebookInGroup(config: NotebookGroupConfig, notebookId: string): NotebookGroupConfig {
  if (!config.openIds.includes(notebookId)) return config;
  const openIds = config.openIds.filter(id => id !== notebookId);
  const activeId = config.activeId === notebookId ? openIds[0] : config.activeId;
  return {
    ...config,
    openIds,
    ...(activeId ? { activeId } : { activeId: undefined }),
  };
}

export function setActiveNotebookInGroup(config: NotebookGroupConfig, notebookId: string): NotebookGroupConfig {
  if (!config.openIds.includes(notebookId)) return openNotebookInGroup(config, notebookId);
  if (config.activeId === notebookId) return config;
  return { ...config, activeId: notebookId };
}

export function setNotebookGroupViewMode(config: NotebookGroupConfig, viewMode: NotebookGroupViewMode): NotebookGroupConfig {
  if (config.viewMode === viewMode) return config;
  return { ...config, viewMode };
}

export function setNotebookGroupTitle(config: NotebookGroupConfig, title: string): NotebookGroupConfig {
  return { ...config, title: title.slice(0, 80) };
}

export function trimNotebookGroupTitle(config: NotebookGroupConfig): NotebookGroupConfig {
  const trimmed = config.title.trim().slice(0, 80);
  if (trimmed === config.title) return config;
  return { ...config, title: trimmed };
}

export function notebookGroupGridCols(openCount: number, containerWidth: number): number {
  if (openCount <= 1 || containerWidth < 520) return 1;
  if (openCount >= 3 && containerWidth >= 960) return 3;
  return 2;
}
