import type { CodexSubagentObservation, CodexSubagentStep } from '@agentopsdeck/shared';
import type { AntigravityToolUpdate } from './tool-formatting.js';

type SubagentStatus = CodexSubagentObservation['agents'][number]['status'];
type SubagentAction = CodexSubagentObservation['action'];

type TrackedSubagent = {
  id: string;
  toolCallId: string;
  path?: string | undefined;
  role?: string | undefined;
  typeName?: string | undefined;
  task?: string | undefined;
  status: SubagentStatus;
  currentStep?: string | undefined;
  latestText?: string | undefined;
  message?: string | undefined;
  steps: CodexSubagentStep[];
};

const MAX_TRACKED_SUBAGENTS = 32;
const MAX_STEPS_PER_AGENT = 16;

function clip(value: string | undefined, max: number): string | undefined {
  if (!value) return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  return trimmed.length <= max ? trimmed : `${trimmed.slice(0, Math.max(1, max - 1))}…`;
}

function stringParam(params: Record<string, string | number | boolean> | undefined, keys: readonly string[]): string | undefined {
  if (!params) return undefined;
  for (const key of keys) {
    const val = params[key];
    if (typeof val === 'string' && val.trim()) return val.trim();
  }
  return undefined;
}

export function classifyAntigravitySubagentTool(
  title: string | undefined,
  canonicalName?: string,
  params?: Record<string, string | number | boolean>,
): { kind: 'invoke' | 'define' | 'message' | 'manage'; action: SubagentAction } | undefined {
  const lower = (title ?? '').trim().toLowerCase();
  const canon = (canonicalName ?? '').trim().toLowerCase();

  if (canon === 'spawn_agent' || /\b(?:invoke_subagent|spawn_agent)\b/.test(lower)) {
    return { kind: 'invoke', action: 'spawnAgent' };
  }
  if (/\bdefine_subagent\b/.test(lower)) {
    return { kind: 'define', action: 'spawnAgent' };
  }
  if (canon === 'send_message' || /\bsend_message\b/.test(lower)) {
    return { kind: 'message', action: 'sendInput' };
  }
  if (canon === 'manage_subagents' || /\bmanage_subagents\b/.test(lower)) {
    const manageAction = stringParam(params, ['Action', 'action'])?.toLowerCase();
    return {
      kind: 'manage',
      action: manageAction === 'list' ? 'wait' : 'closeAgent',
    };
  }
  return undefined;
}

