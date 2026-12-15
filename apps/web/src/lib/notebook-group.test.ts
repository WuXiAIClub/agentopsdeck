import assert from "node:assert/strict";
import test from "node:test";
import {
  addNotebookToGroup,
  closeNotebookInGroup,
  normalizeNotebookGroupConfig,
  notebookGroupGridCols,
  openNotebookInGroup,
  removeNotebookFromGroup,
  setActiveNotebookInGroup,
  setNotebookGroupTitle,
  setNotebookGroupViewMode,
  trimNotebookGroupTitle,
} from "./notebook-group.js";
import { emptyWorkspace, openResourcePane, restoreWorkspace } from "./workspace-layout.js";

test("normalizeNotebookGroupConfig deduplicates IDs, filters orphan openIds, and preserves valid mode", () => {
  const cfg = normalizeNotebookGroupConfig({
    title: "Sprint Notes ",
    notebookIds: ["n1", "n2", "n1", ""],
    openIds: ["n2", "orphan", "n2"],
    activeId: "missing",
    viewMode: "split",
  });
  assert.equal(cfg.title, "Sprint Notes ");
  assert.deepEqual(cfg.notebookIds, ["n1", "n2"]);
  assert.deepEqual(cfg.openIds, ["n2"]);
  assert.equal(cfg.activeId, "n2");
  assert.equal(cfg.viewMode, "split");
});

test("setNotebookGroupTitle preserves spaces while typing and trimNotebookGroupTitle trims on blur", () => {
  let cfg = normalizeNotebookGroupConfig(undefined);
  cfg = setNotebookGroupTitle(cfg, "Project ");
  assert.equal(cfg.title, "Project ");
  cfg = setNotebookGroupTitle(cfg, "  Project Docs  ");
  assert.equal(cfg.title, "  Project Docs  ");
  cfg = trimNotebookGroupTitle(cfg);
  assert.equal(cfg.title, "Project Docs");
});

test("add, open, switch, close, and remove notebooks keep state consistent", () => {
  let cfg = normalizeNotebookGroupConfig(undefined);
  cfg = setNotebookGroupTitle(cfg, "Project Docs");
  cfg = addNotebookToGroup(cfg, "nb-1");
  cfg = addNotebookToGroup(cfg, "nb-2");
  assert.deepEqual(cfg.notebookIds, ["nb-1", "nb-2"]);
  assert.deepEqual(cfg.openIds, ["nb-1", "nb-2"]);
  assert.equal(cfg.activeId, "nb-2");

  cfg = setActiveNotebookInGroup(cfg, "nb-1");
  assert.equal(cfg.activeId, "nb-1");

  cfg = closeNotebookInGroup(cfg, "nb-1");
  assert.deepEqual(cfg.notebookIds, ["nb-1", "nb-2"]);
  assert.deepEqual(cfg.openIds, ["nb-2"]);
  assert.equal(cfg.activeId, "nb-2");

  cfg = openNotebookInGroup(cfg, "nb-1");
  assert.deepEqual(cfg.openIds, ["nb-2", "nb-1"]);
  assert.equal(cfg.activeId, "nb-1");

  cfg = setNotebookGroupViewMode(cfg, "split");
  assert.equal(cfg.viewMode, "split");

  cfg = removeNotebookFromGroup(cfg, "nb-1");
  assert.deepEqual(cfg.notebookIds, ["nb-2"]);
  assert.deepEqual(cfg.openIds, ["nb-2"]);
  assert.equal(cfg.activeId, "nb-2");
});

test("notebookGroupGridCols adapts columns to open count and container width", () => {
  assert.equal(notebookGroupGridCols(1, 1200), 1);
  assert.equal(notebookGroupGridCols(2, 480), 1);
  assert.equal(notebookGroupGridCols(2, 640), 2);
  assert.equal(notebookGroupGridCols(3, 800), 2);
  assert.equal(notebookGroupGridCols(3, 1000), 3);
});

test("workspace-layout persists and restores notebook-group panes", () => {
  const paneId = "pane:nb-group-1";
  const resourceId = "11111111-2222-4333-8444-555555555555";
  const initial = emptyWorkspace();
  const next = openResourcePane(
    initial,
    { id: paneId, kind: "notebook-group", resourceId, groupConfig: { title: "Docs", notebookIds: ["default"], openIds: ["default"], activeId: "default", viewMode: "split" } },
    1200,
    800,
  );
  const restored = restoreWorkspace(JSON.parse(JSON.stringify(next)), new Set());
  assert.ok(restored);
  const found = restored.panes.find(p => p.id === paneId);
  assert.ok(found && found.kind === "notebook-group");
  assert.equal(found.resourceId, resourceId);
});
