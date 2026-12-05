/**
 * Cross-connector / cross-agent session role & orchestration contracts.
 * Hub owns orchestration state and coordinates across Connectors; no Connector
 * is required to know about peers on other Connectors.
 */

export const ORCHESTRATION_ROLES = ["moderator", "worker", "reviewer", "observer"] as const;
export type OrchestrationRole = (typeof ORCHESTRATION_ROLES)[number];

export const ORCHESTRATION_DISPATCH_MODES = ["auto", "semi_auto", "manual"] as const;
export type OrchestrationDispatchMode = (typeof ORCHESTRATION_DISPATCH_MODES)[number];

export const ORCHESTRATION_REPORT_MODES = ["immediate", "batch", "hybrid"] as const;
export type OrchestrationReportMode = (typeof ORCHESTRATION_REPORT_MODES)[number];

export const ORCHESTRATION_RUN_STATES = ["idle", "running", "paused", "stopped"] as const;
export type OrchestrationRunState = (typeof ORCHESTRATION_RUN_STATES)[number];

export const ORCHESTRATION_TASK_STATUSES = [
  "pending",
  "dispatched",
  "running",
  "completed",
  "failed",
  "cancelled",
] as const;
export type OrchestrationTaskStatus = (typeof ORCHESTRATION_TASK_STATUSES)[number];

export const ORCHESTRATION_LIMITS = {
  maxGroupsPerUser: 64,
  maxMembersPerGroup: 32,
  maxTasksPerGroup: 256,
  maxEventsPerGroup: 512,
  maxNameLength: 120,
  maxTitleLength: 160,
  maxSummaryLength: 4000,
  maxPromptLength: 16_000,
  maxRoleLabelLength: 64,
  maxSpecialtyLength: 120,
  maxCapabilitiesPerMember: 12,
  maxCapabilityLength: 48,
  defaultMaxHops: 4,
  maxAllowedHops: 12,
  defaultMaxConcurrentDispatches: 4,
  maxAllowedConcurrentDispatches: 16,
} as const;

export type OrchestrationPolicy = {
  dispatchMode: OrchestrationDispatchMode;
  reportMode: OrchestrationReportMode;
  maxHops: number;
  maxConcurrentDispatches: number;
  autoInjectRoleContext: boolean;
};

export const DEFAULT_ORCHESTRATION_POLICY: OrchestrationPolicy = {
  dispatchMode: "auto",
  reportMode: "immediate",
  maxHops: ORCHESTRATION_LIMITS.defaultMaxHops,
  maxConcurrentDispatches: ORCHESTRATION_LIMITS.defaultMaxConcurrentDispatches,
  autoInjectRoleContext: true,
};

export type OrchestrationMember = {
  sessionId: string;
  role: OrchestrationRole;
  displayLabel?: string;
  specialty?: string;
  capabilities?: string[];
  systemGuidance?: string;
  enabled: boolean;
  joinedAt: number;
  updatedAt: number;
};

export type OrchestrationGroup = {
  id: string;
  name: string;
  layoutId?: string;
  description?: string;
  state: OrchestrationRunState;
  policy: OrchestrationPolicy;
  members: OrchestrationMember[];
  revision: number;
  createdAt: number;
  updatedAt: number;
};

export type OrchestrationTask = {
  id: string;
  groupId: string;
  parentTaskId?: string;
  fromSessionId: string;
  toSessionId: string;
  title: string;
  prompt: string;
  status: OrchestrationTaskStatus;
  hop: number;
  priority: "low" | "normal" | "high" | "urgent";
  resultSummary?: string;
  errorMessage?: string;
  dispatchedMessageId?: string;
  reportedAt?: number;
  createdAt: number;
  updatedAt: number;
  completedAt?: number;
};

export type OrchestrationEventKind =
  | "group_created"
  | "group_updated"
  | "state_changed"
  | "member_upserted"
  | "member_removed"
  | "task_created"
  | "task_dispatched"
  | "task_running"
  | "task_completed"
  | "task_failed"
  | "task_cancelled"
  | "report_delivered"
  | "guard_blocked";

