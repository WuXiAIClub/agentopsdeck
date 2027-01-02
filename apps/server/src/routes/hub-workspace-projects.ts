import type { Context, Hono } from 'hono';
import { HTTPException } from 'hono/http-exception';
import {
  materializeLogicalProjectUri,
  toLogicalProjectUri,
  translateProjectPathBetweenEnvs,
  validProjectSessionKind,
  type ProjectEnvironmentInput,
  type ProjectSlotInput,
} from '@agentopsdeck/shared';
import type { HubAdministrativeServices } from '../hub/administrative-route-services.js';
import { HubMemberRequestError } from '../hub/async-member-request.js';
import { HubProjectError, type HubProjectsStoreLike } from '../hub/hub-projects.js';
import { createIndependentDrain } from '../lifecycle/independent-drain.js';
import { readJsonBody } from '../utils/http-body.js';
import {
  legacyWorkspaceToolDependencies,
  validateWorkspaceToolDependencies,
  type WorkspaceToolRouteDependencies,
} from './hub-workspace-tool-dependencies.js';

const PROJECTS_BASE = '/api/hub/v1/projects';
const SESSION_BINDING_RE = /^\/api\/hub\/v1\/sessions\/[^/]+\/(?:project-binding|promote-subagent)$/;

export function isHubProjectRoute(_method: string, path: string): boolean {
  return path === PROJECTS_BASE
    || path.startsWith(`${PROJECTS_BASE}/`)
    || SESSION_BINDING_RE.test(path);
}

