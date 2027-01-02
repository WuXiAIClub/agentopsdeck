import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { durableRenameSync } from '../utils/durable-rename.js';
import {
  formatProjectTopologyContext,
  validA2APermissionTier,
  validHostPlatform,
  validProjectCreateInput,
  validProjectEnvId,
  validProjectEnvironmentInput,
  validProjectPatchInput,
  validProjectSessionKind,
  validProjectSlotId,
  validProjectSlotInput,
  validSessionProjectBindingInput,
  type A2APermissionTier,
  type HostPlatform,
  type ProjectA2APolicy,
  type ProjectCreateInput,
  type ProjectEnvironment,
  type ProjectEnvironmentInput,
  type ProjectPatchInput,
  type ProjectSessionKind,
  type ProjectSlot,
  type ProjectSlotInput,
  type SessionProjectBinding,
  type SessionProjectBindingInput,
  type WorkspaceProject,
} from '@agentopsdeck/shared';
import { observedTransaction } from '../storage/observed-transaction.js';

const CTRL_RE = /[\x00-\x1f\x7f]/;

export class HubProjectError extends Error {
  constructor(
    readonly code: string,
    readonly status: 400 | 404 | 409,
    message?: string,
  ) {
    super(message ?? code);
    this.name = 'HubProjectError';
  }
}

export type ResolvedSessionWorkspace = {
  binding: SessionProjectBinding;
  project: WorkspaceProject;
  environment?: ProjectEnvironment;
  primarySlot?: ProjectSlot;
  cwd?: string;
  companionDirectories: string[];
  topologyContext: string;
};

export type ProjectFileRoot = {
  projectId: string;
  envId: string;
  envLabel: string;
  connectionId: string;
  platform: HostPlatform;
  slotId: string;
  slotLabel: string;
  path: string;
  isPrimary: boolean;
  readOnly: boolean;
  logicalUri: string;
};

type ProjectRow = {
  project_id: string;
  owner_user_id: string;
  slug: string;
  name: string;
  description: string;
  default_env_id: string | null;
  default_slot_id: string;
  shared_notebook_id: string | null;
  a2a_policy_json: string;
  revision: number;
  created_at: number;
  updated_at: number;
};

type SlotRow = {
  project_id: string;
  slot_id: string;
  label: string;
  is_primary: number;
  read_only: number;
  git_remote: string | null;
  sort_order: number;
};

type EnvironmentRow = {
  project_id: string;
  env_id: string;
  connection_id: string;
  label: string;
  platform: string;
  role_tag: string;
  default_runtime: string | null;
  allowed_runtimes_json: string;
  slot_paths_json: string;
  max_permission_tier: string;
  updated_at: number;
};

type BindingRow = {
  owner_user_id: string;
  hub_session_id: string;
  project_id: string | null;
  env_id: string | null;
  primary_slot_id: string | null;
  session_kind: string;
  parent_hub_session_id: string | null;
  origin_a2a_task_id: string | null;
  handed_over_from: string | null;
  handed_over_to: string | null;
  created_at: number;
  updated_at: number;
};

