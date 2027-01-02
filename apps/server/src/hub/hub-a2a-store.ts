import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { A2APermissionTier, CodexSubagentObservation } from '@agentopsdeck/shared';
import { observedTransaction } from '../storage/observed-transaction.js';
import { durableRenameSync } from '../utils/durable-rename.js';

export type A2ATaskMode = 'subagent' | 'handover';
export type A2AExecState =
  | 'prepared'
  | 'dispatching'
  | 'running'
  | 'waiting_approval'
  | 'outcome_unknown'
  | 'completed'
  | 'failed'
  | 'interrupted';

export type A2ADeliveryState =
  | 'awaiting_inline'
  | 'delivered_inline'
  | 'wakeup_armed'
  | 'wakeup_enqueued'
  | 'handover_settled';

export type HubA2ATaskRecord = {
  taskId: string;
  ownerUserId: string;
  authorityEpoch: number;
  projectId?: string;
  mode: A2ATaskMode;
  permissionTier: A2APermissionTier;
  parentHubSessionId: string;
  parentTurnId?: string;
  parentToolCallId?: string;
  childHubSessionId?: string;
  childConnectionId: string;
  childRuntime: string;
  childEnvId?: string;
  childSlotId?: string;
  childTurnId?: string;
  dispatchCommandKey: string;
  depth: number;
  lineage: string[];
  execState: A2AExecState;
  deliveryState: A2ADeliveryState;
  inputBundleId?: string;
  outputBundleId?: string;
  resultSummary?: string;
  errorCode?: string;
  liveObservation?: CodexSubagentObservation;
  createdAt: number;
  updatedAt: number;
  completedAt?: number;
};

export type CreatePreparedA2ATaskInput = {
  taskId?: string;
  ownerUserId: string;
  authorityEpoch: number;
  projectId?: string;
  mode: A2ATaskMode;
  permissionTier: A2APermissionTier;
  parentHubSessionId: string;
  parentTurnId?: string;
  parentToolCallId?: string;
  childHubSessionId?: string;
  childConnectionId: string;
  childRuntime: string;
  childEnvId?: string;
  childSlotId?: string;
  dispatchCommandKey: string;
  depth: number;
  lineage: string[];
  deliveryState: A2ADeliveryState;
  inputBundleId?: string;
  liveObservation?: CodexSubagentObservation;
};

