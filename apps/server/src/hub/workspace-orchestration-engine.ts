import { randomUUID } from 'node:crypto';
import {
  buildRoleContextPreamble,
  defangOrchestrationDirectives,
  parseOrchestrationDirectives,
  resolveOrchestrationTargetMember,
  type OrchestrationGroup,
  type OrchestrationMember,
  type OrchestrationTask,
  type OrchestrationTaskInput,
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

const MAX_TRACKED_HARVEST_GROUPS = 512;
const MAX_TRACKED_ROLE_REVISIONS = 4096;
const HARVEST_MEMBER_TIMEOUT_MS = 4_000;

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
  injectedSessionIds?: string[];
};

export type OrchestrationDirectiveProcessingResult = {
  processed: number;
  dispatchedTaskIds: string[];
  reportedTaskIds: string[];
  skippedReasons: string[];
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
    'When finished, emit a structured report block so the coordinator receives your outcome automatically:',
    '```aod-report',
    `{"taskId": "${task.id}", "status": "completed", "summary": "<concise outcome, files changed, or blockers>"}`,
    '```',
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
      lines.push(`- Summary: ${defangOrchestrationDirectives(task.resultSummary)}`);
    }
    if (task.errorMessage) {
      lines.push(`- Error: ${defangOrchestrationDirectives(task.errorMessage)}`);
    }
  }
  lines.push('', 'Review the reported result(s) and decide the next step or dispatch follow-up tasks as needed.');
  return lines.join('\n');
}

export class WorkspaceOrchestrationEngine {
  private readonly listeners = new Map<string, Set<(notification: OrchestrationLiveNotification) => void>>();
  private readonly harvestedMessages = new Map<string, Set<string>>();
  private readonly harvestInFlight = new Map<string, Promise<OrchestrationDirectiveProcessingResult>>();
  private readonly lastHarvestAt = new Map<string, number>();
  private readonly injectedRoleRevisions = new Map<string, string>();
  private backgroundTimer: ReturnType<typeof setInterval> | undefined;
  private backgroundTickInFlight: Promise<void> | undefined;
  private backgroundStopped = false;
  private backgroundStarted = false;
  private readonly eventStreams = new Map<string, { controller: AbortController; done: Promise<void> }>();
  private readonly streamSessionTargets = new Map<string, Array<{ groupId: string; hubSessionId: string; remoteSessionKey: string }>>();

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

  async harvestSessionDirectives(
    userId: string,
    groupId: string,
    sessionId: string,
    options?: { request?: Request; signal?: AbortSignal; limit?: number },
  ): Promise<OrchestrationDirectiveProcessingResult> {
    const empty: OrchestrationDirectiveProcessingResult = {
      processed: 0,
      dispatchedTaskIds: [],
      reportedTaskIds: [],
      skippedReasons: [],
    };
    if (!this.hasTransport()) return empty;
    let group: OrchestrationGroup;
    try {
      group = this.store.getGroup(userId, groupId);
    } catch {
      return empty;
    }
    if (group.state !== 'running') return empty;
    const member = group.members.find(entry => entry.sessionId === sessionId && entry.enabled && entry.role !== 'observer');
    if (!member) return empty;

    const groupKey = `${userId}:${groupId}`;
    const timeoutSignal = AbortSignal.timeout(HARVEST_MEMBER_TIMEOUT_MS);
    const memberSignal = options?.signal ? AbortSignal.any([options.signal, timeoutSignal]) : timeoutSignal;
    let messages: Array<{ key: string; text: string }>;
    try {
      messages = await this.fetchRecentAssistantMessages(
        userId,
        member.sessionId,
        options?.limit ?? 4,
        options?.request,
        memberSignal,
      );
    } catch {
      return empty;
    }
    const pendingDirectives: Array<{ sessionId: string; text: string }> = [];
    for (const msg of messages) {
      if (!msg.text.includes('aod-dispatch') && !msg.text.includes('aod-report') && !msg.text.includes('[[aod:')) {
        continue;
      }
      if (!this.markHarvestedMessage(groupKey, member.sessionId, msg.key)) {
        continue;
      }
      pendingDirectives.push({ sessionId: member.sessionId, text: msg.text });
    }
    if (pendingDirectives.length === 0) return empty;
    const dispatchedTaskIds: string[] = [];
    const reportedTaskIds: string[] = [];
    const skippedReasons: string[] = [];
    let processed = 0;
    for (const directive of pendingDirectives) {
      const result = await this.processAgentMessage(userId, groupId, directive.sessionId, directive.text, {
        ...(options?.request ? { request: options.request } : {}),
        ...(options?.signal ? { signal: options.signal } : {}),
      });
      processed += result.processed;
      dispatchedTaskIds.push(...result.dispatchedTaskIds);
      reportedTaskIds.push(...result.reportedTaskIds);
      skippedReasons.push(...result.skippedReasons);
    }
    return { processed, dispatchedTaskIds, reportedTaskIds, skippedReasons };
  }

