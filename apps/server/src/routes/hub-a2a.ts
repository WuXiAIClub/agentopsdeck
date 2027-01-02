import type { Context, Hono } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { HANDOFF_CONTEXT_TIERS, isAgentRuntimeId, type HandoffContextTier } from '@agentopsdeck/shared';
import type { HubAdministrativeServices } from '../hub/administrative-route-services.js';
import { HubMemberRequestError } from '../hub/async-member-request.js';
import type { HubA2AStoreLike } from '../hub/hub-a2a-store.js';
import type { A2ACoordinator } from '../hub/a2a-coordinator.js';
import type { HubA2ARuntime } from '../hub/hub-a2a-runtime.js';
import { createIndependentDrain } from '../lifecycle/independent-drain.js';
import { readJsonBody } from '../utils/http-body.js';
import {
  legacyWorkspaceToolDependencies,
  validateWorkspaceToolDependencies,
  type WorkspaceToolRouteDependencies,
} from './hub-workspace-tool-dependencies.js';

const SESSION_A2A_RE = /^\/api\/hub\/v1\/sessions\/[^/]+\/(?:a2a\/tasks|a2a\/grants|handover)$/;
const TASK_A2A_RE = /^\/api\/hub\/v1\/a2a\/tasks\/[^/]+(?:\/cancel)?$/;

export function isHubA2ARoute(_method: string, path: string): boolean {
  return SESSION_A2A_RE.test(path) || TASK_A2A_RE.test(path);
}

