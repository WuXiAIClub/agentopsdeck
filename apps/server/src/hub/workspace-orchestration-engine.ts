import { randomUUID } from 'node:crypto';
import type {
  OrchestrationGroup,
  OrchestrationMember,
  OrchestrationTask,
  OrchestrationTaskInput,
} from '@agentopsdeck/shared';
import type { AsyncConnectorClientResolver } from './async-connector-client.js';
import type { ConnectorClient, ConnectorClientResolver } from './connector-client.js';
import { decodeHubSessionId } from './session-id.js';
import {
  OrchestrationError,
  type OrchestrationStateAction,
  type OrchestrationStoreLike,
} from './workspace-orchestration.js';

export type OrchestrationDispatchTransport = {
  asyncConnectorClient?: AsyncConnectorClientResolver;
  connectorClient?: ConnectorClientResolver;
};

export type OrchestrationLiveNotification = {
  type: 'group.updated' | 'task.updated' | 'task.dispatched' | 'report.delivered' | 'state.changed';
  groupId: string;
  taskId?: string;
  ts: number;
};

export type OrchestrationReportInput = {
  status: 'completed' | 'failed';
  summary: string;
  errorMessage?: string;
};

export type OrchestrationDispatchResult = {
  task: OrchestrationTask;
  delivered: boolean;
  error?: string;
};

export type OrchestrationReportResult = {
  task: OrchestrationTask;
  deliveredReport: boolean;
  reportedTaskIds: string[];
  reportError?: string;
};

export type OrchestrationStateTransitionResult = {
  group: OrchestrationGroup;
  cancelledTaskIds: string[];
  interruptedSessionIds: string[];
  dispatchedTaskIds: string[];
};

type ConnectorSessionClient = Pick<ConnectorClient, 'jsonResponse'>;

function memberLabel(group: OrchestrationGroup, sessionId: string): string {
  const member = group.members.find(entry => entry.sessionId === sessionId);
  if (!member) return sessionId;
  return member.displayLabel ? `${member.displayLabel} (${member.role})` : `${sessionId} (${member.role})`;
}

export function buildDispatchPrompt(
  group: OrchestrationGroup,
  task: OrchestrationTask,
  targetMember?: OrchestrationMember,
): string {
  const sender = memberLabel(group, task.fromSessionId);
  const lines: string[] = [
    `[AgentOpsDeck Orchestration · Task Dispatch]`,
    `Group: ${group.name} (${group.id})`,
    `Task ID: ${task.id}`,
    `From: ${sender}`,
    `Priority: ${task.priority} | Hop: ${task.hop}/${group.policy.maxHops}`,
    `Title: ${task.title}`,
  ];
  if (targetMember?.role) {
    lines.push(`Assigned Role: ${targetMember.role}${targetMember.specialty ? ` (${targetMember.specialty})` : ''}`);
  }
  if (targetMember?.systemGuidance) {
    lines.push(`Role Guidance: ${targetMember.systemGuidance}`);
  }
  lines.push('', 'Task Instructions:', task.prompt);
  lines.push(
    '',
    'When finished, report your outcome concisely including key findings, files changed, or blockers so the coordinator can continue.',
  );
  return lines.join('\n');
}

export function buildReportPrompt(
  group: OrchestrationGroup,
  tasks: OrchestrationTask[],
): string {
  const isBatch = tasks.length > 1;
  const lines: string[] = [
    isBatch
      ? `[AgentOpsDeck Orchestration · Aggregated Worker Report (${tasks.length} tasks)]`
      : `[AgentOpsDeck Orchestration · Worker Report]`,
    `Group: ${group.name} (${group.id})`,
  ];
  for (const task of tasks) {
    const worker = memberLabel(group, task.toSessionId);
    lines.push(
      '',
      `### Task: ${task.title} (${task.id})`,
      `- Worker: ${worker}`,
      `- Status: ${task.status}`,
    );
    if (task.resultSummary) {
      lines.push(`- Summary: ${task.resultSummary}`);
    }
    if (task.errorMessage) {
      lines.push(`- Error: ${task.errorMessage}`);
    }
  }
  lines.push('', 'Review the reported result(s) and decide the next step or dispatch follow-up tasks as needed.');
  return lines.join('\n');
}

export class WorkspaceOrchestrationEngine {
  private readonly listeners = new Map<string, Set<(notification: OrchestrationLiveNotification) => void>>();

  constructor(
    private readonly store: OrchestrationStoreLike,
    private readonly transport: OrchestrationDispatchTransport = {},
    private readonly now: () => number = () => Date.now(),
  ) {}

  subscribe(
    userId: string,
    groupId: string,
    listener: (notification: OrchestrationLiveNotification) => void,
  ): () => void {
    const key = `${userId}:${groupId}`;
    let set = this.listeners.get(key);
    if (!set) {
      set = new Set();
      this.listeners.set(key, set);
    }
    set.add(listener);
    return () => {
      const current = this.listeners.get(key);
      if (!current) return;
      current.delete(listener);
      if (current.size === 0) this.listeners.delete(key);
    };
  }

