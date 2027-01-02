import { createHash } from 'node:crypto';
import type { Hono } from 'hono';
import {
  A2A_TOOL_DELEGATE,
  A2A_TOOL_MANAGE,
  A2A_TOOL_PEERS,
  A2A_TOOL_SEND_INPUT,
  validA2AToolInput,
  validA2AToolName,
} from '../tools/a2a-tool-specs.js';
import { A2A_LOOPBACK_PATH, A2A_TOKEN_RE } from '../tools/a2a-worker-bridge.js';
import type { A2ACoordinator } from '../hub/a2a-coordinator.js';
import { readJsonBody } from '../utils/http-body.js';

export type A2AMachineGrant = {
  ownerUserId: string;
  parentHubSessionId: string;
  parentTurnId?: string;
  authorityEpoch: number;
  expiresAt: number;
};

export type WorkspaceA2AMachinePort = {
  /** Resolves and validates an active A2A lease token + authorityEpoch. */
  resolveGrant(token: string, authorityEpoch: number, request?: Request): Promise<A2AMachineGrant | undefined> | A2AMachineGrant | undefined;
  coordinator: A2ACoordinator;
};

const A2A_REQUEST_MAX_BYTES = 128 * 1024;
const LOOPBACK_HOSTS = new Set(['127.0.0.1', '::1', '[::1]', 'localhost']);

function isLoopbackRequestHost(request: Request): boolean {
  try {
    const url = new URL(request.url);
    return LOOPBACK_HOSTS.has(url.hostname.toLowerCase());
  } catch {
    return false;
  }
}

/**
 * Registers the host-loopback A2A upstream tool bridge endpoint:
 * `POST /api/workspace-agent/v1/a2a`
 *
 * Security invariants:
 * - Accepts ONLY loopback requests (`127.0.0.1` / `[::1]` / `localhost`)
 * - Requires `Bearer aod_a2a_<43chars>` AND matching `x-aod-authority-epoch`
 * - Rechecks active grant BOTH before AND after async body read
 * - Strict rate limiting & concurrent reader budget
 */
