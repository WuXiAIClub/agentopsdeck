import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AlertTriangle, BookOpen, Columns2, Layers, Plus, Trash2, X } from "lucide-react";
import { useI18n } from "../lib/i18n";
import {
  addNotebookToGroup,
  closeNotebookInGroup,
  DEFAULT_NOTEBOOK_GROUP_CONFIG,
  normalizeNotebookGroupConfig,
  notebookGroupGridCols,
  openNotebookInGroup,
  removeNotebookFromGroup,
  setActiveNotebookInGroup,
  setNotebookGroupTitle,
  setNotebookGroupViewMode,
  trimNotebookGroupTitle,
  type NotebookGroupConfig,
} from "../lib/notebook-group";
import { ResourceTitle } from "./ResourceToolbar";
import { PaneToolbarScope } from "./PaneToolbar";
import { CaptionOverflow } from "./CaptionOverflow";
import { useNotebookCatalog, WorkspaceNotebook } from "./SessionNotebook";
import "./workspace-notebook-group.css";

function storageKey(scope: string, cardId: string): string {
  return `agentopsdeck.notebook-group:${JSON.stringify([scope || "default", cardId])}`;
}

function loadNotebookGroupConfig(scope: string, cardId: string, initial?: Record<string, unknown>): NotebookGroupConfig {
  try {
    const raw = window.localStorage.getItem(storageKey(scope, cardId));
    if (raw) return normalizeNotebookGroupConfig(JSON.parse(raw));
  } catch { /* ignore storage errors */ }
  return initial ? normalizeNotebookGroupConfig(initial) : { ...DEFAULT_NOTEBOOK_GROUP_CONFIG, notebookIds: [], openIds: [] };
}

function saveNotebookGroupConfig(scope: string, cardId: string, config: NotebookGroupConfig): void {
  try {
    window.localStorage.setItem(storageKey(scope, cardId), JSON.stringify(config));
  } catch { /* ignore storage errors */ }
}