  emit(
    userId: string,
    groupId: string,
    type: OrchestrationLiveNotification['type'],
    taskId?: string,
  ): void {
    const set = this.listeners.get(`${userId}:${groupId}`);
    if (!set || set.size === 0) return;
    const notification: OrchestrationLiveNotification = {
      type,
      groupId,
      ...(taskId ? { taskId } : {}),
      ts: this.now(),
    };
    for (const listener of set) {
      try {
        listener(notification);
      } catch {
        /* Observer errors must not break orchestration state transitions. */
      }
    }
  }

  private hasTransport(): boolean {
    return Boolean(this.transport.asyncConnectorClient || this.transport.connectorClient);
  }

  private async resolveClient(
    userId: string,
    connectionId: string,
    request?: Request,
  ): Promise<ConnectorSessionClient> {
    if (this.transport.asyncConnectorClient && request) {
      return this.transport.asyncConnectorClient(request, connectionId, { expectedUserId: userId });
    }
    if (this.transport.connectorClient) {
      return this.transport.connectorClient(connectionId, false, userId);
    }
    throw new Error('orchestration_connector_transport_unavailable');
  }

  private async sendMessageToSession(
    userId: string,
    hubSessionId: string,
    message: string,
    idempotencyKey: string,
    request?: Request,
    signal?: AbortSignal,
  ): Promise<{ messageId?: string }> {
    const decoded = decodeHubSessionId(hubSessionId);
    if (!decoded) {
      throw new Error('invalid_hub_session_id');
    }
    const client = await this.resolveClient(userId, decoded.connectionId, request);
    const result = await client.jsonResponse<{ messageId?: string; id?: string; message?: { id?: string } }>(
      `/sessions/${encodeURIComponent(decoded.remoteSessionKey)}/messages`,
      {
        method: 'POST',
        ...(signal ? { signal } : {}),
        headers: {
          'content-type': 'application/json',
          'idempotency-key': idempotencyKey,
        },
        body: JSON.stringify({
          message,
          idempotencyKey,
        }),
      },
    );
    const body = result.body;
    const messageId = body?.messageId ?? body?.message?.id ?? body?.id;
    return { ...(typeof messageId === 'string' && messageId ? { messageId } : {}) };
  }

  private async interruptSessionBestEffort(
    userId: string,
    hubSessionId: string,
    request?: Request,
    signal?: AbortSignal,
  ): Promise<boolean> {
    const decoded = decodeHubSessionId(hubSessionId);
    if (!decoded) return false;
    try {
      const client = await this.resolveClient(userId, decoded.connectionId, request);
      await client.jsonResponse(
        `/sessions/${encodeURIComponent(decoded.remoteSessionKey)}/interrupt`,
        {
          method: 'POST',
          ...(signal ? { signal } : {}),
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({}),
        },
      );
      return true;
    } catch {
      return false;
    }
  }

  async createAndMaybeDispatchTask(
    userId: string,
    groupId: string,
    input: OrchestrationTaskInput,
    options?: { autoDispatch?: boolean; request?: Request; signal?: AbortSignal },
  ): Promise<OrchestrationDispatchResult> {
    const task = this.store.createTask(userId, groupId, input);
    this.emit(userId, groupId, 'task.updated', task.id);
    const group = this.store.getGroup(userId, groupId);
    const shouldAuto = options?.autoDispatch !== false
      && group.state === 'running'
      && group.policy.dispatchMode === 'auto'
      && this.hasTransport();
    if (!shouldAuto) {
      return { task, delivered: false };
    }
    return this.dispatchTask(userId, groupId, task.id, {
      ...(options?.request ? { request: options.request } : {}),
      ...(options?.signal ? { signal: options.signal } : {}),
    });
  }

  async dispatchTask(
    userId: string,
    groupId: string,
    taskId: string,
    options?: { request?: Request; signal?: AbortSignal },
  ): Promise<OrchestrationDispatchResult> {
    const group = this.store.getGroup(userId, groupId);
    if (group.state === 'paused' || group.state === 'stopped') {
      throw new OrchestrationError(409, 'orchestration_group_not_active');
    }
    const task = this.store.getTask(userId, groupId, taskId);
    if (task.status !== 'pending') {
      throw new OrchestrationError(409, 'orchestration_task_not_pending');
    }
    if (task.hop > group.policy.maxHops) {
      throw new OrchestrationError(409, 'orchestration_max_hops_exceeded');
    }
    const target = group.members.find(member => member.sessionId === task.toSessionId);
    if (!target || !target.enabled) {
      throw new OrchestrationError(409, 'orchestration_target_unavailable');
    }
    if (!this.hasTransport()) {
      throw new OrchestrationError(409, 'orchestration_transport_unavailable');
    }

    const prompt = buildDispatchPrompt(group, task, target);
    const idempotencyKey = `aod-orch-dispatch-${task.id}-${randomUUID().slice(0, 8)}`;
    try {
      const sent = await this.sendMessageToSession(
        userId,
        task.toSessionId,
        prompt,
        idempotencyKey,
        options?.request,
        options?.signal,
      );
      const updated = this.store.updateTask(userId, groupId, task.id, {
        status: 'dispatched',
        ...(sent.messageId ? { dispatchedMessageId: sent.messageId } : {}),
      });
      this.emit(userId, groupId, 'task.dispatched', updated.id);
      return { task: updated, delivered: true };
    } catch (error) {
      const reason = error instanceof Error ? error.message : 'dispatch_failed';
      const failed = this.store.updateTask(userId, groupId, task.id, {
        status: 'failed',
        errorMessage: `Dispatch failed: ${reason}`.slice(0, 500),
      });
      this.emit(userId, groupId, 'task.updated', failed.id);
      return { task: failed, delivered: false, error: reason };
    }
  }

