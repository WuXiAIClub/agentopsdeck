import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { HTTPException } from 'hono/http-exception';
import {
  DEFAULT_ORCHESTRATION_POLICY,
  ORCHESTRATION_LIMITS,
  normalizeOrchestrationPolicy,
  summarizeOrchestrationGroup,
  validOrchestrationGroupInput,
  validOrchestrationGroupPatch,
  validOrchestrationId,
  validOrchestrationMemberInput,
  validOrchestrationTaskInput,
  validOrchestrationTaskUpdate,
  type OrchestrationEvent,
  type OrchestrationEventKind,
  type OrchestrationGroup,
  type OrchestrationGroupInput,
  type OrchestrationGroupPatch,
  type OrchestrationGroupSummary,
  type OrchestrationMember,
  type OrchestrationMemberInput,
  type OrchestrationPolicy,
  type OrchestrationRunState,
  type OrchestrationTask,
  type OrchestrationTaskInput,
  type OrchestrationTaskStatus,
  type OrchestrationTaskUpdate,
} from '@agentopsdeck/shared';

export class OrchestrationError extends HTTPException {
  constructor(readonly status: 400 | 404 | 409 | 429, readonly code: string, message?: string) {
    super(status, {
      message: message ?? code,
      res: Response.json({ error: code }, { status, headers: { 'Cache-Control': 'no-store' } }),
    });
  }
}

export type OrchestrationStateAction = 'start' | 'pause' | 'resume' | 'stop';

export interface OrchestrationStoreLike {
  listGroups(userId: string, options?: { layoutId?: string }): OrchestrationGroupSummary[];
  listRunningGroups?(): Array<{ userId: string; groupId: string }>;
  listGroupsForSession(userId: string, sessionId: string): OrchestrationGroup[];
  getGroup(userId: string, groupId: string): OrchestrationGroup;
  createGroup(userId: string, input: OrchestrationGroupInput): OrchestrationGroup;
  updateGroup(userId: string, groupId: string, patch: OrchestrationGroupPatch): OrchestrationGroup;
  setGroupState(
    userId: string,
    groupId: string,
    action: OrchestrationStateAction,
  ): { group: OrchestrationGroup; cancelledTaskIds: string[] };
  deleteGroup(userId: string, groupId: string): boolean;
  upsertMember(userId: string, groupId: string, input: OrchestrationMemberInput): OrchestrationGroup;
  removeMember(userId: string, groupId: string, sessionId: string): OrchestrationGroup;
  listTasks(userId: string, groupId: string, options?: { status?: OrchestrationTaskStatus; limit?: number }): OrchestrationTask[];
  getTask(userId: string, groupId: string, taskId: string): OrchestrationTask;
  createTask(userId: string, groupId: string, input: OrchestrationTaskInput): OrchestrationTask;
  updateTask(userId: string, groupId: string, taskId: string, update: OrchestrationTaskUpdate): OrchestrationTask;
  markTaskReported(userId: string, groupId: string, taskId: string, summary?: string): OrchestrationTask;
  listEvents(userId: string, groupId: string, limit?: number): OrchestrationEvent[];
  hasActiveTasks(groupId: string): boolean;
  isActiveStatus(status: OrchestrationTaskStatus): boolean;
  flush?(): Promise<void>;
}

type GroupRow = {
  id: string;
  user_id: string;
  name: string;
  layout_id: string | null;
  description: string | null;
  state: OrchestrationRunState;
  policy_json: string;
  members_json: string;
  revision: number;
  created_at: number;
  updated_at: number;
};

type TaskRow = {
  id: string;
  group_id: string;
  user_id: string;
  parent_task_id: string | null;
  from_session_id: string;
  to_session_id: string;
  title: string;
  prompt: string;
  status: OrchestrationTaskStatus;
  hop: number;
  priority: 'low' | 'normal' | 'high' | 'urgent';
  result_summary: string | null;
  error_message: string | null;
  dispatched_message_id: string | null;
  reported_at: number | null;
  created_at: number;
  updated_at: number;
  completed_at: number | null;
};

type EventRow = {
  id: string;
  group_id: string;
  user_id: string;
  task_id: string | null;
  kind: OrchestrationEventKind;
  from_session_id: string | null;
  to_session_id: string | null;
  summary: string;
  created_at: number;
};

const ACTIVE_TASK_STATUSES = new Set<OrchestrationTaskStatus>(['pending', 'dispatched', 'running']);
const TERMINAL_TASK_STATUSES = new Set<OrchestrationTaskStatus>(['completed', 'failed', 'cancelled']);

