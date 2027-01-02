import { createHash, randomUUID } from 'node:crypto';
import {
  buildCanonicalTranscriptMarkdown,
  clampPermissionTier,
  collectHandoffSourceFiles,
  defangOrchestrationDirectives,
  extractRecentHandoffMedia,
  formatProjectTopologyContext,
  PROJECT_DEFAULT_MAX_CONCURRENT_CHILDREN,
  PROJECT_DEFAULT_MAX_DEPTH,
  resolveHandoffBudget,
  translateProjectPathsInText,
  type A2APermissionTier,
  type ChatMessage,
  type CodexSubagentObservation,
  type HandoffContextTier,
  type ProjectEnvironment,
  type SessionSummary,
  type WorkspaceProject,
} from '@agentopsdeck/shared';
import type { HubProjectsStoreLike } from './hub-projects.js';
import type { HubA2AStoreLike, HubA2ATaskRecord, A2ATaskMode } from './hub-a2a-store.js';

export type A2ADelegateInlineResult =
  | {
    status: 'completed';
    taskId: string;
    childHubSessionId: string;
    summary: string;
    returnBundleId?: string;
    returnLandingRoot?: string;
  }
  | {
    status: 'running_async';
    taskId: string;
    childHubSessionId: string;
    message: string;
  }
  | {
    status: 'handed_over';
    taskId: string;
    childHubSessionId: string;
  }
  | {
    status: 'outcome_unknown';
    taskId: string;
    message: string;
  }
  | {
    status: 'failed' | 'interrupted';
    taskId: string;
    errorCode: string;
    message: string;
  };

export type A2ADelegateRequest = {
  ownerUserId: string;
  authorityEpoch: number;
  parentHubSessionId: string;
  parentTurnId?: string;
  parentToolCallId?: string;
  mode: A2ATaskMode;
  targetRuntime: string;
  targetEnvId?: string;
  targetConnectionId?: string;
  slotId?: string;
  role: string;
  goal: string;
  contextSummary?: string;
  permissionTier?: A2APermissionTier;
  wait?: boolean;
  transferPaths?: string[];
  returnPaths?: string[];
  reuseChildSessionId?: string;
  dispatchCommandKey?: string;
  handoverTier?: HandoffContextTier;
  handoverSourceSession?: Pick<SessionSummary, 'sessionKey' | 'title' | 'agentId' | 'source' | 'model'> & { cwd?: string };
  handoverMessages?: readonly ChatMessage[];
  request?: Request;
};

export type A2ABundleRelayPort = {
  relayTransfer(input: {
    ownerUserId: string;
    taskId: string;
    sourceConnectionId: string;
    sourceSlotPath: string;
    targetConnectionId: string;
    targetSlotPath: string;
    relativePaths: readonly string[];
    landing: 'staging' | 'slot_overlay';
    request?: Request;
  }): Promise<{ bundleId: string; landingRoot: string; fileCount: number }>;
};

export type A2ADispatchTransportPort = {
  createSession(input: {
    ownerUserId: string;
    connectionId: string;
    runtime: string;
    title: string;
    cwd?: string;
    writableRoots?: string[];
    idempotencyKey: string;
    request?: Request;
  }): Promise<{ hubSessionId: string }>;

  sendMessage(input: {
    ownerUserId: string;
    hubSessionId: string;
    message: string;
    idempotencyKey: string;
    request?: Request;
  }): Promise<{ turnId?: string; status: string }>;

  interruptSession?(input: {
    ownerUserId: string;
    hubSessionId: string;
    expectedRunId?: string;
  }): Promise<void>;

  /** Reconciles an `outcome_unknown` dispatch without replaying any write. */
  inspectDispatchOutcome?(input: {
    ownerUserId: string;
    connectionId: string;
    dispatchCommandKey: string;
    childHubSessionId?: string;
  }): Promise<
    | { state: 'running'; childHubSessionId: string; childTurnId?: string }
    | { state: 'completed'; childHubSessionId: string; finalText: string }
    | { state: 'failed'; errorCode: string; message?: string }
    | { state: 'still_unknown' }
  >;

  /** Reads source session history/summary for backend transactional Handover. */
  readSessionTranscript?(input: {
    ownerUserId: string;
    hubSessionId: string;
    request?: Request;
  }): Promise<{
    session: Pick<SessionSummary, 'sessionKey' | 'title' | 'agentId' | 'source' | 'model'> & { cwd?: string };
    messages: ChatMessage[];
  }>;
};

export type A2ACoordinatorOptions = {
  a2aStore: HubA2AStoreLike;
  projectsStore: HubProjectsStoreLike;
  transport: A2ADispatchTransportPort;
  bundleRelay?: A2ABundleRelayPort;
  inlineWaitMs?: number;
  reconcileDelayMs?: number;
  onObservationChanged?: (task: HubA2ATaskRecord) => void;
};

export class A2ATransportOutcomeUnknownError extends Error {
  readonly isOutcomeUnknown = true;
  constructor(message = 'Transport outcome unknown; do not replay') {
    super(message);
    this.name = 'A2ATransportOutcomeUnknownError';
  }
}

export function isTransportOutcomeUnknown(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  if ('isOutcomeUnknown' in error && (error as { isOutcomeUnknown?: unknown }).isOutcomeUnknown === true) return true;
  const code = 'code' in error ? String((error as { code?: unknown }).code) : '';
  const name = 'name' in error ? String((error as { name?: unknown }).name) : '';
  const msg = error instanceof Error ? error.message.toLowerCase() : '';
  return name === 'AbortError'
    || name === 'TimeoutError'
    || code === 'UND_ERR_HEADERS_TIMEOUT'
    || code === 'UND_ERR_BODY_TIMEOUT'
    || code === 'ECONNRESET'
    || code === 'ETIMEDOUT'
    || msg.includes('outcome_unknown')
    || msg.includes('timeout')
    || msg.includes('timed out');
}

