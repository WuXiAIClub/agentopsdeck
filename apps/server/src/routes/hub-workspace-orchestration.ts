import type { Context, Hono } from 'hono';
import { HTTPException } from 'hono/http-exception';
import {
  validOrchestrationGroupInput,
  validOrchestrationGroupPatch,
  validOrchestrationMemberInput,
  validOrchestrationTaskInput,
  validOrchestrationTaskUpdate,
  validOrchestrationTaskStatus,
  type OrchestrationTaskStatus,
} from '@agentopsdeck/shared';
import type { HubAdministrativeServices } from '../hub/administrative-route-services.js';
import type { AsyncConnectorClientResolver } from '../hub/async-connector-client.js';
import type { ConnectorClientResolver } from '../hub/connector-client.js';
import { HubMemberRequestError } from '../hub/async-member-request.js';
import { createIndependentDrain } from '../lifecycle/independent-drain.js';
import { performanceDiagnostics, type PerformanceDiagnostics, type PerformanceTrace } from '../diagnostics/performance.js';
import {
  AsyncWorkspaceOrchestrationStore,
  OrchestrationError,
  type OrchestrationStoreLike,
  type OrchestrationStateAction,
} from '../hub/workspace-orchestration.js';
import { WorkspaceOrchestrationEngine } from '../hub/workspace-orchestration-engine.js';
import { readJsonBody } from '../utils/http-body.js';
import { conditionalJson } from '../utils/conditional-json.js';
import {
  legacyWorkspaceToolDependencies,
  validateWorkspaceToolDependencies,
  type WorkspaceToolRouteDependencies,
} from './hub-workspace-tool-dependencies.js';

const VALID_STATE_ACTIONS = new Set<OrchestrationStateAction>(['start', 'pause', 'resume', 'stop']);

function resolveOrchestrationSnapshotFile(hubDatabaseFile?: string): string | undefined {
  if (!hubDatabaseFile || hubDatabaseFile === ':memory:') return undefined;
  return hubDatabaseFile.endsWith('.sqlite')
    ? `${hubDatabaseFile.slice(0, -'.sqlite'.length)}-orchestration.json`
    : `${hubDatabaseFile}-orchestration.json`;
}