  async reportTask(
    userId: string,
    groupId: string,
    taskId: string,
    input: OrchestrationReportInput,
    options?: { request?: Request; signal?: AbortSignal },
  ): Promise<OrchestrationReportResult> {
    const group = this.store.getGroup(userId, groupId);
    const updated = this.store.updateTask(userId, groupId, taskId, {
      status: input.status,
      resultSummary: input.summary,
      ...(input.errorMessage ? { errorMessage: input.errorMessage } : {}),
    });
    this.emit(userId, groupId, 'task.updated', updated.id);

    if (!this.hasTransport() || group.state === 'stopped') {
      return { task: updated, deliveredReport: false, reportedTaskIds: [] };
    }

    const reportMode = group.policy.reportMode;
    let tasksToReport: OrchestrationTask[] = [];

    if (reportMode === 'immediate') {
      tasksToReport = [updated];
    } else if (reportMode === 'hybrid' && updated.status === 'failed') {
      tasksToReport = [updated];
    } else {
      // 'batch' or 'hybrid' success: wait until all sibling tasks from the same sender + parent are terminal.
      const allTasks = this.store.listTasks(userId, groupId, { limit: 200 });
      const siblings = allTasks.filter(entry =>
        entry.fromSessionId === updated.fromSessionId
        && (entry.parentTaskId ?? null) === (updated.parentTaskId ?? null)
        && entry.reportedAt === undefined,
      );
      const hasPendingSibling = siblings.some(entry => this.store.isActiveStatus(entry.status));
      if (!hasPendingSibling && siblings.length > 0) {
        tasksToReport = siblings.filter(entry => entry.status === 'completed' || entry.status === 'failed');
      }
    }

    if (tasksToReport.length === 0) {
      return { task: updated, deliveredReport: false, reportedTaskIds: [] };
    }

    const prompt = buildReportPrompt(group, tasksToReport);
    const idempotencyKey = `aod-orch-report-${updated.id}-${randomUUID().slice(0, 8)}`;
    try {
      await this.sendMessageToSession(
        userId,
        updated.fromSessionId,
        prompt,
        idempotencyKey,
        options?.request,
        options?.signal,
      );
      const reportedIds: string[] = [];
      let latestUpdated = updated;
      for (const entry of tasksToReport) {
        const marked = this.store.markTaskReported(
          userId,
          groupId,
          entry.id,
          `Reported "${entry.title}" (${entry.status}) to ${entry.fromSessionId}`,
        );
        reportedIds.push(marked.id);
        if (marked.id === updated.id) latestUpdated = marked;
      }
      this.emit(userId, groupId, 'report.delivered', updated.id);
      return { task: latestUpdated, deliveredReport: true, reportedTaskIds: reportedIds };
    } catch (error) {
      const reason = error instanceof Error ? error.message : 'report_delivery_failed';
      return { task: updated, deliveredReport: false, reportedTaskIds: [], reportError: reason };
    }
  }

  async transitionGroupState(
    userId: string,
    groupId: string,
    action: OrchestrationStateAction,
    options?: { request?: Request; signal?: AbortSignal },
  ): Promise<OrchestrationStateTransitionResult> {
    const activeSessionsBeforeStop = action === 'stop'
      ? Array.from(new Set(
        this.store.listTasks(userId, groupId, { limit: 200 })
          .filter(task => task.status === 'dispatched' || task.status === 'running')
          .map(task => task.toSessionId),
      ))
      : [];

    const { group, cancelledTaskIds } = this.store.setGroupState(userId, groupId, action);
    this.emit(userId, groupId, 'state.changed');

    const interruptedSessionIds: string[] = [];
    if (action === 'stop' && this.hasTransport()) {
      for (const sessionId of activeSessionsBeforeStop) {
        const ok = await this.interruptSessionBestEffort(userId, sessionId, options?.request, options?.signal);
        if (ok) interruptedSessionIds.push(sessionId);
      }
    }

    const dispatchedTaskIds: string[] = [];
    if ((action === 'start' || action === 'resume') && group.policy.dispatchMode === 'auto' && this.hasTransport()) {
      const pending = this.store.listTasks(userId, groupId, { status: 'pending', limit: group.policy.maxConcurrentDispatches });
      for (const task of pending) {
        const res = await this.dispatchTask(userId, groupId, task.id, options);
        if (res.delivered) dispatchedTaskIds.push(task.id);
      }
    }

    return { group, cancelledTaskIds, interruptedSessionIds, dispatchedTaskIds };
  }
}