export type OrchestrationEvent = {
  id: string;
  groupId: string;
  taskId?: string;
  kind: OrchestrationEventKind;
  fromSessionId?: string;
  toSessionId?: string;
  summary: string;
  createdAt: number;
};

export type OrchestrationGroupSummary = Omit<OrchestrationGroup, "members"> & {
  memberCount: number;
  moderatorSessionIds: string[];
  activeTaskCount: number;
};

export type OrchestrationGroupInput = {
  name: string;
  layoutId?: string;
  description?: string;
  policy?: Partial<OrchestrationPolicy>;
  members?: OrchestrationMemberInput[];
};

export type OrchestrationGroupPatch = {
  name?: string;
  layoutId?: string | null;
  description?: string | null;
  state?: OrchestrationRunState;
  policy?: Partial<OrchestrationPolicy>;
  revision?: number;
};

export type OrchestrationMemberInput = {
  sessionId: string;
  role: OrchestrationRole;
  displayLabel?: string;
  specialty?: string;
  capabilities?: string[];
  systemGuidance?: string;
  enabled?: boolean;
};

export type OrchestrationTaskInput = {
  fromSessionId: string;
  toSessionId: string;
  title: string;
  prompt: string;
  parentTaskId?: string;
  priority?: "low" | "normal" | "high" | "urgent";
};

export type OrchestrationTaskUpdate = {
  status?: OrchestrationTaskStatus;
  resultSummary?: string;
  errorMessage?: string;
  dispatchedMessageId?: string;
};

const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;
const PRIORITIES = new Set(["low", "normal", "high", "urgent"]);
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === "object" && !Array.isArray(value);

const isCleanString = (value: unknown, maxLen: number, allowEmpty = false): value is string =>
  typeof value === "string"
  && value.length <= maxLen
  && (allowEmpty || value.trim().length > 0)
  && !CONTROL_CHARS.test(value);

const isCleanMultiline = (value: unknown, maxLen: number, allowEmpty = false): value is string =>
  typeof value === "string"
  && value.length <= maxLen
  && (allowEmpty || value.trim().length > 0)
  && !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(value);

export function validOrchestrationId(value: unknown): value is string {
  return typeof value === "string" && UUID_RE.test(value);
}

export function validOrchestrationRole(value: unknown): value is OrchestrationRole {
  return typeof value === "string" && (ORCHESTRATION_ROLES as readonly string[]).includes(value);
}

export function validOrchestrationDispatchMode(value: unknown): value is OrchestrationDispatchMode {
  return typeof value === "string" && (ORCHESTRATION_DISPATCH_MODES as readonly string[]).includes(value);
}

export function validOrchestrationReportMode(value: unknown): value is OrchestrationReportMode {
  return typeof value === "string" && (ORCHESTRATION_REPORT_MODES as readonly string[]).includes(value);
}

export function validOrchestrationRunState(value: unknown): value is OrchestrationRunState {
  return typeof value === "string" && (ORCHESTRATION_RUN_STATES as readonly string[]).includes(value);
}

export function validOrchestrationTaskStatus(value: unknown): value is OrchestrationTaskStatus {
  return typeof value === "string" && (ORCHESTRATION_TASK_STATUSES as readonly string[]).includes(value);
}