  startBackgroundLoop(reconcileIntervalMs = 60_000): void {
    if (this.backgroundStarted || !this.hasTransport()) return;
    if (typeof this.store.listRunningGroups !== 'function') return;
    this.backgroundStarted = true;
    this.backgroundStopped = false;
    this.syncEventSubscriptions();
    const effectiveInterval = Math.max(5_000, reconcileIntervalMs);
    this.backgroundTimer = setInterval(() => {
      this.syncEventSubscriptions();
      void this.runBackgroundHarvestTick(effectiveInterval);
    }, effectiveInterval);
    this.backgroundTimer.unref?.();
  }

  async stopBackgroundLoop(): Promise<void> {
    this.backgroundStopped = true;
    this.backgroundStarted = false;
    if (this.backgroundTimer) {
      clearInterval(this.backgroundTimer);
      this.backgroundTimer = undefined;
    }
    const streams = [...this.eventStreams.values()];
    this.eventStreams.clear();
    this.streamSessionTargets.clear();
    for (const stream of streams) {
      stream.controller.abort();
    }
    if (streams.length > 0) {
      await Promise.allSettled(streams.map(stream => stream.done));
    }
    if (this.backgroundTickInFlight) {
      await this.backgroundTickInFlight.catch(() => {});
    }
  }

  syncEventSubscriptions(): void {
    if (!this.backgroundStarted || this.backgroundStopped || !this.hasTransport()) return;
    if (typeof this.store.listRunningGroups !== 'function') return;
    let running: Array<{ userId: string; groupId: string }>;
    try {
      running = this.store.listRunningGroups();
    } catch {
      return;
    }
    const desired = new Map<string, Array<{ groupId: string; hubSessionId: string; remoteSessionKey: string }>>();
    for (const { userId, groupId } of running) {
      let group: OrchestrationGroup;
      try {
        group = this.store.getGroup(userId, groupId);
      } catch {
        continue;
      }
      if (group.state !== 'running') continue;
      for (const member of group.members) {
        if (!member.enabled || member.role === 'observer') continue;
        const decoded = decodeHubSessionId(member.sessionId);
        if (!decoded) continue;
        const streamKey = `${userId}:${decoded.connectionId}`;
        let targets = desired.get(streamKey);
        if (!targets) {
          targets = [];
          desired.set(streamKey, targets);
        }
        targets.push({ groupId, hubSessionId: member.sessionId, remoteSessionKey: decoded.remoteSessionKey });
      }
    }

    for (const [streamKey, stream] of this.eventStreams.entries()) {
      if (!desired.has(streamKey)) {
        this.eventStreams.delete(streamKey);
        this.streamSessionTargets.delete(streamKey);
        stream.controller.abort();
      }
    }

    for (const [streamKey, targets] of desired.entries()) {
      this.streamSessionTargets.set(streamKey, targets);
      if (this.eventStreams.has(streamKey)) continue;
      const sep = streamKey.indexOf(':');
      const userId = streamKey.slice(0, sep);
      const connectionId = streamKey.slice(sep + 1);
      const controller = new AbortController();
      const done = this.watchConnectorEvents(streamKey, userId, connectionId, controller.signal);
      this.eventStreams.set(streamKey, { controller, done });
    }
  }