export function registerHubA2ARoutes(
  app: Hono,
  deps: WorkspaceToolRouteDependencies<ReturnType<HubAdministrativeServices['createWorkspaceRemoteAccess']>> & {
    a2aStore: HubA2AStoreLike;
    coordinator?: A2ACoordinator;
    issueGrant?: HubA2ARuntime['issueGrant'];
    authorityEpochForUser?: (userId: string) => number;
  },
) {
  validateWorkspaceToolDependencies(deps);
  const legacy = () => legacyWorkspaceToolDependencies(deps);

  const scopes = new WeakMap<Context, { user: string; check: () => void | Promise<void> }>();
  const work = new Set<Promise<void>>();
  let closed = false;

  const track = async <T>(run: () => Promise<T>) => {
    let release!: () => void;
    const retained = new Promise<void>(resolve => { release = resolve; });
    work.add(retained);
    try { return await run(); } finally { work.delete(retained); release(); }
  };

  const scope = (c: Context) => {
    const value = scopes.get(c);
    if (closed || !value) throw new HTTPException(503);
    return value;
  };

  const handleMiddleware = async (c: Context, next: () => Promise<void>) => {
    if (scopes.has(c)) return next();
    c.header('Cache-Control', 'no-store');
    if (closed) return c.json({ error: 'a2a_unavailable' }, 503);
    return track(async () => {
      try {
        if (deps.access) {
          const context = await deps.access.requests.begin(c.req.raw);
          if (closed) throw new HTTPException(503);
          scopes.set(c, {
            user: context.principal.userId,
            check: async () => {
              if (closed) throw new HTTPException(503);
              try { await context.check(); }
              catch (error) {
                const status = error instanceof HubMemberRequestError && error.status !== 499 ? error.status : 503;
                throw new HTTPException(status, { res: Response.json({ error: 'a2a_unavailable' }, { status }) });
              }
              if (closed) throw new HTTPException(503);
            },
          });
        } else {
          const user = legacy().principal(c).userId;
          scopes.set(c, {
            user,
            check: () => {
              if (closed) throw new HTTPException(503);
              if (legacy().principal(c).userId !== user) throw new HTTPException(401);
            },
          });
        }
        await next();
        await scope(c).check();
      } catch (error) {
        if (error instanceof HubMemberRequestError) {
          c.res = c.json({ error: 'a2a_unavailable' }, error.status === 499 ? 503 : error.status);
          return c.res;
        }
        throw error;
      } finally {
        scopes.delete(c);
      }
    });
  };

  app.use('/api/hub/v1/sessions/:hubSessionId/a2a/*', handleMiddleware);
  app.use('/api/hub/v1/sessions/:hubSessionId/handover', handleMiddleware);
  app.use('/api/hub/v1/a2a/*', handleMiddleware);

  app.get('/api/hub/v1/sessions/:hubSessionId/a2a/tasks', c => {
    const user = scope(c).user;
    const tasks = deps.a2aStore.listTasksForParent(user, c.req.param('hubSessionId'));
    return c.json({ tasks });
  });

  app.post('/api/hub/v1/sessions/:hubSessionId/a2a/grants', async c => {
    const user = scope(c).user;
    if (!deps.issueGrant) {
      return c.json({ error: 'a2a_grant_issuer_unavailable' }, 503);
    }
    const raw = await readJsonBody(c.req.raw, 16 * 1024).catch(() => ({}));
    await scope(c).check();
    const body = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
    const parentTurnId = typeof body.parentTurnId === 'string' && body.parentTurnId.length <= 256 ? body.parentTurnId : undefined;
    const ttlMs = typeof body.ttlMs === 'number' && Number.isSafeInteger(body.ttlMs) && body.ttlMs >= 5_000 && body.ttlMs <= 3_600_000
      ? body.ttlMs
      : undefined;
    const grant = deps.issueGrant({
      ownerUserId: user,
      parentHubSessionId: c.req.param('hubSessionId'),
      ...(parentTurnId ? { parentTurnId } : {}),
      ...(ttlMs ? { ttlMs } : {}),
      request: c.req.raw,
    });
    return c.json(grant, 201);
  });

  app.get('/api/hub/v1/a2a/tasks/:taskId', c => {
    const user = scope(c).user;
    const task = deps.a2aStore.readTaskForOwner(user, c.req.param('taskId'));
    if (!task) return c.json({ error: 'a2a_task_not_found' }, 404);
    return c.json({ task });
  });

  app.post('/api/hub/v1/a2a/tasks/:taskId/cancel', async c => {
    const user = scope(c).user;
    const taskId = c.req.param('taskId');
    if (!deps.coordinator) {
      const task = deps.a2aStore.readTaskForOwner(user, taskId);
      if (!task) return c.json({ error: 'a2a_task_not_found' }, 404);
      deps.a2aStore.recordTerminalOutcome(taskId, 'interrupted', 'Cancelled by operator');
      return c.json({ ok: true, taskId, execState: 'interrupted' });
    }
    const result = await deps.coordinator.manageSubagent({ ownerUserId: user, taskId, action: 'cancel' });
    if ('error' in result) return c.json(result, 404);
    return c.json(result);
  });

  app.post('/api/hub/v1/sessions/:hubSessionId/handover', async c => {
    const user = scope(c).user;
    if (!deps.coordinator) {
      return c.json({ error: 'handover_coordinator_unavailable' }, 503);
    }
    const raw = await readJsonBody(c.req.raw, 64 * 1024);
    await scope(c).check();
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return c.json({ error: 'invalid_handover_request' }, 400);
    }
    const body = raw as Record<string, unknown>;
    if (!isAgentRuntimeId(body.targetRuntime)) {
      return c.json({ error: 'invalid_target_runtime' }, 400);
    }
    const tier = typeof body.tier === 'string' && Object.hasOwn(HANDOFF_CONTEXT_TIERS, body.tier)
      ? (body.tier as HandoffContextTier)
      : undefined;
    const transferPaths = Array.isArray(body.transferPaths) && body.transferPaths.every(p => typeof p === 'string')
      ? (body.transferPaths as string[])
      : undefined;
    const idempotencyKey = c.req.header('idempotency-key')
      ?? (typeof body.idempotencyKey === 'string' ? body.idempotencyKey : undefined);

    const result = await deps.coordinator.executeHandover({
      ownerUserId: user,
      authorityEpoch: deps.authorityEpochForUser ? deps.authorityEpochForUser(user) : 1,
      sourceHubSessionId: c.req.param('hubSessionId'),
      targetRuntime: body.targetRuntime,
      ...(typeof body.targetEnvId === 'string' ? { targetEnvId: body.targetEnvId } : {}),
      ...(typeof body.targetConnectionId === 'string' ? { targetConnectionId: body.targetConnectionId } : {}),
      ...(typeof body.slotId === 'string' ? { slotId: body.slotId } : {}),
      ...(typeof body.goal === 'string' ? { goal: body.goal } : {}),
      ...(tier ? { tier } : {}),
      ...(transferPaths?.length ? { transferPaths } : {}),
      ...(idempotencyKey ? { idempotencyKey } : {}),
      request: c.req.raw,
    });

    const status = result.status === 'handed_over'
      ? 201
      : result.status === 'outcome_unknown'
        ? 503
        : 400;
    return c.json(result, status as 201);
  });

  const drain = createIndependentDrain([async () => {
    closed = true;
    await Promise.allSettled([...work]);
  }], 'hub-route-drain');

  return { close: () => drain() };
}
