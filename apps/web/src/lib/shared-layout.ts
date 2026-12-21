import { isSessionPane, type Dock, type SessionWorkspace, type PaneRect } from './workspace-layout.js';
import { validWorkspace } from './saved-layouts.js';

type Split = null | number | { axis: 'horizontal' | 'vertical'; ratio: number; first: Split; second: Split };
export type SharedShape = { slots: { ref: string | null; floating: PaneRect | null; frame: PaneRect | null }[]; dock: Split };
function rect(value?: PaneRect | null) {
  if (!value) return null;
  const { x, y, width, height } = value;
  return { x, y, width, height };
}

export function exportShape(workspace: SessionWorkspace, sessions: string[]): SharedShape {
  const panes = workspace.panes;
  const slots = panes.map(pane => ({
    ref: isSessionPane(pane) && sessions.includes(pane.sessionKey) ? pane.sessionKey : null,
    floating: rect(workspace.floating.find(item => item.id === pane.id)), frame: rect(pane.dockFrame),
  }));
  function split(node: Dock | null): Split {
    if (!node || node.kind === 'empty') return null;
    if (node.kind === 'pane') return panes.findIndex(pane => pane.id === node.id);
    const first = split(node.first), second = split(node.second);
    if (first === null) return second;
    if (second === null) return first;
    return { axis: node.axis, ratio: node.ratio, first, second };
  }
  return { slots, dock: split(workspace.dock) };
}

export function exportRawShape(workspace: SessionWorkspace, includedSessionKeys?: ReadonlySet<string>): SharedShape {
  const panes = workspace.panes;
  const slots = panes.map(pane => ({
    ref: isSessionPane(pane) && (!includedSessionKeys || includedSessionKeys.has(pane.sessionKey)) ? pane.sessionKey : null,
    floating: rect(workspace.floating.find(item => item.id === pane.id)), frame: rect(pane.dockFrame),
  }));
  function split(node: Dock | null): Split {
    if (!node || node.kind === 'empty') return null;
    if (node.kind === 'pane') return panes.findIndex(pane => pane.id === node.id);
    const first = split(node.first), second = split(node.second);
    if (first === null) return second;
    if (second === null) return first;
    return { axis: node.axis, ratio: node.ratio, first, second };
  }
  return { slots, dock: split(workspace.dock) };
}

export function importShape(shape: SharedShape): SessionWorkspace {
  if (!Array.isArray(shape.slots) || shape.slots.length < 1 || shape.slots.length > 16) throw Error('Invalid slots');
  const panes = shape.slots.map(slot => ({
    id: 'pane:' + crypto.randomUUID(),
    kind: slot.ref ? 'mounted-chat' as const : 'shared-slot' as const,
    resourceId: slot.ref ?? crypto.randomUUID(),
    ...(slot.frame ? { dockFrame: rect(slot.frame)! } : {}),
  }));
  function dock(node: Split, depth: number): Dock | null {
    if (depth > 16) throw Error('Invalid tree');
    if (node === null) return null;
    if (typeof node === 'number') return { kind: 'pane', id: panes[node]!.id };
    return { kind: 'split', axis: node.axis, ratio: node.ratio,
      first: dock(node.first, depth + 1)!, second: dock(node.second, depth + 1)! };
  }
  const workspace: SessionWorkspace = { version: 2, panes, active: null, dock: dock(shape.dock, 0),
    floating: shape.slots.flatMap((slot, i) => slot.floating ? [{ ...rect(slot.floating)!, id: panes[i]!.id }] : []) };
  if (!validWorkspace(workspace)) throw Error('Invalid layout');
  return workspace;
}