export function normalizeOrchestrationPolicy(
  patch?: Partial<OrchestrationPolicy>,
  base: OrchestrationPolicy = DEFAULT_ORCHESTRATION_POLICY,
): OrchestrationPolicy {
  const dispatchMode = patch?.dispatchMode !== undefined && validOrchestrationDispatchMode(patch.dispatchMode)
    ? patch.dispatchMode
    : base.dispatchMode;
  const reportMode = patch?.reportMode !== undefined && validOrchestrationReportMode(patch.reportMode)
    ? patch.reportMode
    : base.reportMode;
  const rawHops = patch?.maxHops;
  const maxHops = typeof rawHops === "number" && Number.isInteger(rawHops)
    ? Math.max(1, Math.min(ORCHESTRATION_LIMITS.maxAllowedHops, rawHops))
    : base.maxHops;
  const rawConcurrent = patch?.maxConcurrentDispatches;
  const maxConcurrentDispatches = typeof rawConcurrent === "number" && Number.isInteger(rawConcurrent)
    ? Math.max(1, Math.min(ORCHESTRATION_LIMITS.maxAllowedConcurrentDispatches, rawConcurrent))
    : base.maxConcurrentDispatches;
  const autoInjectRoleContext = typeof patch?.autoInjectRoleContext === "boolean"
    ? patch.autoInjectRoleContext
    : base.autoInjectRoleContext;
  return { dispatchMode, reportMode, maxHops, maxConcurrentDispatches, autoInjectRoleContext };
}

export function validOrchestrationPolicyPatch(value: unknown): value is Partial<OrchestrationPolicy> {
  if (!isRecord(value)) return false;
  const allowed = new Set(["dispatchMode", "reportMode", "maxHops", "maxConcurrentDispatches", "autoInjectRoleContext"]);
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) return false;
  }
  if ("dispatchMode" in value && !validOrchestrationDispatchMode(value.dispatchMode)) return false;
  if ("reportMode" in value && !validOrchestrationReportMode(value.reportMode)) return false;
  if ("maxHops" in value && (typeof value.maxHops !== "number" || !Number.isInteger(value.maxHops) || value.maxHops < 1 || value.maxHops > ORCHESTRATION_LIMITS.maxAllowedHops)) return false;
  if ("maxConcurrentDispatches" in value && (typeof value.maxConcurrentDispatches !== "number" || !Number.isInteger(value.maxConcurrentDispatches) || value.maxConcurrentDispatches < 1 || value.maxConcurrentDispatches > ORCHESTRATION_LIMITS.maxAllowedConcurrentDispatches)) return false;
  if ("autoInjectRoleContext" in value && typeof value.autoInjectRoleContext !== "boolean") return false;
  return true;
}

export function validOrchestrationMemberInput(value: unknown): value is OrchestrationMemberInput {
  if (!isRecord(value)) return false;
  const allowed = new Set(["sessionId", "role", "displayLabel", "specialty", "capabilities", "systemGuidance", "enabled"]);
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) return false;
  }
  if (!isCleanString(value.sessionId, 512)) return false;
  if (!validOrchestrationRole(value.role)) return false;
  if ("displayLabel" in value && value.displayLabel !== undefined && !isCleanString(value.displayLabel, ORCHESTRATION_LIMITS.maxRoleLabelLength, true)) return false;
  if ("specialty" in value && value.specialty !== undefined && !isCleanString(value.specialty, ORCHESTRATION_LIMITS.maxSpecialtyLength, true)) return false;
  if ("systemGuidance" in value && value.systemGuidance !== undefined && !isCleanMultiline(value.systemGuidance, ORCHESTRATION_LIMITS.maxSummaryLength, true)) return false;
  if ("enabled" in value && value.enabled !== undefined && typeof value.enabled !== "boolean") return false;
  if ("capabilities" in value && value.capabilities !== undefined) {
    if (!Array.isArray(value.capabilities) || value.capabilities.length > ORCHESTRATION_LIMITS.maxCapabilitiesPerMember) return false;
    if (value.capabilities.some(cap => !isCleanString(cap, ORCHESTRATION_LIMITS.maxCapabilityLength))) return false;
  }
  return true;
}

