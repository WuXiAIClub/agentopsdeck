import { useCallback, useEffect, useMemo, useState } from 'react';
import type {
  OrchestrationDispatchMode,
  OrchestrationEvent,
  OrchestrationGroup,
  OrchestrationGroupSummary,
  OrchestrationMember,
  OrchestrationReportMode,
  OrchestrationRole,
  OrchestrationTask,
  SessionSummary,
} from '@agentopsdeck/shared';
import {
  DEFAULT_ORCHESTRATION_POLICY,
  ORCHESTRATION_DISPATCH_MODES,
  ORCHESTRATION_REPORT_MODES,
  ORCHESTRATION_ROLES,
} from '@agentopsdeck/shared';
import {
  Crown,
  Eye,
  Network,
  Pause,
  Play,
  Plus,
  RefreshCw,
  Send,
  ShieldCheck,
  Sparkles,
  Square,
  Trash2,
  Wrench,
  X,
} from 'lucide-react';
import { api } from '../api';
import { useI18n } from '../lib/i18n';
import type { TranslationKey } from '../lib/translations';
import { displayTitle } from '../lib/session-utils';

export type WorkspaceOrchestrationDrawerProps = {
  open: boolean;
  onClose: () => void;
  sessions: SessionSummary[];
  groups: OrchestrationGroupSummary[];
  activeGroup: OrchestrationGroup | null;
  selectedGroupId: string | null;
  onSelectGroupId: (groupId: string | null) => void;
  onRefresh: () => Promise<void>;
  tasks: OrchestrationTask[];
  events: OrchestrationEvent[];
};

const ROLE_LABEL_KEYS: Record<OrchestrationRole, TranslationKey> = {
  moderator: 'Moderator',
  worker: 'Worker',
  reviewer: 'Reviewer',
  observer: 'Observer',
};

const DISPATCH_MODE_KEYS: Record<OrchestrationDispatchMode, TranslationKey> = {
  auto: 'Auto dispatch',
  semi_auto: 'Semi-auto dispatch',
  manual: 'Manual dispatch',
};

const REPORT_MODE_KEYS: Record<OrchestrationReportMode, TranslationKey> = {
  immediate: 'Immediate report',
  batch: 'Batch report',
  hybrid: 'Hybrid report',
};

const STATE_LABEL_KEYS: Record<OrchestrationGroup['state'], TranslationKey> = {
  idle: 'Idle',
  running: 'Running',
  paused: 'Paused',
  stopped: 'Stopped',
};

export function OrchestrationRoleBadge({
  role,
  label,
  compact = false,
}: {
  role: OrchestrationRole;
  label?: string;
  compact?: boolean;
}) {
  const { t } = useI18n();
  const Icon = role === 'moderator' ? Crown : role === 'reviewer' ? ShieldCheck : role === 'observer' ? Eye : Wrench;
  return (
    <span
      className={`orch-role-badge orch-role-${role}${compact ? ' is-compact' : ''}`}
      data-orchestration-role={role}
      title={label ? `${t(ROLE_LABEL_KEYS[role])} · ${label}` : t(ROLE_LABEL_KEYS[role])}
    >
      <Icon size={11} aria-hidden="true" />
      <span>{t(ROLE_LABEL_KEYS[role])}</span>
      {!compact && label ? <em className="orch-role-badge-label">{label}</em> : null}
    </span>
  );
}