function cleanOptional(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function normalizeMemberInput(input: OrchestrationMemberInput, now: number, existing?: OrchestrationMember): OrchestrationMember {
  const displayLabel = cleanOptional(input.displayLabel);
  const specialty = cleanOptional(input.specialty);
  const systemGuidance = cleanOptional(input.systemGuidance);
  const capabilities = input.capabilities
    ?.map(entry => entry.trim())
    .filter(entry => entry.length > 0);
  return {
    sessionId: input.sessionId.trim(),
    role: input.role,
    ...(displayLabel ? { displayLabel } : {}),
    ...(specialty ? { specialty } : {}),
    ...(capabilities && capabilities.length > 0 ? { capabilities: [...new Set(capabilities)] } : {}),
    ...(systemGuidance ? { systemGuidance } : {}),
    enabled: input.enabled ?? existing?.enabled ?? true,
    joinedAt: existing?.joinedAt ?? now,
    updatedAt: now,
  };
}

function rowToGroup(row: GroupRow): OrchestrationGroup {
  let policy = DEFAULT_ORCHESTRATION_POLICY;
  let members: OrchestrationMember[] = [];
  try {
    policy = normalizeOrchestrationPolicy(JSON.parse(row.policy_json) as Partial<OrchestrationPolicy>);
  } catch {
    policy = { ...DEFAULT_ORCHESTRATION_POLICY };
  }
  try {
    const parsed = JSON.parse(row.members_json);
    if (Array.isArray(parsed)) members = parsed as OrchestrationMember[];
  } catch {
    members = [];
  }
  return {
    id: row.id,
    name: row.name,
    ...(row.layout_id ? { layoutId: row.layout_id } : {}),
    ...(row.description ? { description: row.description } : {}),
    state: row.state,
    policy,
    members,
    revision: row.revision,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function rowToTask(row: TaskRow): OrchestrationTask {
  return {
    id: row.id,
    groupId: row.group_id,
    ...(row.parent_task_id ? { parentTaskId: row.parent_task_id } : {}),
    fromSessionId: row.from_session_id,
    toSessionId: row.to_session_id,
    title: row.title,
    prompt: row.prompt,
    status: row.status,
    hop: row.hop,
    priority: row.priority,
    ...(row.result_summary !== null ? { resultSummary: row.result_summary } : {}),
    ...(row.error_message !== null ? { errorMessage: row.error_message } : {}),
    ...(row.dispatched_message_id !== null ? { dispatchedMessageId: row.dispatched_message_id } : {}),
    ...(row.reported_at !== null ? { reportedAt: row.reported_at } : {}),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    ...(row.completed_at !== null ? { completedAt: row.completed_at } : {}),
  };
}

function rowToEvent(row: EventRow): OrchestrationEvent {
  return {
    id: row.id,
    groupId: row.group_id,
    ...(row.task_id ? { taskId: row.task_id } : {}),
    kind: row.kind,
    ...(row.from_session_id ? { fromSessionId: row.from_session_id } : {}),
    ...(row.to_session_id ? { toSessionId: row.to_session_id } : {}),
    summary: row.summary,
    createdAt: row.created_at,
  };
}

/** Hub-owned persistence for cross-connector session role & orchestration groups,
 * tasks, and event feeds. Scoped per Hub userId. */
export class WorkspaceOrchestrationStore implements OrchestrationStoreLike {
  constructor(private readonly db: DatabaseSync, private readonly now = Date.now) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS hub_orchestration_groups (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        name TEXT NOT NULL,
        layout_id TEXT,
        description TEXT,
        state TEXT NOT NULL,
        policy_json TEXT NOT NULL,
        members_json TEXT NOT NULL,
        revision INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_hub_orchestration_groups_user
        ON hub_orchestration_groups (user_id, updated_at DESC);

      CREATE TABLE IF NOT EXISTS hub_orchestration_tasks (
        id TEXT PRIMARY KEY,
        group_id TEXT NOT NULL,
        user_id TEXT NOT NULL,
        parent_task_id TEXT,
        from_session_id TEXT NOT NULL,
        to_session_id TEXT NOT NULL,
        title TEXT NOT NULL,
        prompt TEXT NOT NULL,
        status TEXT NOT NULL,
        hop INTEGER NOT NULL,
        priority TEXT NOT NULL,
        result_summary TEXT,
        error_message TEXT,
        dispatched_message_id TEXT,
        reported_at INTEGER,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        completed_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS idx_hub_orchestration_tasks_group
        ON hub_orchestration_tasks (group_id, created_at DESC);

      CREATE TABLE IF NOT EXISTS hub_orchestration_events (
        id TEXT PRIMARY KEY,
        group_id TEXT NOT NULL,
        user_id TEXT NOT NULL,
        task_id TEXT,
        kind TEXT NOT NULL,
        from_session_id TEXT,
        to_session_id TEXT,
        summary TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_hub_orchestration_events_group
        ON hub_orchestration_events (group_id, created_at DESC);
    `);
  }

  private activeTaskCount(groupId: string): number {
    const row = this.db.prepare(
      "SELECT COUNT(*) AS count FROM hub_orchestration_tasks WHERE group_id = ? AND status IN ('pending', 'dispatched', 'running')",
    ).get(groupId) as { count: number } | undefined;
    return Number(row?.count ?? 0);
  }

  private requireGroup(userId: string, groupId: string): OrchestrationGroup {
    if (!validOrchestrationId(groupId)) throw new OrchestrationError(404, 'orchestration_not_found');
    const row = this.db.prepare(
      'SELECT * FROM hub_orchestration_groups WHERE id = ? AND user_id = ?',
    ).get(groupId, userId) as GroupRow | undefined;
    if (!row) throw new OrchestrationError(404, 'orchestration_not_found');
    return rowToGroup(row);
  }

  private appendEvent(
    userId: string,
    groupId: string,
    kind: OrchestrationEventKind,
    summary: string,
    meta?: { taskId?: string; fromSessionId?: string; toSessionId?: string },
  ): OrchestrationEvent {
    const event: OrchestrationEvent = {
      id: randomUUID(),
      groupId,
      ...(meta?.taskId ? { taskId: meta.taskId } : {}),
      kind,
      ...(meta?.fromSessionId ? { fromSessionId: meta.fromSessionId } : {}),
      ...(meta?.toSessionId ? { toSessionId: meta.toSessionId } : {}),
      summary: summary.slice(0, ORCHESTRATION_LIMITS.maxSummaryLength),
      createdAt: this.now(),
    };
    this.db.prepare(`
      INSERT INTO hub_orchestration_events
        (id, group_id, user_id, task_id, kind, from_session_id, to_session_id, summary, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      event.id,
      event.groupId,
      userId,
      event.taskId ?? null,
      event.kind,
      event.fromSessionId ?? null,
      event.toSessionId ?? null,
      event.summary,
      event.createdAt,
    );
    const countRow = this.db.prepare(
      'SELECT COUNT(*) AS count FROM hub_orchestration_events WHERE group_id = ?',
    ).get(groupId) as { count: number } | undefined;
    const overflow = Number(countRow?.count ?? 0) - ORCHESTRATION_LIMITS.maxEventsPerGroup;
    if (overflow > 0) {
      this.db.prepare(`
        DELETE FROM hub_orchestration_events
        WHERE id IN (
          SELECT id FROM hub_orchestration_events
          WHERE group_id = ?
          ORDER BY created_at ASC, rowid ASC
          LIMIT ?
        )
      `).run(groupId, overflow);
    }
    return event;
  }

  listGroups(userId: string, options?: { layoutId?: string }): OrchestrationGroupSummary[] {
    const rows = options?.layoutId
      ? this.db.prepare(
          'SELECT * FROM hub_orchestration_groups WHERE user_id = ? AND layout_id = ? ORDER BY updated_at DESC, created_at DESC',
        ).all(userId, options.layoutId) as GroupRow[]
      : this.db.prepare(
          'SELECT * FROM hub_orchestration_groups WHERE user_id = ? ORDER BY updated_at DESC, created_at DESC',
        ).all(userId) as GroupRow[];
    return rows.map(row => {
      const group = rowToGroup(row);
      return summarizeOrchestrationGroup(group, this.activeTaskCount(group.id));
    });
  }

  listRunningGroups(): Array<{ userId: string; groupId: string }> {
    const rows = this.db.prepare(
      "SELECT id, user_id FROM hub_orchestration_groups WHERE state = 'running' ORDER BY updated_at DESC",
    ).all() as Array<{ id: string; user_id: string }>;
    return rows.map(row => ({ userId: row.user_id, groupId: row.id }));
  }

  listGroupsForSession(userId: string, sessionId: string): OrchestrationGroup[] {
    const rows = this.db.prepare(
      'SELECT * FROM hub_orchestration_groups WHERE user_id = ? ORDER BY updated_at DESC',
    ).all(userId) as GroupRow[];
    return rows
      .map(rowToGroup)
      .filter(group => group.members.some(member => member.sessionId === sessionId));
  }

  getGroup(userId: string, groupId: string): OrchestrationGroup {
    return this.requireGroup(userId, groupId);
  }

  createGroup(userId: string, input: OrchestrationGroupInput): OrchestrationGroup {
    if (!validOrchestrationGroupInput(input)) {
      throw new OrchestrationError(400, 'invalid_orchestration_group');
    }
    const countRow = this.db.prepare(
      'SELECT COUNT(*) AS count FROM hub_orchestration_groups WHERE user_id = ?',
    ).get(userId) as { count: number } | undefined;
    if (Number(countRow?.count ?? 0) >= ORCHESTRATION_LIMITS.maxGroupsPerUser) {
      throw new OrchestrationError(429, 'orchestration_group_limit');
    }
    const now = this.now();
    const id = randomUUID();
    const policy = normalizeOrchestrationPolicy(input.policy);
    const members = (input.members ?? []).map(member => normalizeMemberInput(member, now));
    const layoutId = cleanOptional(input.layoutId);
    const description = cleanOptional(input.description);
    const name = input.name.trim();
    this.db.prepare(`
      INSERT INTO hub_orchestration_groups
        (id, user_id, name, layout_id, description, state, policy_json, members_json, revision, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)
    `).run(
      id,
      userId,
      name,
      layoutId ?? null,
      description ?? null,
      'idle',
      JSON.stringify(policy),
      JSON.stringify(members),
      now,
      now,
    );
    this.appendEvent(userId, id, 'group_created', `Created orchestration group "${name}"`);
    return this.requireGroup(userId, id);
  }

  updateGroup(userId: string, groupId: string, patch: OrchestrationGroupPatch): OrchestrationGroup {
    if (!validOrchestrationGroupPatch(patch)) {
      throw new OrchestrationError(400, 'invalid_orchestration_patch');
    }
    const existing = this.requireGroup(userId, groupId);
    if (patch.revision !== undefined && patch.revision !== existing.revision) {
      throw new OrchestrationError(409, 'orchestration_revision_conflict');
    }
    const now = this.now();
    const nextName = patch.name !== undefined ? patch.name.trim() : existing.name;
    const nextLayoutId = patch.layoutId === null
      ? undefined
      : patch.layoutId !== undefined
        ? cleanOptional(patch.layoutId)
        : existing.layoutId;
    const nextDescription = patch.description === null
      ? undefined
      : patch.description !== undefined
        ? cleanOptional(patch.description)
        : existing.description;
    const nextPolicy = patch.policy ? normalizeOrchestrationPolicy(patch.policy, existing.policy) : existing.policy;
    const nextState = patch.state ?? existing.state;
    const result = this.db.prepare(`
      UPDATE hub_orchestration_groups
      SET name = ?, layout_id = ?, description = ?, state = ?, policy_json = ?, revision = revision + 1, updated_at = ?
      WHERE id = ? AND user_id = ? AND revision = ?
    `).run(
      nextName,
      nextLayoutId ?? null,
      nextDescription ?? null,
      nextState,
      JSON.stringify(nextPolicy),
      now,
      groupId,
      userId,
      existing.revision,
    );
    if (result.changes !== 1) throw new OrchestrationError(409, 'orchestration_revision_conflict');
    if (nextState !== existing.state) {
      this.appendEvent(userId, groupId, 'state_changed', `State changed: ${existing.state} -> ${nextState}`);
    } else {
      this.appendEvent(userId, groupId, 'group_updated', `Updated orchestration group "${nextName}"`);
    }
    return this.requireGroup(userId, groupId);
  }

  setGroupState(
    userId: string,
    groupId: string,
    action: OrchestrationStateAction,
  ): { group: OrchestrationGroup; cancelledTaskIds: string[] } {
    const existing = this.requireGroup(userId, groupId);
    const targetState: OrchestrationRunState =
      action === 'start' || action === 'resume'
        ? 'running'
        : action === 'pause'
          ? 'paused'
          : 'stopped';
    const now = this.now();
    const cancelledTaskIds: string[] = [];
    if (action === 'stop') {
      const activeRows = this.db.prepare(
        "SELECT id FROM hub_orchestration_tasks WHERE group_id = ? AND user_id = ? AND status IN ('pending', 'dispatched', 'running')",
      ).all(groupId, userId) as { id: string }[];
      for (const row of activeRows) {
        cancelledTaskIds.push(row.id);
      }
      if (cancelledTaskIds.length > 0) {
        this.db.prepare(`
          UPDATE hub_orchestration_tasks
          SET status = 'cancelled', error_message = COALESCE(error_message, 'Orchestration stopped'), updated_at = ?, completed_at = ?
          WHERE group_id = ? AND user_id = ? AND status IN ('pending', 'dispatched', 'running')
        `).run(now, now, groupId, userId);
      }
    }
    this.db.prepare(`
      UPDATE hub_orchestration_groups
      SET state = ?, revision = revision + 1, updated_at = ?
      WHERE id = ? AND user_id = ?
    `).run(targetState, now, groupId, userId);
    this.appendEvent(
      userId,
      groupId,
      'state_changed',
      cancelledTaskIds.length > 0
        ? `Action ${action}: ${existing.state} -> ${targetState} (cancelled ${cancelledTaskIds.length} active tasks)`
        : `Action ${action}: ${existing.state} -> ${targetState}`,
    );
    return { group: this.requireGroup(userId, groupId), cancelledTaskIds };
  }

  deleteGroup(userId: string, groupId: string): boolean {
    if (!validOrchestrationId(groupId)) return false;
    const existing = this.db.prepare(
      'SELECT id FROM hub_orchestration_groups WHERE id = ? AND user_id = ?',
    ).get(groupId, userId) as { id: string } | undefined;
    if (!existing) return false;
    this.db.prepare('DELETE FROM hub_orchestration_events WHERE group_id = ? AND user_id = ?').run(groupId, userId);
    this.db.prepare('DELETE FROM hub_orchestration_tasks WHERE group_id = ? AND user_id = ?').run(groupId, userId);
    this.db.prepare('DELETE FROM hub_orchestration_groups WHERE id = ? AND user_id = ?').run(groupId, userId);
    return true;
  }

  upsertMember(userId: string, groupId: string, input: OrchestrationMemberInput): OrchestrationGroup {
    if (!validOrchestrationMemberInput(input)) {
      throw new OrchestrationError(400, 'invalid_orchestration_member');
    }
    const group = this.requireGroup(userId, groupId);
    const now = this.now();
    const sessionId = input.sessionId.trim();
    const index = group.members.findIndex(member => member.sessionId === sessionId);
    const nextMembers = [...group.members];
    if (index >= 0) {
      nextMembers[index] = normalizeMemberInput(input, now, group.members[index]);
    } else {
      if (nextMembers.length >= ORCHESTRATION_LIMITS.maxMembersPerGroup) {
        throw new OrchestrationError(429, 'orchestration_member_limit');
      }
      nextMembers.push(normalizeMemberInput(input, now));
    }
    this.db.prepare(`
      UPDATE hub_orchestration_groups
      SET members_json = ?, revision = revision + 1, updated_at = ?
      WHERE id = ? AND user_id = ?
    `).run(JSON.stringify(nextMembers), now, groupId, userId);
    this.appendEvent(
      userId,
      groupId,
      'member_upserted',
      `Member ${sessionId} assigned role ${input.role}`,
      { toSessionId: sessionId },
    );
    return this.requireGroup(userId, groupId);
  }

  removeMember(userId: string, groupId: string, sessionId: string): OrchestrationGroup {
    const group = this.requireGroup(userId, groupId);
    const trimmed = sessionId.trim();
    const nextMembers = group.members.filter(member => member.sessionId !== trimmed);
    if (nextMembers.length === group.members.length) {
      throw new OrchestrationError(404, 'orchestration_member_not_found');
    }
    const now = this.now();
    this.db.prepare(`
      UPDATE hub_orchestration_groups
      SET members_json = ?, revision = revision + 1, updated_at = ?
      WHERE id = ? AND user_id = ?
    `).run(JSON.stringify(nextMembers), now, groupId, userId);
    this.db.prepare(`
      UPDATE hub_orchestration_tasks
      SET status = 'cancelled', error_message = 'member_removed', updated_at = ?
      WHERE group_id = ? AND user_id = ? AND to_session_id = ? AND status IN ('pending', 'dispatched', 'running')
    `).run(now, groupId, userId, trimmed);
    this.appendEvent(
      userId,
      groupId,
      'member_removed',
      `Member ${trimmed} removed`,
      { toSessionId: trimmed },
    );
    return this.requireGroup(userId, groupId);
  }

  listTasks(userId: string, groupId: string, options?: { status?: OrchestrationTaskStatus; limit?: number }): OrchestrationTask[] {
    this.requireGroup(userId, groupId);
    const limit = Math.max(1, Math.min(ORCHESTRATION_LIMITS.maxTasksPerGroup, options?.limit ?? 100));
    const rows = options?.status
      ? this.db.prepare(
          'SELECT * FROM hub_orchestration_tasks WHERE group_id = ? AND user_id = ? AND status = ? ORDER BY created_at DESC LIMIT ?',
        ).all(groupId, userId, options.status, limit) as TaskRow[]
      : this.db.prepare(
          'SELECT * FROM hub_orchestration_tasks WHERE group_id = ? AND user_id = ? ORDER BY created_at DESC LIMIT ?',
        ).all(groupId, userId, limit) as TaskRow[];
    return rows.map(rowToTask);
  }

  getTask(userId: string, groupId: string, taskId: string): OrchestrationTask {
    this.requireGroup(userId, groupId);
    if (!validOrchestrationId(taskId)) throw new OrchestrationError(404, 'orchestration_task_not_found');
    const row = this.db.prepare(
      'SELECT * FROM hub_orchestration_tasks WHERE id = ? AND group_id = ? AND user_id = ?',
    ).get(taskId, groupId, userId) as TaskRow | undefined;
    if (!row) throw new OrchestrationError(404, 'orchestration_task_not_found');
    return rowToTask(row);
  }

  createTask(userId: string, groupId: string, input: OrchestrationTaskInput): OrchestrationTask {
    if (!validOrchestrationTaskInput(input)) {
      throw new OrchestrationError(400, 'invalid_orchestration_task');
    }
    const group = this.requireGroup(userId, groupId);
    if (group.state === 'paused' || group.state === 'stopped') {
      this.appendEvent(
        userId,
        groupId,
        'guard_blocked',
        `Dispatch blocked because group state is ${group.state}`,
        { fromSessionId: input.fromSessionId, toSessionId: input.toSessionId },
      );
      throw new OrchestrationError(409, `orchestration_${group.state}`);
    }
    const fromMember = group.members.find(member => member.sessionId === input.fromSessionId && member.enabled);
    const toMember = group.members.find(member => member.sessionId === input.toSessionId && member.enabled);
    if (!fromMember || !toMember) {
      throw new OrchestrationError(400, 'orchestration_member_not_active');
    }
    if (toMember.role === 'observer') {
      this.appendEvent(
        userId,
        groupId,
        'guard_blocked',
        `Cannot dispatch task to observer ${toMember.sessionId}`,
        { fromSessionId: input.fromSessionId, toSessionId: input.toSessionId },
      );
      throw new OrchestrationError(409, 'orchestration_observer_readonly');
    }
    let hop = 1;
    if (input.parentTaskId) {
      const parent = this.getTask(userId, groupId, input.parentTaskId);
      hop = parent.hop + 1;
    }
    if (hop > group.policy.maxHops) {
      this.appendEvent(
        userId,
        groupId,
        'guard_blocked',
        `Dispatch blocked: hop ${hop} exceeds maxHops ${group.policy.maxHops}`,
        { fromSessionId: input.fromSessionId, toSessionId: input.toSessionId },
      );
      throw new OrchestrationError(409, 'orchestration_max_hops_exceeded');
    }
    const activeCount = this.activeTaskCount(groupId);
    if (activeCount >= group.policy.maxConcurrentDispatches) {
      this.appendEvent(
        userId,
        groupId,
        'guard_blocked',
        `Dispatch blocked: active tasks ${activeCount} reached concurrency limit ${group.policy.maxConcurrentDispatches}`,
        { fromSessionId: input.fromSessionId, toSessionId: input.toSessionId },
      );
      throw new OrchestrationError(429, 'orchestration_concurrency_limit');
    }
    const totalRow = this.db.prepare(
      'SELECT COUNT(*) AS count FROM hub_orchestration_tasks WHERE group_id = ?',
    ).get(groupId) as { count: number } | undefined;
    if (Number(totalRow?.count ?? 0) >= ORCHESTRATION_LIMITS.maxTasksPerGroup) {
      throw new OrchestrationError(429, 'orchestration_task_limit');
    }
    const now = this.now();
    const id = randomUUID();
    const title = input.title.trim();
    const prompt = input.prompt.trim();
    const priority = input.priority ?? 'normal';
    this.db.prepare(`
      INSERT INTO hub_orchestration_tasks
        (id, group_id, user_id, parent_task_id, from_session_id, to_session_id, title, prompt, status, hop, priority,
         result_summary, error_message, dispatched_message_id, reported_at, created_at, updated_at, completed_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, NULL, NULL, NULL, NULL, ?, ?, NULL)
    `).run(
      id,
      groupId,
      userId,
      input.parentTaskId ?? null,
      input.fromSessionId.trim(),
      input.toSessionId.trim(),
      title,
      prompt,
      hop,
      priority,
      now,
      now,
    );
    this.appendEvent(userId, groupId, 'task_created', `Task created: "${title}"`, {
      taskId: id,
      fromSessionId: input.fromSessionId.trim(),
      toSessionId: input.toSessionId.trim(),
    });
    return this.getTask(userId, groupId, id);
  }

  updateTask(userId: string, groupId: string, taskId: string, update: OrchestrationTaskUpdate): OrchestrationTask {
    if (!validOrchestrationTaskUpdate(update)) {
      throw new OrchestrationError(400, 'invalid_orchestration_task_update');
    }
    const existing = this.getTask(userId, groupId, taskId);
    const nextStatus = update.status ?? existing.status;
    if (TERMINAL_TASK_STATUSES.has(existing.status) && nextStatus !== existing.status) {
      throw new OrchestrationError(409, 'orchestration_task_terminal');
    }
    const now = this.now();
    const nextResultSummary = update.resultSummary !== undefined ? cleanOptional(update.resultSummary) : existing.resultSummary;
    const nextErrorMessage = update.errorMessage !== undefined ? cleanOptional(update.errorMessage) : existing.errorMessage;
    const nextDispatchedMessageId = update.dispatchedMessageId !== undefined
      ? update.dispatchedMessageId.trim()
      : existing.dispatchedMessageId;
    const nextCompletedAt = TERMINAL_TASK_STATUSES.has(nextStatus)
      ? (existing.completedAt ?? now)
      : existing.completedAt;
    this.db.prepare(`
      UPDATE hub_orchestration_tasks
      SET status = ?, result_summary = ?, error_message = ?, dispatched_message_id = ?, updated_at = ?, completed_at = ?
      WHERE id = ? AND group_id = ? AND user_id = ?
    `).run(
      nextStatus,
      nextResultSummary ?? null,
      nextErrorMessage ?? null,
      nextDispatchedMessageId ?? null,
      now,
      nextCompletedAt ?? null,
      taskId,
      groupId,
      userId,
    );
    if (nextStatus !== existing.status) {
      const kindMap: Record<OrchestrationTaskStatus, OrchestrationEventKind> = {
        pending: 'task_created',
        dispatched: 'task_dispatched',
        running: 'task_running',
        completed: 'task_completed',
        failed: 'task_failed',
        cancelled: 'task_cancelled',
      };
      this.appendEvent(
        userId,
        groupId,
        kindMap[nextStatus],
        `Task "${existing.title}" -> ${nextStatus}`,
        { taskId, fromSessionId: existing.fromSessionId, toSessionId: existing.toSessionId },
      );
    }
    return this.getTask(userId, groupId, taskId);
  }

  markTaskReported(userId: string, groupId: string, taskId: string, summary?: string): OrchestrationTask {
    const existing = this.getTask(userId, groupId, taskId);
    const now = this.now();
    this.db.prepare(`
      UPDATE hub_orchestration_tasks
      SET reported_at = ?, updated_at = ?
      WHERE id = ? AND group_id = ? AND user_id = ?
    `).run(now, now, taskId, groupId, userId);
    this.appendEvent(
      userId,
      groupId,
      'report_delivered',
      summary ?? `Reported task "${existing.title}" back to ${existing.fromSessionId}`,
      { taskId, fromSessionId: existing.toSessionId, toSessionId: existing.fromSessionId },
    );
    return this.getTask(userId, groupId, taskId);
  }

  listEvents(userId: string, groupId: string, limit = 100): OrchestrationEvent[] {
    this.requireGroup(userId, groupId);
    const bounded = Math.max(1, Math.min(ORCHESTRATION_LIMITS.maxEventsPerGroup, limit));
    const rows = this.db.prepare(
      'SELECT * FROM hub_orchestration_events WHERE group_id = ? AND user_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?',
    ).all(groupId, userId, bounded) as EventRow[];
    return rows.map(rowToEvent);
  }

  hasActiveTasks(groupId: string): boolean {
    return this.activeTaskCount(groupId) > 0;
  }

  isActiveStatus(status: OrchestrationTaskStatus): boolean {
    return ACTIVE_TASK_STATUSES.has(status);
  }
}

type PersistedOrchestrationSnapshot = {
  version: 1;
  groups: Array<{ userId: string; group: OrchestrationGroup }>;
  tasks: Array<{ userId: string; task: OrchestrationTask }>;
  events: Array<{ userId: string; event: OrchestrationEvent }>;
};

/** Main-thread safe orchestration store backed by in-memory maps and optional
 * asynchronous atomic JSON persistence (zero synchronous SQLite on the async Hub path). */
export class AsyncWorkspaceOrchestrationStore implements OrchestrationStoreLike {
  private readonly groups = new Map<string, { userId: string; group: OrchestrationGroup }>();
  private readonly tasks = new Map<string, { userId: string; task: OrchestrationTask }>();
  private readonly events = new Map<string, { userId: string; event: OrchestrationEvent }[]>();
  private persistQueue: Promise<void> = Promise.resolve();
  private persistScheduled = false;
  private persistPending = false;
  private closed = false;

  constructor(
    private readonly snapshotFile?: string,
    private readonly now = Date.now,
  ) {
    if (snapshotFile && existsSync(snapshotFile)) {
      try {
        const raw = readFileSync(snapshotFile, 'utf8');
        const parsed = JSON.parse(raw) as Partial<PersistedOrchestrationSnapshot>;
        if (parsed && parsed.version === 1) {
          if (Array.isArray(parsed.groups)) {
            for (const entry of parsed.groups) {
              if (entry && typeof entry.userId === 'string' && entry.group && typeof entry.group.id === 'string') {
                this.groups.set(entry.group.id, {
                  userId: entry.userId,
                  group: {
                    ...entry.group,
                    policy: normalizeOrchestrationPolicy(entry.group.policy),
                    members: Array.isArray(entry.group.members) ? entry.group.members : [],
                  },
                });
              }
            }
          }
          if (Array.isArray(parsed.tasks)) {
            for (const entry of parsed.tasks) {
              if (entry && typeof entry.userId === 'string' && entry.task && typeof entry.task.id === 'string') {
                this.tasks.set(entry.task.id, { userId: entry.userId, task: entry.task });
              }
            }
          }
          if (Array.isArray(parsed.events)) {
            for (const entry of parsed.events) {
              if (entry && typeof entry.userId === 'string' && entry.event && typeof entry.event.groupId === 'string') {
                const list = this.events.get(entry.event.groupId) ?? [];
                list.push({ userId: entry.userId, event: entry.event });
                this.events.set(entry.event.groupId, list);
              }
            }
          }
        }
      } catch {
        // Ignore corrupt/unreadable snapshot on startup; next mutation rewrites cleanly.
      }
    }
  }

  private schedulePersist(): void {
    if (!this.snapshotFile || this.closed) return;
    this.persistPending = true;
    if (this.persistScheduled) return;
    this.persistScheduled = true;
    const file = this.snapshotFile;
    this.persistQueue = this.persistQueue.then(async () => {
      while (this.persistPending) {
        this.persistPending = false;
        const payload: PersistedOrchestrationSnapshot = {
          version: 1,
          groups: [...this.groups.values()],
          tasks: [...this.tasks.values()],
          events: [...this.events.values()].flat(),
        };
        const serialized = JSON.stringify(payload);
        const tempFile = `${file}.${process.pid}.${randomUUID()}.tmp`;
        try {
          await mkdir(dirname(file), { recursive: true });
          await writeFile(tempFile, serialized, 'utf8');
          await rename(tempFile, file);
        } catch {
          // Best-effort persistence: never crash in-memory state when snapshot path is unwritable.
        }
      }
      this.persistScheduled = false;
    });
  }

  async flush(): Promise<void> {
    this.closed = true;
    await this.persistQueue;
  }

  private activeTaskCount(groupId: string): number {
    let count = 0;
    for (const entry of this.tasks.values()) {
      if (entry.task.groupId === groupId && ACTIVE_TASK_STATUSES.has(entry.task.status)) {
        count += 1;
      }
    }
    return count;
  }

  private requireGroup(userId: string, groupId: string): OrchestrationGroup {
    if (!validOrchestrationId(groupId)) throw new OrchestrationError(404, 'orchestration_not_found');
    const record = this.groups.get(groupId);
    if (!record || record.userId !== userId) throw new OrchestrationError(404, 'orchestration_not_found');
    return { ...record.group, policy: { ...record.group.policy }, members: record.group.members.map(m => ({ ...m })) };
  }

  private appendEvent(
    userId: string,
    groupId: string,
    kind: OrchestrationEventKind,
    summary: string,
    meta?: { taskId?: string; fromSessionId?: string; toSessionId?: string },
  ): OrchestrationEvent {
    const event: OrchestrationEvent = {
      id: randomUUID(),
      groupId,
      ...(meta?.taskId ? { taskId: meta.taskId } : {}),
      kind,
      ...(meta?.fromSessionId ? { fromSessionId: meta.fromSessionId } : {}),
      ...(meta?.toSessionId ? { toSessionId: meta.toSessionId } : {}),
      summary: summary.slice(0, ORCHESTRATION_LIMITS.maxSummaryLength),
      createdAt: this.now(),
    };
    const list = this.events.get(groupId) ?? [];
    list.push({ userId, event });
    if (list.length > ORCHESTRATION_LIMITS.maxEventsPerGroup) {
      list.splice(0, list.length - ORCHESTRATION_LIMITS.maxEventsPerGroup);
    }
    this.events.set(groupId, list);
    this.schedulePersist();
    return event;
  }

  listGroups(userId: string, options?: { layoutId?: string }): OrchestrationGroupSummary[] {
    const matching: OrchestrationGroup[] = [];
    for (const record of this.groups.values()) {
      if (record.userId !== userId) continue;
      if (options?.layoutId && record.group.layoutId !== options.layoutId) continue;
      matching.push(record.group);
    }
    matching.sort((a, b) => (b.updatedAt - a.updatedAt) || (b.createdAt - a.createdAt));
    return matching.map(group => summarizeOrchestrationGroup(group, this.activeTaskCount(group.id)));
  }

  listRunningGroups(): Array<{ userId: string; groupId: string }> {
    const running: Array<{ userId: string; groupId: string; updatedAt: number }> = [];
    for (const record of this.groups.values()) {
      if (record.group.state !== 'running') continue;
      running.push({ userId: record.userId, groupId: record.group.id, updatedAt: record.group.updatedAt });
    }
    running.sort((a, b) => b.updatedAt - a.updatedAt);
    return running.map(({ userId, groupId }) => ({ userId, groupId }));
  }

  listGroupsForSession(userId: string, sessionId: string): OrchestrationGroup[] {
    const matching: OrchestrationGroup[] = [];
    for (const record of this.groups.values()) {
      if (record.userId !== userId) continue;
      if (record.group.members.some(member => member.sessionId === sessionId)) {
        matching.push(this.requireGroup(userId, record.group.id));
      }
    }
    matching.sort((a, b) => b.updatedAt - a.updatedAt);
    return matching;
  }

  getGroup(userId: string, groupId: string): OrchestrationGroup {
    return this.requireGroup(userId, groupId);
  }

  createGroup(userId: string, input: OrchestrationGroupInput): OrchestrationGroup {
    if (!validOrchestrationGroupInput(input)) {
      throw new OrchestrationError(400, 'invalid_orchestration_group');
    }
    let userGroupCount = 0;
    for (const record of this.groups.values()) {
      if (record.userId === userId) userGroupCount += 1;
    }
    if (userGroupCount >= ORCHESTRATION_LIMITS.maxGroupsPerUser) {
      throw new OrchestrationError(429, 'orchestration_group_limit');
    }
    const now = this.now();
    const id = randomUUID();
    const policy = normalizeOrchestrationPolicy(input.policy);
    const members = (input.members ?? []).map(member => normalizeMemberInput(member, now));
    const layoutId = cleanOptional(input.layoutId);
    const description = cleanOptional(input.description);
    const name = input.name.trim();
    const group: OrchestrationGroup = {
      id,
      name,
      ...(layoutId ? { layoutId } : {}),
      ...(description ? { description } : {}),
      state: 'idle',
      policy,
      members,
      revision: 1,
      createdAt: now,
      updatedAt: now,
    };
    this.groups.set(id, { userId, group });
    this.appendEvent(userId, id, 'group_created', `Created orchestration group "${name}"`);
    return this.requireGroup(userId, id);
  }

  updateGroup(userId: string, groupId: string, patch: OrchestrationGroupPatch): OrchestrationGroup {
    if (!validOrchestrationGroupPatch(patch)) {
      throw new OrchestrationError(400, 'invalid_orchestration_patch');
    }
    const existing = this.requireGroup(userId, groupId);
    if (patch.revision !== undefined && patch.revision !== existing.revision) {
      throw new OrchestrationError(409, 'orchestration_revision_conflict');
    }
    const now = this.now();
    const nextName = patch.name !== undefined ? patch.name.trim() : existing.name;
    const nextLayoutId = patch.layoutId === null
      ? undefined
      : patch.layoutId !== undefined
        ? cleanOptional(patch.layoutId)
        : existing.layoutId;
    const nextDescription = patch.description === null
      ? undefined
      : patch.description !== undefined
        ? cleanOptional(patch.description)
        : existing.description;
    const nextPolicy = patch.policy ? normalizeOrchestrationPolicy(patch.policy, existing.policy) : existing.policy;
    const nextState = patch.state ?? existing.state;
    const updated: OrchestrationGroup = {
      ...existing,
      name: nextName,
      ...(nextLayoutId ? { layoutId: nextLayoutId } : {}),
      ...(nextDescription ? { description: nextDescription } : {}),
      state: nextState,
      policy: nextPolicy,
      revision: existing.revision + 1,
      updatedAt: now,
    };
    if (!nextLayoutId) delete updated.layoutId;
    if (!nextDescription) delete updated.description;
    this.groups.set(groupId, { userId, group: updated });
    if (nextState !== existing.state) {
      this.appendEvent(userId, groupId, 'state_changed', `State changed: ${existing.state} -> ${nextState}`);
    } else {
      this.appendEvent(userId, groupId, 'group_updated', `Updated orchestration group "${nextName}"`);
    }
    return this.requireGroup(userId, groupId);
  }

  setGroupState(
    userId: string,
    groupId: string,
    action: OrchestrationStateAction,
  ): { group: OrchestrationGroup; cancelledTaskIds: string[] } {
    const existing = this.requireGroup(userId, groupId);
    const targetState: OrchestrationRunState =
      action === 'start' || action === 'resume'
        ? 'running'
        : action === 'pause'
          ? 'paused'
          : 'stopped';
    const now = this.now();
    const cancelledTaskIds: string[] = [];
    if (action === 'stop') {
      for (const entry of this.tasks.values()) {
        if (entry.userId === userId && entry.task.groupId === groupId && ACTIVE_TASK_STATUSES.has(entry.task.status)) {
          cancelledTaskIds.push(entry.task.id);
          entry.task = {
            ...entry.task,
            status: 'cancelled',
            errorMessage: entry.task.errorMessage ?? 'Orchestration stopped',
            updatedAt: now,
            completedAt: now,
          };
        }
      }
    }
    this.groups.set(groupId, {
      userId,
      group: {
        ...existing,
        state: targetState,
        revision: existing.revision + 1,
        updatedAt: now,
      },
    });
    this.appendEvent(
      userId,
      groupId,
      'state_changed',
      cancelledTaskIds.length > 0
        ? `Action ${action}: ${existing.state} -> ${targetState} (cancelled ${cancelledTaskIds.length} active tasks)`
        : `Action ${action}: ${existing.state} -> ${targetState}`,
    );
    return { group: this.requireGroup(userId, groupId), cancelledTaskIds };
  }

  deleteGroup(userId: string, groupId: string): boolean {
    if (!validOrchestrationId(groupId)) return false;
    const record = this.groups.get(groupId);
    if (!record || record.userId !== userId) return false;
    this.groups.delete(groupId);
    this.events.delete(groupId);
    for (const [taskId, entry] of this.tasks.entries()) {
      if (entry.userId === userId && entry.task.groupId === groupId) {
        this.tasks.delete(taskId);
      }
    }
    this.schedulePersist();
    return true;
  }

  upsertMember(userId: string, groupId: string, input: OrchestrationMemberInput): OrchestrationGroup {
    if (!validOrchestrationMemberInput(input)) {
      throw new OrchestrationError(400, 'invalid_orchestration_member');
    }
    const group = this.requireGroup(userId, groupId);
    const now = this.now();
    const sessionId = input.sessionId.trim();
    const index = group.members.findIndex(member => member.sessionId === sessionId);
    const nextMembers = [...group.members];
    if (index >= 0) {
      nextMembers[index] = normalizeMemberInput(input, now, group.members[index]);
    } else {
      if (nextMembers.length >= ORCHESTRATION_LIMITS.maxMembersPerGroup) {
        throw new OrchestrationError(429, 'orchestration_member_limit');
      }
      nextMembers.push(normalizeMemberInput(input, now));
    }
    this.groups.set(groupId, {
      userId,
      group: { ...group, members: nextMembers, revision: group.revision + 1, updatedAt: now },
    });
    this.appendEvent(
      userId,
      groupId,
      'member_upserted',
      `Member ${sessionId} assigned role ${input.role}`,
      { toSessionId: sessionId },
    );
    return this.requireGroup(userId, groupId);
  }

  removeMember(userId: string, groupId: string, sessionId: string): OrchestrationGroup {
    const group = this.requireGroup(userId, groupId);
    const trimmed = sessionId.trim();
    const nextMembers = group.members.filter(member => member.sessionId !== trimmed);
    if (nextMembers.length === group.members.length) {
      throw new OrchestrationError(404, 'orchestration_member_not_found');
    }
    const now = this.now();
    this.groups.set(groupId, {
      userId,
      group: { ...group, members: nextMembers, revision: group.revision + 1, updatedAt: now },
    });
    for (const [taskId, entry] of this.tasks.entries()) {
      if (
        entry.userId === userId
        && entry.task.groupId === groupId
        && entry.task.toSessionId === trimmed
        && (entry.task.status === 'pending' || entry.task.status === 'dispatched' || entry.task.status === 'running')
      ) {
        this.tasks.set(taskId, {
          userId,
          task: { ...entry.task, status: 'cancelled', errorMessage: 'member_removed', updatedAt: now },
        });
      }
    }
    this.appendEvent(
      userId,
      groupId,
      'member_removed',
      `Member ${trimmed} removed`,
      { toSessionId: trimmed },
    );
    return this.requireGroup(userId, groupId);
  }

  listTasks(userId: string, groupId: string, options?: { status?: OrchestrationTaskStatus; limit?: number }): OrchestrationTask[] {
    this.requireGroup(userId, groupId);
    const limit = Math.max(1, Math.min(ORCHESTRATION_LIMITS.maxTasksPerGroup, options?.limit ?? 100));
    const matching: OrchestrationTask[] = [];
    for (const entry of this.tasks.values()) {
      if (entry.userId !== userId || entry.task.groupId !== groupId) continue;
      if (options?.status && entry.task.status !== options.status) continue;
      matching.push({ ...entry.task });
    }
    matching.sort((a, b) => b.createdAt - a.createdAt);
    return matching.slice(0, limit);
  }

  getTask(userId: string, groupId: string, taskId: string): OrchestrationTask {
    this.requireGroup(userId, groupId);
    if (!validOrchestrationId(taskId)) throw new OrchestrationError(404, 'orchestration_task_not_found');
    const entry = this.tasks.get(taskId);
    if (!entry || entry.userId !== userId || entry.task.groupId !== groupId) {
      throw new OrchestrationError(404, 'orchestration_task_not_found');
    }
    return { ...entry.task };
  }

  createTask(userId: string, groupId: string, input: OrchestrationTaskInput): OrchestrationTask {
    if (!validOrchestrationTaskInput(input)) {
      throw new OrchestrationError(400, 'invalid_orchestration_task');
    }
    const group = this.requireGroup(userId, groupId);
    if (group.state === 'paused' || group.state === 'stopped') {
      this.appendEvent(
        userId,
        groupId,
        'guard_blocked',
        `Dispatch blocked because group state is ${group.state}`,
        { fromSessionId: input.fromSessionId, toSessionId: input.toSessionId },
      );
      throw new OrchestrationError(409, `orchestration_${group.state}`);
    }
    const fromMember = group.members.find(member => member.sessionId === input.fromSessionId && member.enabled);
    const toMember = group.members.find(member => member.sessionId === input.toSessionId && member.enabled);
    if (!fromMember || !toMember) {
      throw new OrchestrationError(400, 'orchestration_member_not_active');
    }
    if (toMember.role === 'observer') {
      this.appendEvent(
        userId,
        groupId,
        'guard_blocked',
        `Cannot dispatch task to observer ${toMember.sessionId}`,
        { fromSessionId: input.fromSessionId, toSessionId: input.toSessionId },
      );
      throw new OrchestrationError(409, 'orchestration_observer_readonly');
    }
    let hop = 1;
    if (input.parentTaskId) {
      const parent = this.getTask(userId, groupId, input.parentTaskId);
      hop = parent.hop + 1;
    }
    if (hop > group.policy.maxHops) {
      this.appendEvent(
        userId,
        groupId,
        'guard_blocked',
        `Dispatch blocked: hop ${hop} exceeds maxHops ${group.policy.maxHops}`,
        { fromSessionId: input.fromSessionId, toSessionId: input.toSessionId },
      );
      throw new OrchestrationError(409, 'orchestration_max_hops_exceeded');
    }
    const activeCount = this.activeTaskCount(groupId);
    if (activeCount >= group.policy.maxConcurrentDispatches) {
      this.appendEvent(
        userId,
        groupId,
        'guard_blocked',
        `Dispatch blocked: active tasks ${activeCount} reached concurrency limit ${group.policy.maxConcurrentDispatches}`,
        { fromSessionId: input.fromSessionId, toSessionId: input.toSessionId },
      );
      throw new OrchestrationError(429, 'orchestration_concurrency_limit');
    }
    let groupTaskCount = 0;
    for (const entry of this.tasks.values()) {
      if (entry.task.groupId === groupId) groupTaskCount += 1;
    }
    if (groupTaskCount >= ORCHESTRATION_LIMITS.maxTasksPerGroup) {
      throw new OrchestrationError(429, 'orchestration_task_limit');
    }
    const now = this.now();
    const id = randomUUID();
    const title = input.title.trim();
    const prompt = input.prompt.trim();
    const priority = input.priority ?? 'normal';
    const task: OrchestrationTask = {
      id,
      groupId,
      ...(input.parentTaskId ? { parentTaskId: input.parentTaskId } : {}),
      fromSessionId: input.fromSessionId.trim(),
      toSessionId: input.toSessionId.trim(),
      title,
      prompt,
      status: 'pending',
      hop,
      priority,
      createdAt: now,
      updatedAt: now,
    };
    this.tasks.set(id, { userId, task });
    this.appendEvent(userId, groupId, 'task_created', `Task created: "${title}"`, {
      taskId: id,
      fromSessionId: task.fromSessionId,
      toSessionId: task.toSessionId,
    });
    return { ...task };
  }

  updateTask(userId: string, groupId: string, taskId: string, update: OrchestrationTaskUpdate): OrchestrationTask {
    if (!validOrchestrationTaskUpdate(update)) {
      throw new OrchestrationError(400, 'invalid_orchestration_task_update');
    }
    const existing = this.getTask(userId, groupId, taskId);
    const nextStatus = update.status ?? existing.status;
    if (TERMINAL_TASK_STATUSES.has(existing.status) && nextStatus !== existing.status) {
      throw new OrchestrationError(409, 'orchestration_task_terminal');
    }
    const now = this.now();
    const nextResultSummary = update.resultSummary !== undefined ? cleanOptional(update.resultSummary) : existing.resultSummary;
    const nextErrorMessage = update.errorMessage !== undefined ? cleanOptional(update.errorMessage) : existing.errorMessage;
    const nextDispatchedMessageId = update.dispatchedMessageId !== undefined
      ? update.dispatchedMessageId.trim()
      : existing.dispatchedMessageId;
    const nextCompletedAt = TERMINAL_TASK_STATUSES.has(nextStatus)
      ? (existing.completedAt ?? now)
      : existing.completedAt;
    const updated: OrchestrationTask = {
      ...existing,
      status: nextStatus,
      ...(nextResultSummary !== undefined ? { resultSummary: nextResultSummary } : {}),
      ...(nextErrorMessage !== undefined ? { errorMessage: nextErrorMessage } : {}),
      ...(nextDispatchedMessageId !== undefined ? { dispatchedMessageId: nextDispatchedMessageId } : {}),
      updatedAt: now,
      ...(nextCompletedAt !== undefined ? { completedAt: nextCompletedAt } : {}),
    };
    if (nextResultSummary === undefined) delete updated.resultSummary;
    if (nextErrorMessage === undefined) delete updated.errorMessage;
    if (nextDispatchedMessageId === undefined) delete updated.dispatchedMessageId;
    this.tasks.set(taskId, { userId, task: updated });
    if (nextStatus !== existing.status) {
      const kindMap: Record<OrchestrationTaskStatus, OrchestrationEventKind> = {
        pending: 'task_created',
        dispatched: 'task_dispatched',
        running: 'task_running',
        completed: 'task_completed',
        failed: 'task_failed',
        cancelled: 'task_cancelled',
      };
      this.appendEvent(
        userId,
        groupId,
        kindMap[nextStatus],
        `Task "${existing.title}" -> ${nextStatus}`,
        { taskId, fromSessionId: existing.fromSessionId, toSessionId: existing.toSessionId },
      );
    } else {
      this.schedulePersist();
    }
    return { ...updated };
  }

  markTaskReported(userId: string, groupId: string, taskId: string, summary?: string): OrchestrationTask {
    const existing = this.getTask(userId, groupId, taskId);
    const now = this.now();
    const updated: OrchestrationTask = {
      ...existing,
      reportedAt: now,
      updatedAt: now,
    };
    this.tasks.set(taskId, { userId, task: updated });
    this.appendEvent(
      userId,
      groupId,
      'report_delivered',
      summary ?? `Reported task "${existing.title}" back to ${existing.fromSessionId}`,
      { taskId, fromSessionId: existing.toSessionId, toSessionId: existing.fromSessionId },
    );
    return { ...updated };
  }

  listEvents(userId: string, groupId: string, limit = 100): OrchestrationEvent[] {
    this.requireGroup(userId, groupId);
    const bounded = Math.max(1, Math.min(ORCHESTRATION_LIMITS.maxEventsPerGroup, limit));
    const list = (this.events.get(groupId) ?? [])
      .filter(entry => entry.userId === userId)
      .map(entry => ({ ...entry.event }));
    list.reverse();
    return list.slice(0, bounded);
  }

  hasActiveTasks(groupId: string): boolean {
    return this.activeTaskCount(groupId) > 0;
  }

  isActiveStatus(status: OrchestrationTaskStatus): boolean {
    return ACTIVE_TASK_STATUSES.has(status);
  }
}
