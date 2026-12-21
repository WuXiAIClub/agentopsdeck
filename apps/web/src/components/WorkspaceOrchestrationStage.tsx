import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import type {
  OrchestrationGroup,
  OrchestrationGroupSummary,
  OrchestrationTask,
  SessionSummary,
} from '@agentopsdeck/shared';
import {
  Activity,
  Crown,
  ExternalLink,
  Layers,
  Network,
  Pause,
  Pin,
  PinOff,
  Play,
  RefreshCw,
  SlidersHorizontal,
  Square,
  Users,
} from 'lucide-react';
import { useScopedApi } from '../api';
import { useI18n } from '../lib/i18n';
import { displayTitle, formatAgo } from '../lib/session-utils';
import {
  computeOrchestrationDashboardMetrics,
  resolveBoundOrchestrationGroupId,
  selectOrchestrationStageWorkers,
  type OrchestrationStageWorkerEntry,
} from '../lib/orchestration-stage';
import { ConnectorMark } from './ConnectorMark';
import { OrchestrationRoleBadge } from './WorkspaceOrchestrationDrawer';
import { PaneToolbarScope } from './PaneToolbar';
import { CaptionOverflow } from './CaptionOverflow';
import { ResourceAction, ResourceTitle, ResourceToolbar } from './ResourceToolbar';
import './workspace-orchestration-stage.css';

function storageKeyFor(scope: string, cardId: string, suffix: string) {
  return `agentopsdeck.orchestration-stage:${JSON.stringify([scope || 'default', cardId, suffix])}`;
}

function readStoredString(key: string): string | undefined {
  try {
    return localStorage.getItem(key) ?? undefined;
  } catch {
    return undefined;
  }
}

function writeStoredString(key: string, value: string | undefined) {
  try {
    if (value === undefined) localStorage.removeItem(key);
    else localStorage.setItem(key, value);
  } catch {
    /* Ignore storage quota errors */
  }
}

function readStoredPins(key: string): string[] {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === 'string') : [];
  } catch {
    return [];
  }
}

const StageWorkerPane = memo(function StageWorkerPane({
  session,
  active,
  renderPane,
}: {
  session: SessionSummary;
  active: boolean;
  renderPane: (session: SessionSummary, options?: { active?: boolean }) => ReactNode;
}) {
  return <>{renderPane(session, { active })}</>;
}, (prev, next) => prev.session === next.session && prev.active === next.active);

export type WorkspaceOrchestrationStageProps = {
  scope: string;
  cardId: string;
  sessions: SessionSummary[];
  groups: OrchestrationGroupSummary[];
  activeGroup: OrchestrationGroup | null;
  activeGroupTasks: OrchestrationTask[];
  focusedSessionKey?: string | undefined;
  visible?: boolean | undefined;
  active?: boolean | undefined;
  renderPane: (session: SessionSummary, options?: { active?: boolean }) => ReactNode;
  onOpenStandalone?: ((session: SessionSummary) => void) | undefined;
  onFocusSession?: ((session: SessionSummary) => void) | undefined;
  onOpenOrchestrationDrawer?: ((groupId?: string) => void) | undefined;
  onRefreshOrchestration?: (() => Promise<void>) | undefined;
  onVisibleSessionKeysChange?: ((sessionKeys: string[]) => void) | undefined;
};