export function WorkspaceOrchestrationDrawer({
  open,
  onClose,
  sessions,
  groups,
  activeGroup,
  selectedGroupId,
  onSelectGroupId,
  onRefresh,
  tasks,
  events,
}: WorkspaceOrchestrationDrawerProps) {
  const { t } = useI18n();
  const [tab, setTab] = useState<'members' | 'tasks' | 'policy' | 'events'>('members');
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string>('');
  const [error, setError] = useState<string>('');

  const [newGroupName, setNewGroupName] = useState('');
  const [newGroupDesc, setNewGroupDesc] = useState('');
  const [showCreateForm, setShowCreateForm] = useState(false);

  const [memberSessionId, setMemberSessionId] = useState('');
  const [memberRole, setMemberRole] = useState<OrchestrationRole>('worker');
  const [memberLabel, setMemberLabel] = useState('');
  const [memberSpecialty, setMemberSpecialty] = useState('');
  const [memberGuidance, setMemberGuidance] = useState('');

  const [taskFromSessionId, setTaskFromSessionId] = useState('');
  const [taskToSessionId, setTaskToSessionId] = useState('');
  const [taskTitle, setTaskTitle] = useState('');
  const [taskPrompt, setTaskPrompt] = useState('');
  const [taskPriority, setTaskPriority] = useState<'low' | 'normal' | 'high' | 'urgent'>('normal');

  const [reportTaskId, setReportTaskId] = useState<string | null>(null);
  const [reportStatus, setReportStatus] = useState<'completed' | 'failed'>('completed');
  const [reportSummary, setReportSummary] = useState('');

  const [policyDispatchMode, setPolicyDispatchMode] = useState<OrchestrationDispatchMode>(DEFAULT_ORCHESTRATION_POLICY.dispatchMode);
  const [policyReportMode, setPolicyReportMode] = useState<OrchestrationReportMode>(DEFAULT_ORCHESTRATION_POLICY.reportMode);
  const [policyMaxHops, setPolicyMaxHops] = useState<number>(DEFAULT_ORCHESTRATION_POLICY.maxHops);
  const [policyMaxConcurrent, setPolicyMaxConcurrent] = useState<number>(DEFAULT_ORCHESTRATION_POLICY.maxConcurrentDispatches);
  const [policyAutoInject, setPolicyAutoInject] = useState<boolean>(DEFAULT_ORCHESTRATION_POLICY.autoInjectRoleContext);

  useEffect(() => {
    if (!activeGroup) return;
    setPolicyDispatchMode(activeGroup.policy.dispatchMode);
    setPolicyReportMode(activeGroup.policy.reportMode);
    setPolicyMaxHops(activeGroup.policy.maxHops);
    setPolicyMaxConcurrent(activeGroup.policy.maxConcurrentDispatches);
    setPolicyAutoInject(activeGroup.policy.autoInjectRoleContext);
  }, [activeGroup]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, onClose]);

  const sessionMap = useMemo(() => new Map(sessions.map(session => [session.sessionKey, session])), [sessions]);

  const memberSessionName = useCallback((sessionId: string) => {
    const member = activeGroup?.members.find(item => item.sessionId === sessionId);
    const session = sessionMap.get(sessionId);
    const title = session ? displayTitle(session) : sessionId;
    return member?.displayLabel ? `${member.displayLabel} (${title})` : title;
  }, [activeGroup, sessionMap]);

  const moderators = useMemo(
    () => (activeGroup?.members ?? []).filter(member => member.role === 'moderator' && member.enabled),
    [activeGroup],
  );
  const nonModerators = useMemo(
    () => (activeGroup?.members ?? []).filter(member => member.role !== 'moderator' && member.enabled),
    [activeGroup],
  );

  useEffect(() => {
    if (!activeGroup) return;
    if (!taskFromSessionId && moderators[0]) setTaskFromSessionId(moderators[0].sessionId);
    if (!taskToSessionId && nonModerators[0]) setTaskToSessionId(nonModerators[0].sessionId);
  }, [activeGroup, moderators, nonModerators, taskFromSessionId, taskToSessionId]);

  const runAction = useCallback(async (action: () => Promise<void>, successMessage?: string) => {
    setBusy(true);
    setError('');
    setNotice('');
    try {
      await action();
      await onRefresh();
      if (successMessage) setNotice(successMessage);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setBusy(false);
    }
  }, [onRefresh]);

  const handleCreateGroup = () => {
    const name = newGroupName.trim();
    if (!name) return;
    void runAction(async () => {
      const response = await api.createOrchestrationGroup({
        name,
        ...(newGroupDesc.trim() ? { description: newGroupDesc.trim() } : {}),
        policy: DEFAULT_ORCHESTRATION_POLICY,
      });
      onSelectGroupId(response.group.id);
      setNewGroupName('');
      setNewGroupDesc('');
      setShowCreateForm(false);
    }, t('Orchestration group created.'));
  };

  const handleDeleteGroup = () => {
    if (!activeGroup) return;
    const id = activeGroup.id;
    void runAction(async () => {
      await api.deleteOrchestrationGroup(id);
      onSelectGroupId(null);
    }, t('Orchestration group deleted.'));
  };

  const handleTransition = (action: 'start' | 'pause' | 'resume' | 'stop') => {
    if (!activeGroup) return;
    void runAction(async () => {
      const result = await api.transitionOrchestrationState(activeGroup.id, action);
      if (action === 'stop' && result.interruptedSessions?.length) {
        setNotice(t('Emergency stop sent to {count} active worker sessions.', { count: result.interruptedSessions.length }));
      }
    }, action === 'stop' ? t('Orchestration stopped.') : t('Orchestration state updated.'));
  };

  const handleInjectRoles = () => {
    if (!activeGroup) return;
    void runAction(async () => {
      const result = await api.injectOrchestrationRoles(activeGroup.id);
      const injectedCount = result.injectedSessionIds?.length ?? result.injected?.length ?? 0;
      const failedCount = result.failedSessionIds?.length ?? result.failed?.length ?? 0;
      if (failedCount > 0) {
        setError(t('Injected {ok} sessions; {fail} failed.', { ok: injectedCount, fail: failedCount }));
      } else {
        setNotice(t('Role context injected into {count} sessions.', { count: injectedCount }));
      }
    });
  };

  const handleUpsertMember = () => {
    if (!activeGroup || !memberSessionId) return;
    void runAction(async () => {
      await api.upsertOrchestrationMember(activeGroup.id, {
        sessionId: memberSessionId,
        role: memberRole,
        ...(memberLabel.trim() ? { displayLabel: memberLabel.trim() } : {}),
        ...(memberSpecialty.trim() ? { specialty: memberSpecialty.trim() } : {}),
        ...(memberGuidance.trim() ? { systemGuidance: memberGuidance.trim() } : {}),
        enabled: true,
      });
      setMemberSessionId('');
      setMemberLabel('');
      setMemberSpecialty('');
      setMemberGuidance('');
    }, t('Session role saved.'));
  };

  const handleQuickRoleChange = (member: OrchestrationMember, nextRole: OrchestrationRole) => {
    if (!activeGroup) return;
    void runAction(async () => {
      await api.upsertOrchestrationMember(activeGroup.id, {
        sessionId: member.sessionId,
        role: nextRole,
        ...(member.displayLabel ? { displayLabel: member.displayLabel } : {}),
        ...(member.specialty ? { specialty: member.specialty } : {}),
        ...(member.systemGuidance ? { systemGuidance: member.systemGuidance } : {}),
        enabled: member.enabled,
      });
    }, t('Session role updated.'));
  };

  const handleRemoveMember = (sessionId: string) => {
    if (!activeGroup) return;
    void runAction(async () => {
      await api.removeOrchestrationMember(activeGroup.id, sessionId);
    }, t('Session removed from group.'));
  };

  const handleSavePolicy = () => {
    if (!activeGroup) return;
    void runAction(async () => {
      await api.updateOrchestrationGroup(activeGroup.id, {
        policy: {
          dispatchMode: policyDispatchMode,
          reportMode: policyReportMode,
          maxHops: Math.max(1, Math.min(12, Math.round(policyMaxHops))),
          maxConcurrentDispatches: Math.max(1, Math.min(16, Math.round(policyMaxConcurrent))),
          autoInjectRoleContext: policyAutoInject,
        },
        revision: activeGroup.revision,
      });
    }, t('Orchestration policy saved.'));
  };

  const handleCreateTask = () => {
    if (!activeGroup || !taskFromSessionId || !taskToSessionId || !taskTitle.trim() || !taskPrompt.trim()) return;
    void runAction(async () => {
      const result = await api.createOrchestrationTask(activeGroup.id, {
        fromSessionId: taskFromSessionId,
        toSessionId: taskToSessionId,
        title: taskTitle.trim(),
        prompt: taskPrompt.trim(),
        priority: taskPriority,
        autoDispatch: activeGroup.policy.dispatchMode === 'auto',
      });
      setTaskTitle('');
      setTaskPrompt('');
      const blocked = result.error ?? result.blockedReason;
      if (blocked) {
        setNotice(t('Task queued (guard: {reason}).', { reason: blocked }));
      } else if (result.delivered ?? result.dispatched) {
        setNotice(t('Task dispatched to worker session.'));
      } else {
        setNotice(t('Task created in pending queue.'));
      }
    });
  };

  const handleDispatchTask = (taskId: string) => {
    if (!activeGroup) return;
    void runAction(async () => {
      const result = await api.dispatchOrchestrationTask(activeGroup.id, taskId);
      const blocked = result.error ?? result.blockedReason;
      if (blocked) {
        setError(t('Dispatch blocked: {reason}', { reason: blocked }));
      }
    }, t('Task dispatched.'));
  };

  const handleSubmitReport = () => {
    if (!activeGroup || !reportTaskId || !reportSummary.trim()) return;
    void runAction(async () => {
      const result = await api.reportOrchestrationTask(activeGroup.id, reportTaskId, {
        status: reportStatus,
        summary: reportSummary.trim(),
      });
      setReportTaskId(null);
      setReportSummary('');
      if (result.bufferedForBatch) {
        setNotice(t('Report recorded and buffered for batch delivery.'));
      } else if (result.reportDelivered) {
        setNotice(t('Report delivered to moderator session.'));
      } else {
        setNotice(t('Report saved.'));
      }
    });
  };

  if (!open) return null;

  return (
    <div className="orch-drawer-backdrop" role="presentation" onMouseDown={event => { if (event.target === event.currentTarget) onClose(); }}>
      <aside className="orch-drawer" role="dialog" aria-modal="true" aria-label={t('Session orchestration')}>
        <header className="orch-drawer-header">
          <div className="orch-drawer-title-group">
            <Network size={18} aria-hidden="true" />
            <div>
              <h2>{t('Session Orchestration')}</h2>
              <p>{t('Coordinate Moderator, Worker, Reviewer, and Observer sessions across Connectors.')}</p>
            </div>
          </div>
          <div className="orch-drawer-header-actions">
            <button type="button" className="orch-icon-btn" disabled={busy} title={t('Refresh orchestration')} aria-label={t('Refresh orchestration')} onClick={() => void onRefresh()}>
              <RefreshCw size={14} />
            </button>
            <button type="button" className="orch-icon-btn" title={t('Close')} aria-label={t('Close')} onClick={onClose}>
              <X size={15} />
            </button>
          </div>
        </header>

        <div className="orch-group-bar">
          <label className="orch-group-picker">
            <span>{t('Orchestration group')}</span>
            <select
              name="orchestration-group-select"
              value={selectedGroupId ?? ''}
              onChange={event => onSelectGroupId(event.target.value || null)}
            >
              {groups.length === 0 ? <option value="">{t('No orchestration groups yet')}</option> : null}
              {groups.map(group => (
                <option key={group.id} value={group.id}>
                  {`${group.name} (${group.state} · ${group.memberCount})`}
                </option>
              ))}
            </select>
          </label>
          <button type="button" className="orch-btn orch-btn-secondary" onClick={() => setShowCreateForm(value => !value)}>
            <Plus size={14} />
            <span>{t('New group')}</span>
          </button>
          {activeGroup ? (
            <button type="button" className="orch-btn orch-btn-danger-ghost" disabled={busy} title={t('Delete group')} aria-label={t('Delete group')} onClick={handleDeleteGroup}>
              <Trash2 size={14} />
            </button>
          ) : null}
        </div>

        {showCreateForm ? (
          <div className="orch-card orch-create-form">
            <div className="orch-form-row">
              <label>
                <span>{t('Group name')}</span>
                <input
                  type="text"
                  name="orch-new-group-name"
                  value={newGroupName}
                  placeholder={t('e.g. Multi-repo release squad')}
                  onChange={event => setNewGroupName(event.target.value)}
                />
              </label>
              <label>
                <span>{t('Description')}</span>
                <input
                  type="text"
                  name="orch-new-group-desc"
                  value={newGroupDesc}
                  placeholder={t('Optional coordination goal')}
                  onChange={event => setNewGroupDesc(event.target.value)}
                />
              </label>
            </div>
            <div className="orch-form-actions">
              <button type="button" className="orch-btn orch-btn-primary" disabled={busy || !newGroupName.trim()} onClick={handleCreateGroup}>
                {t('Create group')}
              </button>
              <button type="button" className="orch-btn orch-btn-ghost" onClick={() => setShowCreateForm(false)}>
                {t('Cancel')}
              </button>
            </div>
          </div>
        ) : null}

        {notice ? <div className="orch-banner orch-banner-info" role="status">{notice}</div> : null}
        {error ? <div className="orch-banner orch-banner-error" role="alert">{error}</div> : null}

        {activeGroup ? (
          <>
            <div className="orch-control-strip">
              <span className={`orch-state-pill orch-state-${activeGroup.state}`}>
                <i aria-hidden="true" />
                {t(STATE_LABEL_KEYS[activeGroup.state])}
              </span>
              <div className="orch-control-buttons">
                {activeGroup.state === 'idle' || activeGroup.state === 'stopped' ? (
                  <button type="button" className="orch-btn orch-btn-primary" disabled={busy} onClick={() => handleTransition('start')}>
                    <Play size={13} />
                    <span>{t('Start')}</span>
                  </button>
                ) : null}
                {activeGroup.state === 'running' ? (
                  <button type="button" className="orch-btn orch-btn-secondary" disabled={busy} onClick={() => handleTransition('pause')}>
                    <Pause size={13} />
                    <span>{t('Pause')}</span>
                  </button>
                ) : null}
                {activeGroup.state === 'paused' ? (
                  <button type="button" className="orch-btn orch-btn-primary" disabled={busy} onClick={() => handleTransition('resume')}>
                    <Play size={13} />
                    <span>{t('Resume')}</span>
                  </button>
                ) : null}
                {activeGroup.state !== 'stopped' && activeGroup.state !== 'idle' ? (
                  <button type="button" className="orch-btn orch-btn-danger" disabled={busy} onClick={() => handleTransition('stop')}>
                    <Square size={12} />
                    <span>{t('Emergency stop')}</span>
                  </button>
                ) : null}
                <button type="button" className="orch-btn orch-btn-secondary" disabled={busy || activeGroup.members.length === 0} onClick={handleInjectRoles}>
                  <Sparkles size={13} />
                  <span>{t('Inject roles')}</span>
                </button>
              </div>
            </div>

            <nav className="orch-tabs" role="tablist" aria-label={t('Orchestration sections')}>
              {(['members', 'tasks', 'policy', 'events'] as const).map(item => (
                <button
                  key={item}
                  type="button"
                  role="tab"
                  aria-selected={tab === item}
                  className={`orch-tab${tab === item ? ' is-active' : ''}`}
                  onClick={() => setTab(item)}
                >
                  {item === 'members'
                    ? t('Members ({count})', { count: activeGroup.members.length })
                    : item === 'tasks'
                      ? t('Tasks ({count})', { count: tasks.length })
                      : item === 'policy'
                        ? t('Policy')
                        : t('Events ({count})', { count: events.length })}
                </button>
              ))}
            </nav>

            <div className="orch-drawer-body">
              {tab === 'members' ? (
                <div className="orch-section">
                  <div className="orch-card">
                    <h3>{t('Assign session role')}</h3>
                    <div className="orch-form-grid">
                      <label>
                        <span>{t('Session')}</span>
                        <select name="orchestration-member-session" value={memberSessionId} onChange={event => setMemberSessionId(event.target.value)}>
                          <option value="">{t('Choose a session')}</option>
                          {sessions.map(session => (
                            <option key={session.sessionKey} value={session.sessionKey}>
                              {`${displayTitle(session)}${session.source ? ` · ${session.source}` : session.runtime ? ` · ${session.runtime}` : ''}`}
                            </option>
                          ))}
                        </select>
                      </label>
                      <label>
                        <span>{t('Role')}</span>
                        <select name="orchestration-member-role" value={memberRole} onChange={event => setMemberRole(event.target.value as OrchestrationRole)}>
                          {ORCHESTRATION_ROLES.map(role => (
                            <option key={role} value={role}>{t(ROLE_LABEL_KEYS[role])}</option>
                          ))}
                        </select>
                      </label>
                      <label>
                        <span>{t('Display label')}</span>
                        <input type="text" name="orch-member-label" value={memberLabel} placeholder={t('e.g. Backend Lead')} onChange={event => setMemberLabel(event.target.value)} />
                      </label>
                      <label>
                        <span>{t('Specialty')}</span>
                        <input type="text" name="orch-member-specialty" value={memberSpecialty} placeholder={t('e.g. TypeScript / API / CI')} onChange={event => setMemberSpecialty(event.target.value)} />
                      </label>
                    </div>
                    <label className="orch-field-full">
                      <span>{t('Role guidance')}</span>
                      <textarea name="orch-member-guidance" rows={2} value={memberGuidance} placeholder={t('Optional instructions injected into this session')} onChange={event => setMemberGuidance(event.target.value)} />
                    </label>
                    <div className="orch-form-actions">
                      <button type="button" className="orch-btn orch-btn-primary" disabled={busy || !memberSessionId} onClick={handleUpsertMember}>
                        {t('Save member')}
                      </button>
                    </div>
                  </div>

                  <div className="orch-member-list">
                    {activeGroup.members.length === 0 ? (
                      <div className="orch-empty">{t('No sessions assigned yet. Assign one Moderator and one or more Worker sessions above.')}</div>
                    ) : activeGroup.members.map(member => (
                      <div key={member.sessionId} className="orch-member-row">
                        <div className="orch-member-meta">
                          <div className="orch-member-head">
                            <OrchestrationRoleBadge role={member.role} {...(member.displayLabel ? { label: member.displayLabel } : {})} />
                            <strong>{memberSessionName(member.sessionId)}</strong>
                          </div>
                          {member.specialty ? <div className="orch-member-sub">{member.specialty}</div> : null}
                          {member.systemGuidance ? <div className="orch-member-guidance">{member.systemGuidance}</div> : null}
                        </div>
                        <div className="orch-member-actions">
                          <select
                            name={`orch-member-role-${member.sessionId}`}
                            aria-label={t('Change role')}
                            value={member.role}
                            disabled={busy}
                            onChange={event => handleQuickRoleChange(member, event.target.value as OrchestrationRole)}
                          >
                            {ORCHESTRATION_ROLES.map(role => (
                              <option key={role} value={role}>{t(ROLE_LABEL_KEYS[role])}</option>
                            ))}
                          </select>
                          <button type="button" className="orch-icon-btn" disabled={busy} title={t('Remove member')} aria-label={t('Remove member')} onClick={() => handleRemoveMember(member.sessionId)}>
                            <Trash2 size={13} />
                          </button>
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              ) : null}

              {tab === 'tasks' ? (
                <div className="orch-section">
                  <div className="orch-card">
                    <h3>{t('Dispatch task')}</h3>
                    <div className="orch-form-grid">
                      <label>
                        <span>{t('From (Moderator)')}</span>
                        <select name="orch-task-from" value={taskFromSessionId} onChange={event => setTaskFromSessionId(event.target.value)}>
                          <option value="">{t('Choose source session')}</option>
                          {activeGroup.members.map(member => (
                            <option key={member.sessionId} value={member.sessionId}>{memberSessionName(member.sessionId)}</option>
                          ))}
                        </select>
                      </label>
                      <label>
                        <span>{t('To (Worker / Reviewer)')}</span>
                        <select name="orch-task-to" value={taskToSessionId} onChange={event => setTaskToSessionId(event.target.value)}>
                          <option value="">{t('Choose target session')}</option>
                          {activeGroup.members.map(member => (
                            <option key={member.sessionId} value={member.sessionId}>{memberSessionName(member.sessionId)}</option>
                          ))}
                        </select>
                      </label>
                      <label>
                        <span>{t('Task title')}</span>
                        <input type="text" name="orch-task-title" value={taskTitle} placeholder={t('e.g. Fix CI lint failure')} onChange={event => setTaskTitle(event.target.value)} />
                      </label>
                      <label>
                        <span>{t('Priority')}</span>
                        <select name="orch-task-priority" value={taskPriority} onChange={event => setTaskPriority(event.target.value as 'low' | 'normal' | 'high' | 'urgent')}>
                          <option value="low">{t('Low')}</option>
                          <option value="normal">{t('Normal')}</option>
                          <option value="high">{t('High')}</option>
                          <option value="urgent">{t('Urgent')}</option>
                        </select>
                      </label>
                    </div>
                    <label className="orch-field-full">
                      <span>{t('Task prompt')}</span>
                      <textarea name="orch-task-prompt" rows={3} value={taskPrompt} placeholder={t('Describe the concrete deliverable and acceptance checks')} onChange={event => setTaskPrompt(event.target.value)} />
                    </label>
                    <div className="orch-form-actions">
                      <button
                        type="button"
                        className="orch-btn orch-btn-primary"
                        disabled={busy || !taskFromSessionId || !taskToSessionId || !taskTitle.trim() || !taskPrompt.trim()}
                        onClick={handleCreateTask}
                      >
                        <Send size={13} />
                        <span>{activeGroup.policy.dispatchMode === 'auto' ? t('Create & dispatch') : t('Create pending task')}</span>
                      </button>
                    </div>
                  </div>

                  {reportTaskId ? (
                    <div className="orch-card orch-report-box">
                      <h3>{t('Submit task report')}</h3>
                      <div className="orch-form-row">
                        <label>
                          <span>{t('Result status')}</span>
                          <select name="orch-report-status" value={reportStatus} onChange={event => setReportStatus(event.target.value as 'completed' | 'failed')}>
                            <option value="completed">{t('Completed')}</option>
                            <option value="failed">{t('Failed')}</option>
                          </select>
                        </label>
                      </div>
                      <label className="orch-field-full">
                        <span>{t('Summary')}</span>
                        <textarea name="orch-report-summary" rows={3} value={reportSummary} placeholder={t('Summarize outcome, changed files, and verification')} onChange={event => setReportSummary(event.target.value)} />
                      </label>
                      <div className="orch-form-actions">
                        <button type="button" className="orch-btn orch-btn-primary" disabled={busy || !reportSummary.trim()} onClick={handleSubmitReport}>
                          {t('Send report')}
                        </button>
                        <button type="button" className="orch-btn orch-btn-ghost" onClick={() => setReportTaskId(null)}>
                          {t('Cancel')}
                        </button>
                      </div>
                    </div>
                  ) : null}

                  <div className="orch-task-list">
                    {tasks.length === 0 ? (
                      <div className="orch-empty">{t('No orchestration tasks yet.')}</div>
                    ) : tasks.map(task => (
                      <div key={task.id} className={`orch-task-row orch-task-${task.status}`}>
                        <div className="orch-task-head">
                          <strong>{task.title}</strong>
                          <span className={`orch-task-status orch-task-status-${task.status}`}>{task.status}</span>
                        </div>
                        <div className="orch-task-route">
                          <span>{memberSessionName(task.fromSessionId)}</span>
                          <span aria-hidden="true">→</span>
                          <span>{memberSessionName(task.toSessionId)}</span>
                          <span>{`· hop ${task.hop}`}</span>
                        </div>
                        {task.resultSummary ? <div className="orch-task-summary">{task.resultSummary}</div> : null}
                        {task.errorMessage ? <div className="orch-task-error">{task.errorMessage}</div> : null}
                        <div className="orch-task-actions">
                          {task.status === 'pending' ? (
                            <button type="button" className="orch-btn orch-btn-secondary" disabled={busy} onClick={() => handleDispatchTask(task.id)}>
                              {t('Dispatch now')}
                            </button>
                          ) : null}
                          {task.status === 'dispatched' || task.status === 'running' ? (
                            <button type="button" className="orch-btn orch-btn-secondary" disabled={busy} onClick={() => { setReportTaskId(task.id); setReportStatus('completed'); setReportSummary(''); }}>
                              {t('Report result')}
                            </button>
                          ) : null}
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              ) : null}

              {tab === 'policy' ? (
                <div className="orch-section">
                  <div className="orch-card">
                    <h3>{t('Dispatch & report policy')}</h3>
                    <div className="orch-form-grid">
                      <label>
                        <span>{t('Dispatch mode')}</span>
                        <select name="orch-policy-dispatch" value={policyDispatchMode} onChange={event => setPolicyDispatchMode(event.target.value as OrchestrationDispatchMode)}>
                          {ORCHESTRATION_DISPATCH_MODES.map(mode => (
                            <option key={mode} value={mode}>{t(DISPATCH_MODE_KEYS[mode])}</option>
                          ))}
                        </select>
                      </label>
                      <label>
                        <span>{t('Report mode')}</span>
                        <select name="orch-policy-report" value={policyReportMode} onChange={event => setPolicyReportMode(event.target.value as OrchestrationReportMode)}>
                          {ORCHESTRATION_REPORT_MODES.map(mode => (
                            <option key={mode} value={mode}>{t(REPORT_MODE_KEYS[mode])}</option>
                          ))}
                        </select>
                      </label>
                      <label>
                        <span>{t('Max hops (1–12)')}</span>
                        <input type="number" name="orch-policy-max-hops" min={1} max={12} value={policyMaxHops} onChange={event => setPolicyMaxHops(Number(event.target.value) || 1)} />
                      </label>
                      <label>
                        <span>{t('Max concurrent dispatches (1–16)')}</span>
                        <input type="number" name="orch-policy-max-concurrent" min={1} max={16} value={policyMaxConcurrent} onChange={event => setPolicyMaxConcurrent(Number(event.target.value) || 1)} />
                      </label>
                    </div>
                    <label className="orch-checkbox-row">
                      <input type="checkbox" name="orch-policy-auto-inject" checked={policyAutoInject} onChange={event => setPolicyAutoInject(event.target.checked)} />
                      <span>{t('Auto-inject role context when starting orchestration')}</span>
                    </label>
                    <div className="orch-form-actions">
                      <button type="button" className="orch-btn orch-btn-primary" disabled={busy} onClick={handleSavePolicy}>
                        {t('Save policy')}
                      </button>
                    </div>
                  </div>
                </div>
              ) : null}

              {tab === 'events' ? (
                <div className="orch-section">
                  <div className="orch-event-list">
                    {events.length === 0 ? (
                      <div className="orch-empty">{t('No orchestration events recorded yet.')}</div>
                    ) : events.map(entry => (
                      <div key={entry.id} className="orch-event-row">
                        <div className="orch-event-head">
                          <span className="orch-event-kind">{entry.kind}</span>
                          <time>{new Date(entry.createdAt).toLocaleTimeString()}</time>
                        </div>
                        <div className="orch-event-summary">{entry.summary}</div>
                      </div>
                    ))}
                  </div>
                </div>
              ) : null}
            </div>
          </>
        ) : (
          <div className="orch-empty-state">
            <Network size={28} aria-hidden="true" />
            <p>{t('Create an orchestration group to assign Moderator and Worker roles across your workspace sessions.')}</p>
            <button type="button" className="orch-btn orch-btn-primary" onClick={() => setShowCreateForm(true)}>
              <Plus size={14} />
              <span>{t('Create first group')}</span>
            </button>
          </div>
        )}
      </aside>
    </div>
  );
}
