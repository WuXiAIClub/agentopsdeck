import { createHash, randomBytes } from 'node:crypto';
import type { ChatMessage } from '@agentopsdeck/shared';
import {
  A2ACoordinator,
  A2ATransportOutcomeUnknownError,
  isTransportOutcomeUnknown,
  type A2ABundleRelayPort,
  type A2ADispatchTransportPort,
} from './a2a-coordinator.js';
import type { AsyncConnectorClientResolver } from './async-connector-client.js';
import { ConnectorClient, ConnectorClientError, type ConnectorClientResolver } from './connector-client.js';
import type { HubA2AStoreLike, HubA2ATaskRecord } from './hub-a2a-store.js';
import type { HubProjectsStoreLike } from './hub-projects.js';
import type { HubStore } from './hub-store.js';
import { copyOriginalRequest } from './original-request-scope.js';
import { decodeHubSessionId, encodeHubSessionId } from './session-id.js';
import { A2A_TOKEN_RE } from '../tools/a2a-worker-bridge.js';
import type { A2AMachineGrant } from '../routes/workspace-agent-a2a.js';

export type HubA2ARuntimeDeps = (
  | {
    hubStore: HubStore;
    a2aStore?: undefined;
    projectsStore?: undefined;
  }
  | {
    hubStore?: undefined;
    a2aStore: HubA2AStoreLike;
    projectsStore: HubProjectsStoreLike;
    connectionAuthority?: (connectionId: string, ownerUserId: string) => number | undefined;
  }
) & {
  connectorClient?: ConnectorClientResolver;
  asyncConnectorClient?: AsyncConnectorClientResolver;
  pollIntervalMs?: number;
};

export type HubA2ARuntime = {
  coordinator: A2ACoordinator;
  issueGrant(input: {
    ownerUserId: string;
    parentHubSessionId: string;
    parentTurnId?: string;
    ttlMs?: number;
    request?: Request;
  }): { token: string; authorityEpoch: number; expiresAt: number };
  revokeGrant(token: string): boolean;
  resolveGrant(token: string, authorityEpoch: number): A2AMachineGrant | undefined;
  pollActiveTasksOnce(): Promise<number>;
  close(): void;
};

const DEFAULT_GRANT_TTL_MS = 15 * 60_000;
const DEFAULT_POLL_INTERVAL_MS = 1_500;
const MAX_GRANTS = 1024;
const A2A_TOKEN_PREFIX = 'aod_a2a_';

function hashGrantToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

function sessionRuntimeId(remoteSessionKey: string): string {
  const idx = remoteSessionKey.indexOf(':');
  return idx > 0 ? remoteSessionKey.slice(0, idx) : 'unknown';
}

function isOutcomeUnknownError(err: unknown): boolean {
  if (err instanceof ConnectorClientError && (err.status === 503 || err.status === 504)) {
    return true;
  }
  return isTransportOutcomeUnknown(err);
}

function extractLatestAssistantReplyAfterLastUser(messages: readonly ChatMessage[]): string | undefined {
  let lastUserIdx = -1;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i]?.role === 'user') {
      lastUserIdx = i;
      break;
    }
  }
  const start = lastUserIdx >= 0 ? lastUserIdx + 1 : 0;
  const parts: string[] = [];
  for (let i = start; i < messages.length; i++) {
    const m = messages[i];
    if (m?.role === 'assistant' && typeof m.text === 'string' && m.text.trim()) {
      parts.push(m.text.trim());
    }
  }
  return parts.length > 0 ? parts.join('\n\n') : undefined;
}