function defangA2AReturnText(text: string): string {
  return defangOrchestrationDirectives(text).replace(/```aod-a2a\b/gi, '```text');
}

export function formatA2AWakeupEnvelope(task: HubA2ATaskRecord): string {
  const safeSummary = defangA2AReturnText(task.resultSummary ?? '(no summary returned)');
  const lines = [
    `[AOD A2A Subagent Result]`,
    `- taskId: ${task.taskId}`,
    `- childSession: ${task.childHubSessionId ?? 'unknown'}`,
    `- runtime: ${task.childRuntime}${task.childEnvId ? ` @ ${task.childEnvId}` : ''}`,
    `- status: ${task.execState}`,
    ...(task.outputBundleId ? [`- returnBundleId: ${task.outputBundleId}`] : []),
    ...(task.errorCode ? [`- errorCode: ${task.errorCode}`] : []),
    '',
    safeSummary,
  ];
  return lines.join('\n');
}

function buildLiveObservation(
  task: Pick<HubA2ATaskRecord, 'taskId' | 'childHubSessionId' | 'childRuntime' | 'childEnvId' | 'execState' | 'resultSummary' | 'errorCode'>,
  extra?: {
    environmentLabel?: string;
    currentStep?: string;
    latestText?: string;
    attentionRequired?: boolean;
  },
): CodexSubagentObservation {
  const statusMap: Record<HubA2ATaskRecord['execState'], CodexSubagentObservation['agents'][number]['status']> = {
    prepared: 'pendingInit',
    dispatching: 'pendingInit',
    running: 'running',
    waiting_approval: 'running',
    outcome_unknown: 'unknown',
    completed: 'completed',
    failed: 'errored',
    interrupted: 'interrupted',
  };
  const turnStatusMap: Partial<Record<HubA2ATaskRecord['execState'], 'running' | 'completed' | 'failed' | 'interrupted'>> = {
    running: 'running',
    waiting_approval: 'running',
    completed: 'completed',
    failed: 'failed',
    interrupted: 'interrupted',
  };
  const agentId = task.childHubSessionId ?? task.taskId;
  const turnStatus = turnStatusMap[task.execState];
  return {
    action: 'spawnAgent',
    source: 'live',
    observedAt: Date.now(),
    agents: [{
      id: agentId,
      status: statusMap[task.execState],
      runtime: task.childRuntime,
      ...(extra?.environmentLabel ? { environmentLabel: extra.environmentLabel } : task.childEnvId ? { environmentLabel: task.childEnvId } : {}),
      ...(task.childHubSessionId ? { childSessionKey: task.childHubSessionId } : {}),
      ...(extra?.attentionRequired || task.execState === 'waiting_approval' ? { attentionRequired: true } : {}),
      ...(extra?.currentStep ? { currentStep: extra.currentStep } : {}),
      ...(extra?.latestText ? { latestText: extra.latestText } : task.resultSummary ? { latestText: task.resultSummary.slice(0, 400) } : {}),
      ...(turnStatus ? { turnStatus } : {}),
      ...(task.errorCode ? { message: task.errorCode } : {}),
    }],
  };
}

const DEFAULT_INLINE_WAIT_MS = 240_000;
const DEFAULT_RECONCILE_DELAY_MS = 2_000;

export class A2ACoordinator {
  private readonly store: HubA2AStoreLike;
  private readonly projects: HubProjectsStoreLike;
  private readonly transport: A2ADispatchTransportPort;
  private readonly bundleRelay?: A2ABundleRelayPort;
  private readonly inlineWaitMs: number;
  private readonly reconcileDelayMs: number;
  private readonly onObservationChanged?: (task: HubA2ATaskRecord) => void;

  private readonly waiters = new Map<string, { resolve: (res: A2ADelegateInlineResult) => void }>();
  private readonly returnPathsByTask = new Map<string, { paths: string[]; landing: 'staging' | 'slot_overlay'; parentSlotPath?: string; childSlotPath?: string; parentConnectionId?: string }>();
  private readonly reconcileTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private closed = false;

  constructor(options: A2ACoordinatorOptions) {
    this.store = options.a2aStore;
    this.projects = options.projectsStore;
    this.transport = options.transport;
    if (options.bundleRelay) this.bundleRelay = options.bundleRelay;
    this.inlineWaitMs = options.inlineWaitMs ?? DEFAULT_INLINE_WAIT_MS;
    this.reconcileDelayMs = options.reconcileDelayMs ?? DEFAULT_RECONCILE_DELAY_MS;
    if (options.onObservationChanged) this.onObservationChanged = options.onObservationChanged;
  }

  close(): void {
    this.closed = true;
    for (const timer of this.reconcileTimers.values()) clearTimeout(timer);
    this.reconcileTimers.clear();
    // Promote any active inline waiters to wakeup_armed so shutdown never drops results
    for (const [taskId, waiter] of this.waiters.entries()) {
      this.waiters.delete(taskId);
      const task = this.store.readTask(taskId);
      this.store.casDeliveryState(taskId, 'awaiting_inline', 'wakeup_armed');
      waiter.resolve({
        status: 'running_async',
        taskId,
        childHubSessionId: task?.childHubSessionId ?? '',
        message: 'Hub is draining; subagent continues asynchronously and will wake parent on completion.',
      });
    }
  }

  /** Lists project environments, slots, and reusable peer sessions for `aod_project_peers`. */
  listProjectPeers(ownerUserId: string, parentHubSessionId: string): {
    project: WorkspaceProject | null;
    currentEnvId?: string;
    currentSlotId?: string;
    environments: Array<{
      envId: string;
      connectionId: string;
      label: string;
      platform: string;
      roleTag: string;
      defaultRuntime?: string;
      allowedRuntimes: string[];
      maxPermissionTier: A2APermissionTier;
      slotIds: string[];
    }>;
    peerSessions: Array<{ hubSessionId: string; envId?: string; primarySlotId?: string; sessionKind: string }>;
  } {
    const resolved = this.projects.resolveSessionWorkspace(ownerUserId, parentHubSessionId);
    if (!resolved) {
      return { project: null, environments: [], peerSessions: [] };
    }
    const bindings = this.projects.listSessionBindings(ownerUserId, { projectId: resolved.project.projectId })
      .filter(b => b.hubSessionId !== parentHubSessionId);
    return {
      project: resolved.project,
      ...(resolved.environment ? { currentEnvId: resolved.environment.envId } : {}),
      ...(resolved.primarySlot ? { currentSlotId: resolved.primarySlot.slotId } : {}),
      environments: resolved.project.environments.map(env => ({
        envId: env.envId,
        connectionId: env.connectionId,
        label: env.label,
        platform: env.platform,
        roleTag: env.roleTag,
        ...(env.defaultRuntime ? { defaultRuntime: env.defaultRuntime } : {}),
        allowedRuntimes: [...env.allowedRuntimes],
        maxPermissionTier: env.maxPermissionTier,
        slotIds: Object.keys(env.slotPaths),
      })),
      peerSessions: bindings.map(b => ({
        hubSessionId: b.hubSessionId,
        ...(b.envId ? { envId: b.envId } : {}),
        ...(b.primarySlotId ? { primarySlotId: b.primarySlotId } : {}),
        sessionKind: b.sessionKind,
      })),
    };
  }

  /**
   * Core A2A delegation entry point for both `mode: 'subagent'` and `mode: 'handover'`.
   */
  async delegateTask(req: A2ADelegateRequest, signal?: AbortSignal): Promise<A2ADelegateInlineResult> {
    if (this.closed) {
      return { status: 'failed', taskId: '', errorCode: 'A2A_COORDINATOR_CLOSED', message: 'A2A coordinator is shutting down.' };
    }

    const parentWorkspace = this.projects.resolveSessionWorkspace(req.ownerUserId, req.parentHubSessionId);
    const project = parentWorkspace?.project;
    const projectPolicy = project?.a2aPolicy ?? {};

    // 1. Recursion depth & ancestor cycle hard guard (subagent mode)
    const parentLineage = this.store.readLineage(req.ownerUserId, req.parentHubSessionId);
    const maxDepth = projectPolicy.maxDepth ?? PROJECT_DEFAULT_MAX_DEPTH;
    if (req.mode === 'subagent') {
      if (parentLineage.length >= maxDepth) {
        return { status: 'failed', taskId: '', errorCode: 'A2A_MAX_DEPTH_EXCEEDED', message: `Maximum A2A delegation depth (${maxDepth}) reached.` };
      }
      const nextLineage = [...parentLineage, req.parentHubSessionId];
      if (req.reuseChildSessionId && nextLineage.includes(req.reuseChildSessionId)) {
        return { status: 'failed', taskId: '', errorCode: 'A2A_CYCLE_DETECTED', message: 'Cannot delegate back to self or an ancestor session.' };
      }
      const maxConcurrent = projectPolicy.maxConcurrentChildren ?? PROJECT_DEFAULT_MAX_CONCURRENT_CHILDREN;
      if (this.store.countActiveChildrenForParent(req.ownerUserId, req.parentHubSessionId) >= maxConcurrent) {
        return { status: 'failed', taskId: '', errorCode: 'A2A_CONCURRENCY_LIMIT', message: `Maximum concurrent subagents (${maxConcurrent}) reached.` };
      }
    }

    // 2. Resolve target environment, slot, cwd, writableRoots, and clamped permission tier
    const targetEnv: ProjectEnvironment | undefined = project
      ? (req.targetEnvId
        ? project.environments.find(e => e.envId === req.targetEnvId)
        : (parentWorkspace?.environment ?? (project.defaultEnvId ? project.environments.find(e => e.envId === project.defaultEnvId) : project.environments[0])))
      : undefined;

    if (project && req.targetEnvId && !targetEnv) {
      return { status: 'failed', taskId: '', errorCode: 'A2A_TARGET_ENV_NOT_FOUND', message: `Project environment "${req.targetEnvId}" not found.` };
    }

    const targetConnectionId = targetEnv?.connectionId ?? req.targetConnectionId ?? 'local';
    const targetSlotId = req.slotId ?? parentWorkspace?.primarySlot?.slotId ?? project?.defaultSlotId;
    const targetCwd = targetEnv && targetSlotId ? targetEnv.slotPaths[targetSlotId] : undefined;
    const targetCompanionDirs = targetEnv
      ? Object.entries(targetEnv.slotPaths)
        .filter(([sid]) => sid !== targetSlotId)
        .map(([, p]) => p)
      : [];

    const requestedTier = req.permissionTier ?? projectPolicy.defaultPermissionTier ?? 'workspace-auto';
    const effectiveTier = targetEnv
      ? clampPermissionTier(requestedTier, targetEnv.maxPermissionTier)
      : requestedTier;

    // 3. Deterministic idempotent dispatch key
    const dispatchCommandKey = req.dispatchCommandKey ?? this.deriveDispatchKey(req);
    const deliveryState = req.mode === 'handover'
      ? 'handover_settled'
      : req.wait !== false ? 'awaiting_inline' : 'wakeup_armed';

    const initialObs = buildLiveObservation({
      taskId: 'pending',
      ...(req.reuseChildSessionId ? { childHubSessionId: req.reuseChildSessionId } : {}),
      childRuntime: req.targetRuntime,
      ...(targetEnv ? { childEnvId: targetEnv.envId } : {}),
      execState: 'prepared',
    }, {
      ...(targetEnv ? { environmentLabel: `${targetEnv.label} (${targetEnv.platform})` } : {}),
      currentStep: `Preparing ${req.role}`,
    });

    const { task, created } = this.store.createPreparedTask({
      ownerUserId: req.ownerUserId,
      authorityEpoch: req.authorityEpoch,
      ...(project ? { projectId: project.projectId } : {}),
      mode: req.mode,
      permissionTier: effectiveTier,
      parentHubSessionId: req.parentHubSessionId,
      ...(req.parentTurnId ? { parentTurnId: req.parentTurnId } : {}),
      ...(req.parentToolCallId ? { parentToolCallId: req.parentToolCallId } : {}),
      ...(req.reuseChildSessionId ? { childHubSessionId: req.reuseChildSessionId } : {}),
      childConnectionId: targetConnectionId,
      childRuntime: req.targetRuntime,
      ...(targetEnv ? { childEnvId: targetEnv.envId } : {}),
      ...(targetSlotId ? { childSlotId: targetSlotId } : {}),
      dispatchCommandKey,
      depth: parentLineage.length + 1,
      lineage: [...parentLineage, req.parentHubSessionId],
      deliveryState,
      liveObservation: initialObs,
    });

    // Duplicate call with same dispatchCommandKey: never replay! Return current persisted state.
    if (!created) {
      return this.snapshotForExistingTask(task, signal);
    }

    // 4. Optional forward file/folder bundle transfer (parent -> child)
    let transferNote = '';
    if (req.transferPaths?.length && this.bundleRelay && parentWorkspace?.environment && targetEnv && targetSlotId) {
      const sourceSlotPath = parentWorkspace.environment.slotPaths[targetSlotId];
      const targetSlotPath = targetEnv.slotPaths[targetSlotId];
      if (sourceSlotPath && targetSlotPath) {
        try {
          const landing = projectPolicy.allowSlotOverlay ? 'slot_overlay' : 'staging';
          const relayed = await this.bundleRelay.relayTransfer({
            ownerUserId: req.ownerUserId,
            taskId: task.taskId,
            sourceConnectionId: parentWorkspace.environment.connectionId,
            sourceSlotPath,
            targetConnectionId: targetEnv.connectionId,
            targetSlotPath,
            relativePaths: req.transferPaths,
            landing,
            ...(req.request ? { request: req.request } : {}),
          });
          transferNote = `\n[Transferred Input Bundle ${relayed.bundleId}: ${relayed.fileCount} files landed at ${relayed.landingRoot}]`;
        } catch (err) {
          this.store.markFailed(task.taskId, 'A2A_INPUT_BUNDLE_FAILED', err instanceof Error ? err.message : String(err));
          return { status: 'failed', taskId: task.taskId, errorCode: 'A2A_INPUT_BUNDLE_FAILED', message: 'Failed to transfer input file bundle.' };
        }
      }
    }

    if (req.returnPaths?.length) {
      const parentSlotPath = parentWorkspace?.environment && targetSlotId ? parentWorkspace.environment.slotPaths[targetSlotId] : undefined;
      this.returnPathsByTask.set(task.taskId, {
        paths: [...req.returnPaths],
        landing: projectPolicy.allowSlotOverlay ? 'slot_overlay' : 'staging',
        ...(parentSlotPath ? { parentSlotPath } : {}),
        ...(targetCwd ? { childSlotPath: targetCwd } : {}),
        ...(parentWorkspace?.environment ? { parentConnectionId: parentWorkspace.environment.connectionId } : {}),
      });
    }

    // 5. Build target prompt (translating cross-OS paths + appending handover transcript if mode === 'handover')
    const dispatchPrompt = await this.buildDispatchPrompt(req, project, parentWorkspace?.environment, targetEnv, targetSlotId, effectiveTier, transferNote);

    // 6. Dispatch to target Connector with strict `outcome_unknown` fence (NEVER blind replay!)
    let childHubSessionId: string;
    let childTurnId: string | undefined;
    try {
      this.store.transitionExecState(task.taskId, 'prepared', 'dispatching');
      if (req.reuseChildSessionId) {
        childHubSessionId = req.reuseChildSessionId;
      } else {
        const createdSession = await this.transport.createSession({
          ownerUserId: req.ownerUserId,
          connectionId: targetConnectionId,
          runtime: req.targetRuntime,
          title: req.mode === 'handover' ? `Handover: ${req.role}` : `[Subagent] ${req.role}`,
          ...(targetCwd ? { cwd: targetCwd } : {}),
          ...(targetCompanionDirs.length ? { writableRoots: targetCompanionDirs } : {}),
          idempotencyKey: `${dispatchCommandKey}:create`,
          ...(req.request ? { request: req.request } : {}),
        });
        childHubSessionId = createdSession.hubSessionId;

        // Bind child session in hub_session_project_bindings
        this.projects.bindSession(req.ownerUserId, childHubSessionId, {
          ...(project ? { projectId: project.projectId } : {}),
          ...(targetEnv ? { envId: targetEnv.envId } : {}),
          ...(targetSlotId ? { primarySlotId: targetSlotId } : {}),
          sessionKind: req.mode === 'handover' ? 'standard' : 'ephemeral_subagent',
          parentHubSessionId: req.parentHubSessionId,
          originA2ATaskId: task.taskId,
          ...(req.mode === 'handover' ? { handedOverFrom: req.parentHubSessionId } : {}),
        });
      }

      const sent = await this.transport.sendMessage({
        ownerUserId: req.ownerUserId,
        hubSessionId: childHubSessionId,
        message: dispatchPrompt,
        idempotencyKey: `${dispatchCommandKey}:send`,
        ...(req.request ? { request: req.request } : {}),
      });
      childTurnId = sent.turnId;

      const runningObs = buildLiveObservation({
        taskId: task.taskId,
        childHubSessionId,
        childRuntime: req.targetRuntime,
        ...(targetEnv ? { childEnvId: targetEnv.envId } : {}),
        execState: 'running',
      }, {
        ...(targetEnv ? { environmentLabel: `${targetEnv.label} (${targetEnv.platform})` } : {}),
        currentStep: `Running (${req.role})`,
      });
      this.store.markDispatchedRunning(task.taskId, childHubSessionId, childTurnId, runningObs);
      this.emitObservation(task.taskId);
    } catch (err) {
      if (isTransportOutcomeUnknown(err)) {
        // IRON RULE: never replay on transport timeout! Enter `outcome_unknown` and reconcile.
        this.store.transitionExecState(task.taskId, 'dispatching', 'outcome_unknown');
        this.emitObservation(task.taskId);
        this.scheduleReconciliation(task.taskId);
        return {
          status: 'outcome_unknown',
          taskId: task.taskId,
          message: 'Dispatch transport timed out; Hub is reconciling with target Connector without replaying.',
        };
      }
      this.store.markFailed(task.taskId, 'A2A_DISPATCH_REJECTED', err instanceof Error ? err.message : String(err));
      this.emitObservation(task.taskId);
      return {
        status: 'failed',
        taskId: task.taskId,
        errorCode: 'A2A_DISPATCH_REJECTED',
        message: 'Target Connector rejected dispatch.',
      };
    }

    // 7. Handover settles immediately after recording bidirectional link
    if (req.mode === 'handover') {
      this.projects.recordHandoverLink(req.ownerUserId, req.parentHubSessionId, childHubSessionId);
      return { status: 'handed_over', taskId: task.taskId, childHubSessionId };
    }

    // 8. Async-only mode
    if (req.wait === false) {
      return {
        status: 'running_async',
        taskId: task.taskId,
        childHubSessionId,
        message: 'Subagent is running asynchronously. Hub will deliver the completion result automatically.',
      };
    }

    // 9. Dual-mode inline wait with atomic CAS fallback to Reactive Wakeup
    return await this.waitInlineOrPromoteToAsync(task.taskId, childHubSessionId, this.inlineWaitMs, signal);
  }

  /**
   * Backend transactional Handover helper usable both by human one-click UI API
   * and by Agent-initiated `aod_delegate_task(mode: 'handover')`.
   */
  async executeHandover(input: {
    ownerUserId: string;
    authorityEpoch: number;
    sourceHubSessionId: string;
    targetRuntime: string;
    targetEnvId?: string;
    targetConnectionId?: string;
    slotId?: string;
    goal?: string;
    tier?: HandoffContextTier;
    transferPaths?: string[];
    idempotencyKey?: string;
    request?: Request;
  }): Promise<A2ADelegateInlineResult> {
    let sourceSession: (Pick<SessionSummary, 'sessionKey' | 'title' | 'agentId' | 'source' | 'model'> & { cwd?: string }) | undefined;
    let messages: ChatMessage[] = [];
    if (this.transport.readSessionTranscript) {
      const read = await this.transport.readSessionTranscript({
        ownerUserId: input.ownerUserId,
        hubSessionId: input.sourceHubSessionId,
        ...(input.request ? { request: input.request } : {}),
      });
      sourceSession = read.session;
      messages = read.messages;
    }
    return await this.delegateTask({
      ownerUserId: input.ownerUserId,
      authorityEpoch: input.authorityEpoch,
      parentHubSessionId: input.sourceHubSessionId,
      mode: 'handover',
      targetRuntime: input.targetRuntime,
      ...(input.targetEnvId ? { targetEnvId: input.targetEnvId } : {}),
      ...(input.targetConnectionId ? { targetConnectionId: input.targetConnectionId } : {}),
      ...(input.slotId ? { slotId: input.slotId } : {}),
      role: sourceSession?.title?.trim() || 'Session Handover',
      goal: input.goal?.trim() || 'Continue the handed-over task seamlessly from the attached context.',
      ...(input.tier ? { handoverTier: input.tier } : {}),
      ...(sourceSession ? { handoverSourceSession: sourceSession } : {}),
      handoverMessages: messages,
      ...(input.transferPaths?.length ? { transferPaths: input.transferPaths } : {}),
      ...(input.idempotencyKey ? { dispatchCommandKey: input.idempotencyKey } : {}),
      ...(input.request ? { request: input.request } : {}),
    });
  }

  /** Sends follow-up input to an existing subagent task. */
  async sendSubagentInput(input: {
    ownerUserId: string;
    taskId: string;
    message: string;
    wait?: boolean;
  }, signal?: AbortSignal): Promise<A2ADelegateInlineResult> {
    const task = this.store.readTaskForOwner(input.ownerUserId, input.taskId);
    if (!task || !task.childHubSessionId) {
      return { status: 'failed', taskId: input.taskId, errorCode: 'A2A_TASK_NOT_FOUND', message: 'Subagent task not found.' };
    }
    if (task.execState === 'outcome_unknown') {
      return { status: 'outcome_unknown', taskId: task.taskId, message: 'Previous dispatch outcome is still unknown; wait for reconciliation before sending more input.' };
    }

    const translatedMessage = this.translateParentPathsForChild(task, input.message);
    const followUpKey = `${task.dispatchCommandKey}:input:${randomUUID()}`;
    try {
      const sent = await this.transport.sendMessage({
        ownerUserId: input.ownerUserId,
        hubSessionId: task.childHubSessionId,
        message: translatedMessage,
        idempotencyKey: followUpKey,
      });
      // Reset task to running for this follow-up round
      this.store.markDispatchedRunning(task.taskId, task.childHubSessionId, sent.turnId);
      if (input.wait !== false) {
        this.store.casDeliveryState(task.taskId, 'delivered_inline', 'awaiting_inline');
        this.store.casDeliveryState(task.taskId, 'wakeup_enqueued', 'awaiting_inline');
        return await this.waitInlineOrPromoteToAsync(task.taskId, task.childHubSessionId, this.inlineWaitMs, signal);
      }
      this.store.casDeliveryState(task.taskId, 'delivered_inline', 'wakeup_armed');
      this.store.casDeliveryState(task.taskId, 'wakeup_enqueued', 'wakeup_armed');
      return {
        status: 'running_async',
        taskId: task.taskId,
        childHubSessionId: task.childHubSessionId,
        message: 'Follow-up input dispatched asynchronously.',
      };
    } catch (err) {
      if (isTransportOutcomeUnknown(err)) {
        this.store.transitionExecState(task.taskId, 'running', 'outcome_unknown');
        this.scheduleReconciliation(task.taskId);
        return { status: 'outcome_unknown', taskId: task.taskId, message: 'Follow-up transport timed out; Hub will reconcile without replaying.' };
      }
      return { status: 'failed', taskId: task.taskId, errorCode: 'A2A_INPUT_REJECTED', message: 'Failed to deliver follow-up input.' };
    }
  }

  /** Status check, cancel, or close for an existing subagent task. */
  async manageSubagent(input: {
    ownerUserId: string;
    taskId: string;
    action: 'status' | 'cancel' | 'close';
  }): Promise<Record<string, unknown>> {
    const task = this.store.readTaskForOwner(input.ownerUserId, input.taskId);
    if (!task) return { error: 'A2A_TASK_NOT_FOUND', message: 'Subagent task not found.' };
    if (input.action === 'status') {
      return {
        taskId: task.taskId,
        execState: task.execState,
        deliveryState: task.deliveryState,
        ...(task.childHubSessionId ? { childHubSessionId: task.childHubSessionId } : {}),
        ...(task.resultSummary ? { summary: task.resultSummary } : {}),
        ...(task.errorCode ? { errorCode: task.errorCode } : {}),
      };
    }
    if (task.childHubSessionId && this.transport.interruptSession && (task.execState === 'running' || task.execState === 'waiting_approval')) {
      try {
        await this.transport.interruptSession({
          ownerUserId: input.ownerUserId,
          hubSessionId: task.childHubSessionId,
          ...(task.childTurnId ? { expectedRunId: task.childTurnId } : {}),
        });
      } catch { /* best-effort interrupt */ }
    }
    if (task.execState !== 'completed' && task.execState !== 'failed' && task.execState !== 'interrupted') {
      await this.onChildTurnSettled(task.taskId, 'Cancelled by parent request.', 'interrupted');
    }
    return { ok: true, taskId: task.taskId, action: input.action, execState: 'interrupted' };
  }

  /** Updates live progress / approval bubbling state from target Connector SSE events. */
  onChildProgress(taskId: string, update: { waitingApproval?: boolean; currentStep?: string; latestText?: string }): void {
    const task = this.store.readTask(taskId);
    if (!task) return;
    const nextState = update.waitingApproval ? 'waiting_approval' : task.execState;
    const obs = buildLiveObservation({ ...task, execState: nextState }, {
      ...(update.currentStep ? { currentStep: update.currentStep } : {}),
      ...(update.latestText ? { latestText: update.latestText } : {}),
      ...(update.waitingApproval ? { attentionRequired: true } : {}),
    });
    if (update.waitingApproval) this.store.markWaitingApproval(taskId, obs);
    else this.store.updateLiveObservation(taskId, obs);
    this.emitObservation(taskId);
  }

  /**
   * Called when target Connector SSE observes a child session's terminal turn outcome.
   * Performs reverse cross-OS path translation, directive defanging, optional return bundle
   * collection, and atomic dual-mode settlement (inline OR reactive wakeup, never both!).
   */
  async onChildTurnSettled(
    taskId: string,
    rawFinalText: string,
    outcome: 'completed' | 'failed' | 'interrupted',
    errorCode?: string,
  ): Promise<void> {
    const task = this.store.readTask(taskId);
    if (!task) return;

    const normalizedText = this.translateChildPathsForParent(task, rawFinalText);
    const safeSummary = defangA2AReturnText(normalizedText);

    // Collect optional returnPaths bundle (child -> parent)
    let outputBundleId: string | undefined;
    const returnSpec = this.returnPathsByTask.get(taskId);
    if (outcome === 'completed' && returnSpec && this.bundleRelay && returnSpec.childSlotPath && returnSpec.parentSlotPath && returnSpec.parentConnectionId) {
      try {
        const relayed = await this.bundleRelay.relayTransfer({
          ownerUserId: task.ownerUserId,
          taskId,
          sourceConnectionId: task.childConnectionId,
          sourceSlotPath: returnSpec.childSlotPath,
          targetConnectionId: returnSpec.parentConnectionId,
          targetSlotPath: returnSpec.parentSlotPath,
          relativePaths: returnSpec.paths,
          landing: returnSpec.landing,
        });
        outputBundleId = relayed.bundleId;
      } catch {
        // Record return bundle failure without losing the completed text result
        errorCode = errorCode ?? 'A2A_RETURN_BUNDLE_FAILED';
      } finally {
        this.returnPathsByTask.delete(taskId);
      }
    }

    const terminalObs = buildLiveObservation({
      ...task,
      execState: outcome,
      resultSummary: safeSummary,
      ...(errorCode ? { errorCode } : {}),
    });

    const recorded = this.store.recordTerminalOutcome(taskId, outcome, safeSummary, outputBundleId, errorCode, terminalObs);
    if (!recorded) return; // Already settled
    this.emitObservation(taskId);
    await this.settleCompletedTask(taskId);
  }

  /**
   * Reconciles a single `outcome_unknown` task against target Connector execution projection
   * WITHOUT replaying the original create/send command.
   */
  async reconcileUnknownOutcome(taskId: string): Promise<void> {
    const task = this.store.readTask(taskId);
    if (!task || task.execState !== 'outcome_unknown') return;
    if (!this.transport.inspectDispatchOutcome) return;

    const inspected = await this.transport.inspectDispatchOutcome({
      ownerUserId: task.ownerUserId,
      connectionId: task.childConnectionId,
      dispatchCommandKey: task.dispatchCommandKey,
      ...(task.childHubSessionId ? { childHubSessionId: task.childHubSessionId } : {}),
    });

    if (inspected.state === 'still_unknown') {
      this.scheduleReconciliation(taskId);
      return;
    }
    if (inspected.state === 'running') {
      this.store.markDispatchedRunning(taskId, inspected.childHubSessionId, inspected.childTurnId);
      this.emitObservation(taskId);
      return;
    }
    if (inspected.state === 'completed') {
      this.store.markDispatchedRunning(taskId, inspected.childHubSessionId);
      await this.onChildTurnSettled(taskId, inspected.finalText, 'completed');
      return;
    }
    await this.onChildTurnSettled(taskId, inspected.message ?? 'Reconciled failure', 'failed', inspected.errorCode);
  }

  private scheduleReconciliation(taskId: string): void {
    if (this.closed || this.reconcileTimers.has(taskId) || !this.transport.inspectDispatchOutcome) return;
    const timer = setTimeout(() => {
      this.reconcileTimers.delete(taskId);
      void this.reconcileUnknownOutcome(taskId).catch(() => {});
    }, this.reconcileDelayMs);
    this.reconcileTimers.set(taskId, timer);
  }

  private async waitInlineOrPromoteToAsync(
    taskId: string,
    childHubSessionId: string,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<A2ADelegateInlineResult> {
    return await new Promise<A2ADelegateInlineResult>((resolve) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      let done = false;

      const finish = (res: A2ADelegateInlineResult) => {
        if (done) return;
        done = true;
        if (timer) clearTimeout(timer);
        signal?.removeEventListener('abort', promoteToAsync);
        this.waiters.delete(taskId);
        resolve(res);
      };

      const promoteToAsync = () => {
        if (done) return;
        this.waiters.delete(taskId);
        if (timer) clearTimeout(timer);
        // Atomic CAS: only promote if still awaiting_inline
        const promoted = this.store.casDeliveryState(taskId, 'awaiting_inline', 'wakeup_armed');
        if (promoted) {
          finish({
            status: 'running_async',
            taskId,
            childHubSessionId,
            message: 'Subagent exceeded inline wait window and continues in background; Hub will wake parent session on completion.',
          });
        } else {
          // Settled right at the race boundary — return final inline snapshot
          finish(this.buildInlineSnapshot(taskId));
        }
      };

      this.waiters.set(taskId, { resolve: finish });
      timer = setTimeout(promoteToAsync, timeoutMs);
      if (signal) {
        if (signal.aborted) {
          promoteToAsync();
          return;
        }
        signal.addEventListener('abort', promoteToAsync, { once: true });
      }

      // Race-condition safety: if child already finished before waiter was registered
      const current = this.store.readTask(taskId);
      if (current && (current.execState === 'completed' || current.execState === 'failed' || current.execState === 'interrupted')) {
        void this.settleCompletedTask(taskId);
      }
    });
  }

  private async settleCompletedTask(taskId: string): Promise<void> {
    // Path A: Atomic CAS to claim inline return (awaiting_inline -> delivered_inline)
    if (this.store.casDeliveryState(taskId, 'awaiting_inline', 'delivered_inline')) {
      const waiter = this.waiters.get(taskId);
      this.waiters.delete(taskId);
      if (waiter) {
        waiter.resolve(this.buildInlineSnapshot(taskId));
        return;
      }
      // Edge case: process restarted or waiter vanished right before CAS -> fall back to wakeup_armed
      this.store.casDeliveryState(taskId, 'delivered_inline', 'wakeup_armed');
    }

    // Path B: Atomic CAS to claim async parent wakeup (wakeup_armed -> wakeup_enqueued)
    if (this.store.casDeliveryState(taskId, 'wakeup_armed', 'wakeup_enqueued')) {
      const task = this.store.readTask(taskId);
      if (!task) return;
      const envelope = formatA2AWakeupEnvelope(task);
      try {
        await this.transport.sendMessage({
          ownerUserId: task.ownerUserId,
          hubSessionId: task.parentHubSessionId,
          message: envelope,
          idempotencyKey: `a2a-wakeup:${task.taskId}`,
        });
      } catch {
        // Leave wakeup_enqueued or revert only if definitively not dispatched;
        // idempotencyKey guarantees no duplicate wakeup if retried on restart.
      }
    }
  }

  private buildInlineSnapshot(taskId: string): A2ADelegateInlineResult {
    const task = this.store.readTask(taskId);
    if (!task) {
      return { status: 'failed', taskId, errorCode: 'A2A_TASK_NOT_FOUND', message: 'Task not found.' };
    }
    if (task.execState === 'completed') {
      return {
        status: 'completed',
        taskId: task.taskId,
        childHubSessionId: task.childHubSessionId ?? '',
        summary: task.resultSummary ?? '',
        ...(task.outputBundleId ? { returnBundleId: task.outputBundleId } : {}),
      };
    }
    if (task.execState === 'interrupted') {
      return {
        status: 'interrupted',
        taskId: task.taskId,
        errorCode: task.errorCode ?? 'A2A_INTERRUPTED',
        message: task.resultSummary ?? 'Subagent task was interrupted.',
      };
    }
    return {
      status: 'failed',
      taskId: task.taskId,
      errorCode: task.errorCode ?? 'A2A_FAILED',
      message: task.resultSummary ?? 'Subagent task failed.',
    };
  }

  private async snapshotForExistingTask(task: HubA2ATaskRecord, signal?: AbortSignal): Promise<A2ADelegateInlineResult> {
    if (task.execState === 'outcome_unknown') {
      return { status: 'outcome_unknown', taskId: task.taskId, message: 'Original dispatch outcome is unknown; reconciling without replay.' };
    }
    if (task.execState === 'completed' || task.execState === 'failed' || task.execState === 'interrupted') {
      return this.buildInlineSnapshot(task.taskId);
    }
    if (task.mode === 'handover' && task.childHubSessionId) {
      return { status: 'handed_over', taskId: task.taskId, childHubSessionId: task.childHubSessionId };
    }
    if (task.deliveryState === 'awaiting_inline' && task.childHubSessionId) {
      return await this.waitInlineOrPromoteToAsync(task.taskId, task.childHubSessionId, this.inlineWaitMs, signal);
    }
    return {
      status: 'running_async',
      taskId: task.taskId,
      childHubSessionId: task.childHubSessionId ?? '',
      message: 'Subagent task is already running.',
    };
  }

  private deriveDispatchKey(req: A2ADelegateRequest): string {
    if (req.parentToolCallId) {
      return `a2a:${req.parentHubSessionId}:${req.parentToolCallId}`;
    }
    const digest = createHash('sha256')
      .update(JSON.stringify([req.ownerUserId, req.parentHubSessionId, req.mode, req.targetRuntime, req.targetEnvId ?? '', req.role, req.goal, randomUUID()]))
      .digest('hex')
      .slice(0, 24);
    return `a2a:${digest}`;
  }

  private translateParentPathsForChild(task: HubA2ATaskRecord, text: string): string {
    if (!task.projectId || !task.childEnvId) return text;
    const parentWs = this.projects.resolveSessionWorkspace(task.ownerUserId, task.parentHubSessionId);
    const childEnv = parentWs?.project.environments.find(e => e.envId === task.childEnvId);
    if (!parentWs?.environment || !childEnv) return text;
    return translateProjectPathsInText(
      text,
      parentWs.environment.platform,
      parentWs.environment.slotPaths,
      childEnv.platform,
      childEnv.slotPaths,
    );
  }

  private translateChildPathsForParent(task: HubA2ATaskRecord, text: string): string {
    if (!task.projectId || !task.childEnvId) return text;
    const parentWs = this.projects.resolveSessionWorkspace(task.ownerUserId, task.parentHubSessionId);
    const childEnv = parentWs?.project.environments.find(e => e.envId === task.childEnvId);
    if (!parentWs?.environment || !childEnv) return text;
    return translateProjectPathsInText(
      text,
      childEnv.platform,
      childEnv.slotPaths,
      parentWs.environment.platform,
      parentWs.environment.slotPaths,
    );
  }

  private async buildDispatchPrompt(
    req: A2ADelegateRequest,
    project: WorkspaceProject | undefined,
    sourceEnv: ProjectEnvironment | undefined,
    targetEnv: ProjectEnvironment | undefined,
    targetSlotId: string | undefined,
    effectiveTier: A2APermissionTier,
    transferNote: string,
  ): Promise<string> {
    const translate = (raw: string) => {
      if (sourceEnv && targetEnv) {
        return translateProjectPathsInText(raw, sourceEnv.platform, sourceEnv.slotPaths, targetEnv.platform, targetEnv.slotPaths);
      }
      return raw;
    };

    const sections: string[] = [];
    if (project) {
      sections.push(formatProjectTopologyContext(project, targetEnv?.envId, targetSlotId));
    }
    sections.push(`[AOD A2A ${req.mode === 'handover' ? 'Handover' : 'Subagent'} Assignment]`);
    sections.push(`Role: ${req.role}`);
    sections.push(`Permission tier: ${effectiveTier}`);
    sections.push(`Goal:\n${translate(req.goal)}`);
    if (req.contextSummary?.trim()) {
      sections.push(`Context summary:\n${translate(req.contextSummary.trim())}`);
    }
    if (transferNote) {
      sections.push(transferNote.trim());
    }

    if (req.mode === 'handover' && req.handoverMessages?.length) {
      const budget = resolveHandoffBudget(req.handoverTier ?? 'detailed');
      const sourceSession = req.handoverSourceSession ?? {
        sessionKey: req.parentHubSessionId,
        title: req.role,
      };
      const transcriptMd = buildCanonicalTranscriptMarkdown(sourceSession, req.handoverMessages, { maxChars: budget });
      const touchedFiles = collectHandoffSourceFiles(req.handoverMessages, 30);
      const mediaRefs = extractRecentHandoffMedia(req.handoverMessages, req.targetRuntime, 6);
      if (touchedFiles.length) {
        sections.push(`Recently touched files:\n${touchedFiles.map(f => `- ${translate(f)}`).join('\n')}`);
      }
      if (mediaRefs.length) {
        sections.push(`Recent media references:\n${mediaRefs.map(m => `- ${m.name} (${m.mimeType})`).join('\n')}`);
      }
      sections.push(translate(transcriptMd));
    }

    return sections.join('\n\n');
  }

  private emitObservation(taskId: string): void {
    if (!this.onObservationChanged) return;
    const task = this.store.readTask(taskId);
    if (task) this.onObservationChanged(task);
  }
}