export default function WorkspaceOrchestrationStage({
  scope,
  cardId,
  sessions,
  groups,
  activeGroup,
  activeGroupTasks,
  focusedSessionKey,
  visible = true,
  active = false,
  renderPane,
  onOpenStandalone,
  onFocusSession,
  onOpenOrchestrationDrawer,
  onRefreshOrchestration,
  onVisibleSessionKeysChange,
}: WorkspaceOrchestrationStageProps) {
  const api = useScopedApi();
  const { t } = useI18n();
  const groupStorage = storageKeyFor(scope, cardId, 'groupId');
  const pinsStorage = storageKeyFor(scope, cardId, 'pinned');

  const [boundGroupId, setBoundGroupId] = useState<string | undefined>(() => readStoredString(groupStorage));
  const [pinnedKeys, setPinnedKeys] = useState<string[]>(() => readStoredPins(pinsStorage));
  const [compactTabIndex, setCompactTabIndex] = useState(0);
  const [stageWidth, setStageWidth] = useState<number>(960);
  const [remoteGroup, setRemoteGroup] = useState<OrchestrationGroup | null>(null);
  const [remoteTasks, setRemoteTasks] = useState<OrchestrationTask[]>([]);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  const stageRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const el = stageRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const updateWidth = () => {
      const next = Math.round(el.getBoundingClientRect().width);
      if (next > 0) setStageWidth(prev => (Math.abs(prev - next) >= 12 ? next : prev));
    };
    updateWidth();
    const observer = new ResizeObserver(updateWidth);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  const resolvedGroupId = useMemo(
    () =>
      resolveBoundOrchestrationGroupId({
        boundGroupId,
        groups,
        focusedSessionKey,
        activeGroupId: activeGroup?.id,
      }),
    [boundGroupId, groups, focusedSessionKey, activeGroup?.id],
  );

  const isUsingActiveGroup = Boolean(resolvedGroupId && activeGroup && activeGroup.id === resolvedGroupId);

  const loadBoundGroup = useCallback(async () => {
    if (!resolvedGroupId || isUsingActiveGroup) return;
    try {
      const [detail, taskList] = await Promise.all([
        api.getOrchestrationGroup(resolvedGroupId),
        api.listOrchestrationTasks(resolvedGroupId, { limit: 100 }),
      ]);
      setRemoteGroup(detail.group);
      setRemoteTasks(taskList.tasks);
    } catch {
      // Ignore transient errors; user can refresh.
    }
  }, [resolvedGroupId, isUsingActiveGroup]);

  useEffect(() => {
    if (!resolvedGroupId) {
      setRemoteGroup(null);
      setRemoteTasks([]);
      return;
    }
    if (isUsingActiveGroup) return;
    void loadBoundGroup();
    if (!visible) return;
    const tick = () => { if (!document.hidden) void loadBoundGroup(); };
    const timer = window.setInterval(tick, 6_000);
    document.addEventListener('visibilitychange', tick);
    return () => { window.clearInterval(timer); document.removeEventListener('visibilitychange', tick); };
  }, [resolvedGroupId, isUsingActiveGroup, visible, loadBoundGroup]);

  const group = isUsingActiveGroup ? activeGroup : (remoteGroup?.id === resolvedGroupId ? remoteGroup : null);
  const tasks = isUsingActiveGroup ? activeGroupTasks : (remoteGroup?.id === resolvedGroupId ? remoteTasks : []);

  const selection = useMemo(
    () =>
      selectOrchestrationStageWorkers({
        group,
        sessions,
        tasks,
        width: stageWidth,
        pinnedSessionKeys: pinnedKeys,
      }),
    [group, sessions, tasks, stageWidth, pinnedKeys],
  );

  const metrics = useMemo(
    () => computeOrchestrationDashboardMetrics(selection, tasks),
    [selection, tasks],
  );

  const isCompactMode = selection.budget.layoutMode === 'compact';
  const clampedCompactIndex = selection.selectedSlots.length > 0
    ? Math.min(compactTabIndex, selection.selectedSlots.length - 1)
    : 0;

  const renderedSlots = useMemo(() => {
    if (!isCompactMode) return selection.selectedSlots;
    const single = selection.selectedSlots[clampedCompactIndex];
    return single ? [single] : [];
  }, [isCompactMode, selection.selectedSlots, clampedCompactIndex]);

  const renderedKeysSignature = renderedSlots.map(slot => slot.session.sessionKey).join('\u0000');
  const onVisibleKeysRef = useRef(onVisibleSessionKeysChange);
  onVisibleKeysRef.current = onVisibleSessionKeysChange;

  useLayoutEffect(() => {
    const keys = renderedKeysSignature ? renderedKeysSignature.split('\u0000') : [];
    onVisibleKeysRef.current?.(keys);
  }, [renderedKeysSignature]);

  useEffect(() => () => {
    onVisibleKeysRef.current?.([]);
  }, []);

  const handleBindGroup = (nextGroupId: string) => {
    const normalized = nextGroupId || undefined;
    setBoundGroupId(normalized);
    writeStoredString(groupStorage, normalized);
    setPinnedKeys([]);
    writeStoredString(pinsStorage, undefined);
    setCompactTabIndex(0);
  };

  const togglePinWorker = (sessionKey: string) => {
    setPinnedKeys(prev => {
      const exists = prev.includes(sessionKey);
      const next = exists ? prev.filter(key => key !== sessionKey) : [...prev, sessionKey];
      writeStoredString(pinsStorage, next.length > 0 ? JSON.stringify(next) : undefined);
      return next;
    });
  };

  const handleRefresh = async () => {
    setBusyAction('refresh');
    setActionError(null);
    try {
      await Promise.all([
        onRefreshOrchestration?.(),
        !isUsingActiveGroup ? loadBoundGroup() : Promise.resolve(),
      ]);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : t('Refresh failed'));
    } finally {
      setBusyAction(null);
    }
  };

  const handleStateTransition = async (action: 'start' | 'pause' | 'resume' | 'stop') => {
    if (!group) return;
    setBusyAction(action);
    setActionError(null);
    try {
      const result = await api.transitionOrchestrationState(group.id, action);
      if (!isUsingActiveGroup) setRemoteGroup(result.group);
      await onRefreshOrchestration?.();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : t('Action failed'));
    } finally {
      setBusyAction(null);
    }
  };

  const sessionTitleByKey = useMemo(() => {
    const map = new Map<string, string>();
    for (const session of sessions) {
      map.set(session.sessionKey, displayTitle(session));
    }
    return map;
  }, [sessions]);

  const groupOptionLabel = (item: OrchestrationGroupSummary) => {
    const modKey = item.moderatorSessionIds[0];
    const modName = modKey ? sessionTitleByKey.get(modKey) : undefined;
    return modName ? `${item.name} · ${modName}` : item.name;
  };

  const stateLabel = (state: OrchestrationGroup['state']) =>
    state === 'running' ? t('Running')
      : state === 'paused' ? t('Paused')
        : state === 'stopped' ? t('Stopped')
          : t('Idle');

  const renderSlotCard = (entry: OrchestrationStageWorkerEntry) => {
    const isSlotActive = entry.isActive;
    const label = entry.member.displayLabel || displayTitle(entry.session);
    const taskTitle = entry.latestTask?.title;
    const bucketLabel = entry.isPinned
      ? t('Pinned')
      : isSlotActive
        ? t('Active')
        : t('Recent');
    const bucketClass = entry.isPinned
      ? 'is-pinned'
      : isSlotActive
        ? 'is-active'
        : 'is-recent';

    return (
      <article
        key={entry.session.sessionKey}
        className={`orch-stage-slot ${isSlotActive ? 'is-running' : 'is-idle'}`}
        data-worker-session-key={entry.session.sessionKey}
        data-worker-bucket={entry.slotBucket}
      >
        <PaneToolbarScope key={entry.session.sessionKey}>
          {(slot, statusSlot, titleSlot) => (
            <>
              <div className="session-pane-caption orch-stage-slot-bar">
                <div className="session-pane-drag-title orch-stage-slot-identity">
                  <span className={`orch-stage-slot-pill ${bucketClass}`}>{bucketLabel}</span>
                  <OrchestrationRoleBadge role={entry.member.role} compact />
                  <span className="orch-stage-slot-title" title={label}>
                    {label}
                  </span>
                  <span className="orch-stage-slot-title-portal" aria-hidden="true">
                    {titleSlot}
                  </span>
                  <ConnectorMark session={entry.session} compact />
                </div>
                <CaptionOverflow>
                  {statusSlot}
                  {slot}
                </CaptionOverflow>
                <div className="orch-stage-slot-actions">
                  <button
                    type="button"
                    className={`orch-stage-icon-btn${entry.isPinned ? ' is-active' : ''}`}
                    title={entry.isPinned ? t('Unpin worker') : t('Pin worker to stage')}
                    aria-label={entry.isPinned ? t('Unpin worker') : t('Pin worker to stage')}
                    onClick={() => togglePinWorker(entry.session.sessionKey)}
                  >
                    {entry.isPinned ? <PinOff size={13} /> : <Pin size={13} />}
                  </button>
                  {onOpenStandalone && (
                    <button
                      type="button"
                      className="orch-stage-icon-btn"
                      title={t('Open as standalone session card')}
                      aria-label={t('Open as standalone session card')}
                      onClick={() => onOpenStandalone(entry.session)}
                    >
                      <ExternalLink size={13} />
                    </button>
                  )}
                </div>
              </div>
              {taskTitle && (
                <div className="orch-stage-slot-task" title={taskTitle}>
                  <span className={`orch-stage-task-dot status-${entry.latestTask?.status ?? 'pending'}`} aria-hidden="true" />
                  <span className="orch-stage-slot-task-title">{taskTitle}</span>
                  {entry.lastActivityAt > 0 && (
                    <time className="orch-stage-slot-time">{formatAgo(entry.lastActivityAt)}</time>
                  )}
                </div>
              )}
              <div className="orch-stage-slot-body">
                <StageWorkerPane
                  session={entry.session}
                  active={Boolean(visible && active && isSlotActive)}
                  renderPane={renderPane}
                />
              </div>
            </>
          )}
        </PaneToolbarScope>
      </article>
    );
  };

  const cardTitle = group
    ? `${t('Orchestration Stage')} · ${group.name}`
    : t('Orchestration Stage');

  return (
    <section
      className="workspace-orch-stage"
      aria-label={t('Orchestration Stage')}
      data-orchestration-stage-card={cardId}
      data-stage-layout={selection.budget.layoutMode}
    >
      <ResourceTitle>{cardTitle}</ResourceTitle>
      <ResourceToolbar>
        <ResourceAction
          label={t('Refresh')}
          onClick={() => { void handleRefresh(); }}
          disabled={busyAction !== null}
        >
          <RefreshCw size={14} className={busyAction === 'refresh' ? 'spin' : undefined} />
        </ResourceAction>
        {onOpenOrchestrationDrawer && (
          <ResourceAction
            label={t('Configure orchestration')}
            onClick={() => onOpenOrchestrationDrawer(group?.id)}
          >
            <SlidersHorizontal size={14} />
          </ResourceAction>
        )}
      </ResourceToolbar>

      <header className="orch-stage-dashboard">
        <div className="orch-stage-dash-top">
          <div className="orch-stage-binding">
            <Network size={14} className="orch-stage-brand-icon" aria-hidden="true" />
            <label className="orch-stage-select-wrap">
              <span className="sr-only">{t('Bound moderator / orchestration group')}</span>
              <select
                className="orch-stage-select"
                name={`orch-stage-group-${cardId}`}
                value={resolvedGroupId ?? ''}
                onChange={event => handleBindGroup(event.target.value)}
                disabled={groups.length === 0}
              >
                {groups.length === 0 ? (
                  <option value="">{t('No orchestration group')}</option>
                ) : (
                  groups.map(item => (
                    <option key={item.id} value={item.id}>
                      {groupOptionLabel(item)}
                    </option>
                  ))
                )}
              </select>
            </label>
            {group && (
              <span className={`orch-stage-state-pill state-${group.state}`}>
                {stateLabel(group.state)}
              </span>
            )}
            {selection.moderatorSession && (
              <button
                type="button"
                className="orch-stage-mod-chip"
                title={t('Focus moderator session')}
                onClick={() => {
                  if (onFocusSession) onFocusSession(selection.moderatorSession!);
                  else onOpenStandalone?.(selection.moderatorSession!);
                }}
              >
                <Crown size={12} aria-hidden="true" />
                <span>{displayTitle(selection.moderatorSession)}</span>
                <ConnectorMark session={selection.moderatorSession} compact />
              </button>
            )}
          </div>

          {group && (
            <div className="orch-stage-controls">
              {(group.state === 'idle' || group.state === 'stopped') && (
                <button
                  type="button"
                  className="orch-stage-ctrl-btn is-primary"
                  disabled={busyAction !== null}
                  onClick={() => { void handleStateTransition('start'); }}
                >
                  <Play size={12} />
                  <span>{t('Start')}</span>
                </button>
              )}
              {group.state === 'running' && (
                <button
                  type="button"
                  className="orch-stage-ctrl-btn"
                  disabled={busyAction !== null}
                  onClick={() => { void handleStateTransition('pause'); }}
                >
                  <Pause size={12} />
                  <span>{t('Pause')}</span>
                </button>
              )}
              {group.state === 'paused' && (
                <button
                  type="button"
                  className="orch-stage-ctrl-btn is-primary"
                  disabled={busyAction !== null}
                  onClick={() => { void handleStateTransition('resume'); }}
                >
                  <Play size={12} />
                  <span>{t('Resume')}</span>
                </button>
              )}
              {(group.state === 'running' || group.state === 'paused') && (
                <button
                  type="button"
                  className="orch-stage-ctrl-btn is-danger"
                  disabled={busyAction !== null}
                  onClick={() => { void handleStateTransition('stop'); }}
                >
                  <Square size={11} />
                  <span>{t('Stop')}</span>
                </button>
              )}
            </div>
          )}
        </div>

        {group && (
          <div className="orch-stage-metrics">
            <div className="orch-stage-metric">
              <Activity size={12} aria-hidden="true" />
              <span className="orch-stage-metric-label">{t('Active workers')}</span>
              <strong className="orch-stage-metric-value is-accent">
                {metrics.activeWorkers} / {metrics.totalWorkers}
              </strong>
            </div>
            <div className="orch-stage-metric">
              <Layers size={12} aria-hidden="true" />
              <span className="orch-stage-metric-label">{t('Tasks')}</span>
              <strong className="orch-stage-metric-value">
                {metrics.runningTasks} {t('running')} · {metrics.completedTasks} {t('done')}
                {metrics.failedTasks > 0 ? ` · ${metrics.failedTasks} ${t('failed')}` : ''}
              </strong>
            </div>
            <div className="orch-stage-metric">
              <Users size={12} aria-hidden="true" />
              <span className="orch-stage-metric-label">{t('Stage slots')}</span>
              <strong className="orch-stage-metric-value">
                {selection.selectedSlots.length} / {selection.budget.maxTotal}
              </strong>
            </div>
            <div className="orch-stage-metric">
              <span className="orch-stage-metric-label">{t('Connectors')}</span>
              <strong className="orch-stage-metric-value">{metrics.connectorCount}</strong>
            </div>
            {group.policy.maxHops > 0 && (
              <div className="orch-stage-metric">
                <span className="orch-stage-metric-label">{t('Hops')}</span>
                <strong className="orch-stage-metric-value">
                  {metrics.maxObservedHop} / {group.policy.maxHops}
                </strong>
              </div>
            )}
          </div>
        )}

        {selection.allWorkers.length > 0 && (
          <div className="orch-stage-roster" role="list" aria-label={t('Worker roster')}>
            {selection.allWorkers.map(entry => {
              const shown = selection.selectedSlots.some(slot => slot.session.sessionKey === entry.session.sessionKey);
              return (
                <button
                  key={entry.session.sessionKey}
                  type="button"
                  role="listitem"
                  className={`orch-stage-roster-chip${entry.isActive ? ' is-running' : ''}${shown ? ' is-shown' : ''}${entry.isPinned ? ' is-pinned' : ''}`}
                  title={entry.isPinned
                    ? t('Pinned to stage · Click to unpin')
                    : t('Click to pin/unpin worker on stage')}
                  onClick={() => togglePinWorker(entry.session.sessionKey)}
                >
                  <span className={`orch-stage-roster-dot${entry.isActive ? ' is-running' : ''}`} aria-hidden="true" />
                  <span className="orch-stage-roster-name">
                    {entry.member.displayLabel || displayTitle(entry.session)}
                  </span>
                  <ConnectorMark session={entry.session} compact />
                  {entry.isPinned && <Pin size={10} aria-hidden="true" />}
                </button>
              );
            })}
            {(selection.hiddenActiveCount > 0 || selection.hiddenInactiveCount > 0) && (
              <span className="orch-stage-roster-overflow">
                {t('+{count} hidden', { count: selection.hiddenActiveCount + selection.hiddenInactiveCount })}
              </span>
            )}
          </div>
        )}

        {actionError && (
          <p className="orch-stage-error" role="alert">{actionError}</p>
        )}
      </header>

      {isCompactMode && selection.selectedSlots.length > 1 && (
        <div className="orch-stage-compact-tabs" role="tablist" aria-label={t('Visible workers')}>
          {selection.selectedSlots.map((slot, index) => (
            <button
              key={slot.session.sessionKey}
              type="button"
              role="tab"
              aria-selected={index === clampedCompactIndex}
              className={`orch-stage-compact-tab${index === clampedCompactIndex ? ' is-selected' : ''}`}
              onClick={() => setCompactTabIndex(index)}
            >
              <span className={`orch-stage-roster-dot${slot.isActive ? ' is-running' : ''}`} aria-hidden="true" />
              <span>{slot.member.displayLabel || displayTitle(slot.session)}</span>
              <span className="orch-stage-compact-tag">
                {slot.isActive ? t('Active') : t('Recent')}
              </span>
            </button>
          ))}
        </div>
      )}

      <div
        ref={stageRef}
        className="orch-stage-grid"
        style={{
          gridTemplateColumns: renderedSlots.length > 0
            ? `repeat(${Math.min(selection.budget.columns, renderedSlots.length)}, minmax(0, 1fr))`
            : undefined,
        }}
      >
        {!group ? (
          <div className="orch-stage-empty">
            <Network size={28} aria-hidden="true" />
            <strong>{t('No orchestration group bound')}</strong>
            <p>{t('Create or select a moderator orchestration group to dynamically monitor active and recently active workers here.')}</p>
            {onOpenOrchestrationDrawer && (
              <button
                type="button"
                className="orch-stage-ctrl-btn is-primary"
                onClick={() => onOpenOrchestrationDrawer()}
              >
                <SlidersHorizontal size={13} />
                <span>{t('Open orchestration settings')}</span>
              </button>
            )}
          </div>
        ) : renderedSlots.length === 0 ? (
          <div className="orch-stage-empty">
            <Users size={28} aria-hidden="true" />
            <strong>{t('No worker sessions in this orchestration group')}</strong>
            <p>{t('Add worker, reviewer, or observer sessions to this group and they will appear here automatically when active.')}</p>
            {onOpenOrchestrationDrawer && (
              <button
                type="button"
                className="orch-stage-ctrl-btn is-primary"
                onClick={() => onOpenOrchestrationDrawer(group.id)}
              >
                <SlidersHorizontal size={13} />
                <span>{t('Manage group members')}</span>
              </button>
            )}
          </div>
        ) : (
          renderedSlots.map(renderSlotCard)
        )}
      </div>
    </section>
  );
}
