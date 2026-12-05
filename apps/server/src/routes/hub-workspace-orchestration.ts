import { DatabaseSync } from 'node:sqlite';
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
import { HubMemberRequestError } from '../hub/async-member-request.js';
import { createIndependentDrain } from '../lifecycle/independent-drain.js';
import { performanceDiagnostics, type PerformanceDiagnostics, type PerformanceTrace } from '../diagnostics/performance.js';
import {
  OrchestrationError,
  WorkspaceOrchestrationStore,
  type OrchestrationStateAction,
} from '../hub/workspace-orchestration.js';
import { readJsonBody } from '../utils/http-body.js';
import {
  legacyWorkspaceToolDependencies,
  validateWorkspaceToolDependencies,
  type WorkspaceToolRouteDependencies,
} from './hub-workspace-tool-dependencies.js';

const VALID_STATE_ACTIONS = new Set<OrchestrationStateAction>(['start', 'pause', 'resume', 'stop']);

function resolveOrchestrationDbFile(hubDatabaseFile?: string): string {
  if (!hubDatabaseFile || hubDatabaseFile === ':memory:') return ':memory:';
  return hubDatabaseFile.endsWith('.sqlite')
    ? `${hubDatabaseFile.slice(0, -'.sqlite'.length)}-orchestration.sqlite`
    : `${hubDatabaseFile}-orchestration.sqlite`;
}

export function registerHubOrchestrationRoutes(
  app: Hono,
  deps: WorkspaceToolRouteDependencies<ReturnType<HubAdministrativeServices['createWorkspaceRemoteAccess']>> & {
    store?: WorkspaceOrchestrationStore;
    hubDatabaseFile?: string;
    diagnostics?: PerformanceDiagnostics;
  },
) {
  validateWorkspaceToolDependencies(deps);
  const legacy = () => legacyWorkspaceToolDependencies(deps);
  let ownedDb: DatabaseSync | undefined;
  let store: WorkspaceOrchestrationStore;
  if (deps.store) {
    store = deps.store;
  } else {
    ownedDb = new DatabaseSync(resolveOrchestrationDbFile(deps.hubDatabaseFile));
    if (deps.hubDatabaseFile && deps.hubDatabaseFile !== ':memory:') {
      try { ownedDb.exec('PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;'); } catch { /* ignore */ }
    }
    store = new WorkspaceOrchestrationStore(ownedDb);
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
    const deleted = store.deleteGroup(user, c.req.param('groupId'));
    if (!deleted) return c.json({ error: 'orchestration_not_found' }, 404);
    return c.json({ ok: true });
  });

  app.post(`${base}/:groupId/state`, async c => {
    const user = scope(c).user;
    const body = await readBody(c, user) as { action?: unknown };
    const action = typeof body?.action === 'string' ? body.action : '';
    if (!VALID_STATE_ACTIONS.has(action as OrchestrationStateAction)) {
      return c.json({ error: 'invalid_orchestration_action' }, 400);
    }
    const result = store.setGroupState(user, c.req.param('groupId'), action as OrchestrationStateAction);
    return c.json(result);
  });

  app.put(`${base}/:groupId/members`, async c => {
    const user = scope(c).user;
    const body = await readBody(c, user);
    if (!validOrchestrationMemberInput(body)) return c.json({ error: 'invalid_orchestration_member' }, 400);
    const group = store.upsertMember(user, c.req.param('groupId'), body);
    return c.json({ group });
  });

  app.delete(`${base}/:groupId/members/:sessionId`, c => {
    const user = scope(c).user;
    const sessionId = decodeURIComponent(c.req.param('sessionId'));
    const group = store.removeMember(user, c.req.param('groupId'), sessionId);
    return c.json({ group });
  });

  app.get(`${base}/:groupId/tasks`, c => {
    const user = scope(c).user;
    const rawStatus = c.req.query('status');
    let status: OrchestrationTaskStatus | undefined;
    if (rawStatus !== undefined && rawStatus !== '') {
      if (!validOrchestrationTaskStatus(rawStatus)) return c.json({ error: 'invalid_orchestration_task_status' }, 400);
      status = rawStatus;
    }
    const rawLimit = c.req.query('limit');
    const parsedLimit = rawLimit ? Number.parseInt(rawLimit, 10) : undefined;
    const limit = parsedLimit !== undefined && Number.isFinite(parsedLimit) && parsedLimit > 0 ? parsedLimit : undefined;
    const tasks = store.listTasks(user, c.req.param('groupId'), {
      ...(status ? { status } : {}),
      ...(limit ? { limit } : {}),
    });
    return c.json({ tasks });
  });

  app.post(`${base}/:groupId/tasks`, async c => {
    const user = scope(c).user;
    const body = await readBody(c, user);
    if (!validOrchestrationTaskInput(body)) return c.json({ error: 'invalid_orchestration_task' }, 400);
    const task = store.createTask(user, c.req.param('groupId'), body);
    return c.json({ task }, 201);
  });

  app.patch(`${base}/:groupId/tasks/:taskId`, async c => {
    const user = scope(c).user;
    const body = await readBody(c, user);
    if (!validOrchestrationTaskUpdate(body)) return c.json({ error: 'invalid_orchestration_task_update' }, 400);
    const task = store.updateTask(user, c.req.param('groupId'), c.req.param('taskId'), body);
    return c.json({ task });
  });

  app.get(`${base}/:groupId/events`, c => {
    const user = scope(c).user;
    const rawLimit = c.req.query('limit');
    const parsedLimit = rawLimit ? Number.parseInt(rawLimit, 10) : 100;
    const limit = Number.isFinite(parsedLimit) && parsedLimit > 0 ? parsedLimit : 100;
    const events = store.listEvents(user, c.req.param('groupId'), limit);
    return c.json({ events });
  });

  let closing: Promise<void> | undefined;
  const drainAccess = deps.access
    ? createIndependentDrain([() => deps.access!.close()], 'hub-route-drain', deps.diagnostics)
    : undefined;
  return {
    store,
    close: () => (closing ??= (async () => {
      closed = true;
      while (work.size) await Promise.allSettled([...work]);
      try { ownedDb?.close(); } catch { /* ignore */ }
      await drainAccess?.();
    })()),
  };
}
