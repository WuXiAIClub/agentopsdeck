import { memo, useEffect, useId, useMemo, useState, type RefObject } from 'react';
import type { OrchestrationGroup, OrchestrationTask } from '@agentopsdeck/shared';
import { bindingCurve, type BindingRect } from '../lib/workspace-binding-lines';
import { useI18n } from '../lib/i18n';

export type WorkspaceOrchestrationOverlayProps = {
  surface: RefObject<HTMLDivElement | null>;
  group: OrchestrationGroup | null;
  tasks: OrchestrationTask[];
  visible: boolean;
};

type EdgeKind = 'dispatch' | 'report' | 'failed' | 'topology';

type TopologyLink = {
  id: string;
  fromSessionId: string;
  toSessionId: string;
  kind: EdgeKind;
  label: string;
  active: boolean;
};

type RenderedEdge = {
  id: string;
  d: string;
  kind: EdgeKind;
  label: string;
  active: boolean;
  startX: number;
  startY: number;
  endX: number;
  endY: number;
  midX: number;
  midY: number;
};

function parseCubicEndpoints(d: string): { startX: number; startY: number; endX: number; endY: number; midX: number; midY: number } | null {
  const match = /^M\s+(-?\d+(?:\.\d+)?)\s+(-?\d+(?:\.\d+)?)\s+C\s+(-?\d+(?:\.\d+)?)\s+(-?\d+(?:\.\d+)?),\s*(-?\d+(?:\.\d+)?)\s+(-?\d+(?:\.\d+)?),\s*(-?\d+(?:\.\d+)?)\s+(-?\d+(?:\.\d+)?)$/.exec(d.trim());
  if (!match) return null;
  const x0 = Number(match[1]);
  const y0 = Number(match[2]);
  const cx1 = Number(match[3]);
  const cy1 = Number(match[4]);
  const cx2 = Number(match[5]);
  const cy2 = Number(match[6]);
  const x3 = Number(match[7]);
  const y3 = Number(match[8]);
  const midX = 0.125 * x0 + 0.375 * cx1 + 0.375 * cx2 + 0.125 * x3;
  const midY = 0.125 * y0 + 0.375 * cy1 + 0.375 * cy2 + 0.125 * y3;
  return { startX: x0, startY: y0, endX: x3, endY: y3, midX, midY };
}

function edgeStroke(kind: EdgeKind): { primary: string; secondary: string; glow: string } {
  switch (kind) {
    case 'dispatch':
      return { primary: '#6366f1', secondary: '#38bdf8', glow: 'rgba(99, 102, 241, 0.36)' };
    case 'report':
      return { primary: '#10b981', secondary: '#34d399', glow: 'rgba(16, 185, 129, 0.32)' };
    case 'failed':
      return { primary: '#ef4444', secondary: '#f97316', glow: 'rgba(239, 68, 68, 0.32)' };
    default:
      return { primary: '#94a3b8', secondary: '#64748b', glow: 'rgba(148, 163, 184, 0.22)' };
  }
}