export function extractConversationIdFromOutput(outputText: string | undefined): string | undefined {
  if (!outputText) return undefined;
  const trimmed = outputText.trim();
  if (!trimmed) return undefined;
  const jsonStart = trimmed.indexOf('{');
  const jsonEnd = trimmed.lastIndexOf('}');
  if (jsonStart >= 0 && jsonEnd > jsonStart) {
    try {
      const parsed = JSON.parse(trimmed.slice(jsonStart, jsonEnd + 1)) as Record<string, unknown>;
      const candidate = parsed.conversationId ?? parsed.conversation_id ?? parsed.id;
      if (typeof candidate === 'string' && candidate.trim() && candidate.length <= 256) {
        return candidate.trim();
      }
    } catch { /* fall through to regex */ }
  }
  const match = trimmed.match(/["']?conversation(?:Id|_id)["']?\s*[:=]\s*["']?([A-Za-z0-9_.:-]{4,128})["']?/i);
  return match?.[1];
}

function buildAgentPath(role?: string, typeName?: string, fallbackTitle?: string): string | undefined {
  if (role && typeName && role.toLowerCase() !== typeName.toLowerCase()) {
    return clip(`${role} (${typeName})`, 160);
  }
  if (role) return clip(role, 160);
  if (typeName) return clip(typeName, 160);
  return clip(fallbackTitle, 160);
}

/** Backwards-compatible stateless helper preserved for callers and unit tests. */
export function antigravitySubagentObservation(
  title: string | undefined,
  toolCallId: string,
  status: 'running' | 'completed' | 'errored',
  observedAt: number,
  outputText?: string,
  inputParams?: Record<string, string | number | boolean>,
): CodexSubagentObservation | undefined {
  const classified = classifyAntigravitySubagentTool(title, undefined, inputParams);
  if (!classified) return undefined;
  const role = stringParam(inputParams, ['Role', 'role', 'Name', 'name']);
  const typeName = stringParam(inputParams, ['TypeName', 'typeName', 'type_name']);
  const prompt = stringParam(inputParams, ['Prompt', 'prompt', 'Message', 'message', 'Description', 'description']);
  const clippedTask = clip(prompt, 400);
  const recipient = stringParam(inputParams, ['Recipient', 'recipient']);
  const manageAction = stringParam(inputParams, ['Action', 'action'])?.toLowerCase();
  const extractedId = classified.kind === 'invoke' ? extractConversationIdFromOutput(outputText) : undefined;
  const agentId = recipient ?? extractedId ?? toolCallId;
  const effectiveStatus: SubagentStatus =
    classified.kind === 'manage' && (manageAction === 'kill' || manageAction === 'kill_all') && status === 'completed'
      ? 'shutdown'
      : status;
  const trimmed = clip(outputText, 600);
  const path = buildAgentPath(role, typeName, title);
  return {
    action: classified.action,
    source: 'live',
    observedAt,
    ...(clippedTask ? { task: clippedTask } : {}),
    agents: [{
      id: agentId,
      ...(path ? { path } : {}),
      status: effectiveStatus,
      ...(trimmed ? { latestText: trimmed } : {}),
      ...(classified.kind === 'message' && clippedTask ? { message: clippedTask } : {}),
    }],
  };
}

/** Stateful per-turn tracker that correlates invoke_subagent, send_message, and manage_subagents
 * across ACP tool_call / tool_call_update events so the Subagent Companion shows accurate
 * labels, tasks, live step timelines, conversation IDs, and shutdown transitions. */
export class AntigravitySubagentTracker {
  private static readonly MAX_TRACKED_TOOL_CALLS = 256;
  private readonly agents = new Map<string, TrackedSubagent>();
  private readonly toolCallToAgentId = new Map<string, string>();
  private readonly callParams = new Map<string, {
    title?: string;
    canonicalName?: string;
    inputParams?: Record<string, string | number | boolean>;
    subagentIds?: string[];
  }>();

  private rememberCallParams(toolCallId: string, entry: {
    title?: string;
    canonicalName?: string;
    inputParams?: Record<string, string | number | boolean>;
    subagentIds?: string[];
  }): void {
    this.callParams.delete(toolCallId);
    this.callParams.set(toolCallId, entry);
    while (this.callParams.size > AntigravitySubagentTracker.MAX_TRACKED_TOOL_CALLS) {
      const oldest = this.callParams.keys().next().value;
      if (oldest === undefined) break;
      this.callParams.delete(oldest);
    }
  }

  private rememberToolCallAgent(toolCallId: string, agentId: string): void {
    this.toolCallToAgentId.delete(toolCallId);
    this.toolCallToAgentId.set(toolCallId, agentId);
    while (this.toolCallToAgentId.size > AntigravitySubagentTracker.MAX_TRACKED_TOOL_CALLS) {
      const oldest = this.toolCallToAgentId.keys().next().value;
      if (oldest === undefined) break;
      this.toolCallToAgentId.delete(oldest);
    }
  }

  private upsertStep(agent: TrackedSubagent, step: CodexSubagentStep): void {
    const idx = agent.steps.findIndex(existing => existing.id === step.id);
    if (idx >= 0) {
      agent.steps[idx] = { ...agent.steps[idx]!, ...step };
    } else {
      agent.steps.push(step);
      if (agent.steps.length > MAX_STEPS_PER_AGENT) {
        agent.steps.splice(0, agent.steps.length - MAX_STEPS_PER_AGENT);
      }
    }
  }

  private toAgentSnapshot(agent: TrackedSubagent): CodexSubagentObservation['agents'][number] {
    return {
      id: agent.id,
      ...(agent.path ? { path: agent.path } : {}),
      status: agent.status,
      ...(agent.message ? { message: agent.message } : {}),
      ...(agent.currentStep ? { currentStep: agent.currentStep } : {}),
      ...(agent.latestText ? { latestText: agent.latestText } : {}),
      turnStatus: agent.status === 'running' || agent.status === 'pendingInit'
        ? 'running'
        : agent.status === 'errored'
          ? 'failed'
          : agent.status === 'interrupted' || agent.status === 'shutdown'
            ? 'interrupted'
            : 'completed',
      ...(agent.steps.length ? { steps: agent.steps.map(step => ({ ...step })) } : {}),
    };
  }

  observeCall(
    toolCallId: string,
    title: string | undefined,
    canonicalName: string | undefined,
    update: AntigravityToolUpdate,
    observedAt: number,
  ): CodexSubagentObservation | undefined {
    const classified = classifyAntigravitySubagentTool(title, canonicalName, update.inputParams);
    if (!classified) return undefined;

    this.rememberCallParams(toolCallId, {
      ...(title ? { title } : {}),
      ...(canonicalName ? { canonicalName } : {}),
      ...(update.inputParams ? { inputParams: { ...update.inputParams } } : {}),
      ...(update.subagentIds ? { subagentIds: [...update.subagentIds] } : {}),
    });

    const params = update.inputParams;
    const role = stringParam(params, ['Role', 'role', 'Name', 'name']);
    const typeName = stringParam(params, ['TypeName', 'typeName', 'type_name']);
    const prompt = stringParam(params, ['Prompt', 'prompt', 'Description', 'description']);
    const clippedTask = clip(prompt, 400);
    const model = stringParam(params, ['Model', 'model']);
    const recipient = stringParam(params, ['Recipient', 'recipient']);
    const sentMessage = stringParam(params, ['Message', 'message']);
    const clippedMessage = clip(sentMessage, 400);
    const clippedMessageDetail = clip(sentMessage, 240);
    const manageAction = stringParam(params, ['Action', 'action'])?.toLowerCase();

    if (classified.kind === 'invoke' || classified.kind === 'define') {
      if (this.agents.size >= MAX_TRACKED_SUBAGENTS && !this.agents.has(toolCallId)) return undefined;
      const path = buildAgentPath(role, typeName, title);
      const stepDetail = clip(prompt ?? (model ? `Model: ${model}` : undefined), 240);
      const step: CodexSubagentStep = {
        id: `${toolCallId}:call`,
        kind: 'tool',
        title: classified.kind === 'invoke' ? (role ? `Invoke ${role}` : 'Invoke subagent') : (role ? `Define ${role}` : 'Define subagent'),
        ...(stepDetail ? { detail: stepDetail } : {}),
        status: 'running',
        updatedAt: observedAt,
      };
      const agent: TrackedSubagent = {
        id: toolCallId,
        toolCallId,
        path,
        role,
        typeName,
        task: clippedTask,
        status: classified.kind === 'invoke' ? 'running' : 'pendingInit',
        currentStep: classified.kind === 'invoke' ? (role ? `Running ${role}` : 'Launching subagent…') : 'Defining subagent…',
        steps: [step],
      };
      this.agents.set(agent.id, agent);
      this.rememberToolCallAgent(toolCallId, agent.id);
      return {
        action: classified.action,
        source: 'live',
        observedAt,
        ...(agent.task ? { task: agent.task } : {}),
        agents: [this.toAgentSnapshot(agent)],
      };
    }

    if (classified.kind === 'message') {
      const targetId = recipient ?? toolCallId;
      let agent = this.agents.get(targetId);
      if (!agent) {
        if (this.agents.size >= MAX_TRACKED_SUBAGENTS) return undefined;
        agent = {
          id: targetId,
          toolCallId,
          path: buildAgentPath(undefined, undefined, recipient ? `Subagent ${recipient.slice(0, 8)}` : title),
          status: 'running',
          steps: [],
        };
        this.agents.set(agent.id, agent);
      }
      this.rememberToolCallAgent(toolCallId, agent.id);
      agent.status = 'running';
      if (clippedMessage) agent.message = clippedMessage;
      agent.currentStep = 'Sending message…';
      this.upsertStep(agent, {
        id: `${toolCallId}:msg`,
        kind: 'tool',
        title: 'Send message',
        ...(clippedMessageDetail ? { detail: clippedMessageDetail } : {}),
        status: 'running',
        updatedAt: observedAt,
      });
      return {
        action: 'sendInput',
        source: 'live',
        observedAt,
        ...(clippedMessage ? { task: clippedMessage } : {}),
        agents: [this.toAgentSnapshot(agent)],
      };
    }

    // manage_subagents
    const targets = this.resolveManageTargets(manageAction, update.subagentIds, toolCallId, title);
    if (!targets.length) return undefined;
    for (const agent of targets) {
      agent.currentStep = manageAction === 'list' ? 'Inspecting subagents…' : 'Stopping subagent…';
      this.upsertStep(agent, {
        id: `${toolCallId}:manage`,
        kind: 'status',
        title: manageAction === 'list' ? 'List subagents' : 'Stop subagent',
        status: 'running',
        updatedAt: observedAt,
      });
    }
    return {
      action: classified.action,
      source: 'live',
      observedAt,
      agents: targets.map(agent => this.toAgentSnapshot(agent)),
    };
  }

  observeResult(
    toolCallId: string,
    title: string | undefined,
    canonicalName: string | undefined,
    update: AntigravityToolUpdate,
    observedAt: number,
  ): CodexSubagentObservation | undefined {
    const saved = this.callParams.get(toolCallId);
    const effectiveTitle = title ?? saved?.title;
    const effectiveCanon = canonicalName ?? saved?.canonicalName;
    const mergedParams = saved?.inputParams || update.inputParams
      ? { ...(saved?.inputParams ?? {}), ...(update.inputParams ?? {}) }
      : undefined;
    const classified = classifyAntigravitySubagentTool(effectiveTitle, effectiveCanon, mergedParams);
    if (!classified) return undefined;

    const failed = update.status === 'failed';
    const manageAction = stringParam(mergedParams, ['Action', 'action'])?.toLowerCase();
    const outputSnippet = clip(update.outputText, 600);
    const outputDetail = clip(outputSnippet, 200);

    if (classified.kind === 'invoke' || classified.kind === 'define') {
      const existingId = this.toolCallToAgentId.get(toolCallId) ?? toolCallId;
      let agent = this.agents.get(existingId);
      const conversationId = classified.kind === 'invoke' ? extractConversationIdFromOutput(update.outputText) : undefined;
      if (agent && conversationId && conversationId !== agent.id) {
        this.agents.delete(agent.id);
        agent.id = conversationId;
        this.agents.set(conversationId, agent);
        this.rememberToolCallAgent(toolCallId, conversationId);
      }
      if (!agent) {
        if (this.agents.size >= MAX_TRACKED_SUBAGENTS) return undefined;
        const role = stringParam(mergedParams, ['Role', 'role', 'Name', 'name']);
        const typeName = stringParam(mergedParams, ['TypeName', 'typeName', 'type_name']);
        const prompt = stringParam(mergedParams, ['Prompt', 'prompt', 'Description', 'description']);
        agent = {
          id: conversationId ?? toolCallId,
          toolCallId,
          path: buildAgentPath(role, typeName, effectiveTitle),
          role,
          typeName,
          task: clip(prompt, 400),
          status: failed ? 'errored' : 'completed',
          steps: [],
        };
        this.agents.set(agent.id, agent);
        this.rememberToolCallAgent(toolCallId, agent.id);
      }
      agent.status = failed ? 'errored' : 'completed';
      agent.currentStep = undefined;
      if (outputSnippet) agent.latestText = outputSnippet;
      const stepDetail = conversationId ? `Session ${conversationId}` : outputDetail;
      this.upsertStep(agent, {
        id: `${toolCallId}:call`,
        kind: 'tool',
        title: classified.kind === 'invoke'
          ? (agent.role ? `Invoke ${agent.role}` : 'Invoke subagent')
          : (agent.role ? `Define ${agent.role}` : 'Define subagent'),
        ...(stepDetail ? { detail: stepDetail } : {}),
        status: failed ? 'error' : 'done',
        updatedAt: observedAt,
      });
      return {
        action: classified.action,
        source: 'live',
        observedAt,
        ...(agent.task ? { task: agent.task } : {}),
        agents: [this.toAgentSnapshot(agent)],
      };
    }

    if (classified.kind === 'message') {
      const recipient = stringParam(mergedParams, ['Recipient', 'recipient']);
      const targetId = this.toolCallToAgentId.get(toolCallId) ?? recipient ?? toolCallId;
      let agent = this.agents.get(targetId);
      if (!agent) {
        if (this.agents.size >= MAX_TRACKED_SUBAGENTS) return undefined;
        agent = {
          id: targetId,
          toolCallId,
          path: buildAgentPath(undefined, undefined, recipient ? `Subagent ${recipient.slice(0, 8)}` : effectiveTitle),
          status: failed ? 'errored' : 'completed',
          steps: [],
        };
        this.agents.set(agent.id, agent);
      }
      agent.status = failed ? 'errored' : 'completed';
      agent.currentStep = undefined;
      if (outputSnippet) agent.latestText = outputSnippet;
      this.upsertStep(agent, {
        id: `${toolCallId}:msg`,
        kind: 'tool',
        title: 'Send message',
        ...(outputDetail ? { detail: outputDetail } : {}),
        status: failed ? 'error' : 'done',
        updatedAt: observedAt,
      });
      return {
        action: 'sendInput',
        source: 'live',
        observedAt,
        agents: [this.toAgentSnapshot(agent)],
      };
    }

    // manage_subagents result
    const targets = this.resolveManageTargets(manageAction, update.subagentIds ?? saved?.subagentIds, toolCallId, effectiveTitle);
    if (!targets.length) return undefined;
    for (const agent of targets) {
      if (failed) {
        agent.status = 'errored';
      } else if (manageAction === 'kill' || manageAction === 'kill_all') {
        agent.status = 'shutdown';
      } else if (agent.status === 'running') {
        agent.status = 'completed';
      }
      agent.currentStep = undefined;
      if (outputSnippet) agent.latestText = outputSnippet;
      this.upsertStep(agent, {
        id: `${toolCallId}:manage`,
        kind: 'status',
        title: manageAction === 'list' ? 'List subagents' : 'Stop subagent',
        ...(outputDetail ? { detail: outputDetail } : {}),
        status: failed ? 'error' : 'done',
        updatedAt: observedAt,
      });
    }
    return {
      action: classified.action,
      source: 'live',
      observedAt,
      agents: targets.map(agent => this.toAgentSnapshot(agent)),
    };
  }

  private resolveManageTargets(
    manageAction: string | undefined,
    subagentIds: readonly string[] | undefined,
    toolCallId: string,
    title: string | undefined,
  ): TrackedSubagent[] {
    if (manageAction === 'kill_all' || manageAction === 'list') {
      const existing = [...this.agents.values()];
      if (existing.length > 0) return existing;
    }
    if (subagentIds && subagentIds.length > 0) {
      const matched: TrackedSubagent[] = [];
      for (const id of subagentIds) {
        let agent = this.agents.get(id);
        if (!agent && this.agents.size < MAX_TRACKED_SUBAGENTS) {
          agent = { id, toolCallId, path: `Subagent ${id.slice(0, 8)}`, status: 'running', steps: [] };
          this.agents.set(id, agent);
        }
        if (agent) matched.push(agent);
      }
      if (matched.length > 0) return matched;
    }
    const fallbackId = this.toolCallToAgentId.get(toolCallId) ?? toolCallId;
    let fallback = this.agents.get(fallbackId);
    if (!fallback) {
      if (this.agents.size >= MAX_TRACKED_SUBAGENTS) return [];
      fallback = { id: fallbackId, toolCallId, path: clip(title, 160), status: 'running', steps: [] };
      this.agents.set(fallbackId, fallback);
    }
    return [fallback];
  }
}
