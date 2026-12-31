import type { Context, Hono } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { parseCreateScheduledMessageInput } from '@agentopsdeck/shared';
import type { HubAdministrativeServices } from '../hub/administrative-route-services.js';
import type { AsyncConnectorClientResolver } from '../hub/async-connector-client.js';
import type { ConnectorClientResolver } from '../hub/connector-client.js';
import { HubMemberRequestError } from '../hub/async-member-request.js';
import {
  HubScheduledMessageService,
  ScheduledMessageError,
  resolveScheduledMessagesSnapshotFile,
} from '../hub/scheduled-messages.js';
import { decodeHubSessionId } from '../hub/session-id.js';
import { createIndependentDrain } from '../lifecycle/independent-drain.js';
import { performanceDiagnostics, type PerformanceDiagnostics } from '../diagnostics/performance.js';
import { readJsonBody } from '../utils/http-body.js';
import { conditionalJson } from '../utils/conditional-json.js';
import {
  legacyWorkspaceToolDependencies,
  validateWorkspaceToolDependencies,
  type WorkspaceToolRouteDependencies,
} from './hub-workspace-tool-dependencies.js';

const MAX_SCHEDULED_BODY_BYTES = 128 * 1024;

export function registerHubScheduledMessages(
  app: Hono,
  deps: WorkspaceToolRouteDependencies<ReturnType<HubAdministrativeServices['createWorkspaceRemoteAccess']>> & {
    service?: HubScheduledMessageService;
    hubDatabaseFile?: string;
    diagnostics?: PerformanceDiagnostics;
    asyncConnectorClient?: AsyncConnectorClientResolver;
    connectorClient?: ConnectorClientResolver;
    pollIntervalMs?: number;
  },
) {
  validateWorkspaceToolDependencies(deps);
  const legacy = () => legacyWorkspaceToolDependencies(deps);
  const service = deps.service ?? new HubScheduledMessageService({
    snapshotFile: resolveScheduledMessagesSnapshotFile(deps.hubDatabaseFile),
    asyncConnectorClient: deps.asyncConnectorClient,
    connectorClient: deps.connectorClient,
    pollIntervalMs: deps.pollIntervalMs,
  });

  const base = '/api/hub/v1/sessions/:sessionId/scheduled-messages';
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
    if (closed) return c.json({ error: 'scheduled_messages_unavailable' }, 503);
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
                throw new HTTPException(status, { res: Response.json({ error: 'scheduled_messages_unavailable' }, { status }) });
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
          c.res = c.json({ error: 'scheduled_messages_unavailable' }, error.status === 499 ? 503 : error.status);
          return c.res;
        }
        if (error instanceof ScheduledMessageError) {
          c.res = c.json({ error: error.code, message: error.message }, error.status);
          return c.res;
        }
        throw error;
      } finally {
        scopes.delete(c);
      }
    });
  };

  app.use(base, handleMiddleware);
  app.use(`${base}/*`, handleMiddleware);

  app.get(base, async c => {
    const ctx = scope(c);
    const sessionKey = c.req.param('sessionId') ?? '';
    if (!decodeHubSessionId(sessionKey)) return c.json({ error: 'invalid_session_key' }, 400);
    await ctx.check();
    return conditionalJson(c, { messages: service.list(ctx.user, sessionKey) });
  });

  app.post(base, async c => {
    const ctx = scope(c);
    const sessionKey = c.req.param('sessionId') ?? '';
    if (!decodeHubSessionId(sessionKey)) return c.json({ error: 'invalid_session_key' }, 400);
    let raw: unknown;
    try {
      raw = await readJsonBody(c.req.raw, MAX_SCHEDULED_BODY_BYTES, 10_000);
    } catch (error) {
      if (error instanceof HTTPException) return c.json({ error: 'invalid_scheduled_message' }, error.status);
      return c.json({ error: 'invalid_scheduled_message' }, 400);
    }
    await ctx.check();
    const parsed = parseCreateScheduledMessageInput(raw);
    if (!parsed) return c.json({ error: 'invalid_scheduled_message' }, 400);
    const message = service.create(ctx.user, sessionKey, parsed);
    return c.json({ message }, 201);
  });

  app.delete(`${base}/:id`, async c => {
    const ctx = scope(c);
    const sessionKey = c.req.param('sessionId') ?? '';
    const id = c.req.param('id') ?? '';
    if (!decodeHubSessionId(sessionKey) || !id) return c.json({ error: 'invalid_scheduled_message' }, 400);
    await ctx.check();
    const message = service.cancel(ctx.user, sessionKey, id);
    return c.json({ message });
  });

  app.post(`${base}/:id/send-now`, async c => {
    const ctx = scope(c);
    const sessionKey = c.req.param('sessionId') ?? '';
    const id = c.req.param('id') ?? '';
    if (!decodeHubSessionId(sessionKey) || !id) return c.json({ error: 'invalid_scheduled_message' }, 400);
    await ctx.check();
    const message = await service.sendNow(ctx.user, sessionKey, id, c.req.raw);
    return c.json({ message });
  });

  const close = createIndependentDrain([
    async () => {
      closed = true;
      service.close();
      await Promise.allSettled([...work]);
    },
    () => deps.access?.close(),
  ], 'hub-route-drain', deps.diagnostics ?? performanceDiagnostics);

  return { service, close };
}