export function createHubA2ARuntime(deps: HubA2ARuntimeDeps): HubA2ARuntime {
  const a2aStore: HubA2AStoreLike = deps.hubStore ? deps.hubStore.a2a : deps.a2aStore;
  const projectsStore: HubProjectsStoreLike = deps.hubStore ? deps.hubStore.projects : deps.projectsStore;
  const readConnectionAuthority = (connectionId: string, ownerUserId: string): number | undefined => {
    if (deps.hubStore) return deps.hubStore.connectionAuthority(connectionId, ownerUserId);
    return deps.connectionAuthority?.(connectionId, ownerUserId);
  };

  const grants = new Map<string, A2AMachineGrant>();
  // Request-pinned async openers keyed by ownerUserId (re-verifies worker authority on every open)
  const retainedAsyncRequests = new Map<string, Request>();
  let closed = false;
  let pollTimer: ReturnType<typeof setInterval> | undefined;
  let pollInFlight: Promise<number> | undefined;

  const rememberRequest = (ownerUserId: string, request?: Request) => {
    if (!request || !deps.asyncConnectorClient) return;
    retainedAsyncRequests.set(ownerUserId, copyOriginalRequest(request));
    if (retainedAsyncRequests.size > 256) {
      const oldest = retainedAsyncRequests.keys().next().value;
      if (oldest !== undefined) retainedAsyncRequests.delete(oldest);
    }
  };

  const openClient = async (ownerUserId: string, connectionId: string, request?: Request): Promise<ConnectorClient> => {
    if (request) rememberRequest(ownerUserId, request);
    if (deps.asyncConnectorClient) {
      const authReq = request ?? retainedAsyncRequests.get(ownerUserId);
      if (authReq) {
        return await deps.asyncConnectorClient(authReq, connectionId, { expectedUserId: ownerUserId });
      }
    }
    if (deps.connectorClient) {
      return deps.connectorClient(connectionId, false, ownerUserId);
    }
    throw new ConnectorClientError(503, 'Connector client transport is unavailable for A2A dispatch');
  };

  const purgeExpiredGrants = (now: number) => {
    for (const [key, grant] of grants) {
      if (grant.expiresAt <= now) grants.delete(key);
    }
  };

  const ensurePollTimer = () => {
    const intervalMs = deps.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
    if (closed || intervalMs <= 0 || pollTimer) return;
    pollTimer = setInterval(() => {
      if (closed) return;
      void pollActiveTasksOnce().catch(() => undefined);
    }, intervalMs);
    pollTimer.unref?.();
  };

  const maybeStopPollTimerIfIdle = () => {
    const active = a2aStore.listActiveRunningTasks?.(1) ?? [];
    const unknown = a2aStore.listTasksNeedingReconciliation(1);
    if (active.length === 0 && unknown.length === 0 && pollTimer) {
      clearInterval(pollTimer);
      pollTimer = undefined;
    }
  };

  const transport: A2ADispatchTransportPort = {
    async createSession(input) {
      const client = await openClient(input.ownerUserId, input.connectionId, input.request);
      let result: { body: { key?: string }; status: number };
      try {
        result = await client.jsonResponse<{ key?: string }>(
          `/agents/${encodeURIComponent(input.runtime)}/sessions`,
          {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              'idempotency-key': input.idempotencyKey,
            },
            body: JSON.stringify({
              title: input.title,
              ...(input.cwd ? { cwd: input.cwd } : {}),
              ...(input.writableRoots?.length ? { writableRoots: input.writableRoots } : {}),
            }),
          },
        );
      } catch (err) {
        if (isOutcomeUnknownError(err)) {
          throw new A2ATransportOutcomeUnknownError(err instanceof Error ? err.message : String(err));
        }
        throw err;
      }
      if (result.status >= 300 || typeof result.body?.key !== 'string' || !result.body.key) {
        throw new Error(`Connector createSession failed with status ${result.status}`);
      }
      return { hubSessionId: encodeHubSessionId(input.connectionId, result.body.key) };
    },

    async sendMessage(input) {
      const decoded = decodeHubSessionId(input.hubSessionId);
      if (!decoded) {
        throw new Error(`Invalid hubSessionId: ${input.hubSessionId}`);
      }
      const client = await openClient(input.ownerUserId, decoded.connectionId, input.request);
      let result: { body: { runId?: string; status?: string }; status: number };
      try {
        result = await client.jsonResponse<{ runId?: string; status?: string }>(
          `/sessions/${encodeURIComponent(decoded.remoteSessionKey)}/messages`,
          {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              'idempotency-key': input.idempotencyKey,
            },
            body: JSON.stringify({ message: input.message }),
          },
        );
      } catch (err) {
        if (isOutcomeUnknownError(err)) {
          throw new A2ATransportOutcomeUnknownError(err instanceof Error ? err.message : String(err));
        }
        throw err;
      }
      if (result.body?.status === 'outcome_unknown') {
        throw new A2ATransportOutcomeUnknownError('Connector reported outcome_unknown');
      }
      ensurePollTimer();
      return {
        ...(result.body?.runId ? { turnId: result.body.runId } : {}),
        status: result.body?.status ?? 'started',
      };
    },

    async interruptSession(input) {
      const decoded = decodeHubSessionId(input.hubSessionId);
      if (!decoded) return;
      const client = await openClient(input.ownerUserId, decoded.connectionId);
      await client.jsonResponse(
        `/sessions/${encodeURIComponent(decoded.remoteSessionKey)}/messages`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            message: '/stop',
            ...(input.expectedRunId ? { expectedRunId: input.expectedRunId } : {}),
          }),
        },
      );
    },

    async inspectDispatchOutcome(input) {
      if (!input.childHubSessionId) return { state: 'still_unknown' };
      const decoded = decodeHubSessionId(input.childHubSessionId);
      if (!decoded) return { state: 'failed', errorCode: 'INVALID_CHILD_SESSION_ID' };
      try {
        const client = await openClient(input.ownerUserId, decoded.connectionId);
        let sessionStatus: string | undefined;
        try {
          const stateRes = await client.jsonResponse<{ session?: { status?: string; runState?: string }; status?: string; runState?: string }>(
            `/sessions/${encodeURIComponent(decoded.remoteSessionKey)}`,
          );
          sessionStatus = stateRes.body?.session?.runState
            ?? stateRes.body?.session?.status
            ?? stateRes.body?.runState
            ?? stateRes.body?.status;
        } catch {
          // Optional endpoint on older or minimal mock connectors
        }
        if (sessionStatus === 'running' || sessionStatus === 'waiting') {
          return { state: 'running', childHubSessionId: input.childHubSessionId };
        }
        if (sessionStatus === 'failed') {
          return { state: 'failed', errorCode: 'CHILD_TURN_FAILED', message: 'Child session entered failed state.' };
        }
        const page = await client.messages(decoded.remoteSessionKey, '50');
        const reply = extractLatestAssistantReplyAfterLastUser(page.messages);
        if (reply && (sessionStatus === 'idle' || sessionStatus === undefined)) {
          return { state: 'completed', childHubSessionId: input.childHubSessionId, finalText: reply };
        }
        return { state: 'still_unknown' };
      } catch {
        return { state: 'still_unknown' };
      }
    },

    async readSessionTranscript(input) {
      const decoded = decodeHubSessionId(input.hubSessionId);
      if (!decoded) {
        throw new Error(`Invalid hubSessionId: ${input.hubSessionId}`);
      }
      const client = await openClient(input.ownerUserId, decoded.connectionId, input.request);
      const page = await client.messages(decoded.remoteSessionKey, '200');
      return {
        session: {
          sessionKey: input.hubSessionId,
          title: decoded.remoteSessionKey,
          agentId: sessionRuntimeId(decoded.remoteSessionKey),
        },
        messages: page.messages,
      };
    },
  };

  const bundleRelay: A2ABundleRelayPort = {
    async relayTransfer(input) {
      const sourceClient = await openClient(input.ownerUserId, input.sourceConnectionId, input.request);
      let payloadBuffer: Buffer;
      let sha256: string;
      let bundleId = `bundle-${input.taskId}`;
      let exportedCount: number | undefined;

      if (typeof (sourceClient as Partial<ConnectorClient>).binaryResponse === 'function') {
        const exported = await sourceClient.binaryResponse('/a2a/bundles/export', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            taskId: input.taskId,
            slotPath: input.sourceSlotPath,
            relativePaths: input.relativePaths,
          }),
        });
        if (exported.status >= 300 || exported.body.byteLength === 0) {
          throw new Error(`Bundle export failed with status ${exported.status}`);
        }
        payloadBuffer = Buffer.from(exported.body.buffer, exported.body.byteOffset, exported.body.byteLength);
        sha256 = exported.headers.get('x-aod-bundle-sha256') ?? createHash('sha256').update(payloadBuffer).digest('hex');
        const rawCount = Number(exported.headers.get('x-aod-bundle-count') ?? '');
        if (Number.isFinite(rawCount) && rawCount > 0) exportedCount = rawCount;
      } else {
        const exported = await sourceClient.jsonResponse<{
          bundleId?: string;
          sha256?: string;
          payloadBase64?: string;
          fileCount?: number;
        }>('/a2a/bundles/export', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            taskId: input.taskId,
            slotPath: input.sourceSlotPath,
            relativePaths: input.relativePaths,
          }),
        });
        if (exported.status >= 300 || !exported.body?.payloadBase64) {
          throw new Error(`Bundle export failed with status ${exported.status}`);
        }
        if (exported.body.bundleId) bundleId = exported.body.bundleId;
        payloadBuffer = Buffer.from(exported.body.payloadBase64, 'base64');
        sha256 = exported.body.sha256 ?? createHash('sha256').update(payloadBuffer).digest('hex');
        exportedCount = exported.body.fileCount;
      }

      const targetClient = await openClient(input.ownerUserId, input.targetConnectionId, input.request);
      const imported = await targetClient.jsonResponse<{
        bundleId?: string;
        landingRoot?: string;
        fileCount?: number;
      }>('/a2a/bundles/import', {
        method: 'POST',
        headers: {
          'content-type': 'application/gzip',
          'x-aod-slot-path': input.targetSlotPath,
          'x-aod-bundle-landing': input.landing,
          'x-aod-bundle-sha256': sha256,
          'x-aod-bundle-id': bundleId,
        },
        body: new Uint8Array(payloadBuffer),
      });
      if (imported.status >= 300 || !imported.body?.landingRoot) {
        throw new Error(`Bundle import failed with status ${imported.status}`);
      }

      return {
        bundleId: imported.body.bundleId ?? bundleId,
        landingRoot: imported.body.landingRoot,
        fileCount: imported.body.fileCount ?? exportedCount ?? input.relativePaths.length,
      };
    },
  };

  const coordinator = new A2ACoordinator({
    a2aStore,
    projectsStore,
    transport,
    bundleRelay,
  });

  const inspectActiveTask = async (task: HubA2ATaskRecord): Promise<boolean> => {
    if (!task.childHubSessionId) return false;
    const decoded = decodeHubSessionId(task.childHubSessionId);
    if (!decoded) return false;
    const client = await openClient(task.ownerUserId, decoded.connectionId);

    let sessionStatus: string | undefined;
    try {
      const stateRes = await client.jsonResponse<{ session?: { status?: string; runState?: string }; status?: string; runState?: string }>(
        `/sessions/${encodeURIComponent(decoded.remoteSessionKey)}`,
      );
      sessionStatus = stateRes.body?.session?.runState
        ?? stateRes.body?.session?.status
        ?? stateRes.body?.runState
        ?? stateRes.body?.status;
    } catch {
      // Optional on mock connectors
    }

    if (sessionStatus === 'waiting') {
      if (task.execState !== 'waiting_approval') {
        coordinator.onChildProgress(task.taskId, {
          waitingApproval: true,
          currentStep: 'Waiting for operator approval',
        });
      }
      return false;
    }

    const page = await client.messages(decoded.remoteSessionKey, '50');
    const latestReply = extractLatestAssistantReplyAfterLastUser(page.messages);

    if (sessionStatus === 'failed') {
      await coordinator.onChildTurnSettled(
        task.taskId,
        latestReply ?? 'Child agent turn failed.',
        'failed',
        'CHILD_TURN_FAILED',
      );
      return true;
    }

    if (sessionStatus === 'running') {
      if (latestReply) {
        coordinator.onChildProgress(task.taskId, { latestText: latestReply.slice(0, 400) });
      }
      return false;
    }

    if (latestReply && (sessionStatus === 'idle' || sessionStatus === undefined)) {
      await coordinator.onChildTurnSettled(task.taskId, latestReply, 'completed');
      return true;
    }

    return false;
  };

  const pollActiveTasksOnce = async (): Promise<number> => {
    if (closed) return 0;
    if (pollInFlight) return pollInFlight;
    const run = (async () => {
      let settledCount = 0;
      const running = a2aStore.listActiveRunningTasks?.(32) ?? [];
      for (const task of running) {
        if (closed) break;
        const settled = await inspectActiveTask(task).catch(() => false);
        if (settled) settledCount++;
      }
      const unknowns = a2aStore.listTasksNeedingReconciliation(16);
      for (const task of unknowns) {
        if (closed) break;
        await coordinator.reconcileUnknownOutcome(task.taskId).catch(() => undefined);
      }
      maybeStopPollTimerIfIdle();
      return settledCount;
    })().finally(() => {
      if (pollInFlight === run) pollInFlight = undefined;
    });
    pollInFlight = run;
    return run;
  };

  // Recover background polling if persisted store already contains in-flight tasks on startup
  if ((a2aStore.listActiveRunningTasks?.(1)?.length ?? 0) > 0 || a2aStore.listTasksNeedingReconciliation(1).length > 0) {
    ensurePollTimer();
  }

  return {
    coordinator,
    pollActiveTasksOnce,

    issueGrant(input) {
      rememberRequest(input.ownerUserId, input.request);
      const now = Date.now();
      purgeExpiredGrants(now);
      if (grants.size >= MAX_GRANTS) {
        const oldestKey = grants.keys().next().value;
        if (oldestKey !== undefined) grants.delete(oldestKey);
      }
      const token = `${A2A_TOKEN_PREFIX}${randomBytes(32).toString('base64url')}`;
      const decoded = decodeHubSessionId(input.parentHubSessionId);
      const authorityEpoch = (decoded ? readConnectionAuthority(decoded.connectionId, input.ownerUserId) : undefined) ?? 1;
      const ttlMs = input.ttlMs ?? DEFAULT_GRANT_TTL_MS;
      const expiresAt = now + ttlMs;
      const grant: A2AMachineGrant = {
        ownerUserId: input.ownerUserId,
        parentHubSessionId: input.parentHubSessionId,
        ...(input.parentTurnId ? { parentTurnId: input.parentTurnId } : {}),
        authorityEpoch,
        expiresAt,
      };
      grants.set(hashGrantToken(token), grant);
      return { token, authorityEpoch, expiresAt };
    },

    revokeGrant(token) {
      return grants.delete(hashGrantToken(token));
    },

    resolveGrant(token, authorityEpoch) {
      if (!A2A_TOKEN_RE.test(token)) return undefined;
      const key = hashGrantToken(token);
      const grant = grants.get(key);
      if (!grant) return undefined;
      if (grant.expiresAt <= Date.now()) {
        grants.delete(key);
        return undefined;
      }
      if (grant.authorityEpoch !== authorityEpoch) return undefined;
      const decoded = decodeHubSessionId(grant.parentHubSessionId);
      if (decoded) {
        const currentEpoch = readConnectionAuthority(decoded.connectionId, grant.ownerUserId);
        if (currentEpoch !== undefined && currentEpoch !== grant.authorityEpoch) {
          grants.delete(key);
          return undefined;
        }
      }
      return grant;
    },

    close() {
      closed = true;
      if (pollTimer) {
        clearInterval(pollTimer);
        pollTimer = undefined;
      }
      grants.clear();
      retainedAsyncRequests.clear();
      coordinator.close();
    },
  };
}