export function validOrchestrationGroupInput(value: unknown): value is OrchestrationGroupInput {
  if (!isRecord(value)) return false;
  const allowed = new Set(["name", "layoutId", "description", "policy", "members"]);
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) return false;
  }
  if (!isCleanString(value.name, ORCHESTRATION_LIMITS.maxNameLength)) return false;
  if ("layoutId" in value && value.layoutId !== undefined && !isCleanString(value.layoutId, 256, true)) return false;
  if ("description" in value && value.description !== undefined && !isCleanMultiline(value.description, ORCHESTRATION_LIMITS.maxSummaryLength, true)) return false;
  if ("policy" in value && value.policy !== undefined && !validOrchestrationPolicyPatch(value.policy)) return false;
  if ("members" in value && value.members !== undefined) {
    if (!Array.isArray(value.members) || value.members.length > ORCHESTRATION_LIMITS.maxMembersPerGroup) return false;
    const seen = new Set<string>();
    for (const member of value.members) {
      if (!validOrchestrationMemberInput(member)) return false;
      if (seen.has(member.sessionId)) return false;
      seen.add(member.sessionId);
    }
  }
  return true;
}

export function validOrchestrationGroupPatch(value: unknown): value is OrchestrationGroupPatch {
  if (!isRecord(value)) return false;
  const allowed = new Set(["name", "layoutId", "description", "state", "policy", "revision"]);
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) return false;
  }
  if ("name" in value && !isCleanString(value.name, ORCHESTRATION_LIMITS.maxNameLength)) return false;
  if ("layoutId" in value && value.layoutId !== null && !isCleanString(value.layoutId, 256, true)) return false;
  if ("description" in value && value.description !== null && !isCleanMultiline(value.description, ORCHESTRATION_LIMITS.maxSummaryLength, true)) return false;
  if ("state" in value && !validOrchestrationRunState(value.state)) return false;
  if ("policy" in value && !validOrchestrationPolicyPatch(value.policy)) return false;
  if ("revision" in value && (typeof value.revision !== "number" || !Number.isSafeInteger(value.revision) || value.revision < 1)) return false;
  return true;
}

export function validOrchestrationTaskInput(value: unknown): value is OrchestrationTaskInput {
  if (!isRecord(value)) return false;
  const allowed = new Set(["fromSessionId", "toSessionId", "title", "prompt", "parentTaskId", "priority"]);
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) return false;
  }
  if (!isCleanString(value.fromSessionId, 512)) return false;
  if (!isCleanString(value.toSessionId, 512)) return false;
  if (value.fromSessionId === value.toSessionId) return false;
  if (!isCleanString(value.title, ORCHESTRATION_LIMITS.maxTitleLength)) return false;
  if (!isCleanMultiline(value.prompt, ORCHESTRATION_LIMITS.maxPromptLength)) return false;
  if ("parentTaskId" in value && value.parentTaskId !== undefined && !validOrchestrationId(value.parentTaskId)) return false;
  if ("priority" in value && value.priority !== undefined && (typeof value.priority !== "string" || !PRIORITIES.has(value.priority))) return false;
  return true;
}

export function validOrchestrationTaskUpdate(value: unknown): value is OrchestrationTaskUpdate {
  if (!isRecord(value)) return false;
  const allowed = new Set(["status", "resultSummary", "errorMessage", "dispatchedMessageId"]);
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) return false;
  }
  if ("status" in value && !validOrchestrationTaskStatus(value.status)) return false;
  if ("resultSummary" in value && value.resultSummary !== undefined && !isCleanMultiline(value.resultSummary, ORCHESTRATION_LIMITS.maxSummaryLength, true)) return false;
  if ("errorMessage" in value && value.errorMessage !== undefined && !isCleanMultiline(value.errorMessage, ORCHESTRATION_LIMITS.maxSummaryLength, true)) return false;
  if ("dispatchedMessageId" in value && value.dispatchedMessageId !== undefined && !isCleanString(value.dispatchedMessageId, 256)) return false;
  return true;
}

export function summarizeOrchestrationGroup(
  group: OrchestrationGroup,
  activeTaskCount = 0,
): OrchestrationGroupSummary {
  const { members, ...rest } = group;
  return {
    ...rest,
    memberCount: members.length,
    moderatorSessionIds: members.filter(member => member.enabled && member.role === "moderator").map(member => member.sessionId),
    activeTaskCount,
  };
}