function WorkspaceOrchestrationOverlayImpl({
  surface,
  group,
  tasks,
  visible,
}: WorkspaceOrchestrationOverlayProps) {
  const { t } = useI18n();
  const gradientPrefix = useId();
  const [edges, setEdges] = useState<RenderedEdge[]>([]);
  const [clockTick, setClockTick] = useState(0);

  const recentCompletedTasks = useMemo(() => {
    const now = Date.now();
    return tasks.filter(
      task => (task.status === 'completed' || task.status === 'failed') && now - task.updatedAt < 4_500,
    );
  }, [tasks, clockTick]);

  useEffect(() => {
    if (!visible || !recentCompletedTasks.length) return;
    const now = Date.now();
    const nearestExpiry = Math.min(
      ...recentCompletedTasks.map(task => Math.max(80, 4_500 - (now - task.updatedAt))),
    );
    const timer = setTimeout(() => setClockTick(prev => prev + 1), nearestExpiry + 40);
    return () => clearTimeout(timer);
  }, [recentCompletedTasks, visible]);

  const links = useMemo<TopologyLink[]>(() => {
    if (!visible || !group) return [];
    const enabledMembers = group.members.filter(member => member.enabled);
    if (enabledMembers.length < 2) return [];
    const result: TopologyLink[] = [];
    const coveredPairs = new Set<string>();
    const now = Date.now();
    const completionPulseWindowMs = 4_500;

    const sortedTasks = [...tasks].sort((a, b) => b.updatedAt - a.updatedAt);
    for (const task of sortedTasks) {
      const pairKey = `${task.fromSessionId}=>${task.toSessionId}`;
      if (coveredPairs.has(pairKey)) continue;
      if (task.status === 'dispatched' || task.status === 'running' || task.status === 'pending') {
        coveredPairs.add(pairKey);
        result.push({
          id: `task:${task.id}`,
          fromSessionId: task.fromSessionId,
          toSessionId: task.toSessionId,
          kind: 'dispatch',
          label: task.title.length > 26 ? `${task.title.slice(0, 25)}…` : task.title,
          active: true,
        });
      } else if (task.status === 'completed' && now - task.updatedAt < completionPulseWindowMs) {
        coveredPairs.add(pairKey);
        result.push({
          id: `report:${task.id}`,
          fromSessionId: task.toSessionId,
          toSessionId: task.fromSessionId,
          kind: 'report',
          label: t('Completed'),
          active: true,
        });
      } else if (task.status === 'failed' && now - task.updatedAt < completionPulseWindowMs) {
        coveredPairs.add(pairKey);
        result.push({
          id: `failed:${task.id}`,
          fromSessionId: task.toSessionId,
          toSessionId: task.fromSessionId,
          kind: 'failed',
          label: t('Failed'),
          active: true,
        });
      }
    }

    return result;
  }, [clockTick, group, t, tasks, visible]);

  useEffect(() => {
    const host = surface.current;
    if (!host || !visible || !links.length) {
      setEdges([]);
      return;
    }
    let frame = 0;
    let settleTimer: ReturnType<typeof setTimeout> | undefined;

    const measure = () => {
      frame = 0;
      if (host.dataset.hasMaximized === 'true') {
        setEdges([]);
        return;
      }
      const origin = host.getBoundingClientRect();
      const paneRects = new Map<string, BindingRect>();
      const allRects: BindingRect[] = [];
      const nodes = Array.from(host.querySelectorAll<HTMLElement>('[data-workspace-pane][data-session-key]'));
      for (const node of nodes) {
        const key = node.dataset.sessionKey;
        if (!key) continue;
        const r = node.getBoundingClientRect();
        if (r.width <= 0 || r.height <= 0) continue;
        const rect: BindingRect = {
          x: r.left - origin.left + host.scrollLeft,
          y: r.top - origin.top + host.scrollTop,
          width: r.width,
          height: r.height,
        };
        paneRects.set(key, rect);
        allRects.push(rect);
      }

      const next: RenderedEdge[] = [];
      links.forEach((link, idx) => {
        const fromRect = paneRects.get(link.fromSessionId);
        const toRect = paneRects.get(link.toSessionId);
        if (!fromRect || !toRect) return;
        const obstacles = allRects.filter(r => r !== fromRect && r !== toRect);
        const d = bindingCurve(fromRect, toRect, {
          obstacles,
          parallelIndex: idx,
          parallelCount: links.length,
        });
        if (!d) return;
        const pts = parseCubicEndpoints(d) ?? {
          startX: fromRect.x + fromRect.width / 2,
          startY: fromRect.y + fromRect.height / 2,
          endX: toRect.x + toRect.width / 2,
          endY: toRect.y + toRect.height / 2,
          midX: (fromRect.x + fromRect.width / 2 + toRect.x + toRect.width / 2) / 2,
          midY: (fromRect.y + fromRect.height / 2 + toRect.y + toRect.height / 2) / 2,
        };
        next.push({
          id: link.id,
          d,
          kind: link.kind,
          label: link.label,
          active: link.active,
          ...pts,
        });
      });

      setEdges(previous => (JSON.stringify(previous) === JSON.stringify(next) ? previous : next));
    };

    const schedule = () => {
      if (!frame) frame = requestAnimationFrame(measure);
    };
    const scheduleDebounced = () => {
      if (settleTimer !== undefined) clearTimeout(settleTimer);
      settleTimer = setTimeout(() => {
        settleTimer = undefined;
        schedule();
      }, 90);
    };

    const resize = new ResizeObserver(scheduleDebounced);
    const observedPanes = new Set<Element>();
    const syncPaneObservers = () => {
      const currentPanes = new Set(host.querySelectorAll(':scope > [data-workspace-pane]'));
      for (const pane of observedPanes) {
        if (!currentPanes.has(pane)) {
          resize.unobserve(pane);
          observedPanes.delete(pane);
        }
      }
      for (const pane of currentPanes) {
        if (!observedPanes.has(pane)) {
          resize.observe(pane);
          observedPanes.add(pane);
        }
      }
    };
    const paneAttrObserver = new MutationObserver(scheduleDebounced);
    const observePaneStyles = () => {
      paneAttrObserver.disconnect();
      for (const pane of host.querySelectorAll(':scope > [data-workspace-pane]')) {
        paneAttrObserver.observe(pane, { attributes: true, attributeFilter: ['style', 'data-maximized', 'data-collapsed'] });
      }
    };
    const mutation = new MutationObserver(() => {
      syncPaneObservers();
      observePaneStyles();
      scheduleDebounced();
    });
    resize.observe(host);
    syncPaneObservers();
    observePaneStyles();
    mutation.observe(host, { childList: true, attributes: true, attributeFilter: ['data-has-maximized'] });
    host.addEventListener('scroll', schedule, { passive: true });
    measure();

    return () => {
      cancelAnimationFrame(frame);
      if (settleTimer !== undefined) clearTimeout(settleTimer);
      resize.disconnect();
      paneAttrObserver.disconnect();
      mutation.disconnect();
      host.removeEventListener('scroll', schedule);
    };
  }, [links, surface, visible]);

  if (!visible || !edges.length) return null;

  return (
    <svg
      className="workspace-orch-overlay"
      data-testid="workspace-orchestration-overlay"
      aria-hidden="true"
    >
      <defs>
        {edges.map((edge, idx) => {
          const colors = edgeStroke(edge.kind);
          return (
            <linearGradient
              key={edge.id}
              id={`${gradientPrefix}-grad-${idx}`}
              gradientUnits="userSpaceOnUse"
              x1={edge.startX}
              y1={edge.startY}
              x2={edge.endX}
              y2={edge.endY}
            >
              <stop offset="0%" stopColor={colors.primary} />
              <stop offset="100%" stopColor={colors.secondary} />
            </linearGradient>
          );
        })}
      </defs>
      {edges.map((edge, idx) => {
        const colors = edgeStroke(edge.kind);
        const gradUrl = `url(#${gradientPrefix}-grad-${idx})`;
        return (
          <g key={edge.id} className={`orch-edge orch-edge-${edge.kind}${edge.active ? ' is-active' : ''}`}>
            <path
              d={edge.d}
              className="orch-edge-glow"
              stroke={colors.glow}
              fill="none"
            />
            <path
              d={edge.d}
              className="orch-edge-line"
              stroke={gradUrl}
              fill="none"
            />
            {edge.active ? (
              <path
                d={edge.d}
                className="orch-edge-flow"
                stroke={colors.secondary}
                fill="none"
              />
            ) : null}
            <circle cx={edge.startX} cy={edge.startY} r={3.5} fill={colors.primary} className="orch-edge-node" />
            <circle cx={edge.endX} cy={edge.endY} r={4.5} fill={colors.secondary} className="orch-edge-target" />
            {edge.label ? (
              <g transform={`translate(${edge.midX}, ${edge.midY})`} className="orch-edge-chip">
                <rect
                  x={-Math.min(92, Math.max(36, edge.label.length * 4.2 + 12))}
                  y={-11}
                  width={Math.min(184, Math.max(72, edge.label.length * 8.4 + 24))}
                  height={22}
                  rx={11}
                />
                <text textAnchor="middle" dominantBaseline="central">
                  {edge.label}
                </text>
              </g>
            ) : null}
          </g>
        );
      })}
    </svg>
  );
}

export default memo(WorkspaceOrchestrationOverlayImpl);