export function migrateHubProjects(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS hub_projects (
      project_id TEXT PRIMARY KEY,
      owner_user_id TEXT NOT NULL,
      slug TEXT NOT NULL,
      name TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      default_env_id TEXT,
      default_slot_id TEXT NOT NULL DEFAULT 'main',
      shared_notebook_id TEXT,
      a2a_policy_json TEXT NOT NULL DEFAULT '{}',
      revision INTEGER NOT NULL DEFAULT 1,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      UNIQUE(owner_user_id, slug)
    );

    CREATE TABLE IF NOT EXISTS hub_project_slots (
      project_id TEXT NOT NULL,
      slot_id TEXT NOT NULL,
      label TEXT NOT NULL,
      is_primary INTEGER NOT NULL DEFAULT 0,
      read_only INTEGER NOT NULL DEFAULT 0,
      git_remote TEXT,
      sort_order INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (project_id, slot_id),
      FOREIGN KEY (project_id) REFERENCES hub_projects(project_id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS hub_project_environments (
      project_id TEXT NOT NULL,
      env_id TEXT NOT NULL,
      connection_id TEXT NOT NULL,
      label TEXT NOT NULL,
      platform TEXT NOT NULL,
      role_tag TEXT NOT NULL DEFAULT 'dev',
      default_runtime TEXT,
      allowed_runtimes_json TEXT NOT NULL DEFAULT '[]',
      slot_paths_json TEXT NOT NULL DEFAULT '{}',
      max_permission_tier TEXT NOT NULL DEFAULT 'workspace-auto',
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (project_id, env_id),
      FOREIGN KEY (project_id) REFERENCES hub_projects(project_id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS hub_session_project_bindings (
      owner_user_id TEXT NOT NULL,
      hub_session_id TEXT NOT NULL,
      project_id TEXT,
      env_id TEXT,
      primary_slot_id TEXT,
      session_kind TEXT NOT NULL DEFAULT 'standard',
      parent_hub_session_id TEXT,
      origin_a2a_task_id TEXT,
      handed_over_from TEXT,
      handed_over_to TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (owner_user_id, hub_session_id)
    );

    CREATE INDEX IF NOT EXISTS idx_hub_session_bindings_project
      ON hub_session_project_bindings(owner_user_id, project_id);

    CREATE INDEX IF NOT EXISTS idx_hub_session_bindings_parent
      ON hub_session_project_bindings(owner_user_id, parent_hub_session_id);
  `);
}

function safeJsonParse<T>(raw: string, fallback: T): T {
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function validHubSessionId(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0 && value.length <= 256 && !CTRL_RE.test(value);
}

function hydrateSlot(row: SlotRow): ProjectSlot {
  return {
    projectId: row.project_id,
    slotId: row.slot_id,
    label: row.label,
    isPrimary: row.is_primary !== 0,
    readOnly: row.read_only !== 0,
    ...(row.git_remote !== null ? { gitRemote: row.git_remote } : {}),
    sortOrder: row.sort_order,
  };
}

function hydrateEnvironment(row: EnvironmentRow): ProjectEnvironment {
  const platform: HostPlatform = validHostPlatform(row.platform) ? row.platform : 'linux';
  const maxPermissionTier: A2APermissionTier = validA2APermissionTier(row.max_permission_tier)
    ? row.max_permission_tier
    : 'workspace-auto';
  const allowedRuntimes = safeJsonParse<unknown>(row.allowed_runtimes_json, []);
  const slotPathsRaw = safeJsonParse<unknown>(row.slot_paths_json, {});
  const slotPaths: Record<string, string> = {};
  if (slotPathsRaw && typeof slotPathsRaw === 'object' && !Array.isArray(slotPathsRaw)) {
    for (const [k, v] of Object.entries(slotPathsRaw as Record<string, unknown>)) {
      if (typeof v === 'string') slotPaths[k] = v;
    }
  }
  return {
    projectId: row.project_id,
    envId: row.env_id,
    connectionId: row.connection_id,
    label: row.label,
    platform,
    roleTag: row.role_tag,
    ...(row.default_runtime !== null ? { defaultRuntime: row.default_runtime } : {}),
    allowedRuntimes: Array.isArray(allowedRuntimes)
      ? allowedRuntimes.filter((r): r is string => typeof r === 'string')
      : [],
    slotPaths,
    maxPermissionTier,
    updatedAt: row.updated_at,
  };
}

function hydrateBinding(row: BindingRow): SessionProjectBinding {
  const sessionKind: ProjectSessionKind = validProjectSessionKind(row.session_kind)
    ? row.session_kind
    : 'standard';
  return {
    ownerUserId: row.owner_user_id,
    hubSessionId: row.hub_session_id,
    ...(row.project_id !== null ? { projectId: row.project_id } : {}),
    ...(row.env_id !== null ? { envId: row.env_id } : {}),
    ...(row.primary_slot_id !== null ? { primarySlotId: row.primary_slot_id } : {}),
    sessionKind,
    ...(row.parent_hub_session_id !== null ? { parentHubSessionId: row.parent_hub_session_id } : {}),
    ...(row.origin_a2a_task_id !== null ? { originA2ATaskId: row.origin_a2a_task_id } : {}),
    ...(row.handed_over_from !== null ? { handedOverFrom: row.handed_over_from } : {}),
    ...(row.handed_over_to !== null ? { handedOverTo: row.handed_over_to } : {}),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function isUniqueConstraintError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return message.includes('UNIQUE constraint failed');
}

export class HubProjectsStore {
  constructor(
    private readonly db: DatabaseSync,
    private readonly now: () => number = Date.now,
  ) {
    this.db.exec('PRAGMA foreign_keys = ON');
    migrateHubProjects(db);
  }

  private writeTx<T>(fn: () => T): T {
    return observedTransaction(this.db, 'hub-project-write', () => fn() as T extends PromiseLike<unknown> ? never : T);
  }

  private hydrateProject(row: ProjectRow): WorkspaceProject {
    const slotRows = this.db.prepare(`
      SELECT project_id, slot_id, label, is_primary, read_only, git_remote, sort_order
      FROM hub_project_slots
      WHERE project_id = ?
      ORDER BY sort_order ASC, slot_id ASC
    `).all(row.project_id) as SlotRow[];

    const envRows = this.db.prepare(`
      SELECT project_id, env_id, connection_id, label, platform, role_tag,
             default_runtime, allowed_runtimes_json, slot_paths_json, max_permission_tier, updated_at
      FROM hub_project_environments
      WHERE project_id = ?
      ORDER BY env_id ASC
    `).all(row.project_id) as EnvironmentRow[];

    const a2aPolicy = safeJsonParse<ProjectA2APolicy>(row.a2a_policy_json, {});

    return {
      projectId: row.project_id,
      ownerUserId: row.owner_user_id,
      slug: row.slug,
      name: row.name,
      description: row.description,
      ...(row.default_env_id !== null ? { defaultEnvId: row.default_env_id } : {}),
      defaultSlotId: row.default_slot_id,
      ...(row.shared_notebook_id !== null ? { sharedNotebookId: row.shared_notebook_id } : {}),
      a2aPolicy: a2aPolicy && typeof a2aPolicy === 'object' && !Array.isArray(a2aPolicy) ? a2aPolicy : {},
      revision: row.revision,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      slots: slotRows.map(hydrateSlot),
      environments: envRows.map(hydrateEnvironment),
    };
  }

  private insertSlots(projectId: string, slots: ProjectSlotInput[]): void {
    const stmt = this.db.prepare(`
      INSERT INTO hub_project_slots (project_id, slot_id, label, is_primary, read_only, git_remote, sort_order)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `);
    slots.forEach((slot, index) => {
      stmt.run(
        projectId,
        slot.slotId,
        slot.label,
        slot.isPrimary ? 1 : 0,
        slot.readOnly ? 1 : 0,
        slot.gitRemote ?? null,
        slot.sortOrder ?? index,
      );
    });
  }

  private insertEnvironments(projectId: string, environments: ProjectEnvironmentInput[], timestamp: number): void {
    const stmt = this.db.prepare(`
      INSERT INTO hub_project_environments (
        project_id, env_id, connection_id, label, platform, role_tag,
        default_runtime, allowed_runtimes_json, slot_paths_json, max_permission_tier, updated_at
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    for (const env of environments) {
      stmt.run(
        projectId,
        env.envId,
        env.connectionId,
        env.label,
        env.platform,
        env.roleTag ?? 'dev',
        env.defaultRuntime ?? null,
        JSON.stringify(env.allowedRuntimes ?? []),
        JSON.stringify(env.slotPaths),
        env.maxPermissionTier ?? 'workspace-auto',
        timestamp,
      );
    }
  }

  private bumpProjectRevision(ownerUserId: string, projectId: string, timestamp: number): void {
    this.db.prepare(`
      UPDATE hub_projects
      SET revision = revision + 1, updated_at = ?
      WHERE owner_user_id = ? AND project_id = ?
    `).run(timestamp, ownerUserId, projectId);
  }

  listProjects(ownerUserId: string): WorkspaceProject[] {
    const rows = this.db.prepare(`
      SELECT project_id, owner_user_id, slug, name, description, default_env_id,
             default_slot_id, shared_notebook_id, a2a_policy_json, revision, created_at, updated_at
      FROM hub_projects
      WHERE owner_user_id = ?
      ORDER BY updated_at DESC, slug ASC
    `).all(ownerUserId) as ProjectRow[];
    return rows.map(row => this.hydrateProject(row));
  }

  getProject(ownerUserId: string, projectId: string): WorkspaceProject | undefined {
    const row = this.db.prepare(`
      SELECT project_id, owner_user_id, slug, name, description, default_env_id,
             default_slot_id, shared_notebook_id, a2a_policy_json, revision, created_at, updated_at
      FROM hub_projects
      WHERE owner_user_id = ? AND project_id = ?
    `).get(ownerUserId, projectId) as ProjectRow | undefined;
    return row ? this.hydrateProject(row) : undefined;
  }

  getProjectBySlug(ownerUserId: string, slug: string): WorkspaceProject | undefined {
    const row = this.db.prepare(`
      SELECT project_id, owner_user_id, slug, name, description, default_env_id,
             default_slot_id, shared_notebook_id, a2a_policy_json, revision, created_at, updated_at
      FROM hub_projects
      WHERE owner_user_id = ? AND slug = ?
    `).get(ownerUserId, slug) as ProjectRow | undefined;
    return row ? this.hydrateProject(row) : undefined;
  }

  createProject(ownerUserId: string, input: ProjectCreateInput): WorkspaceProject {
    if (!validProjectCreateInput(input)) {
      throw new HubProjectError('invalid_project_input', 400);
    }

    const existing = this.getProjectBySlug(ownerUserId, input.slug);
    if (existing) {
      throw new HubProjectError('project_slug_conflict', 409);
    }

    const slots: ProjectSlotInput[] = input.slots && input.slots.length > 0
      ? input.slots.map((s, idx) => ({ ...s, sortOrder: s.sortOrder ?? idx }))
      : [{
        slotId: input.defaultSlotId ?? 'main',
        label: 'Main',
        isPrimary: true,
        readOnly: false,
        sortOrder: 0,
      }];

    let defaultSlotId = input.defaultSlotId;
    if (!defaultSlotId || !slots.some(s => s.slotId === defaultSlotId)) {
      defaultSlotId = slots.find(s => s.isPrimary)?.slotId ?? slots[0]!.slotId;
    }

    const projectId = `proj_${randomUUID()}`;
    const ts = this.now();
    const environments = input.environments ?? [];

    try {
      this.writeTx(() => {
        this.db.prepare(`
          INSERT INTO hub_projects (
            project_id, owner_user_id, slug, name, description, default_env_id,
            default_slot_id, shared_notebook_id, a2a_policy_json, revision, created_at, updated_at
          )
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)
        `).run(
          projectId,
          ownerUserId,
          input.slug,
          input.name.trim(),
          input.description ?? '',
          input.defaultEnvId ?? null,
          defaultSlotId,
          input.sharedNotebookId ?? null,
          JSON.stringify(input.a2aPolicy ?? {}),
          ts,
          ts,
        );
        this.insertSlots(projectId, slots);
        if (environments.length > 0) {
          this.insertEnvironments(projectId, environments, ts);
        }
      });
    } catch (error) {
      if (isUniqueConstraintError(error)) {
        throw new HubProjectError('project_slug_conflict', 409);
      }
      throw error;
    }

    return this.getProject(ownerUserId, projectId)!;
  }

  updateProject(ownerUserId: string, projectId: string, patch: ProjectPatchInput): WorkspaceProject {
    if (!validProjectPatchInput(patch)) {
      throw new HubProjectError('invalid_project_input', 400);
    }

    const existing = this.getProject(ownerUserId, projectId);
    if (!existing) {
      throw new HubProjectError('project_not_found', 404);
    }

    if (patch.expectedRevision !== undefined && existing.revision !== patch.expectedRevision) {
      throw new HubProjectError('project_revision_conflict', 409);
    }

    if (patch.slug !== undefined && patch.slug !== existing.slug) {
      const collision = this.getProjectBySlug(ownerUserId, patch.slug);
      if (collision && collision.projectId !== projectId) {
        throw new HubProjectError('project_slug_conflict', 409);
      }
    }

    const ts = this.now();
    const nextSlug = patch.slug ?? existing.slug;
    const nextName = patch.name !== undefined ? patch.name.trim() : existing.name;
    const nextDescription = patch.description ?? existing.description;
    const nextDefaultEnvId = patch.defaultEnvId === undefined ? (existing.defaultEnvId ?? null) : patch.defaultEnvId;
    const nextDefaultSlotId = patch.defaultSlotId ?? existing.defaultSlotId;
    const nextSharedNotebookId = patch.sharedNotebookId === undefined
      ? (existing.sharedNotebookId ?? null)
      : patch.sharedNotebookId;
    const nextA2APolicy = patch.a2aPolicy ?? existing.a2aPolicy;

    try {
      this.writeTx(() => {
        this.db.prepare(`
          UPDATE hub_projects
          SET slug = ?, name = ?, description = ?, default_env_id = ?, default_slot_id = ?,
              shared_notebook_id = ?, a2a_policy_json = ?, revision = revision + 1, updated_at = ?
          WHERE owner_user_id = ? AND project_id = ?
        `).run(
          nextSlug,
          nextName,
          nextDescription,
          nextDefaultEnvId,
          nextDefaultSlotId,
          nextSharedNotebookId,
          JSON.stringify(nextA2APolicy),
          ts,
          ownerUserId,
          projectId,
        );

        if (patch.slots !== undefined) {
          this.db.prepare('DELETE FROM hub_project_slots WHERE project_id = ?').run(projectId);
          if (patch.slots.length > 0) {
            this.insertSlots(projectId, patch.slots);
          }
        }

        if (patch.environments !== undefined) {
          this.db.prepare('DELETE FROM hub_project_environments WHERE project_id = ?').run(projectId);
          if (patch.environments.length > 0) {
            this.insertEnvironments(projectId, patch.environments, ts);
          }
        }
      });
    } catch (error) {
      if (isUniqueConstraintError(error)) {
        throw new HubProjectError('project_slug_conflict', 409);
      }
      throw error;
    }

    return this.getProject(ownerUserId, projectId)!;
  }

  deleteProject(ownerUserId: string, projectId: string): boolean {
    const ts = this.now();
    return this.writeTx(() => {
      const result = this.db.prepare(`
        DELETE FROM hub_projects
        WHERE owner_user_id = ? AND project_id = ?
      `).run(ownerUserId, projectId);

      if (Number(result.changes) === 0) return false;

      this.db.prepare(`
        UPDATE hub_session_project_bindings
        SET project_id = NULL, env_id = NULL, primary_slot_id = NULL, updated_at = ?
        WHERE owner_user_id = ? AND project_id = ?
      `).run(ts, ownerUserId, projectId);

      return true;
    });
  }

  upsertSlot(ownerUserId: string, projectId: string, slot: ProjectSlotInput): WorkspaceProject {
    if (!validProjectSlotInput(slot)) {
      throw new HubProjectError('invalid_project_input', 400);
    }

    const existing = this.getProject(ownerUserId, projectId);
    if (!existing) {
      throw new HubProjectError('project_not_found', 404);
    }

    const ts = this.now();
    const existingSlot = existing.slots.find(s => s.slotId === slot.slotId);
    const sortOrder = slot.sortOrder ?? existingSlot?.sortOrder ?? existing.slots.length;

    this.writeTx(() => {
      this.db.prepare(`
        INSERT INTO hub_project_slots (project_id, slot_id, label, is_primary, read_only, git_remote, sort_order)
        VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(project_id, slot_id) DO UPDATE SET
          label = excluded.label,
          is_primary = excluded.is_primary,
          read_only = excluded.read_only,
          git_remote = excluded.git_remote,
          sort_order = excluded.sort_order
      `).run(
        projectId,
        slot.slotId,
        slot.label,
        slot.isPrimary ? 1 : 0,
        slot.readOnly ? 1 : 0,
        slot.gitRemote ?? null,
        sortOrder,
      );
      this.bumpProjectRevision(ownerUserId, projectId, ts);
    });

    return this.getProject(ownerUserId, projectId)!;
  }

  deleteSlot(ownerUserId: string, projectId: string, slotId: string): WorkspaceProject {
    if (!validProjectSlotId(slotId)) {
      throw new HubProjectError('invalid_project_input', 400);
    }

    const existing = this.getProject(ownerUserId, projectId);
    if (!existing) {
      throw new HubProjectError('project_not_found', 404);
    }

    if (!existing.slots.some(s => s.slotId === slotId)) {
      throw new HubProjectError('project_slot_not_found', 404);
    }

    if (existing.slots.length <= 1) {
      throw new HubProjectError('cannot_delete_last_slot', 400);
    }

    const ts = this.now();
    const remaining = existing.slots.filter(s => s.slotId !== slotId);
    const nextDefaultSlotId = existing.defaultSlotId === slotId
      ? (remaining.find(s => s.isPrimary)?.slotId ?? remaining[0]!.slotId)
      : existing.defaultSlotId;

    this.writeTx(() => {
      this.db.prepare(`
        DELETE FROM hub_project_slots
        WHERE project_id = ? AND slot_id = ?
      `).run(projectId, slotId);

      this.db.prepare(`
        UPDATE hub_projects
        SET default_slot_id = ?, revision = revision + 1, updated_at = ?
        WHERE owner_user_id = ? AND project_id = ?
      `).run(nextDefaultSlotId, ts, ownerUserId, projectId);
    });

    return this.getProject(ownerUserId, projectId)!;
  }

  upsertEnvironment(ownerUserId: string, projectId: string, env: ProjectEnvironmentInput): WorkspaceProject {
    if (!validProjectEnvironmentInput(env)) {
      throw new HubProjectError('invalid_project_input', 400);
    }

    const existing = this.getProject(ownerUserId, projectId);
    if (!existing) {
      throw new HubProjectError('project_not_found', 404);
    }

    const ts = this.now();
    this.writeTx(() => {
      this.db.prepare(`
        INSERT INTO hub_project_environments (
          project_id, env_id, connection_id, label, platform, role_tag,
          default_runtime, allowed_runtimes_json, slot_paths_json, max_permission_tier, updated_at
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(project_id, env_id) DO UPDATE SET
          connection_id = excluded.connection_id,
          label = excluded.label,
          platform = excluded.platform,
          role_tag = excluded.role_tag,
          default_runtime = excluded.default_runtime,
          allowed_runtimes_json = excluded.allowed_runtimes_json,
          slot_paths_json = excluded.slot_paths_json,
          max_permission_tier = excluded.max_permission_tier,
          updated_at = excluded.updated_at
      `).run(
        projectId,
        env.envId,
        env.connectionId,
        env.label,
        env.platform,
        env.roleTag ?? 'dev',
        env.defaultRuntime ?? null,
        JSON.stringify(env.allowedRuntimes ?? []),
        JSON.stringify(env.slotPaths),
        env.maxPermissionTier ?? 'workspace-auto',
        ts,
      );
      this.bumpProjectRevision(ownerUserId, projectId, ts);
    });

    return this.getProject(ownerUserId, projectId)!;
  }

  deleteEnvironment(ownerUserId: string, projectId: string, envId: string): WorkspaceProject {
    if (!validProjectEnvId(envId)) {
      throw new HubProjectError('invalid_project_input', 400);
    }

    const existing = this.getProject(ownerUserId, projectId);
    if (!existing) {
      throw new HubProjectError('project_not_found', 404);
    }

    if (!existing.environments.some(e => e.envId === envId)) {
      throw new HubProjectError('project_env_not_found', 404);
    }

    const ts = this.now();
    const nextDefaultEnvId = existing.defaultEnvId === envId ? null : (existing.defaultEnvId ?? null);

    this.writeTx(() => {
      this.db.prepare(`
        DELETE FROM hub_project_environments
        WHERE project_id = ? AND env_id = ?
      `).run(projectId, envId);

      this.db.prepare(`
        UPDATE hub_projects
        SET default_env_id = ?, revision = revision + 1, updated_at = ?
        WHERE owner_user_id = ? AND project_id = ?
      `).run(nextDefaultEnvId, ts, ownerUserId, projectId);
    });

    return this.getProject(ownerUserId, projectId)!;
  }

  bindSession(ownerUserId: string, hubSessionId: string, input: SessionProjectBindingInput): SessionProjectBinding {
    if (!validHubSessionId(hubSessionId) || !validSessionProjectBindingInput(input)) {
      throw new HubProjectError('invalid_binding_input', 400);
    }

    const existing = this.getSessionBinding(ownerUserId, hubSessionId);
    const nextProjectId = input.projectId === undefined ? (existing?.projectId ?? null) : input.projectId;
    const nextEnvId = input.envId === undefined ? (existing?.envId ?? null) : input.envId;
    const nextPrimarySlotId = input.primarySlotId === undefined ? (existing?.primarySlotId ?? null) : input.primarySlotId;
    const nextSessionKind = input.sessionKind ?? existing?.sessionKind ?? 'standard';
    const nextParentHubSessionId = input.parentHubSessionId === undefined
      ? (existing?.parentHubSessionId ?? null)
      : input.parentHubSessionId;
    const nextOriginA2ATaskId = input.originA2ATaskId === undefined
      ? (existing?.originA2ATaskId ?? null)
      : input.originA2ATaskId;
    const nextHandedOverFrom = input.handedOverFrom === undefined
      ? (existing?.handedOverFrom ?? null)
      : input.handedOverFrom;
    const nextHandedOverTo = input.handedOverTo === undefined
      ? (existing?.handedOverTo ?? null)
      : input.handedOverTo;

    if (typeof input.projectId === 'string') {
      const project = this.getProject(ownerUserId, input.projectId);
      if (!project) {
        throw new HubProjectError('project_not_found', 404);
      }
      if (typeof input.envId === 'string' && !project.environments.some(e => e.envId === input.envId)) {
        throw new HubProjectError('project_env_not_found', 400);
      }
      if (typeof input.primarySlotId === 'string' && !project.slots.some(s => s.slotId === input.primarySlotId)) {
        throw new HubProjectError('project_slot_not_found', 400);
      }
    }

    const ts = this.now();
    const createdAt = existing?.createdAt ?? ts;

    this.db.prepare(`
      INSERT INTO hub_session_project_bindings (
        owner_user_id, hub_session_id, project_id, env_id, primary_slot_id,
        session_kind, parent_hub_session_id, origin_a2a_task_id,
        handed_over_from, handed_over_to, created_at, updated_at
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(owner_user_id, hub_session_id) DO UPDATE SET
        project_id = excluded.project_id,
        env_id = excluded.env_id,
        primary_slot_id = excluded.primary_slot_id,
        session_kind = excluded.session_kind,
        parent_hub_session_id = excluded.parent_hub_session_id,
        origin_a2a_task_id = excluded.origin_a2a_task_id,
        handed_over_from = excluded.handed_over_from,
        handed_over_to = excluded.handed_over_to,
        updated_at = excluded.updated_at
    `).run(
      ownerUserId,
      hubSessionId,
      nextProjectId,
      nextEnvId,
      nextPrimarySlotId,
      nextSessionKind,
      nextParentHubSessionId,
      nextOriginA2ATaskId,
      nextHandedOverFrom,
      nextHandedOverTo,
      createdAt,
      ts,
    );

    return this.getSessionBinding(ownerUserId, hubSessionId)!;
  }

  getSessionBinding(ownerUserId: string, hubSessionId: string): SessionProjectBinding | undefined {
    const row = this.db.prepare(`
      SELECT owner_user_id, hub_session_id, project_id, env_id, primary_slot_id,
             session_kind, parent_hub_session_id, origin_a2a_task_id,
             handed_over_from, handed_over_to, created_at, updated_at
      FROM hub_session_project_bindings
      WHERE owner_user_id = ? AND hub_session_id = ?
    `).get(ownerUserId, hubSessionId) as BindingRow | undefined;
    return row ? hydrateBinding(row) : undefined;
  }

  deleteSessionBinding(ownerUserId: string, hubSessionId: string): boolean {
    const result = this.db.prepare(`
      DELETE FROM hub_session_project_bindings
      WHERE owner_user_id = ? AND hub_session_id = ?
    `).run(ownerUserId, hubSessionId);
    return Number(result.changes) > 0;
  }

  listSessionBindings(
    ownerUserId: string,
    filter?: { projectId?: string; parentHubSessionId?: string; sessionKind?: ProjectSessionKind },
  ): SessionProjectBinding[] {
    const clauses: string[] = ['owner_user_id = ?'];
    const params: string[] = [ownerUserId];

    if (filter?.projectId !== undefined) {
      clauses.push('project_id = ?');
      params.push(filter.projectId);
    }
    if (filter?.parentHubSessionId !== undefined) {
      clauses.push('parent_hub_session_id = ?');
      params.push(filter.parentHubSessionId);
    }
    if (filter?.sessionKind !== undefined) {
      clauses.push('session_kind = ?');
      params.push(filter.sessionKind);
    }

    const rows = this.db.prepare(`
      SELECT owner_user_id, hub_session_id, project_id, env_id, primary_slot_id,
             session_kind, parent_hub_session_id, origin_a2a_task_id,
             handed_over_from, handed_over_to, created_at, updated_at
      FROM hub_session_project_bindings
      WHERE ${clauses.join(' AND ')}
      ORDER BY updated_at DESC, hub_session_id ASC
    `).all(...params) as BindingRow[];

    return rows.map(hydrateBinding);
  }

  promoteSubagentSession(ownerUserId: string, hubSessionId: string): SessionProjectBinding | undefined {
    const ts = this.now();
    const result = this.db.prepare(`
      UPDATE hub_session_project_bindings
      SET session_kind = 'promoted_subagent', updated_at = ?
      WHERE owner_user_id = ? AND hub_session_id = ?
    `).run(ts, ownerUserId, hubSessionId);
    if (Number(result.changes) === 0) return undefined;
    return this.getSessionBinding(ownerUserId, hubSessionId);
  }

  recordHandoverLink(ownerUserId: string, fromSessionId: string, toSessionId: string): void {
    const ts = this.now();
    this.writeTx(() => {
      this.db.prepare(`
        UPDATE hub_session_project_bindings
        SET handed_over_to = ?, updated_at = ?
        WHERE owner_user_id = ? AND hub_session_id = ?
      `).run(toSessionId, ts, ownerUserId, fromSessionId);

      this.db.prepare(`
        UPDATE hub_session_project_bindings
        SET handed_over_from = ?, updated_at = ?
        WHERE owner_user_id = ? AND hub_session_id = ?
      `).run(fromSessionId, ts, ownerUserId, toSessionId);
    });
  }

  resolveSessionWorkspace(ownerUserId: string, hubSessionId: string): ResolvedSessionWorkspace | undefined {
    const binding = this.getSessionBinding(ownerUserId, hubSessionId);
    if (!binding?.projectId) return undefined;

    const project = this.getProject(ownerUserId, binding.projectId);
    if (!project) return undefined;

    const targetEnvId = binding.envId ?? project.defaultEnvId;
    const environment = targetEnvId
      ? project.environments.find(e => e.envId === targetEnvId)
      : undefined;

    const targetSlotId = binding.primarySlotId ?? project.defaultSlotId;
    const primarySlot = project.slots.find(s => s.slotId === targetSlotId);

    const cwd = environment && primarySlot ? environment.slotPaths[primarySlot.slotId] : undefined;
    const companionDirectories: string[] = [];
    if (environment) {
      for (const slot of project.slots) {
        if (primarySlot && slot.slotId === primarySlot.slotId) continue;
        const path = environment.slotPaths[slot.slotId];
        if (path) companionDirectories.push(path);
      }
    }

    const topologyContext = formatProjectTopologyContext(project, environment?.envId, primarySlot?.slotId);

    return {
      binding,
      project,
      ...(environment !== undefined ? { environment } : {}),
      ...(primarySlot !== undefined ? { primarySlot } : {}),
      ...(cwd !== undefined ? { cwd } : {}),
      companionDirectories,
      topologyContext,
    };
  }

  listProjectFileRoots(ownerUserId: string, projectId: string): ProjectFileRoot[] {
    const project = this.getProject(ownerUserId, projectId);
    if (!project) {
      throw new HubProjectError('project_not_found', 404);
    }

    const roots: ProjectFileRoot[] = [];
    for (const env of project.environments) {
      for (const slot of project.slots) {
        const path = env.slotPaths[slot.slotId];
        if (!path) continue;
        roots.push({
          projectId: project.projectId,
          envId: env.envId,
          envLabel: env.label,
          connectionId: env.connectionId,
          platform: env.platform,
          slotId: slot.slotId,
          slotLabel: slot.label,
          path,
          isPrimary: slot.isPrimary,
          readOnly: slot.readOnly,
          logicalUri: `project://${slot.slotId}`,
        });
      }
    }
    return roots;
  }

  deleteEphemeralChildrenForParent(ownerUserId: string, parentHubSessionId: string): string[] {
    return this.writeTx(() => {
      const children = this.listSessionBindings(ownerUserId, {
        parentHubSessionId,
        sessionKind: 'ephemeral_subagent',
      }).map(b => b.hubSessionId);
      for (const childId of children) {
        this.deleteSessionBinding(ownerUserId, childId);
      }
      return children;
    });
  }
}

export interface HubProjectsStoreLike {
  listProjects(ownerUserId: string): WorkspaceProject[];
  getProject(ownerUserId: string, projectId: string): WorkspaceProject | undefined;
  getProjectBySlug(ownerUserId: string, slug: string): WorkspaceProject | undefined;
  createProject(ownerUserId: string, input: ProjectCreateInput): WorkspaceProject;
  updateProject(ownerUserId: string, projectId: string, patch: ProjectPatchInput): WorkspaceProject;
  deleteProject(ownerUserId: string, projectId: string): boolean;
  upsertSlot(ownerUserId: string, projectId: string, slot: ProjectSlotInput): WorkspaceProject;
  deleteSlot(ownerUserId: string, projectId: string, slotId: string): WorkspaceProject;
  upsertEnvironment(ownerUserId: string, projectId: string, env: ProjectEnvironmentInput): WorkspaceProject;
  deleteEnvironment(ownerUserId: string, projectId: string, envId: string): WorkspaceProject;
  bindSession(ownerUserId: string, hubSessionId: string, input: SessionProjectBindingInput): SessionProjectBinding;
  getSessionBinding(ownerUserId: string, hubSessionId: string): SessionProjectBinding | undefined;
  deleteSessionBinding(ownerUserId: string, hubSessionId: string): boolean;
  listSessionBindings(
    ownerUserId: string,
    filter?: { projectId?: string; parentHubSessionId?: string; sessionKind?: ProjectSessionKind },
  ): SessionProjectBinding[];
  promoteSubagentSession(ownerUserId: string, hubSessionId: string): SessionProjectBinding | undefined;
  recordHandoverLink(ownerUserId: string, fromSessionId: string, toSessionId: string): void;
  resolveSessionWorkspace(ownerUserId: string, hubSessionId: string): ResolvedSessionWorkspace | undefined;
  listProjectFileRoots(ownerUserId: string, projectId: string): ProjectFileRoot[];
  deleteEphemeralChildrenForParent?(ownerUserId: string, parentHubSessionId: string): string[];
}

export function resolveProjectsSnapshotFile(hubDatabaseFile?: string): string | undefined {
  if (!hubDatabaseFile || hubDatabaseFile === ':memory:') return undefined;
  return hubDatabaseFile.endsWith('.sqlite')
    ? `${hubDatabaseFile.slice(0, -'.sqlite'.length)}-projects.json`
    : `${hubDatabaseFile}-projects.json`;
}

type PersistedProjectsSnapshot = {
  version: 1;
  projects: WorkspaceProject[];
  bindings: SessionProjectBinding[];
};

/**
 * Worker-safe async Hub project store backed by atomic rename snapshots so
 * `routes/hub-async.ts` never opens a second synchronous SQLite writer root.
 */
export class AsyncHubProjectsStore implements HubProjectsStoreLike {
  private projects = new Map<string, WorkspaceProject>();
  private bindings = new Map<string, SessionProjectBinding>();

  constructor(
    private readonly snapshotFile?: string,
    private readonly now: () => number = Date.now,
  ) {
    this.load();
  }

  private bindingKey(ownerUserId: string, hubSessionId: string): string {
    return `${ownerUserId}\0${hubSessionId}`;
  }

  private load(): void {
    if (!this.snapshotFile || !existsSync(this.snapshotFile)) return;
    try {
      const parsed = JSON.parse(readFileSync(this.snapshotFile, 'utf8')) as Partial<PersistedProjectsSnapshot>;
      if (Array.isArray(parsed?.projects)) {
        for (const p of parsed.projects) {
          if (p && typeof p.projectId === 'string' && typeof p.ownerUserId === 'string') {
            this.projects.set(p.projectId, p);
          }
        }
      }
      if (Array.isArray(parsed?.bindings)) {
        for (const b of parsed.bindings) {
          if (b && typeof b.ownerUserId === 'string' && typeof b.hubSessionId === 'string') {
            this.bindings.set(this.bindingKey(b.ownerUserId, b.hubSessionId), b);
          }
        }
      }
    } catch {
      this.projects.clear();
      this.bindings.clear();
    }
  }

  private persist(): void {
    if (!this.snapshotFile) return;
    try {
      mkdirSync(dirname(this.snapshotFile), { recursive: true, mode: 0o700 });
      const tmp = `${this.snapshotFile}.${randomUUID()}.tmp`;
      const payload: PersistedProjectsSnapshot = {
        version: 1,
        projects: [...this.projects.values()],
        bindings: [...this.bindings.values()],
      };
      writeFileSync(tmp, JSON.stringify(payload, null, 2), { mode: 0o600 });
      durableRenameSync(tmp, this.snapshotFile);
    } catch {
      /* Best-effort snapshot write */
    }
  }

  listProjects(ownerUserId: string): WorkspaceProject[] {
    return [...this.projects.values()]
      .filter(p => p.ownerUserId === ownerUserId)
      .sort((a, b) => b.updatedAt - a.updatedAt || a.slug.localeCompare(b.slug));
  }

  getProject(ownerUserId: string, projectId: string): WorkspaceProject | undefined {
    const p = this.projects.get(projectId);
    return p && p.ownerUserId === ownerUserId ? p : undefined;
  }

  getProjectBySlug(ownerUserId: string, slug: string): WorkspaceProject | undefined {
    return [...this.projects.values()].find(p => p.ownerUserId === ownerUserId && p.slug === slug);
  }

  createProject(ownerUserId: string, input: ProjectCreateInput): WorkspaceProject {
    if (!validProjectCreateInput(input)) throw new HubProjectError('invalid_project_input', 400);
    if (this.getProjectBySlug(ownerUserId, input.slug)) throw new HubProjectError('project_slug_conflict', 409);

    const ts = this.now();
    const projectId = `proj_${randomUUID()}`;
    const rawSlots: ProjectSlotInput[] = input.slots && input.slots.length > 0
      ? input.slots.map((s, idx) => ({ ...s, sortOrder: s.sortOrder ?? idx }))
      : [{ slotId: input.defaultSlotId ?? 'main', label: 'Main', isPrimary: true, readOnly: false, sortOrder: 0 }];
    const slots: ProjectSlot[] = rawSlots.map((s, idx) => ({
      projectId,
      slotId: s.slotId,
      label: s.label,
      isPrimary: Boolean(s.isPrimary),
      readOnly: Boolean(s.readOnly),
      ...(s.gitRemote ? { gitRemote: s.gitRemote } : {}),
      sortOrder: s.sortOrder ?? idx,
    }));
    const defaultSlotId = input.defaultSlotId && slots.some(s => s.slotId === input.defaultSlotId)
      ? input.defaultSlotId
      : (slots.find(s => s.isPrimary)?.slotId ?? slots[0]!.slotId);
    const environments: ProjectEnvironment[] = (input.environments ?? []).map(env => ({
      projectId,
      envId: env.envId,
      connectionId: env.connectionId,
      label: env.label,
      platform: env.platform,
      roleTag: env.roleTag ?? 'dev',
      ...(env.defaultRuntime ? { defaultRuntime: env.defaultRuntime } : {}),
      allowedRuntimes: [...(env.allowedRuntimes ?? [])],
      slotPaths: { ...env.slotPaths },
      maxPermissionTier: env.maxPermissionTier ?? 'workspace-auto',
      updatedAt: ts,
    }));
    const project: WorkspaceProject = {
      projectId,
      ownerUserId,
      slug: input.slug,
      name: input.name.trim(),
      description: input.description ?? '',
      ...(input.defaultEnvId ? { defaultEnvId: input.defaultEnvId } : {}),
      defaultSlotId,
      ...(input.sharedNotebookId ? { sharedNotebookId: input.sharedNotebookId } : {}),
      a2aPolicy: { ...(input.a2aPolicy ?? {}) },
      slots,
      environments,
      revision: 1,
      createdAt: ts,
      updatedAt: ts,
    };
    this.projects.set(projectId, project);
    this.persist();
    return project;
  }

  updateProject(ownerUserId: string, projectId: string, patch: ProjectPatchInput): WorkspaceProject {
    if (!validProjectPatchInput(patch)) throw new HubProjectError('invalid_project_input', 400);
    const existing = this.getProject(ownerUserId, projectId);
    if (!existing) throw new HubProjectError('project_not_found', 404);
    if (patch.expectedRevision !== undefined && existing.revision !== patch.expectedRevision) {
      throw new HubProjectError('project_revision_conflict', 409);
    }
    if (patch.slug !== undefined && patch.slug !== existing.slug) {
      const collision = this.getProjectBySlug(ownerUserId, patch.slug);
      if (collision && collision.projectId !== projectId) throw new HubProjectError('project_slug_conflict', 409);
    }
    const ts = this.now();
    const slots = patch.slots !== undefined
      ? patch.slots.map((s, idx) => ({
        projectId,
        slotId: s.slotId,
        label: s.label,
        isPrimary: Boolean(s.isPrimary),
        readOnly: Boolean(s.readOnly),
        ...(s.gitRemote ? { gitRemote: s.gitRemote } : {}),
        sortOrder: s.sortOrder ?? idx,
      }))
      : existing.slots;
    const environments = patch.environments !== undefined
      ? patch.environments.map(env => ({
        projectId,
        envId: env.envId,
        connectionId: env.connectionId,
        label: env.label,
        platform: env.platform,
        roleTag: env.roleTag ?? 'dev',
        ...(env.defaultRuntime ? { defaultRuntime: env.defaultRuntime } : {}),
        allowedRuntimes: [...(env.allowedRuntimes ?? [])],
        slotPaths: { ...env.slotPaths },
        maxPermissionTier: env.maxPermissionTier ?? 'workspace-auto',
        updatedAt: ts,
      }))
      : existing.environments;
    const nextDefaultEnvId = patch.defaultEnvId === undefined ? existing.defaultEnvId : (patch.defaultEnvId ?? undefined);
    const nextSharedNotebookId = patch.sharedNotebookId === undefined ? existing.sharedNotebookId : (patch.sharedNotebookId ?? undefined);
    const updated: WorkspaceProject = {
      ...existing,
      slug: patch.slug ?? existing.slug,
      name: patch.name !== undefined ? patch.name.trim() : existing.name,
      description: patch.description ?? existing.description,
      ...(nextDefaultEnvId ? { defaultEnvId: nextDefaultEnvId } : {}),
      defaultSlotId: patch.defaultSlotId ?? existing.defaultSlotId,
      ...(nextSharedNotebookId ? { sharedNotebookId: nextSharedNotebookId } : {}),
      a2aPolicy: patch.a2aPolicy ? { ...patch.a2aPolicy } : existing.a2aPolicy,
      slots,
      environments,
      revision: existing.revision + 1,
      updatedAt: ts,
    };
    if (!nextDefaultEnvId) delete (updated as { defaultEnvId?: string }).defaultEnvId;
    if (!nextSharedNotebookId) delete (updated as { sharedNotebookId?: string }).sharedNotebookId;
    this.projects.set(projectId, updated);
    this.persist();
    return updated;
  }

  deleteProject(ownerUserId: string, projectId: string): boolean {
    const existing = this.getProject(ownerUserId, projectId);
    if (!existing) return false;
    this.projects.delete(projectId);
    const ts = this.now();
    for (const [k, b] of this.bindings.entries()) {
      if (b.ownerUserId === ownerUserId && b.projectId === projectId) {
        const next = { ...b, updatedAt: ts };
        delete (next as { projectId?: string }).projectId;
        delete (next as { envId?: string }).envId;
        delete (next as { primarySlotId?: string }).primarySlotId;
        this.bindings.set(k, next);
      }
    }
    this.persist();
    return true;
  }

  upsertSlot(ownerUserId: string, projectId: string, slot: ProjectSlotInput): WorkspaceProject {
    if (!validProjectSlotInput(slot)) throw new HubProjectError('invalid_project_input', 400);
    const existing = this.getProject(ownerUserId, projectId);
    if (!existing) throw new HubProjectError('project_not_found', 404);
    const idx = existing.slots.findIndex(s => s.slotId === slot.slotId);
    const nextSlot: ProjectSlot = {
      projectId,
      slotId: slot.slotId,
      label: slot.label,
      isPrimary: Boolean(slot.isPrimary),
      readOnly: Boolean(slot.readOnly),
      ...(slot.gitRemote ? { gitRemote: slot.gitRemote } : {}),
      sortOrder: slot.sortOrder ?? (idx >= 0 ? existing.slots[idx]!.sortOrder : existing.slots.length),
    };
    const slots = idx >= 0
      ? existing.slots.map((s, i) => (i === idx ? nextSlot : s))
      : [...existing.slots, nextSlot];
    const updated: WorkspaceProject = { ...existing, slots, revision: existing.revision + 1, updatedAt: this.now() };
    this.projects.set(projectId, updated);
    this.persist();
    return updated;
  }

  deleteSlot(ownerUserId: string, projectId: string, slotId: string): WorkspaceProject {
    if (!validProjectSlotId(slotId)) throw new HubProjectError('invalid_project_input', 400);
    const existing = this.getProject(ownerUserId, projectId);
    if (!existing) throw new HubProjectError('project_not_found', 404);
    if (!existing.slots.some(s => s.slotId === slotId)) throw new HubProjectError('project_slot_not_found', 404);
    if (existing.slots.length <= 1) throw new HubProjectError('cannot_delete_last_slot', 400);
    const remaining = existing.slots.filter(s => s.slotId !== slotId);
    const defaultSlotId = existing.defaultSlotId === slotId
      ? (remaining.find(s => s.isPrimary)?.slotId ?? remaining[0]!.slotId)
      : existing.defaultSlotId;
    const updated: WorkspaceProject = { ...existing, slots: remaining, defaultSlotId, revision: existing.revision + 1, updatedAt: this.now() };
    this.projects.set(projectId, updated);
    this.persist();
    return updated;
  }

  upsertEnvironment(ownerUserId: string, projectId: string, env: ProjectEnvironmentInput): WorkspaceProject {
    if (!validProjectEnvironmentInput(env)) throw new HubProjectError('invalid_project_input', 400);
    const existing = this.getProject(ownerUserId, projectId);
    if (!existing) throw new HubProjectError('project_not_found', 404);
    const ts = this.now();
    const nextEnv: ProjectEnvironment = {
      projectId,
      envId: env.envId,
      connectionId: env.connectionId,
      label: env.label,
      platform: env.platform,
      roleTag: env.roleTag ?? 'dev',
      ...(env.defaultRuntime ? { defaultRuntime: env.defaultRuntime } : {}),
      allowedRuntimes: [...(env.allowedRuntimes ?? [])],
      slotPaths: { ...env.slotPaths },
      maxPermissionTier: env.maxPermissionTier ?? 'workspace-auto',
      updatedAt: ts,
    };
    const idx = existing.environments.findIndex(e => e.envId === env.envId);
    const environments = idx >= 0
      ? existing.environments.map((e, i) => (i === idx ? nextEnv : e))
      : [...existing.environments, nextEnv];
    const updated: WorkspaceProject = { ...existing, environments, revision: existing.revision + 1, updatedAt: ts };
    this.projects.set(projectId, updated);
    this.persist();
    return updated;
  }

  deleteEnvironment(ownerUserId: string, projectId: string, envId: string): WorkspaceProject {
    if (!validProjectEnvId(envId)) throw new HubProjectError('invalid_project_input', 400);
    const existing = this.getProject(ownerUserId, projectId);
    if (!existing) throw new HubProjectError('project_not_found', 404);
    if (!existing.environments.some(e => e.envId === envId)) throw new HubProjectError('project_env_not_found', 404);
    const environments = existing.environments.filter(e => e.envId !== envId);
    const updated: WorkspaceProject = { ...existing, environments, revision: existing.revision + 1, updatedAt: this.now() };
    if (existing.defaultEnvId === envId) delete (updated as { defaultEnvId?: string }).defaultEnvId;
    this.projects.set(projectId, updated);
    this.persist();
    return updated;
  }

  bindSession(ownerUserId: string, hubSessionId: string, input: SessionProjectBindingInput): SessionProjectBinding {
    if (!validHubSessionId(hubSessionId) || !validSessionProjectBindingInput(input)) {
      throw new HubProjectError('invalid_binding_input', 400);
    }
    if (typeof input.projectId === 'string') {
      const project = this.getProject(ownerUserId, input.projectId);
      if (!project) throw new HubProjectError('project_not_found', 404);
      if (typeof input.envId === 'string' && !project.environments.some(e => e.envId === input.envId)) {
        throw new HubProjectError('project_env_not_found', 400);
      }
      if (typeof input.primarySlotId === 'string' && !project.slots.some(s => s.slotId === input.primarySlotId)) {
        throw new HubProjectError('project_slot_not_found', 400);
      }
    }
    const existing = this.getSessionBinding(ownerUserId, hubSessionId);
    const ts = this.now();
    const projectId = input.projectId === undefined ? existing?.projectId : (input.projectId ?? undefined);
    const envId = input.envId === undefined ? existing?.envId : (input.envId ?? undefined);
    const primarySlotId = input.primarySlotId === undefined ? existing?.primarySlotId : (input.primarySlotId ?? undefined);
    const parentHubSessionId = input.parentHubSessionId === undefined ? existing?.parentHubSessionId : (input.parentHubSessionId ?? undefined);
    const originA2ATaskId = input.originA2ATaskId === undefined ? existing?.originA2ATaskId : (input.originA2ATaskId ?? undefined);
    const handedOverFrom = input.handedOverFrom === undefined ? existing?.handedOverFrom : (input.handedOverFrom ?? undefined);
    const handedOverTo = input.handedOverTo === undefined ? existing?.handedOverTo : (input.handedOverTo ?? undefined);

    const binding: SessionProjectBinding = {
      ownerUserId,
      hubSessionId,
      ...(projectId ? { projectId } : {}),
      ...(envId ? { envId } : {}),
      ...(primarySlotId ? { primarySlotId } : {}),
      sessionKind: input.sessionKind ?? existing?.sessionKind ?? 'standard',
      ...(parentHubSessionId ? { parentHubSessionId } : {}),
      ...(originA2ATaskId ? { originA2ATaskId } : {}),
      ...(handedOverFrom ? { handedOverFrom } : {}),
      ...(handedOverTo ? { handedOverTo } : {}),
      createdAt: existing?.createdAt ?? ts,
      updatedAt: ts,
    };
    this.bindings.set(this.bindingKey(ownerUserId, hubSessionId), binding);
    this.persist();
    return binding;
  }

  getSessionBinding(ownerUserId: string, hubSessionId: string): SessionProjectBinding | undefined {
    return this.bindings.get(this.bindingKey(ownerUserId, hubSessionId));
  }

  deleteSessionBinding(ownerUserId: string, hubSessionId: string): boolean {
    const deleted = this.bindings.delete(this.bindingKey(ownerUserId, hubSessionId));
    if (deleted) this.persist();
    return deleted;
  }

  listSessionBindings(
    ownerUserId: string,
    filter?: { projectId?: string; parentHubSessionId?: string; sessionKind?: ProjectSessionKind },
  ): SessionProjectBinding[] {
    return [...this.bindings.values()]
      .filter(b => b.ownerUserId === ownerUserId
        && (filter?.projectId === undefined || b.projectId === filter.projectId)
        && (filter?.parentHubSessionId === undefined || b.parentHubSessionId === filter.parentHubSessionId)
        && (filter?.sessionKind === undefined || b.sessionKind === filter.sessionKind))
      .sort((a, b) => b.updatedAt - a.updatedAt || a.hubSessionId.localeCompare(b.hubSessionId));
  }

  promoteSubagentSession(ownerUserId: string, hubSessionId: string): SessionProjectBinding | undefined {
    const existing = this.getSessionBinding(ownerUserId, hubSessionId);
    if (!existing) return undefined;
    const updated: SessionProjectBinding = { ...existing, sessionKind: 'promoted_subagent', updatedAt: this.now() };
    this.bindings.set(this.bindingKey(ownerUserId, hubSessionId), updated);
    this.persist();
    return updated;
  }

  recordHandoverLink(ownerUserId: string, fromSessionId: string, toSessionId: string): void {
    const ts = this.now();
    const from = this.getSessionBinding(ownerUserId, fromSessionId);
    if (from) this.bindings.set(this.bindingKey(ownerUserId, fromSessionId), { ...from, handedOverTo: toSessionId, updatedAt: ts });
    const to = this.getSessionBinding(ownerUserId, toSessionId);
    if (to) this.bindings.set(this.bindingKey(ownerUserId, toSessionId), { ...to, handedOverFrom: fromSessionId, updatedAt: ts });
    this.persist();
  }

  resolveSessionWorkspace(ownerUserId: string, hubSessionId: string): ResolvedSessionWorkspace | undefined {
    const binding = this.getSessionBinding(ownerUserId, hubSessionId);
    if (!binding?.projectId) return undefined;
    const project = this.getProject(ownerUserId, binding.projectId);
    if (!project) return undefined;
    const targetEnvId = binding.envId ?? project.defaultEnvId;
    const environment = targetEnvId ? project.environments.find(e => e.envId === targetEnvId) : undefined;
    const targetSlotId = binding.primarySlotId ?? project.defaultSlotId;
    const primarySlot = project.slots.find(s => s.slotId === targetSlotId);
    const cwd = environment && primarySlot ? environment.slotPaths[primarySlot.slotId] : undefined;
    const companionDirectories: string[] = [];
    if (environment) {
      for (const slot of project.slots) {
        if (primarySlot && slot.slotId === primarySlot.slotId) continue;
        const p = environment.slotPaths[slot.slotId];
        if (p) companionDirectories.push(p);
      }
    }
    return {
      binding,
      project,
      ...(environment !== undefined ? { environment } : {}),
      ...(primarySlot !== undefined ? { primarySlot } : {}),
      ...(cwd !== undefined ? { cwd } : {}),
      companionDirectories,
      topologyContext: formatProjectTopologyContext(project, environment?.envId, primarySlot?.slotId),
    };
  }

  listProjectFileRoots(ownerUserId: string, projectId: string): ProjectFileRoot[] {
    const project = this.getProject(ownerUserId, projectId);
    if (!project) throw new HubProjectError('project_not_found', 404);
    const roots: ProjectFileRoot[] = [];
    for (const env of project.environments) {
      for (const slot of project.slots) {
        const path = env.slotPaths[slot.slotId];
        if (!path) continue;
        roots.push({
          projectId: project.projectId,
          envId: env.envId,
          envLabel: env.label,
          connectionId: env.connectionId,
          platform: env.platform,
          slotId: slot.slotId,
          slotLabel: slot.label,
          path,
          isPrimary: slot.isPrimary,
          readOnly: slot.readOnly,
          logicalUri: `project://${slot.slotId}`,
        });
      }
    }
    return roots;
  }

  deleteEphemeralChildrenForParent(ownerUserId: string, parentHubSessionId: string): string[] {
    const children = this.listSessionBindings(ownerUserId, {
      parentHubSessionId,
      sessionKind: 'ephemeral_subagent',
    }).map(b => b.hubSessionId);
    for (const childId of children) {
      this.bindings.delete(this.bindingKey(ownerUserId, childId));
    }
    if (children.length > 0) this.persist();
    return children;
  }
}