export function registerHubProjectRoutes(
  app: Hono,
  deps: WorkspaceToolRouteDependencies<ReturnType<HubAdministrativeServices['createWorkspaceRemoteAccess']>> & {
    store: HubProjectsStoreLike;
  },
) {
  validateWorkspaceToolDependencies(deps);
  const legacy = () => legacyWorkspaceToolDependencies(deps);
  const { store } = deps;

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
    if (closed) return c.json({ error: 'projects_unavailable' }, 503);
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
                throw new HTTPException(status, { res: Response.json({ error: 'projects_unavailable' }, { status }) });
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
          c.res = c.json({ error: 'projects_unavailable' }, error.status === 499 ? 503 : error.status);
          return c.res;
        }
        if (error instanceof HubProjectError) {
          c.res = c.json({ error: error.code }, error.status);
          return c.res;
        }
        throw error;
      } finally {
        scopes.delete(c);
      }
    });
  };

  app.use(PROJECTS_BASE, handleMiddleware);
  app.use(`${PROJECTS_BASE}/*`, handleMiddleware);
  app.use('/api/hub/v1/sessions/:hubSessionId/project-binding', handleMiddleware);
  app.use('/api/hub/v1/sessions/:hubSessionId/promote-subagent', handleMiddleware);

  const readBody = async (c: Context, user: string) => {
    const body = await readJsonBody(c.req.raw, 256 * 1024);
    await scope(c).check();
    if (scope(c).user !== user || c.req.raw.signal.aborted) throw new HTTPException(401);
    return body;
  };

  app.get(PROJECTS_BASE, c => {
    const user = scope(c).user;
    return c.json({ projects: store.listProjects(user) });
  });

  app.post(PROJECTS_BASE, async c => {
    const user = scope(c).user;
    const body = await readBody(c, user);
    const project = store.createProject(user, body as Parameters<HubProjectsStoreLike['createProject']>[1]);
    return c.json({ project }, 201);
  });

  app.get(`${PROJECTS_BASE}/:projectId`, c => {
    const user = scope(c).user;
    const project = store.getProject(user, c.req.param('projectId'));
    if (!project) return c.json({ error: 'project_not_found' }, 404);
    return c.json({ project });
  });

  app.patch(`${PROJECTS_BASE}/:projectId`, async c => {
    const user = scope(c).user;
    const body = await readBody(c, user);
    const project = store.updateProject(
      user,
      c.req.param('projectId'),
      body as Parameters<HubProjectsStoreLike['updateProject']>[2],
    );
    return c.json({ project });
  });

  app.delete(`${PROJECTS_BASE}/:projectId`, c => {
    const user = scope(c).user;
    const deleted = store.deleteProject(user, c.req.param('projectId'));
    if (!deleted) return c.json({ error: 'project_not_found' }, 404);
    return c.json({ ok: true });
  });

  app.put(`${PROJECTS_BASE}/:projectId/slots/:slotId`, async c => {
    const user = scope(c).user;
    const body = await readBody(c, user) as Record<string, unknown>;
    const slotInput = { ...body, slotId: c.req.param('slotId') } as ProjectSlotInput;
    const project = store.upsertSlot(user, c.req.param('projectId'), slotInput);
    return c.json({ project });
  });

  app.delete(`${PROJECTS_BASE}/:projectId/slots/:slotId`, c => {
    const user = scope(c).user;
    const project = store.deleteSlot(user, c.req.param('projectId'), c.req.param('slotId'));
    return c.json({ project });
  });

  app.put(`${PROJECTS_BASE}/:projectId/environments/:envId`, async c => {
    const user = scope(c).user;
    const body = await readBody(c, user) as Record<string, unknown>;
    const envInput = { ...body, envId: c.req.param('envId') } as ProjectEnvironmentInput;
    const project = store.upsertEnvironment(user, c.req.param('projectId'), envInput);
    return c.json({ project });
  });

  app.delete(`${PROJECTS_BASE}/:projectId/environments/:envId`, c => {
    const user = scope(c).user;
    const project = store.deleteEnvironment(user, c.req.param('projectId'), c.req.param('envId'));
    return c.json({ project });
  });

  app.get(`${PROJECTS_BASE}/:projectId/files/roots`, c => {
    const user = scope(c).user;
    const projectId = c.req.param('projectId');
    const roots = store.listProjectFileRoots(user, projectId);
    return c.json({ projectId, roots });
  });

  app.get(`${PROJECTS_BASE}/:projectId/bindings`, c => {
    const user = scope(c).user;
    const projectId = c.req.param('projectId');
    const sessionKindParam = c.req.query('sessionKind')?.trim();
    if (sessionKindParam !== undefined && sessionKindParam !== '' && !validProjectSessionKind(sessionKindParam)) {
      return c.json({ error: 'invalid_session_kind' }, 400);
    }
    const bindings = store.listSessionBindings(user, {
      projectId,
      ...(sessionKindParam ? { sessionKind: sessionKindParam } : {}),
    });
    return c.json({ bindings });
  });

  app.post(`${PROJECTS_BASE}/:projectId/translate-path`, async c => {
    const user = scope(c).user;
    const projectId = c.req.param('projectId');
    const project = store.getProject(user, projectId);
    if (!project) return c.json({ error: 'project_not_found' }, 404);

    const body = await readBody(c, user) as {
      path?: unknown;
      uri?: unknown;
      sourceEnvId?: unknown;
      targetEnvId?: unknown;
    };

    if (typeof body?.targetEnvId !== 'string' || !body.targetEnvId.trim()) {
      return c.json({ error: 'invalid_translate_path_input' }, 400);
    }

    const targetEnv = project.environments.find(e => e.envId === body.targetEnvId);
    if (!targetEnv) return c.json({ error: 'target_env_not_found' }, 404);

    if (typeof body.uri === 'string' && body.uri.trim()) {
      const materialized = materializeLogicalProjectUri(body.uri, targetEnv.platform, targetEnv.slotPaths);
      if (!materialized) return c.json({ error: 'path_translation_failed' }, 400);
      return c.json({ uri: body.uri, ...materialized });
    }

    if (typeof body.path === 'string' && body.path.trim() && typeof body.sourceEnvId === 'string' && body.sourceEnvId.trim()) {
      const sourceEnv = project.environments.find(e => e.envId === body.sourceEnvId);
      if (!sourceEnv) return c.json({ error: 'source_env_not_found' }, 404);
      const uri = toLogicalProjectUri(body.path, sourceEnv.platform, sourceEnv.slotPaths);
      if (!uri) return c.json({ error: 'path_translation_failed' }, 400);
      const translated = translateProjectPathBetweenEnvs(
        body.path,
        sourceEnv.platform,
        sourceEnv.slotPaths,
        targetEnv.platform,
        targetEnv.slotPaths,
      );
      if (!translated) return c.json({ error: 'path_translation_failed' }, 400);
      return c.json(translated);
    }

    return c.json({ error: 'invalid_translate_path_input' }, 400);
  });

  app.get('/api/hub/v1/sessions/:hubSessionId/project-binding', c => {
    const user = scope(c).user;
    const hubSessionId = c.req.param('hubSessionId');
    const binding = store.getSessionBinding(user, hubSessionId);
    const workspace = binding ? store.resolveSessionWorkspace(user, hubSessionId) : undefined;
    return c.json({ binding: binding ?? null, workspace: workspace ?? null });
  });

  app.put('/api/hub/v1/sessions/:hubSessionId/project-binding', async c => {
    const user = scope(c).user;
    const hubSessionId = c.req.param('hubSessionId');
    const body = await readBody(c, user);
    const binding = store.bindSession(user, hubSessionId, body as Parameters<HubProjectsStoreLike['bindSession']>[2]);
    const workspace = store.resolveSessionWorkspace(user, hubSessionId);
    return c.json({ binding, workspace: workspace ?? null });
  });

  app.delete('/api/hub/v1/sessions/:hubSessionId/project-binding', c => {
    const user = scope(c).user;
    const deleted = store.deleteSessionBinding(user, c.req.param('hubSessionId'));
    return c.json({ ok: deleted });
  });

  app.post('/api/hub/v1/sessions/:hubSessionId/promote-subagent', c => {
    const user = scope(c).user;
    const binding = store.promoteSubagentSession(user, c.req.param('hubSessionId'));
    if (!binding) return c.json({ error: 'session_binding_not_found' }, 404);
    return c.json({ binding });
  });

  const drain = createIndependentDrain([async () => {
    closed = true;
    await Promise.allSettled([...work]);
  }], 'hub-route-drain');

  return { close: () => drain() };
}