export default function WorkspaceNotebookGroup({
  scope,
  cardId,
  initialConfig,
}: {
  scope: string;
  cardId: string;
  initialConfig?: Record<string, unknown> | undefined;
}) {
  const { t } = useI18n();
  const catalog = useNotebookCatalog();
  const initialConfigRef = useRef(initialConfig);
  initialConfigRef.current = initialConfig;

  const [config, setConfig] = useState<NotebookGroupConfig>(() => loadNotebookGroupConfig(scope, cardId, initialConfig));
  const [addSelection, setAddSelection] = useState("");
  const bodyRef = useRef<HTMLDivElement>(null);
  const [containerWidth, setContainerWidth] = useState(720);

  // Only reload when the card identity (scope/cardId) changes, never on unstable initialConfig references
  useEffect(() => {
    setConfig(loadNotebookGroupConfig(scope, cardId, initialConfigRef.current));
  }, [scope, cardId]);

  useEffect(() => {
    const node = bodyRef.current;
    if (!node || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(entries => {
      const rect = entries[0]?.contentRect;
      if (rect) setContainerWidth(Math.max(240, Math.round(rect.width)));
    });
    ro.observe(node);
    return () => ro.disconnect();
  }, []);

  const updateConfig = useCallback(
    (updater: (prev: NotebookGroupConfig) => NotebookGroupConfig) => {
      setConfig(prev => {
        const next = normalizeNotebookGroupConfig(updater(prev));
        saveNotebookGroupConfig(scope, cardId, next);
        return next;
      });
    },
    [scope, cardId],
  );

  const catalogById = useMemo(() => {
    const map = new Map<string, (typeof catalog)[number]>();
    for (const item of catalog) map.set(item.id, item);
    return map;
  }, [catalog]);

  const isNotebookMissing = useCallback(
    (id: string) => catalog.length > 0 && !catalogById.has(id),
    [catalog.length, catalogById],
  );

  const availableToAdd = useMemo(
    () => catalog.filter(item => !config.notebookIds.includes(item.id)),
    [catalog, config.notebookIds],
  );

  const notebookLabel = useCallback(
    (id: string) => {
      const item = catalogById.get(id);
      if (item) return item.title?.trim() || (id === "default" ? t("Notebook") : id.slice(0, 8));
      if (isNotebookMissing(id)) return t("Unavailable notebook");
      return id === "default" ? t("Notebook") : id.slice(0, 8);
    },
    [catalogById, isNotebookMissing, t],
  );

  const visibleOpenIds = useMemo(() => {
    if (config.openIds.length === 0) return [];
    if (config.viewMode === "tabs") {
      const target = config.activeId && config.openIds.includes(config.activeId) ? config.activeId : config.openIds[0];
      return target ? [target] : [];
    }
    return config.openIds;
  }, [config.openIds, config.activeId, config.viewMode]);

  const splitCols = useMemo(
    () => notebookGroupGridCols(visibleOpenIds.length, containerWidth),
    [visibleOpenIds.length, containerWidth],
  );

  const splitRows = visibleOpenIds.length > 0 ? Math.ceil(visibleOpenIds.length / splitCols) : 1;
  const resolvedTitle = config.title.trim() || t("Notebook Group");

  const handleAddNotebook = (id: string) => {
    if (!id) return;
    setAddSelection("");
    updateConfig(prev => addNotebookToGroup(prev, id));
  };

  return (
    <section className="notebook-group-root" data-notebook-group-id={cardId} aria-label={resolvedTitle}>
      <ResourceTitle>{resolvedTitle}</ResourceTitle>
      <div className="notebook-group-header">
        <input
          type="text"
          name="notebook-group-title"
          className="notebook-group-title-input"
          aria-label={t("Notebook group name")}
          placeholder={t("Notebook Group")}
          value={config.title}
          onChange={e => updateConfig(prev => setNotebookGroupTitle(prev, e.target.value))}
          onBlur={() => updateConfig(prev => trimNotebookGroupTitle(prev))}
        />

        <div className="notebook-group-header-group">
          <Plus size={13} aria-hidden="true" />
          <select
            name="notebook-group-add"
            className="notebook-group-select"
            aria-label={t("Add notebook to group")}
            value={addSelection}
            onChange={e => handleAddNotebook(e.target.value)}
            disabled={availableToAdd.length === 0}
          >
            <option value="">
              {availableToAdd.length === 0 ? t("All notebooks added") : t("Add notebook…")}
            </option>
            {availableToAdd.map(item => (
              <option key={item.id} value={item.id}>
                {item.title || item.id}
              </option>
            ))}
          </select>
        </div>

        <div className="notebook-group-spacer" />

        <div className="notebook-group-header-group" role="group" aria-label={t("Display mode")}>
          <button
            type="button"
            className={`notebook-group-btn${config.viewMode === "tabs" ? " is-active" : ""}`}
            aria-pressed={config.viewMode === "tabs"}
            title={t("Tabs view")}
            onClick={() => updateConfig(prev => setNotebookGroupViewMode(prev, "tabs"))}
          >
            <Layers size={12} aria-hidden="true" />
            <span>{t("Tabs")}</span>
          </button>
          <button
            type="button"
            className={`notebook-group-btn${config.viewMode === "split" ? " is-active" : ""}`}
            aria-pressed={config.viewMode === "split"}
            title={t("Split view")}
            onClick={() => updateConfig(prev => setNotebookGroupViewMode(prev, "split"))}
          >
            <Columns2 size={12} aria-hidden="true" />
            <span>{t("Split")}</span>
          </button>
        </div>
      </div>

      {config.notebookIds.length > 0 && (
        <div className="notebook-group-strip" role="tablist" aria-label={t("Linked notebooks")}>
          {config.notebookIds.map(id => {
            const isOpen = config.openIds.includes(id);
            const isActive = config.activeId === id;
            const missing = isNotebookMissing(id);
            const label = notebookLabel(id);
            return (
              <div
                key={id}
                className={`notebook-group-chip${isOpen ? " is-open" : ""}${isActive ? " is-active" : ""}${missing ? " is-missing" : ""}`}
              >
                <button
                  type="button"
                  role="tab"
                  aria-selected={isActive}
                  className="notebook-group-chip-main"
                  onClick={() => updateConfig(prev => (isOpen ? setActiveNotebookInGroup(prev, id) : openNotebookInGroup(prev, id)))}
                  title={label}
                >
                  <span className="notebook-group-chip-dot" aria-hidden="true" />
                  <span>{label}</span>
                </button>
                {isOpen && (
                  <button
                    type="button"
                    className="notebook-group-chip-action"
                    title={t("Close notebook view")}
                    aria-label={t("Close notebook view")}
                    onClick={() => updateConfig(prev => closeNotebookInGroup(prev, id))}
                  >
                    <X size={11} />
                  </button>
                )}
                <button
                  type="button"
                  className="notebook-group-chip-action"
                  title={t("Remove from group")}
                  aria-label={t("Remove from group")}
                  onClick={() => updateConfig(prev => removeNotebookFromGroup(prev, id))}
                >
                  <Trash2 size={10} />
                </button>
              </div>
            );
          })}
        </div>
      )}

      <div
        ref={bodyRef}
        className={`notebook-group-body${config.viewMode === "tabs" ? " is-tabs" : ""}`}
        style={
          config.viewMode === "split" && visibleOpenIds.length > 0
            ? {
                gridTemplateColumns: `repeat(${splitCols}, minmax(0, 1fr))`,
                gridTemplateRows: `repeat(${splitRows}, minmax(0, 1fr))`,
              }
            : undefined
        }
      >
        {visibleOpenIds.length === 0 ? (
          <div className="notebook-group-empty">
            <BookOpen size={24} aria-hidden="true" />
            <div className="notebook-group-empty-title">{resolvedTitle}</div>
            <div className="notebook-group-empty-desc">
              {config.notebookIds.length === 0
                ? t("Select notebooks above to link them into this group, then switch tabs or open multiple notebooks side by side.")
                : t("Click any linked notebook above to open it here.")}
            </div>
          </div>
        ) : (
          visibleOpenIds.map(id => {
            const label = notebookLabel(id);
            const isActive = config.activeId === id;
            const missing = isNotebookMissing(id);
            return (
              <article
                key={id}
                className={`notebook-group-pane${isActive ? " is-active" : ""}`}
                data-notebook-id={id}
                onMouseDown={() => {
                  if (!isActive) updateConfig(prev => setActiveNotebookInGroup(prev, id));
                }}
              >
                <PaneToolbarScope key={id}>
                  {(slot, statusSlot) => (
                    <>
                      <div className="notebook-group-pane-bar">
                        <span className="notebook-group-pane-title" title={label}>{label}</span>
                        {!missing && (
                          <CaptionOverflow>
                            {statusSlot}
                            {slot}
                          </CaptionOverflow>
                        )}
                        <button
                          type="button"
                          className="notebook-group-pane-close"
                          title={t("Close notebook view")}
                          aria-label={t("Close notebook view")}
                          onClick={() => updateConfig(prev => closeNotebookInGroup(prev, id))}
                        >
                          <X size={12} />
                        </button>
                      </div>
                      <div className="notebook-group-pane-content">
                        {missing ? (
                          <div className="notebook-group-empty">
                            <AlertTriangle size={22} aria-hidden="true" />
                            <div className="notebook-group-empty-title">{t("Unavailable notebook")}</div>
                            <div className="notebook-group-empty-desc">
                              {t("This notebook was deleted or is no longer accessible.")}
                            </div>
                            <button
                              type="button"
                              className="notebook-group-btn"
                              onClick={() => updateConfig(prev => removeNotebookFromGroup(prev, id))}
                            >
                              <Trash2 size={12} aria-hidden="true" />
                              <span>{t("Remove from group")}</span>
                            </button>
                          </div>
                        ) : (
                          <WorkspaceNotebook
                            globalId={id}
                            title={label}
                            onActivate={() => {
                              if (!isActive) updateConfig(prev => setActiveNotebookInGroup(prev, id));
                            }}
                          />
                        )}
                      </div>
                    </>
                  )}
                </PaneToolbarScope>
              </article>
            );
          })
        )}
      </div>
    </section>
  );
}