  private async watchConnectorEvents(
    streamKey: string,
    userId: string,
    connectionId: string,
    signal: AbortSignal,
  ): Promise<void> {
    let retryDelayMs = 1_000;
    while (!signal.aborted && !this.backgroundStopped) {
      try {
        const client = await this.resolveClient(userId, connectionId) as ConnectorSessionClient & {
          events?: (signal: AbortSignal, cursor?: string) => AsyncIterable<{ event?: string; data?: string; id?: string }>;
        };
        if (typeof client.events !== 'function') return;
        retryDelayMs = 1_000;
        for await (const frame of client.events(signal)) {
          if (signal.aborted || this.backgroundStopped) break;
          if (frame.event === 'heartbeat' || !frame.data) continue;
          let payload: Record<string, unknown>;
          try {
            payload = JSON.parse(frame.data) as Record<string, unknown>;
          } catch {
            continue;
          }
          const eventType = typeof payload.type === 'string' ? payload.type : frame.event;
          if (eventType !== 'message.created' && eventType !== 'session.updated' && eventType !== 'turn.completed') {
            continue;
          }
          const remoteSessionKey = typeof payload.sessionKey === 'string'
            ? payload.sessionKey
            : (typeof payload.sessionId === 'string' ? payload.sessionId : '');
          if (!remoteSessionKey) continue;
          const targets = this.streamSessionTargets.get(streamKey);
          if (!targets || targets.length === 0) continue;
          for (const entry of targets) {
            if (entry.remoteSessionKey !== remoteSessionKey) continue;
            void this.harvestSessionDirectives(userId, entry.groupId, entry.hubSessionId, { signal }).catch(() => undefined);
          }
        }
      } catch {
        if (signal.aborted || this.backgroundStopped) return;
      }
      if (signal.aborted || this.backgroundStopped) return;
      await new Promise<void>(resolve => {
        const timer = setTimeout(resolve, retryDelayMs);
        timer.unref?.();
        signal.addEventListener('abort', () => { clearTimeout(timer); resolve(); }, { once: true });
      });
      retryDelayMs = Math.min(30_000, retryDelayMs * 2);
    }
  }