export function registerWorkspaceAgentA2ARoutes(app: Hono, port: WorkspaceA2AMachinePort) {
  const buckets = new Map<string, { until: number; requests: number; readers: number }>();
  let totalReaders = 0;

  app.post(A2A_LOOPBACK_PATH, async c => {
    c.header('Cache-Control', 'no-store');
    c.header('Referrer-Policy', 'no-referrer');

    if (!isLoopbackRequestHost(c.req.raw)) {
      return c.json({ error: 'loopback_required' }, 403);
    }

    const authHeader = c.req.header('authorization') ?? '';
    const tokenMatch = /^Bearer\s+(\S+)$/.exec(authHeader);
    const token = tokenMatch?.[1];
    if (!token || !A2A_TOKEN_RE.test(token)) {
      return c.json({ error: 'unauthorized' }, 401);
    }

    const rawEpoch = c.req.header('x-aod-authority-epoch') ?? '';
    const authorityEpoch = Number(rawEpoch);
    if (!/^\d+$/.test(rawEpoch) || !Number.isSafeInteger(authorityEpoch) || authorityEpoch < 1) {
      return c.json({ error: 'invalid_authority_epoch' }, 401);
    }

    const initialGrant = await port.resolveGrant(token, authorityEpoch, c.req.raw);
    if (!initialGrant || initialGrant.expiresAt <= Date.now()) {
      return c.json({ error: 'unauthorized' }, 401);
    }

    const now = Date.now();
    const bucketKey = createHash('sha256').update(token).digest('hex');
    for (const [k, b] of buckets) {
      if (b.until <= now && !b.readers) buckets.delete(k);
    }
    let bucket = buckets.get(bucketKey);
    if (!bucket && buckets.size < 1024) {
      bucket = { until: now + 60_000, requests: 0, readers: 0 };
      buckets.set(bucketKey, bucket);
    }
    if (!bucket || bucket.requests >= 60 || totalReaders >= 16 || bucket.readers >= 4) {
      c.header('Retry-After', '60');
      return c.json({ error: 'a2a_rate_limited' }, 429);
    }
    bucket.requests++;
    bucket.readers++;
    totalReaders++;

    let payload: unknown;
    try {
      payload = await readJsonBody(c.req.raw, A2A_REQUEST_MAX_BYTES);
    } catch {
      return c.json({ error: 'invalid_json_body' }, 400);
    } finally {
      bucket.readers--;
      totalReaders--;
    }

    // Recheck grant AFTER async body read
    const currentGrant = await port.resolveGrant(token, authorityEpoch, c.req.raw);
    if (!currentGrant || currentGrant.expiresAt <= Date.now()
      || currentGrant.ownerUserId !== initialGrant.ownerUserId
      || currentGrant.parentHubSessionId !== initialGrant.parentHubSessionId
      || currentGrant.authorityEpoch !== initialGrant.authorityEpoch) {
      return c.json({ error: 'unauthorized' }, 401);
    }

    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      return c.json({ error: 'invalid_a2a_request' }, 400);
    }
    const body = payload as { tool?: unknown; input?: unknown; parentHubSessionId?: unknown; toolCallId?: unknown };
    if (!validA2AToolName(body.tool) || !validA2AToolInput(body.tool, body.input)) {
      return c.json({ error: 'invalid_a2a_tool_input' }, 400);
    }
    if (body.parentHubSessionId !== undefined && body.parentHubSessionId !== currentGrant.parentHubSessionId) {
      return c.json({ error: 'session_mismatch' }, 403);
    }
    const toolCallId = typeof body.toolCallId === 'string' && body.toolCallId.length <= 256 ? body.toolCallId : undefined;

    if (body.tool === A2A_TOOL_PEERS) {
      const peers = port.coordinator.listProjectPeers(currentGrant.ownerUserId, currentGrant.parentHubSessionId);
      return c.json(peers);
    }

    if (body.tool === A2A_TOOL_DELEGATE) {
      const inp = body.input as {
        mode: 'subagent' | 'handover';
        targetRuntime: string;
        targetEnvId?: string;
        slotId?: string;
        role: string;
        goal: string;
        contextSummary?: string;
        permissionTier?: 'read-only' | 'workspace-auto' | 'full-auto';
        wait?: boolean;
        transferPaths?: string[];
        returnPaths?: string[];
        reuseChildSessionId?: string;
      };
      const result = await port.coordinator.delegateTask({
        ownerUserId: currentGrant.ownerUserId,
        authorityEpoch: currentGrant.authorityEpoch,
        parentHubSessionId: currentGrant.parentHubSessionId,
        ...(currentGrant.parentTurnId ? { parentTurnId: currentGrant.parentTurnId } : {}),
        ...(toolCallId ? { parentToolCallId: toolCallId } : {}),
        mode: inp.mode,
        targetRuntime: inp.targetRuntime,
        ...(inp.targetEnvId ? { targetEnvId: inp.targetEnvId } : {}),
        ...(inp.slotId ? { slotId: inp.slotId } : {}),
        role: inp.role,
        goal: inp.goal,
        ...(inp.contextSummary ? { contextSummary: inp.contextSummary } : {}),
        ...(inp.permissionTier ? { permissionTier: inp.permissionTier } : {}),
        ...(inp.wait !== undefined ? { wait: inp.wait } : {}),
        ...(inp.transferPaths ? { transferPaths: inp.transferPaths } : {}),
        ...(inp.returnPaths ? { returnPaths: inp.returnPaths } : {}),
        ...(inp.reuseChildSessionId ? { reuseChildSessionId: inp.reuseChildSessionId } : {}),
      }, c.req.raw.signal);
      return c.json(result);
    }

    if (body.tool === A2A_TOOL_SEND_INPUT) {
      const inp = body.input as { taskId: string; message: string; wait?: boolean };
      const result = await port.coordinator.sendSubagentInput({
        ownerUserId: currentGrant.ownerUserId,
        taskId: inp.taskId,
        message: inp.message,
        ...(inp.wait !== undefined ? { wait: inp.wait } : {}),
      }, c.req.raw.signal);
      return c.json(result);
    }

    if (body.tool === A2A_TOOL_MANAGE) {
      const inp = body.input as { taskId: string; action: 'status' | 'cancel' | 'close' };
      const result = await port.coordinator.manageSubagent({
        ownerUserId: currentGrant.ownerUserId,
        taskId: inp.taskId,
        action: inp.action,
      });
      return c.json(result);
    }

    return c.json({ error: 'unsupported_a2a_tool' }, 400);
  });
}