export function migrateHubA2A(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS hub_a2a_tasks (
      task_id TEXT PRIMARY KEY,
      owner_user_id TEXT NOT NULL,
      authority_epoch INTEGER NOT NULL,
      project_id TEXT,
      mode TEXT NOT NULL,
      permission_tier TEXT NOT NULL,
      parent_hub_session_id TEXT NOT NULL,
      parent_turn_id TEXT,
      parent_tool_call_id TEXT,
      child_hub_session_id TEXT,
      child_connection_id TEXT NOT NULL,
      child_runtime TEXT NOT NULL,
      child_env_id TEXT,
      child_slot_id TEXT,
      child_turn_id TEXT,
      dispatch_command_key TEXT NOT NULL UNIQUE,
      depth INTEGER NOT NULL DEFAULT 1,
      lineage_json TEXT NOT NULL,
      exec_state TEXT NOT NULL,
      delivery_state TEXT NOT NULL,
      input_bundle_id TEXT,
      output_bundle_id TEXT,
      result_summary TEXT,
      error_code TEXT,
      live_observation_json TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      completed_at INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_hub_a2a_parent
      ON hub_a2a_tasks(owner_user_id, parent_hub_session_id, created_at);
    CREATE INDEX IF NOT EXISTS idx_hub_a2a_child
      ON hub_a2a_tasks(owner_user_id, child_hub_session_id);
  `);
}

type DbTaskRow = {
  task_id: string;
  owner_user_id: string;
  authority_epoch: number;
  project_id: string | null;
  mode: A2ATaskMode;
  permission_tier: A2APermissionTier;
  parent_hub_session_id: string;
  parent_turn_id: string | null;
  parent_tool_call_id: string | null;
  child_hub_session_id: string | null;
  child_connection_id: string;
  child_runtime: string;
  child_env_id: string | null;
  child_slot_id: string | null;
  child_turn_id: string | null;
  dispatch_command_key: string;
  depth: number;
  lineage_json: string;
  exec_state: A2AExecState;
  delivery_state: A2ADeliveryState;
  input_bundle_id: string | null;
  output_bundle_id: string | null;
  result_summary: string | null;
  error_code: string | null;
  live_observation_json: string | null;
  created_at: number;
  updated_at: number;
  completed_at: number | null;
};

function parseStringArray(raw: string): string[] {
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === 'string') : [];
  } catch {
    return [];
  }
}

function parseObservation(raw: string | null): CodexSubagentObservation | undefined {
  if (!raw) return undefined;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? (parsed as CodexSubagentObservation) : undefined;
  } catch {
    return undefined;
  }
}

function rowToTask(row: DbTaskRow): HubA2ATaskRecord {
  const obs = parseObservation(row.live_observation_json);
  return {
    taskId: row.task_id,
    ownerUserId: row.owner_user_id,
    authorityEpoch: row.authority_epoch,
    ...(row.project_id !== null ? { projectId: row.project_id } : {}),
    mode: row.mode,
    permissionTier: row.permission_tier,
    parentHubSessionId: row.parent_hub_session_id,
    ...(row.parent_turn_id !== null ? { parentTurnId: row.parent_turn_id } : {}),
    ...(row.parent_tool_call_id !== null ? { parentToolCallId: row.parent_tool_call_id } : {}),
    ...(row.child_hub_session_id !== null ? { childHubSessionId: row.child_hub_session_id } : {}),
    childConnectionId: row.child_connection_id,
    childRuntime: row.child_runtime,
    ...(row.child_env_id !== null ? { childEnvId: row.child_env_id } : {}),
    ...(row.child_slot_id !== null ? { childSlotId: row.child_slot_id } : {}),
    ...(row.child_turn_id !== null ? { childTurnId: row.child_turn_id } : {}),
    dispatchCommandKey: row.dispatch_command_key,
    depth: row.depth,
    lineage: parseStringArray(row.lineage_json),
    execState: row.exec_state,
    deliveryState: row.delivery_state,
    ...(row.input_bundle_id !== null ? { inputBundleId: row.input_bundle_id } : {}),
    ...(row.output_bundle_id !== null ? { outputBundleId: row.output_bundle_id } : {}),
    ...(row.result_summary !== null ? { resultSummary: row.result_summary } : {}),
    ...(row.error_code !== null ? { errorCode: row.error_code } : {}),
    ...(obs !== undefined ? { liveObservation: obs } : {}),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    ...(row.completed_at !== null ? { completedAt: row.completed_at } : {}),
  };
}

export class HubA2AStore {
  constructor(
    private readonly db: DatabaseSync,
    private readonly now: () => number = Date.now,
  ) {
    migrateHubA2A(db);
  }

  private writeTx<T>(fn: () => T): T {
    return observedTransaction(this.db, 'hub-a2a-write', () => fn() as T extends PromiseLike<unknown> ? never : T);
  }

  /**
   * Idempotently creates a prepared task by `dispatchCommandKey`.
   * If a row with the same `dispatchCommandKey` already exists, returns it with `created: false`.
   */
  createPreparedTask(input: CreatePreparedA2ATaskInput): { task: HubA2ATaskRecord; created: boolean } {
    return this.writeTx(() => {
      const existing = this.readTaskByDispatchKey(input.dispatchCommandKey);
      if (existing) {
        return { task: existing, created: false };
      }
      const taskId = input.taskId ?? `a2a_${randomUUID()}`;
      const ts = this.now();
      this.db.prepare(`
        INSERT INTO hub_a2a_tasks (
          task_id, owner_user_id, authority_epoch, project_id, mode, permission_tier,
          parent_hub_session_id, parent_turn_id, parent_tool_call_id, child_hub_session_id,
          child_connection_id, child_runtime, child_env_id, child_slot_id, child_turn_id,
          dispatch_command_key, depth, lineage_json, exec_state, delivery_state,
          input_bundle_id, output_bundle_id, result_summary, error_code, live_observation_json,
          created_at, updated_at, completed_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, 'prepared', ?, ?, NULL, NULL, NULL, ?, ?, ?, NULL)
      `).run(
        taskId,
        input.ownerUserId,
        input.authorityEpoch,
        input.projectId ?? null,
        input.mode,
        input.permissionTier,
        input.parentHubSessionId,
        input.parentTurnId ?? null,
        input.parentToolCallId ?? null,
        input.childHubSessionId ?? null,
        input.childConnectionId,
        input.childRuntime,
        input.childEnvId ?? null,
        input.childSlotId ?? null,
        input.dispatchCommandKey,
        input.depth,
        JSON.stringify(input.lineage),
        input.deliveryState,
        input.inputBundleId ?? null,
        input.liveObservation ? JSON.stringify(input.liveObservation) : null,
        ts,
        ts,
      );
      return { task: this.readTask(taskId)!, created: true };
    });
  }

  readTask(taskId: string): HubA2ATaskRecord | undefined {
    const row = this.db.prepare('SELECT * FROM hub_a2a_tasks WHERE task_id = ?').get(taskId) as DbTaskRow | undefined;
    return row ? rowToTask(row) : undefined;
  }

  readTaskForOwner(ownerUserId: string, taskId: string): HubA2ATaskRecord | undefined {
    const row = this.db.prepare('SELECT * FROM hub_a2a_tasks WHERE owner_user_id = ? AND task_id = ?')
      .get(ownerUserId, taskId) as DbTaskRow | undefined;
    return row ? rowToTask(row) : undefined;
  }

  readTaskByDispatchKey(dispatchCommandKey: string): HubA2ATaskRecord | undefined {
    const row = this.db.prepare('SELECT * FROM hub_a2a_tasks WHERE dispatch_command_key = ?')
      .get(dispatchCommandKey) as DbTaskRow | undefined;
    return row ? rowToTask(row) : undefined;
  }

  listTasksForParent(ownerUserId: string, parentHubSessionId: string, limit = 100): HubA2ATaskRecord[] {
    const rows = this.db.prepare(`
      SELECT * FROM hub_a2a_tasks
      WHERE owner_user_id = ? AND parent_hub_session_id = ?
      ORDER BY created_at DESC
      LIMIT ?
    `).all(ownerUserId, parentHubSessionId, limit) as DbTaskRow[];
    return rows.map(rowToTask);
  }

  countActiveChildrenForParent(ownerUserId: string, parentHubSessionId: string): number {
    const row = this.db.prepare(`
      SELECT COUNT(*) AS cnt FROM hub_a2a_tasks
      WHERE owner_user_id = ? AND parent_hub_session_id = ?
        AND mode = 'subagent'
        AND exec_state IN ('prepared', 'dispatching', 'running', 'waiting_approval', 'outcome_unknown')
    `).get(ownerUserId, parentHubSessionId) as { cnt: number };
    return Number(row?.cnt ?? 0);
  }

  listTasksNeedingReconciliation(limit = 64): HubA2ATaskRecord[] {
    const rows = this.db.prepare(`
      SELECT * FROM hub_a2a_tasks
      WHERE exec_state = 'outcome_unknown'
      ORDER BY updated_at ASC
      LIMIT ?
    `).all(limit) as DbTaskRow[];
    return rows.map(rowToTask);
  }

  listPendingWakeupTasks(limit = 64): HubA2ATaskRecord[] {
    const rows = this.db.prepare(`
      SELECT * FROM hub_a2a_tasks
      WHERE delivery_state = 'wakeup_armed'
        AND exec_state IN ('completed', 'failed', 'interrupted')
      ORDER BY updated_at ASC
      LIMIT ?
    `).all(limit) as DbTaskRow[];
    return rows.map(rowToTask);
  }

  /**
   * Computes the ancestor `hubSessionId` lineage of a session by checking
   * prior A2A tasks where this session was spawned as a child.
   */
  readLineage(ownerUserId: string, hubSessionId: string): string[] {
    const row = this.db.prepare(`
      SELECT lineage_json FROM hub_a2a_tasks
      WHERE owner_user_id = ? AND child_hub_session_id = ? AND mode = 'subagent'
      ORDER BY created_at DESC
      LIMIT 1
    `).get(ownerUserId, hubSessionId) as { lineage_json: string } | undefined;
    if (row) return parseStringArray(row.lineage_json);

    // Also walk hub_session_project_bindings if present (for externally bound children)
    const chain: string[] = [];
    const visited = new Set<string>([hubSessionId]);
    let cursor = hubSessionId;
    for (let i = 0; i < 16; i++) {
      let parentRow: { parent_hub_session_id: string | null } | undefined;
      try {
        parentRow = this.db.prepare(`
          SELECT parent_hub_session_id FROM hub_session_project_bindings
          WHERE owner_user_id = ? AND hub_session_id = ?
        `).get(ownerUserId, cursor) as { parent_hub_session_id: string | null } | undefined;
      } catch {
        break;
      }
      const parent = parentRow?.parent_hub_session_id;
      if (!parent || visited.has(parent)) break;
      visited.add(parent);
      chain.unshift(parent);
      cursor = parent;
    }
    return chain;
  }

  /** Atomic CAS for exec_state transition. */
  transitionExecState(taskId: string, from: A2AExecState, to: A2AExecState): boolean {
    return this.writeTx(() => {
      const result = this.db.prepare(`
        UPDATE hub_a2a_tasks
        SET exec_state = ?, updated_at = ?
        WHERE task_id = ? AND exec_state = ?
      `).run(to, this.now(), taskId, from);
      return Number(result.changes) === 1;
    });
  }

  markDispatchedRunning(
    taskId: string,
    childHubSessionId: string,
    childTurnId?: string,
    observation?: CodexSubagentObservation,
  ): boolean {
    return this.writeTx(() => {
      const result = this.db.prepare(`
        UPDATE hub_a2a_tasks
        SET exec_state = 'running',
            child_hub_session_id = ?,
            child_turn_id = COALESCE(?, child_turn_id),
            live_observation_json = COALESCE(?, live_observation_json),
            updated_at = ?
        WHERE task_id = ? AND exec_state IN ('dispatching', 'outcome_unknown', 'running', 'waiting_approval')
      `).run(
        childHubSessionId,
        childTurnId ?? null,
        observation ? JSON.stringify(observation) : null,
        this.now(),
        taskId,
      );
      return Number(result.changes) === 1;
    });
  }

  markWaitingApproval(taskId: string, observation?: CodexSubagentObservation): boolean {
    return this.writeTx(() => {
      const result = this.db.prepare(`
        UPDATE hub_a2a_tasks
        SET exec_state = 'waiting_approval',
            live_observation_json = COALESCE(?, live_observation_json),
            updated_at = ?
        WHERE task_id = ? AND exec_state IN ('running', 'waiting_approval')
      `).run(observation ? JSON.stringify(observation) : null, this.now(), taskId);
      return Number(result.changes) === 1;
    });
  }

  updateLiveObservation(taskId: string, observation: CodexSubagentObservation): boolean {
    return this.writeTx(() => {
      const result = this.db.prepare(`
        UPDATE hub_a2a_tasks
        SET live_observation_json = ?, updated_at = ?
        WHERE task_id = ?
      `).run(JSON.stringify(observation), this.now(), taskId);
      return Number(result.changes) === 1;
    });
  }

  recordTerminalOutcome(
    taskId: string,
    outcome: 'completed' | 'failed' | 'interrupted',
    resultSummary?: string,
    outputBundleId?: string,
    errorCode?: string,
    observation?: CodexSubagentObservation,
  ): boolean {
    return this.writeTx(() => {
      const ts = this.now();
      const result = this.db.prepare(`
        UPDATE hub_a2a_tasks
        SET exec_state = ?,
            result_summary = COALESCE(?, result_summary),
            output_bundle_id = COALESCE(?, output_bundle_id),
            error_code = COALESCE(?, error_code),
            live_observation_json = COALESCE(?, live_observation_json),
            updated_at = ?,
            completed_at = COALESCE(completed_at, ?)
        WHERE task_id = ?
          AND exec_state NOT IN ('completed', 'failed', 'interrupted')
      `).run(
        outcome,
        resultSummary ?? null,
        outputBundleId ?? null,
        errorCode ?? null,
        observation ? JSON.stringify(observation) : null,
        ts,
        ts,
        taskId,
      );
      return Number(result.changes) === 1;
    });
  }

  markFailed(taskId: string, errorCode: string, summary?: string): boolean {
    return this.recordTerminalOutcome(taskId, 'failed', summary, undefined, errorCode);
  }

  /** Atomic CAS for dual-mode delivery state transition. */
  casDeliveryState(taskId: string, from: A2ADeliveryState, to: A2ADeliveryState): boolean {
    return this.writeTx(() => {
      const result = this.db.prepare(`
        UPDATE hub_a2a_tasks
        SET delivery_state = ?, updated_at = ?
        WHERE task_id = ? AND delivery_state = ?
      `).run(to, this.now(), taskId, from);
      return Number(result.changes) === 1;
    });
  }

  /**
   * Returns a map of `parentToolCallId -> CodexSubagentObservation` for overlaying
   * onto parent session tool anchor messages during projection.
   */
  readObservationsByToolCallId(ownerUserId: string, parentHubSessionId: string): Map<string, CodexSubagentObservation> {
    const rows = this.db.prepare(`
      SELECT parent_tool_call_id, live_observation_json
      FROM hub_a2a_tasks
      WHERE owner_user_id = ? AND parent_hub_session_id = ?
        AND parent_tool_call_id IS NOT NULL
        AND live_observation_json IS NOT NULL
      ORDER BY updated_at ASC
    `).all(ownerUserId, parentHubSessionId) as Array<{ parent_tool_call_id: string; live_observation_json: string }>;
    const map = new Map<string, CodexSubagentObservation>();
    for (const row of rows) {
      const parsed = parseObservation(row.live_observation_json);
      if (parsed) map.set(row.parent_tool_call_id, parsed);
    }
    return map;
  }

  listActiveRunningTasks(limit = 64): HubA2ATaskRecord[] {
    const rows = this.db.prepare(`
      SELECT * FROM hub_a2a_tasks
      WHERE mode = 'subagent'
        AND exec_state IN ('running', 'waiting_approval')
      ORDER BY updated_at ASC
      LIMIT ?
    `).all(limit) as DbTaskRow[];
    return rows.map(rowToTask);
  }
}

export interface HubA2AStoreLike {
  createPreparedTask(input: CreatePreparedA2ATaskInput): { task: HubA2ATaskRecord; created: boolean };
  readTask(taskId: string): HubA2ATaskRecord | undefined;
  readTaskForOwner(ownerUserId: string, taskId: string): HubA2ATaskRecord | undefined;
  readTaskByDispatchKey(dispatchCommandKey: string): HubA2ATaskRecord | undefined;
  listTasksForParent(ownerUserId: string, parentHubSessionId: string, limit?: number): HubA2ATaskRecord[];
  countActiveChildrenForParent(ownerUserId: string, parentHubSessionId: string): number;
  listTasksNeedingReconciliation(limit?: number): HubA2ATaskRecord[];
  listPendingWakeupTasks(limit?: number): HubA2ATaskRecord[];
  listActiveRunningTasks?(limit?: number): HubA2ATaskRecord[];
  readLineage(ownerUserId: string, hubSessionId: string): string[];
  transitionExecState(taskId: string, from: A2AExecState, to: A2AExecState): boolean;
  markDispatchedRunning(
    taskId: string,
    childHubSessionId: string,
    childTurnId?: string,
    observation?: CodexSubagentObservation,
  ): boolean;
  markWaitingApproval(taskId: string, observation?: CodexSubagentObservation): boolean;
  updateLiveObservation(taskId: string, observation: CodexSubagentObservation): boolean;
  recordTerminalOutcome(
    taskId: string,
    outcome: 'completed' | 'failed' | 'interrupted',
    resultSummary?: string,
    outputBundleId?: string,
    errorCode?: string,
    observation?: CodexSubagentObservation,
  ): boolean;
  markFailed(taskId: string, errorCode: string, summary?: string): boolean;
  casDeliveryState(taskId: string, from: A2ADeliveryState, to: A2ADeliveryState): boolean;
  readObservationsByToolCallId(ownerUserId: string, parentHubSessionId: string): Map<string, CodexSubagentObservation>;
}

export function resolveA2ASnapshotFile(hubDatabaseFile?: string): string | undefined {
  if (!hubDatabaseFile || hubDatabaseFile === ':memory:') return undefined;
  return hubDatabaseFile.endsWith('.sqlite')
    ? `${hubDatabaseFile.slice(0, -'.sqlite'.length)}-a2a.json`
    : `${hubDatabaseFile}-a2a.json`;
}

type PersistedA2ASnapshot = {
  version: 1;
  tasks: HubA2ATaskRecord[];
};

/**
 * Worker-safe async Hub A2A store backed by atomic rename snapshots so
 * `routes/hub-async.ts` never opens a second synchronous SQLite writer root.
 */
export class AsyncHubA2AStore implements HubA2AStoreLike {
  private tasks = new Map<string, HubA2ATaskRecord>();
  private byDispatchKey = new Map<string, string>();

  constructor(
    private readonly snapshotFile?: string,
    private readonly now: () => number = Date.now,
    private readonly readParentFromBindings?: (ownerUserId: string, hubSessionId: string) => string | undefined,
  ) {
    this.load();
  }

  private load(): void {
    if (!this.snapshotFile || !existsSync(this.snapshotFile)) return;
    try {
      const parsed = JSON.parse(readFileSync(this.snapshotFile, 'utf8')) as Partial<PersistedA2ASnapshot>;
      if (Array.isArray(parsed?.tasks)) {
        for (const t of parsed.tasks) {
          if (t && typeof t.taskId === 'string' && typeof t.dispatchCommandKey === 'string') {
            this.tasks.set(t.taskId, t);
            this.byDispatchKey.set(t.dispatchCommandKey, t.taskId);
          }
        }
      }
    } catch {
      this.tasks.clear();
      this.byDispatchKey.clear();
    }
  }

  private persist(): void {
    if (!this.snapshotFile) return;
    try {
      mkdirSync(dirname(this.snapshotFile), { recursive: true, mode: 0o700 });
      const tmp = `${this.snapshotFile}.${randomUUID()}.tmp`;
      const payload: PersistedA2ASnapshot = { version: 1, tasks: [...this.tasks.values()].slice(-1024) };
      writeFileSync(tmp, JSON.stringify(payload, null, 2), { mode: 0o600 });
      durableRenameSync(tmp, this.snapshotFile);
    } catch {
      /* Best-effort snapshot write */
    }
  }

  createPreparedTask(input: CreatePreparedA2ATaskInput): { task: HubA2ATaskRecord; created: boolean } {
    const existing = this.readTaskByDispatchKey(input.dispatchCommandKey);
    if (existing) return { task: existing, created: false };
    const taskId = input.taskId ?? `a2a_${randomUUID()}`;
    const ts = this.now();
    const task: HubA2ATaskRecord = {
      taskId,
      ownerUserId: input.ownerUserId,
      authorityEpoch: input.authorityEpoch,
      ...(input.projectId ? { projectId: input.projectId } : {}),
      mode: input.mode,
      permissionTier: input.permissionTier,
      parentHubSessionId: input.parentHubSessionId,
      ...(input.parentTurnId ? { parentTurnId: input.parentTurnId } : {}),
      ...(input.parentToolCallId ? { parentToolCallId: input.parentToolCallId } : {}),
      ...(input.childHubSessionId ? { childHubSessionId: input.childHubSessionId } : {}),
      childConnectionId: input.childConnectionId,
      childRuntime: input.childRuntime,
      ...(input.childEnvId ? { childEnvId: input.childEnvId } : {}),
      ...(input.childSlotId ? { childSlotId: input.childSlotId } : {}),
      dispatchCommandKey: input.dispatchCommandKey,
      depth: input.depth,
      lineage: [...input.lineage],
      execState: 'prepared',
      deliveryState: input.deliveryState,
      ...(input.inputBundleId ? { inputBundleId: input.inputBundleId } : {}),
      ...(input.liveObservation ? { liveObservation: input.liveObservation } : {}),
      createdAt: ts,
      updatedAt: ts,
    };
    this.tasks.set(taskId, task);
    this.byDispatchKey.set(input.dispatchCommandKey, taskId);
    this.persist();
    return { task, created: true };
  }

  readTask(taskId: string): HubA2ATaskRecord | undefined {
    return this.tasks.get(taskId);
  }

  readTaskForOwner(ownerUserId: string, taskId: string): HubA2ATaskRecord | undefined {
    const t = this.tasks.get(taskId);
    return t && t.ownerUserId === ownerUserId ? t : undefined;
  }

  readTaskByDispatchKey(dispatchCommandKey: string): HubA2ATaskRecord | undefined {
    const id = this.byDispatchKey.get(dispatchCommandKey);
    return id ? this.tasks.get(id) : undefined;
  }

  listTasksForParent(ownerUserId: string, parentHubSessionId: string, limit = 100): HubA2ATaskRecord[] {
    return [...this.tasks.values()]
      .filter(t => t.ownerUserId === ownerUserId && t.parentHubSessionId === parentHubSessionId)
      .sort((a, b) => b.createdAt - a.createdAt)
      .slice(0, limit);
  }

  countActiveChildrenForParent(ownerUserId: string, parentHubSessionId: string): number {
    const active = new Set<A2AExecState>(['prepared', 'dispatching', 'running', 'waiting_approval', 'outcome_unknown']);
    return [...this.tasks.values()].filter(
      t => t.ownerUserId === ownerUserId && t.parentHubSessionId === parentHubSessionId && t.mode === 'subagent' && active.has(t.execState),
    ).length;
  }

  listTasksNeedingReconciliation(limit = 64): HubA2ATaskRecord[] {
    return [...this.tasks.values()]
      .filter(t => t.execState === 'outcome_unknown')
      .sort((a, b) => a.updatedAt - b.updatedAt)
      .slice(0, limit);
  }

  listPendingWakeupTasks(limit = 64): HubA2ATaskRecord[] {
    const terminal = new Set<A2AExecState>(['completed', 'failed', 'interrupted']);
    return [...this.tasks.values()]
      .filter(t => t.deliveryState === 'wakeup_armed' && terminal.has(t.execState))
      .sort((a, b) => a.updatedAt - b.updatedAt)
      .slice(0, limit);
  }

  listActiveRunningTasks(limit = 64): HubA2ATaskRecord[] {
    return [...this.tasks.values()]
      .filter(t => t.mode === 'subagent' && (t.execState === 'running' || t.execState === 'waiting_approval'))
      .sort((a, b) => a.updatedAt - b.updatedAt)
      .slice(0, limit);
  }

  readLineage(ownerUserId: string, hubSessionId: string): string[] {
    const spawned = [...this.tasks.values()]
      .filter(t => t.ownerUserId === ownerUserId && t.childHubSessionId === hubSessionId && t.mode === 'subagent')
      .sort((a, b) => b.createdAt - a.createdAt)[0];
    if (spawned) return [...spawned.lineage];
    if (!this.readParentFromBindings) return [];
    const chain: string[] = [];
    const visited = new Set<string>([hubSessionId]);
    let cursor = hubSessionId;
    for (let i = 0; i < 16; i++) {
      const parent = this.readParentFromBindings(ownerUserId, cursor);
      if (!parent || visited.has(parent)) break;
      visited.add(parent);
      chain.unshift(parent);
      cursor = parent;
    }
    return chain;
  }

  transitionExecState(taskId: string, from: A2AExecState, to: A2AExecState): boolean {
    const t = this.tasks.get(taskId);
    if (!t || t.execState !== from) return false;
    this.tasks.set(taskId, { ...t, execState: to, updatedAt: this.now() });
    this.persist();
    return true;
  }

  markDispatchedRunning(
    taskId: string,
    childHubSessionId: string,
    childTurnId?: string,
    observation?: CodexSubagentObservation,
  ): boolean {
    const t = this.tasks.get(taskId);
    if (!t || !['dispatching', 'outcome_unknown', 'running', 'waiting_approval'].includes(t.execState)) return false;
    this.tasks.set(taskId, {
      ...t,
      execState: 'running',
      childHubSessionId,
      ...(childTurnId ? { childTurnId } : {}),
      ...(observation ? { liveObservation: observation } : {}),
      updatedAt: this.now(),
    });
    this.persist();
    return true;
  }

  markWaitingApproval(taskId: string, observation?: CodexSubagentObservation): boolean {
    const t = this.tasks.get(taskId);
    if (!t || !['running', 'waiting_approval'].includes(t.execState)) return false;
    this.tasks.set(taskId, {
      ...t,
      execState: 'waiting_approval',
      ...(observation ? { liveObservation: observation } : {}),
      updatedAt: this.now(),
    });
    this.persist();
    return true;
  }

  updateLiveObservation(taskId: string, observation: CodexSubagentObservation): boolean {
    const t = this.tasks.get(taskId);
    if (!t) return false;
    this.tasks.set(taskId, { ...t, liveObservation: observation, updatedAt: this.now() });
    this.persist();
    return true;
  }

  recordTerminalOutcome(
    taskId: string,
    outcome: 'completed' | 'failed' | 'interrupted',
    resultSummary?: string,
    outputBundleId?: string,
    errorCode?: string,
    observation?: CodexSubagentObservation,
  ): boolean {
    const t = this.tasks.get(taskId);
    if (!t || ['completed', 'failed', 'interrupted'].includes(t.execState)) return false;
    const ts = this.now();
    this.tasks.set(taskId, {
      ...t,
      execState: outcome,
      ...(resultSummary !== undefined ? { resultSummary } : {}),
      ...(outputBundleId !== undefined ? { outputBundleId } : {}),
      ...(errorCode !== undefined ? { errorCode } : {}),
      ...(observation !== undefined ? { liveObservation: observation } : {}),
      updatedAt: ts,
      completedAt: t.completedAt ?? ts,
    });
    this.persist();
    return true;
  }

  markFailed(taskId: string, errorCode: string, summary?: string): boolean {
    return this.recordTerminalOutcome(taskId, 'failed', summary, undefined, errorCode);
  }

  casDeliveryState(taskId: string, from: A2ADeliveryState, to: A2ADeliveryState): boolean {
    const t = this.tasks.get(taskId);
    if (!t || t.deliveryState !== from) return false;
    this.tasks.set(taskId, { ...t, deliveryState: to, updatedAt: this.now() });
    this.persist();
    return true;
  }

  readObservationsByToolCallId(ownerUserId: string, parentHubSessionId: string): Map<string, CodexSubagentObservation> {
    const rows = [...this.tasks.values()]
      .filter(t => t.ownerUserId === ownerUserId && t.parentHubSessionId === parentHubSessionId && t.parentToolCallId && t.liveObservation)
      .sort((a, b) => a.updatedAt - b.updatedAt);
    const map = new Map<string, CodexSubagentObservation>();
    for (const r of rows) {
      map.set(r.parentToolCallId!, r.liveObservation!);
    }
    return map;
  }
}