  async runBackgroundHarvestTick(intervalMs = 60_000): Promise<void> {
    if (this.backgroundStopped || !this.hasTransport()) return;
    if (typeof this.store.listRunningGroups !== 'function') return;
    if (this.backgroundTickInFlight) return this.backgroundTickInFlight;
    const tick = (async () => {
      let running: Array<{ userId: string; groupId: string }>;
      try {
        running = this.store.listRunningGroups!();
      } catch {
        return;
      }
      if (running.length === 0) return;
      const minIntervalMs = Math.max(250, Math.floor(intervalMs * 0.5));
      await Promise.allSettled(
        running.map(({ userId, groupId }) =>
          this.harvestGroupDirectives(userId, groupId, {
            limitPerSession: 8,
            minIntervalMs,
          }).catch(() => undefined),
        ),
      );
    })();
    this.backgroundTickInFlight = tick;
    try {
      await tick;
    } finally {
      if (this.backgroundTickInFlight === tick) {
        this.backgroundTickInFlight = undefined;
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

  private async fetchRecentAssistantMessages(
    userId: string,
    hubSessionId: string,
    limit: number,
    request?: Request,
    signal?: AbortSignal,
  ): Promise<Array<{ key: string; text: string }>> {
    const rawMessages = (await this.fetchRecentSessionMessages(userId, hubSessionId, limit, request, signal)) ?? [];
    const output: Array<{ key: string; text: string }> = [];
    for (let index = 0; index < rawMessages.length; index += 1) {
      const entry = rawMessages[index];
      if (
        !entry
        || entry.role !== 'assistant'
        || typeof entry.text !== 'string'
        || !entry.text.trim()
        || entry.parentToolUseId !== undefined
        || entry.contentTruncated === true
      ) {
        continue;
      }
      const key = typeof entry.id === 'string' && entry.id.trim().length > 0
        ? entry.id.trim()
        : `${entry.timestamp ?? 'ts'}:${entry.text.length}:${entry.text.slice(0, 64)}`;
      output.push({ key, text: entry.text });
    }
    return output;
  }

  private async fetchRecentSessionMessages(
    userId: string,
    hubSessionId: string,
    limit: number,
    request?: Request,
    signal?: AbortSignal,
  ): Promise<Array<{ id?: string; role?: string; text?: string; timestamp?: string | number; parentToolUseId?: string; contentTruncated?: boolean }> | null> {
    const decoded = decodeHubSessionId(hubSessionId);
    if (!decoded) return [];
    const client = await this.resolveClient(userId, decoded.connectionId, request);
    const result = await client.jsonResponse<{
      messages?: Array<{ id?: string; role?: string; text?: string; timestamp?: string | number; parentToolUseId?: string; contentTruncated?: boolean }>;
    }>(
      `/sessions/${encodeURIComponent(decoded.remoteSessionKey)}/messages?limit=${encodeURIComponent(String(limit))}`,
      {
        method: 'GET',
        ...(signal ? { signal } : {}),
      },
    );
    return Array.isArray(result.body?.messages) ? result.body.messages : null;
  }

  private markHarvestedMessage(groupKey: string, sessionId: string, messageKey: string): boolean {
    let seen = this.harvestedMessages.get(groupKey);
    if (!seen) {
      seen = new Set<string>();
      this.harvestedMessages.set(groupKey, seen);
      while (this.harvestedMessages.size > MAX_TRACKED_HARVEST_GROUPS) {
        const oldestGroup = this.harvestedMessages.keys().next().value;
        if (typeof oldestGroup !== 'string') break;
        this.harvestedMessages.delete(oldestGroup);
      }
    } else {
      this.harvestedMessages.delete(groupKey);
      this.harvestedMessages.set(groupKey, seen);
    }
    const compositeKey = `${sessionId}::${messageKey}`;
    if (seen.has(compositeKey)) return false;
    seen.add(compositeKey);
    if (seen.size > 4000) {
      const oldest = seen.values().next().value;
      if (typeof oldest === 'string') seen.delete(oldest);
    }
    return true;
  }

  private recordInjectedRoleRevision(cacheKey: string, fingerprint: string): void {
    this.injectedRoleRevisions.delete(cacheKey);
    this.injectedRoleRevisions.set(cacheKey, fingerprint);
    while (this.injectedRoleRevisions.size > MAX_TRACKED_ROLE_REVISIONS) {
      const oldestKey = this.injectedRoleRevisions.keys().next().value;
      if (typeof oldestKey !== 'string') break;
      this.injectedRoleRevisions.delete(oldestKey);
    }
  }

  clearGroup(userId: string, groupId: string): void {
    const groupKey = `${userId}:${groupId}`;
    this.harvestedMessages.delete(groupKey);
    this.listeners.delete(groupKey);
    const rolePrefix = `${groupKey}:`;
    for (const key of this.injectedRoleRevisions.keys()) {
      if (key.startsWith(rolePrefix)) {
        this.injectedRoleRevisions.delete(key);
      }
    }
  }

  async harvestGroupDirectives(
    userId: string,
    groupId: string,
    options?: { request?: Request; signal?: AbortSignal; limitPerSession?: number; minIntervalMs?: number },
  ): Promise<OrchestrationDirectiveProcessingResult> {
    const empty: OrchestrationDirectiveProcessingResult = {
      processed: 0,
      dispatchedTaskIds: [],
      reportedTaskIds: [],
      skippedReasons: [],
    };
    if (!this.hasTransport()) return empty;
    const group = this.store.getGroup(userId, groupId);
    if (group.state !== 'running') return empty;

    const groupKey = `${userId}:${groupId}`;
    const existingFlight = this.harvestInFlight.get(groupKey);
    if (existingFlight) return existingFlight;
    const now = Date.now();
    const minIntervalMs = options?.minIntervalMs ?? 0;
    if (minIntervalMs > 0) {
      const last = this.lastHarvestAt.get(groupKey) ?? 0;
      if (now - last < minIntervalMs) return empty;
    }
    this.lastHarvestAt.set(groupKey, now);
    while (this.lastHarvestAt.size > MAX_TRACKED_HARVEST_GROUPS) {
      const oldest = this.lastHarvestAt.keys().next().value;
      if (oldest === undefined) break;
      this.lastHarvestAt.delete(oldest);
    }

    const run = (async (): Promise<OrchestrationDirectiveProcessingResult> => {
      const limit = options?.limitPerSession ?? 8;
      const dispatchedTaskIds: string[] = [];
      const reportedTaskIds: string[] = [];
      const skippedReasons: string[] = [];

      const roleInjectPromise = group.policy.autoInjectRoleContext
        ? (() => {
            const moderators = group.members
              .filter(member => member.enabled && member.role === 'moderator')
              .map(member => member.sessionId);
            if (moderators.length === 0) return Promise.resolve();
            return this.ensureRoleContextInjected(userId, groupId, moderators, options)
              .then(() => undefined, () => undefined);
          })()
        : Promise.resolve();

      const activeMembers = group.members.filter(member => member.enabled && member.role !== 'observer');
      const fetchedResults = await Promise.allSettled(
        activeMembers.map(async member => {
          const timeoutSignal = AbortSignal.timeout(HARVEST_MEMBER_TIMEOUT_MS);
          const memberSignal = options?.signal
            ? AbortSignal.any([options.signal, timeoutSignal])
            : timeoutSignal;
          return {
            member,
            messages: await this.fetchRecentAssistantMessages(
              userId,
              member.sessionId,
              limit,
              options?.request,
              memberSignal,
            ),
          };
        }),
      );
      const pendingDirectives: Array<{ sessionId: string; text: string }> = [];
      for (const fetched of fetchedResults) {
        if (fetched.status !== 'fulfilled') continue;
        const { member, messages } = fetched.value;
        for (const msg of messages) {
          if (!msg.text.includes('aod-dispatch') && !msg.text.includes('aod-report') && !msg.text.includes('[[aod:')) {
            continue;
          }
          if (!this.markHarvestedMessage(groupKey, member.sessionId, msg.key)) {
            continue;
          }
          pendingDirectives.push({ sessionId: member.sessionId, text: msg.text });
        }
      }
      if (pendingDirectives.length > 0) {
        const processedResults = await Promise.allSettled(
          pendingDirectives.map(item =>
            this.processAgentMessage(userId, groupId, item.sessionId, item.text, options),
          ),
        );
        for (const entry of processedResults) {
          if (entry.status !== 'fulfilled') continue;
          dispatchedTaskIds.push(...entry.value.dispatchedTaskIds);
          reportedTaskIds.push(...entry.value.reportedTaskIds);
          skippedReasons.push(...entry.value.skippedReasons);
        }
      }

      await roleInjectPromise;
      return {
        processed: dispatchedTaskIds.length + reportedTaskIds.length,
        dispatchedTaskIds,
        reportedTaskIds,
        skippedReasons,
      };
    })();

    this.harvestInFlight.set(groupKey, run);
    try {
      return await run;
    } finally {
      if (this.harvestInFlight.get(groupKey) === run) {
        this.harvestInFlight.delete(groupKey);
      }
    }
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
    const existing = this.store.getTask(userId, groupId, taskId);
    if (existing.reportedAt !== undefined) {
      return { task: existing, deliveredReport: false, reportedTaskIds: [] };
    }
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
    this.syncEventSubscriptions();

    const interruptedSessionIds: string[] = [];
    if (action === 'stop' && this.hasTransport()) {
      const interruptResults = await Promise.allSettled(
        activeSessionsBeforeStop.map(async sessionId => ({
          sessionId,
          ok: await this.interruptSessionBestEffort(userId, sessionId, options?.request, options?.signal),
        })),
      );
      for (const res of interruptResults) {
        if (res.status === 'fulfilled' && res.value.ok) {
          interruptedSessionIds.push(res.value.sessionId);
        }
      }
    }
    if (action === 'stop') {
      this.harvestedMessages.delete(`${userId}:${groupId}`);
    }

    const dispatchedTaskIds: string[] = [];
    let injectedSessionIds: string[] | undefined;
    if ((action === 'start' || action === 'resume') && this.hasTransport()) {
      if (group.policy.autoInjectRoleContext) {
        const autoTargets = group.members
          .filter(member => member.enabled && member.role === 'moderator')
          .map(member => member.sessionId);
        if (autoTargets.length > 0) {
          const injected = await this.ensureRoleContextInjected(userId, groupId, autoTargets, options);
          if (injected.injectedSessionIds.length > 0) {
            injectedSessionIds = injected.injectedSessionIds;
          }
        }
      }
      if (group.policy.dispatchMode === 'auto') {
        const pending = this.store.listTasks(userId, groupId, { status: 'pending', limit: group.policy.maxConcurrentDispatches });
        for (const task of pending) {
          const res = await this.dispatchTask(userId, groupId, task.id, options);
          if (res.delivered) dispatchedTaskIds.push(task.id);
        }
      }
    }

    return {
      group,
      cancelledTaskIds,
      interruptedSessionIds,
      dispatchedTaskIds,
      ...(injectedSessionIds ? { injectedSessionIds } : {}),
    };
  }

  getRoleContextPreamble(userId: string, groupId: string, sessionId: string): string | undefined {
    const group = this.store.getGroup(userId, groupId);
    const member = group.members.find(entry => entry.sessionId === sessionId && entry.enabled);
    if (!member) return undefined;
    return buildRoleContextPreamble(group, member);
  }

  private roleContextMarker(group: OrchestrationGroup): string {
    return `Group: ${group.name} (${group.id})`;
  }

  private roleContextFingerprint(group: OrchestrationGroup): string {
    const peers = group.members
      .filter(member => member.enabled)
      .map(member => `${member.sessionId}:${member.role}:${member.displayLabel ?? ''}:${member.specialty ?? ''}`)
      .sort()
      .join('|');
    return `${group.id}:${group.name}:${peers}`;
  }

  async ensureRoleContextInjected(
    userId: string,
    groupId: string,
    sessionIds?: string[],
    options?: { request?: Request; signal?: AbortSignal },
  ): Promise<{ injectedSessionIds: string[]; failedSessionIds: string[] }> {
    if (!this.hasTransport()) return { injectedSessionIds: [], failedSessionIds: [] };
    const group = this.store.getGroup(userId, groupId);
    if (!group.policy.autoInjectRoleContext || group.state !== 'running') {
      return { injectedSessionIds: [], failedSessionIds: [] };
    }
    const fingerprint = this.roleContextFingerprint(group);
    const marker = this.roleContextMarker(group);
    const targets = group.members.filter(member =>
      member.enabled && (!sessionIds || sessionIds.includes(member.sessionId)),
    );
    const missingSessionIds: string[] = [];
    const uncachedTargets = targets.filter(
      member => this.injectedRoleRevisions.get(`${userId}:${group.id}:${member.sessionId}`) !== fingerprint,
    );
    if (uncachedTargets.length === 0) {
      return { injectedSessionIds: [], failedSessionIds: [] };
    }
    const existingTasks = this.store.listTasks(userId, groupId, { limit: 1 });
    const groupAlreadyActive = existingTasks.length > 0;
    const historyChecks = await Promise.allSettled(
      uncachedTargets.map(async member => {
        const timeoutSignal = AbortSignal.timeout(HARVEST_MEMBER_TIMEOUT_MS);
        const memberSignal = options?.signal
          ? AbortSignal.any([options.signal, timeoutSignal])
          : timeoutSignal;
        const recent = await this.fetchRecentSessionMessages(
          userId,
          member.sessionId,
          24,
          options?.request,
          memberSignal,
        );
        return { member, recent };
      }),
    );
    for (const check of historyChecks) {
      if (check.status !== 'fulfilled' || check.value.recent === null) continue;
      const { member, recent } = check.value;
      const cacheKey = `${userId}:${group.id}:${member.sessionId}`;
      const alreadyInHistory = recent.some(entry =>
        typeof entry.text === 'string'
        && (
          (entry.text.includes('[AgentOpsDeck Orchestration · Role Context]') && entry.text.includes(marker))
          || (groupAlreadyActive && (entry.text.includes('aod-dispatch') || entry.text.includes('aod-report') || entry.text.includes(marker)))
        ),
      );
      if (alreadyInHistory) {
        this.recordInjectedRoleRevision(cacheKey, fingerprint);
        continue;
      }
      missingSessionIds.push(member.sessionId);
    }
    if (missingSessionIds.length === 0) {
      return { injectedSessionIds: [], failedSessionIds: [] };
    }
    const result = await this.injectRoleContext(userId, groupId, missingSessionIds, options);
    for (const sessionId of result.injectedSessionIds) {
      this.recordInjectedRoleRevision(`${userId}:${group.id}:${sessionId}`, fingerprint);
    }
    return result;
  }

  async injectRoleContext(
    userId: string,
    groupId: string,
    sessionIds?: string[],
    options?: { request?: Request; signal?: AbortSignal },
  ): Promise<{ injectedSessionIds: string[]; failedSessionIds: string[] }> {
    const group = this.store.getGroup(userId, groupId);
    const targets = group.members.filter(member =>
      member.enabled && (!sessionIds || sessionIds.includes(member.sessionId)),
    );
    const injectedSessionIds: string[] = [];
    const failedSessionIds: string[] = [];
    const fingerprint = this.roleContextFingerprint(group);
    await Promise.allSettled(
      targets.map(async member => {
        const preamble = buildRoleContextPreamble(group, member);
        const key = `aod-orch-role-${group.id}-${group.revision}-${randomUUID().slice(0, 8)}`;
        const timeoutSignal = AbortSignal.timeout(HARVEST_MEMBER_TIMEOUT_MS);
        const memberSignal = options?.signal
          ? AbortSignal.any([options.signal, timeoutSignal])
          : timeoutSignal;
        try {
          await this.sendMessageToSession(
            userId,
            member.sessionId,
            preamble,
            key,
            options?.request,
            memberSignal,
          );
          this.recordInjectedRoleRevision(`${userId}:${group.id}:${member.sessionId}`, fingerprint);
          injectedSessionIds.push(member.sessionId);
        } catch {
          failedSessionIds.push(member.sessionId);
        }
      }),
    );
    return { injectedSessionIds, failedSessionIds };
  }

  /**
   * Inspects an agent message for universal `aod-dispatch` / `aod-report` directives
   * and executes them under the group's hop, concurrency, loop, and state guardrails.
   */
  async processAgentMessage(
    userId: string,
    groupId: string,
    fromSessionId: string,
    messageText: string,
    options?: { request?: Request; signal?: AbortSignal },
  ): Promise<OrchestrationDirectiveProcessingResult> {
    const directives = parseOrchestrationDirectives(messageText);
    if (directives.length === 0) {
      return { processed: 0, dispatchedTaskIds: [], reportedTaskIds: [], skippedReasons: [] };
    }
    const group = this.store.getGroup(userId, groupId);
    const sender = group.members.find(entry => entry.sessionId === fromSessionId && entry.enabled);
    if (!sender) {
      return { processed: 0, dispatchedTaskIds: [], reportedTaskIds: [], skippedReasons: ['sender_not_member'] };
    }
    if (group.state === 'paused' || group.state === 'stopped') {
      return { processed: 0, dispatchedTaskIds: [], reportedTaskIds: [], skippedReasons: ['group_not_active'] };
    }

    const dispatchedTaskIds: string[] = [];
    const reportedTaskIds: string[] = [];
    const skippedReasons: string[] = [];
    const existingTasks = this.store.listTasks(userId, groupId, { limit: 200 });

    for (const directive of directives) {
      if (directive.kind === 'dispatch') {
        if (sender.role === 'observer') {
          skippedReasons.push('observer_cannot_dispatch');
          continue;
        }
        if (sender.role === 'worker' && group.policy.maxHops <= 1) {
          skippedReasons.push('worker_subdispatch_disallowed_by_hop_limit');
          continue;
        }
        const target = resolveOrchestrationTargetMember(group, directive.target);
        if (!target) {
          skippedReasons.push(`unknown_target:${directive.target}`);
          continue;
        }
        if (target.sessionId === fromSessionId) {
          skippedReasons.push('self_dispatch_loop');
          continue;
        }
        if (sender.role !== 'moderator' && target.role === 'moderator') {
          skippedReasons.push('cannot_dispatch_to_moderator');
          continue;
        }
        const ownInflight = existingTasks.filter(t =>
          t.toSessionId === fromSessionId && (t.status === 'dispatched' || t.status === 'running'),
        );
        let derivedParentTaskId: string | undefined;
        if (sender.role !== 'moderator') {
          if (directive.parentTaskId) {
            if (ownInflight.some(t => t.id === directive.parentTaskId)) {
              derivedParentTaskId = directive.parentTaskId;
            } else {
              skippedReasons.push('forged_parent_task');
              continue;
            }
          } else if (ownInflight.length === 1) {
            derivedParentTaskId = ownInflight[0]!.id;
          }
        } else if (
          directive.parentTaskId
          && existingTasks.some(t => t.id === directive.parentTaskId && t.fromSessionId === fromSessionId)
        ) {
          derivedParentTaskId = directive.parentTaskId;
        }
        // Loop guard: reject duplicate active dispatch with identical (from, to, title).
        const duplicateActive = existingTasks.some(entry =>
          this.store.isActiveStatus(entry.status)
          && entry.fromSessionId === fromSessionId
          && entry.toSessionId === target.sessionId
          && entry.title.trim().toLowerCase() === directive.title.trim().toLowerCase(),
        );
        if (duplicateActive) {
          skippedReasons.push(`duplicate_active_dispatch:${directive.title}`);
          continue;
        }
        // Restart-safe dedup: reject identical (from, to, title, prompt) already dispatched in this group.
        const duplicateCompleted = existingTasks.some(entry =>
          entry.fromSessionId === fromSessionId
          && entry.toSessionId === target.sessionId
          && entry.title.trim().toLowerCase() === directive.title.trim().toLowerCase()
          && entry.prompt.trim() === directive.prompt.trim(),
        );
        if (duplicateCompleted) {
          skippedReasons.push(`duplicate_dispatched:${directive.title}`);
          continue;
        }
        try {
          const created = await this.createAndMaybeDispatchTask(
            userId,
            groupId,
            {
              fromSessionId,
              toSessionId: target.sessionId,
              title: directive.title,
              prompt: directive.prompt,
              ...(directive.priority ? { priority: directive.priority } : {}),
              ...(derivedParentTaskId ? { parentTaskId: derivedParentTaskId } : {}),
            },
            options,
          );
          existingTasks.unshift(created.task);
          dispatchedTaskIds.push(created.task.id);
        } catch (error) {
          const code = error instanceof OrchestrationError ? error.code : 'dispatch_rejected';
          skippedReasons.push(code);
        }
      } else {
        // Report directive: match explicit taskId or fall back to latest active task assigned to this session.
        let targetTaskId = directive.taskId;
        if (!targetTaskId) {
          const activeAssigned = existingTasks.find(entry =>
            entry.toSessionId === fromSessionId
            && (entry.status === 'dispatched' || entry.status === 'running' || entry.status === 'pending'),
          );
          targetTaskId = activeAssigned?.id;
        }
        if (!targetTaskId) {
          skippedReasons.push('no_matching_active_task');
          continue;
        }
        const matchedTask = existingTasks.find(entry => entry.id === targetTaskId);
        if (!matchedTask) {
          skippedReasons.push('no_matching_active_task');
          continue;
        }
        if (matchedTask.toSessionId !== fromSessionId && sender.role !== 'moderator') {
          skippedReasons.push('unauthorized_report_target');
          continue;
        }
        if (matchedTask?.reportedAt !== undefined) {
          skippedReasons.push(`already_reported:${targetTaskId}`);
          continue;
        }
        try {
          const res = await this.reportTask(
            userId,
            groupId,
            targetTaskId,
            {
              status: directive.status,
              summary: directive.summary,
              ...(directive.errorMessage ? { errorMessage: directive.errorMessage } : {}),
            },
            options,
          );
          reportedTaskIds.push(...res.reportedTaskIds);
        } catch (error) {
          const code = error instanceof OrchestrationError ? error.code : 'report_rejected';
          skippedReasons.push(code);
        }
      }
    }

    return {
      processed: dispatchedTaskIds.length + reportedTaskIds.length,
      dispatchedTaskIds,
      reportedTaskIds,
      skippedReasons,
    };
  }
}