export function registerHubOrchestrationRoutes(
  app: Hono,
  deps: WorkspaceToolRouteDependencies<ReturnType<HubAdministrativeServices['createWorkspaceRemoteAccess']>> & {
    store?: OrchestrationStoreLike;
    engine?: WorkspaceOrchestrationEngine;
    hubDatabaseFile?: string;
    diagnostics?: PerformanceDiagnostics;
    asyncConnectorClient?: AsyncConnectorClientResolver;
    connectorClient?: ConnectorClientResolver;
    backgroundHarvestIntervalMs?: number;
  },
) {
  validateWorkspaceToolDependencies(deps);
  const legacy = () => legacyWorkspaceToolDependencies(deps);
  const store: OrchestrationStoreLike = deps.store
    ?? new AsyncWorkspaceOrchestrationStore(resolveOrchestrationSnapshotFile(deps.hubDatabaseFile));
  const engine = deps.engine ?? new WorkspaceOrchestrationEngine(store, {
    ...(deps.asyncConnectorClient ? { asyncConnectorClient: deps.asyncConnectorClient } : {}),
    ...(deps.connectorClient ? { connectorClient: deps.connectorClient } : {}),
  });
  if (deps.backgroundHarvestIntervalMs !== 0) {
    engine.startBackgroundLoop(deps.backgroundHarvestIntervalMs ?? 60_000);
  }

  const base = '/api/hub/v1/workspace/orchestrations';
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
    if (closed) return c.json({ error: 'orchestration_unavailable' }, 503);
    return track(async () => {
      let trace: PerformanceTrace | undefined;
      try {
        trace = (deps.diagnostics ?? performanceDiagnostics).start('hub-workspace-orchestration');
        trace.add('admitted', 1);
      } catch { /* Observation only. */ }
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
                throw new HTTPException(status, { res: Response.json({ error: 'orchestration_unavailable' }, { status }) });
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
          c.res = c.json({ error: 'orchestration_unavailable' }, error.status === 499 ? 503 : error.status);
          return c.res;
        }
        if (error instanceof OrchestrationError) {
          c.res = c.json({ error: error.code }, error.status);
          return c.res;
        }
        throw error;
      } finally {
        scopes.delete(c);
        try { trace?.add('settled', 1); trace?.finish(c.res.status >= 400); } catch { /* Observation only. */ }
      }
    });
  };

  app.use(base, handleMiddleware);
  app.use(`${base}/*`, handleMiddleware);

  const readBody = async (c: Context, user: string) => {
    const body = await readJsonBody(c.req.raw, 256 * 1024);
    await scope(c).check();
    if (scope(c).user !== user || c.req.raw.signal.aborted) throw new HTTPException(401);
    return body;
  };

  app.get(base, c => {
    const user = scope(c).user;
    const layoutId = c.req.query('layoutId')?.trim() || undefined;
    const sessionId = c.req.query('sessionId')?.trim() || undefined;
    if (sessionId) {
      return c.json({ groups: store.listGroupsForSession(user, sessionId) });
    }
    return c.json({ groups: store.listGroups(user, layoutId ? { layoutId } : undefined) });
  });

  app.post(base, async c => {
    const user = scope(c).user;
    const body = await readBody(c, user);
    if (!validOrchestrationGroupInput(body)) return c.json({ error: 'invalid_orchestration_group' }, 400);
    const group = store.createGroup(user, body);
    return c.json({ group }, 201);
  });

  app.get(`${base}/:groupId`, c => {
    const user = scope(c).user;
    const group = store.getGroup(user, c.req.param('groupId'));
    return c.json({ group });
  });

  app.patch(`${base}/:groupId`, async c => {
    const user = scope(c).user;
    const body = await readBody(c, user);
    if (!validOrchestrationGroupPatch(body)) return c.json({ error: 'invalid_orchestration_patch' }, 400);
    const group = store.updateGroup(user, c.req.param('groupId'), body);
    return c.json({ group });
  });

  app.delete(`${base}/:groupId`, c => {
    const user = scope(c).user;
    const groupId = c.req.param('groupId');
    const deleted = store.deleteGroup(user, groupId);
    if (!deleted) return c.json({ error: 'orchestration_not_found' }, 404);
    engine.clearGroup(user, groupId);
    return c.json({ ok: true });
  });

  app.post(`${base}/:groupId/state`, async c => {
    const user = scope(c).user;
    const body = await readBody(c, user) as { action?: unknown };
    const action = typeof body?.action === 'string' ? body.action : '';
    if (!VALID_STATE_ACTIONS.has(action as OrchestrationStateAction)) {
      return c.json({ error: 'invalid_orchestration_action' }, 400);
    }
    const result = await engine.transitionGroupState(user, c.req.param('groupId'), action as OrchestrationStateAction, {
      request: c.req.raw,
      signal: c.req.raw.signal,
    });
    return c.json(result);
  });

  app.put(`${base}/:groupId/members`, async c => {
    const user = scope(c).user;
    const body = await readBody(c, user);
    if (!validOrchestrationMemberInput(body)) return c.json({ error: 'invalid_orchestration_member' }, 400);
    const group = store.upsertMember(user, c.req.param('groupId'), body);
    engine.emit(user, group.id, 'group.updated');
    return c.json({ group });
  });

  app.delete(`${base}/:groupId/members/:sessionId`, c => {
    const user = scope(c).user;
    const sessionId = decodeURIComponent(c.req.param('sessionId'));
    const group = store.removeMember(user, c.req.param('groupId'), sessionId);
    engine.emit(user, group.id, 'group.updated');
    return c.json({ group });
  });

  app.get(`${base}/:groupId/tasks`, async c => {
    const user = scope(c).user;
    const groupId = c.req.param('groupId');
    const harvestMode = c.req.query('harvest');
    if (harvestMode === 'sync') {
      try {
        await engine.harvestGroupDirectives(user, groupId, {
          request: c.req.raw,
          signal: c.req.raw.signal,
        });
      } catch {
        /* Best-effort directive harvesting must not break task listing. */
      }
    } else if (harvestMode !== 'false' && !closed) {
      const bg = engine.harvestGroupDirectives(user, groupId, {
        request: c.req.raw,
        minIntervalMs: 2_500,
      }).then(() => undefined, () => undefined);
      work.add(bg);
      void bg.finally(() => work.delete(bg));
    }
    const rawStatus = c.req.query('status');
    let status: OrchestrationTaskStatus | undefined;
    if (rawStatus !== undefined && rawStatus !== '') {
      if (!validOrchestrationTaskStatus(rawStatus)) return c.json({ error: 'invalid_orchestration_task_status' }, 400);
      status = rawStatus;
    }
    const rawLimit = c.req.query('limit');
    const parsedLimit = rawLimit ? Number.parseInt(rawLimit, 10) : undefined;
    const limit = parsedLimit !== undefined && Number.isFinite(parsedLimit) && parsedLimit > 0 ? parsedLimit : undefined;
    const tasks = store.listTasks(user, groupId, {
      ...(status ? { status } : {}),
      ...(limit ? { limit } : {}),
    });
    return conditionalJson(c, { tasks });
  });

  app.post(`${base}/:groupId/tasks`, async c => {
    const user = scope(c).user;
    const body = await readBody(c, user) as Record<string, unknown>;
    const autoDispatch = body.autoDispatch === false ? false : true;
    if (!validOrchestrationTaskInput(body)) return c.json({ error: 'invalid_orchestration_task' }, 400);
    const result = await engine.createAndMaybeDispatchTask(user, c.req.param('groupId'), body, {
      autoDispatch,
      request: c.req.raw,
      signal: c.req.raw.signal,
    });
    return c.json(result, 201);
  });

  app.patch(`${base}/:groupId/tasks/:taskId`, async c => {
    const user = scope(c).user;
    const body = await readBody(c, user);
    if (!validOrchestrationTaskUpdate(body)) return c.json({ error: 'invalid_orchestration_task_update' }, 400);
    const task = store.updateTask(user, c.req.param('groupId'), c.req.param('taskId'), body);
    engine.emit(user, c.req.param('groupId'), 'task.updated', task.id);
    return c.json({ task });
  });

  app.post(`${base}/:groupId/tasks/:taskId/dispatch`, async c => {
    const user = scope(c).user;
    const result = await engine.dispatchTask(user, c.req.param('groupId'), c.req.param('taskId'), {
      request: c.req.raw,
      signal: c.req.raw.signal,
    });
    return c.json(result);
  });

  app.post(`${base}/:groupId/tasks/:taskId/report`, async c => {
    const user = scope(c).user;
    const body = await readBody(c, user) as { status?: unknown; summary?: unknown; errorMessage?: unknown };
    const status = body?.status === 'completed' || body?.status === 'failed' ? body.status : undefined;
    const summary = typeof body?.summary === 'string' ? body.summary.trim() : '';
    const errorMessage = typeof body?.errorMessage === 'string' && body.errorMessage.trim().length > 0
      ? body.errorMessage.trim()
      : undefined;
    if (!status || !summary || summary.length > 4_000) {
      return c.json({ error: 'invalid_orchestration_report' }, 400);
    }
    const result = await engine.reportTask(
      user,
      c.req.param('groupId'),
      c.req.param('taskId'),
      { status, summary, ...(errorMessage ? { errorMessage } : {}) },
      { request: c.req.raw, signal: c.req.raw.signal },
    );
    return c.json(result);
  });

  app.get(`${base}/:groupId/events`, c => {
    const user = scope(c).user;
    const rawLimit = c.req.query('limit');
    const parsedLimit = rawLimit ? Number.parseInt(rawLimit, 10) : 100;
    const limit = Number.isFinite(parsedLimit) && parsedLimit > 0 ? parsedLimit : 100;
    const events = store.listEvents(user, c.req.param('groupId'), limit);
    return c.json({ events });
  });

  app.post(`${base}/:groupId/roles/inject`, async c => {
    const user = scope(c).user;
    const body = await readBody(c, user) as { sessionIds?: unknown };
    const sessionIds = Array.isArray(body?.sessionIds)
      ? body.sessionIds.filter((entry): entry is string => typeof entry === 'string' && entry.trim().length > 0)
      : undefined;
    const result = await engine.injectRoleContext(user, c.req.param('groupId'), sessionIds, {
      request: c.req.raw,
      signal: c.req.raw.signal,
    });
    return c.json(result);
  });

  app.post(`${base}/:groupId/directives/ingest`, async c => {
    const user = scope(c).user;
    const body = await readBody(c, user) as { fromSessionId?: unknown; messageText?: unknown };
    const fromSessionId = typeof body?.fromSessionId === 'string' ? body.fromSessionId.trim() : '';
    const messageText = typeof body?.messageText === 'string' ? body.messageText : '';
    if (!fromSessionId || !messageText || messageText.length > 64_000) {
      return c.json({ error: 'invalid_orchestration_directive_payload' }, 400);
    }
    const result = await engine.processAgentMessage(user, c.req.param('groupId'), fromSessionId, messageText, {
      request: c.req.raw,
      signal: c.req.raw.signal,
    });
    return c.json(result);
  });

  let closing: Promise<void> | undefined;
  const drainAccess = deps.access
    ? createIndependentDrain([() => deps.access!.close()], 'hub-route-drain', deps.diagnostics)
    : undefined;
    return {
    store,
    engine,
    close: () => (closing ??= (async () => {
      closed = true;
      await engine.stopBackgroundLoop();
      while (work.size) await Promise.allSettled([...work]);
      try { await store.flush?.(); } catch { /* ignore */ }
      await drainAccess?.();
    })()),
  };
}
