import { isSessionPane, type Dock, type Pane, type PaneFederation, type PaneRect, type SessionWorkspace } from './workspace-layout.js';
import { validWorkspace } from './saved-layouts.js';

type Split = null | number | { axis: 'horizontal' | 'vertical'; ratio: number; first: Split; second: Split };
export type SharedCardMeta = {
  kind: Exclude<NonNullable<Pane['kind']>, 'session' | 'mounted-chat' | 'shared-slot'>;
  resourceId: string;
  target?: 'session' | 'hub';
  config?: Record<string, unknown>;
};
export type SharedShape = {
  slots: { ref: string | null; floating: PaneRect | null; frame: PaneRect | null; card?: SharedCardMeta }[];
  dock: Split;
};
function rect(value?: PaneRect | null) {
  if (!value) return null;
  const { x, y, width, height } = value;
  return { x, y, width, height };
}
function extractCardMeta(pane: Pane): SharedCardMeta | undefined {
  if (isSessionPane(pane) || pane.kind === 'mounted-chat' || pane.kind === 'shared-slot') return undefined;
  const meta: SharedCardMeta = {
    kind: pane.kind,
    resourceId: pane.resourceId,
  };
  if (pane.kind === 'notebook') meta.target = pane.target;
  if (pane.kind === 'card-stack' && pane.stackConfig) meta.config = pane.stackConfig;
  if (pane.kind === 'notebook-group' && pane.groupConfig) meta.config = pane.groupConfig;
  if ((pane.kind === 'antigravity-quota' || pane.kind === 'session-hub' || pane.kind === 'terminal') && pane.cardConfig) {
    meta.config = pane.cardConfig;
  }
  return meta;
}
function buildDockSplit(workspace: SessionWorkspace): Split {
  const panes = workspace.panes;
  function split(node: Dock | null): Split {
    if (!node || node.kind === 'empty') return null;
    if (node.kind === 'pane') return panes.findIndex(pane => pane.id === node.id);
    const first = split(node.first), second = split(node.second);
    if (first === null) return second;
    if (second === null) return first;
    return { axis: node.axis, ratio: node.ratio, first, second };
  }
  return split(workspace.dock);
}

export function exportShape(workspace: SessionWorkspace, sessions: string[]): SharedShape {
  const slots = workspace.panes.map(pane => ({
    ref: isSessionPane(pane) && sessions.includes(pane.sessionKey) ? pane.sessionKey : null,
    floating: rect(workspace.floating.find(item => item.id === pane.id)),
    frame: rect(pane.dockFrame),
  }));
  return { slots, dock: buildDockSplit(workspace) };
}

export function exportRawShape(workspace: SessionWorkspace, includedSessionKeys?: ReadonlySet<string>): SharedShape {
  const slots = workspace.panes.map(pane => {
    const isSession = isSessionPane(pane);
    const card = !isSession ? extractCardMeta(pane) : undefined;
    return {
      ref: isSession && (!includedSessionKeys || includedSessionKeys.has(pane.sessionKey)) ? pane.sessionKey : null,
      floating: rect(workspace.floating.find(item => item.id === pane.id)),
      frame: rect(pane.dockFrame),
      ...(card ? { card } : {}),
    };
  });
  return { slots, dock: buildDockSplit(workspace) };
}

export function buildPaneFromSharedSlot(
  slot: SharedShape['slots'][number],
  federation?: PaneFederation,
  options?: { includeFrame?: boolean },
): Pane {
  const base = {
    id: 'pane:' + crypto.randomUUID(),
    ...(options?.includeFrame !== false && slot.frame ? { dockFrame: rect(slot.frame)! } : {}),
  };
  if (slot.ref) {
    return { ...base, kind: 'mounted-chat' as const, resourceId: slot.ref };
  }
  if (slot.card && federation) {
    const { kind, resourceId, target, config } = slot.card;
    const fed: PaneFederation = {
      binding: federation.binding,
      ...(federation.publisherLabel ? { publisherLabel: federation.publisherLabel } : {}),
    };
    if (kind === 'notebook') {
      return { ...base, kind: 'notebook', target: target ?? 'hub', resourceId, federation: fed } as Pane;
    }
    if (kind === 'card-stack') {
      return { ...base, kind: 'card-stack', resourceId, ...(config ? { stackConfig: config } : {}), federation: fed } as Pane;
    }
    if (kind === 'notebook-group') {
      return { ...base, kind: 'notebook-group', resourceId, ...(config ? { groupConfig: config } : {}), federation: fed } as Pane;
    }
    if (kind === 'antigravity-quota' || kind === 'session-hub' || kind === 'terminal') {
      return { ...base, kind, resourceId, ...(config ? { cardConfig: config } : {}), federation: fed } as Pane;
    }
    return { ...base, kind, resourceId, federation: fed } as Pane;
  }
  return { ...base, kind: 'shared-slot' as const, resourceId: crypto.randomUUID() };
}

export function sharedCardMetaInfo(card: SharedCardMeta): {
  title?: string;
  isVirtualGroup: boolean;
  memberCount: number;
} {
  const cfg = card.config && typeof card.config === 'object' ? card.config : undefined;
  const customTitle = typeof cfg?.customTitle === 'string' && cfg.customTitle.trim() ? cfg.customTitle.trim() : undefined;
  const fallbackTitle = typeof cfg?.title === 'string' && cfg.title.trim() ? cfg.title.trim() : undefined;
  const title = customTitle ?? fallbackTitle;
  const isVirtualGroup = card.kind === 'session-hub' && cfg?.virtualMode === true;
  const memberCount = Array.isArray(cfg?.virtualMembers) ? cfg.virtualMembers.filter(item => typeof item === 'string').length : 0;
  return { ...(title ? { title } : {}), isVirtualGroup, memberCount };
}

export function importShape(shape: SharedShape, federation?: PaneFederation): SessionWorkspace {
  if (!Array.isArray(shape.slots) || shape.slots.length < 1 || shape.slots.length > 16) throw Error('Invalid slots');
  const panes: Pane[] = shape.slots.map(slot => buildPaneFromSharedSlot(slot, federation));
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
