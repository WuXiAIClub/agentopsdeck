import { Hono } from 'hono';
import { createHash, randomUUID } from 'node:crypto';
import { ApplicationCommandScopeError, type createApplicationCommandScopes } from './auth/application-command-scope.js';
import { SessionReadAuthority, type SessionReadActor } from './auth/session-read-authority.js';
import { ConnectorOwnerUnavailable } from './connector/connector-owner-domain.js';
import { EXPECTED_NODE_HEADER } from './connector/node-identity.js';
import { ReadRequestError } from './lifecycle/read-request-owner.js';
import { registerSystemRoutes, SystemRestartFenceError, type SystemReadDependencies } from './routes/system.js';
import {
  parseAntigravitySessionQuotaBudgetPolicy,
  parseAntigravityWeeklyQuotaGuardPolicy,
  parseAodAutoUpdateSchedulePolicy,
  parseAodSelfUpdateApplyRequest,
  parseAodSelfUpdateCheckRequest,
  parseAodSelfUpdateDrainRequest,
  type AodDetachedRuntimesStatus,
} from '@agentopsdeck/shared';
import { AntigravityBurnRateTracker } from './antigravity/burn-rate-tracker.js';
import { AntigravityWeeklyQuotaGuard } from './antigravity/quota-guard.js';
import {
  AntigravitySessionQuotaBudgetStore,
  antigravitySessionQuotaBudgetFilePath,
  normalizeAntigravityBudgetSessionKey,
} from './antigravity/session-quota-budget.js';
import { publicGitAccountOptions } from './git-status/config.js';
import { createGitRepoStatusReader, GitRepoStatusError } from './git-status/service.js';
import { AodSelfUpdateError, AodSelfUpdateService } from './system/self-update.js';
import { readJsonBody } from './utils/http-body.js';

/** Full original frontend read chain. Native work belongs to the original
 * system owner, even after the bounded Auth/HTTP waiter has ended. */
export function registerApplicationSystemReadsHttp(app: Hono, deps: SystemReadDependencies & {
  observeActor: SessionReadActor;
  available(): boolean;
  commands?: Pick<ReturnType<typeof createApplicationCommandScopes>, 'run'>;
  antigravityQuotaGuard?: AntigravityWeeklyQuotaGuard;
  antigravityBurnTracker?: AntigravityBurnRateTracker;
  antigravitySessionQuotaBudget?: AntigravitySessionQuotaBudgetStore;
  selfUpdate?: AodSelfUpdateService;
  getDetachedRuntimes?: () => AodDetachedRuntimesStatus;
}) {
  let closed = false;
  const ownsQuotaGuard = !deps.antigravityQuotaGuard && Boolean(deps.config.antigravity);
  const quotaGuard = deps.antigravityQuotaGuard
    ?? (deps.config.antigravity ? new AntigravityWeeklyQuotaGuard({ config: deps.config.antigravity }) : undefined);
  const ownsBurnTracker = !deps.antigravityBurnTracker && Boolean(deps.config.antigravity);
  const burnTracker = deps.antigravityBurnTracker
    ?? (deps.config.antigravity ? new AntigravityBurnRateTracker({ homeDirectory: deps.config.antigravity.homeDirectory }) : undefined);
  if (ownsBurnTracker && burnTracker && quotaGuard) {
    burnTracker.startBackgroundSampling(() => quotaGuard.readUsageAndSnapshot().then(r => r.usage));
  }
  const sessionQuotaBudget = deps.antigravitySessionQuotaBudget
    ?? (deps.config.antigravity ? new AntigravitySessionQuotaBudgetStore(antigravitySessionQuotaBudgetFilePath(deps.config.antigravity)) : undefined);
  const ownsSelfUpdate = !deps.selfUpdate;
  const selfUpdate = deps.selfUpdate ?? new AodSelfUpdateService({
    config: deps.config.selfUpdate,
    getDetachedRuntimes: deps.getDetachedRuntimes ?? (() => ({
      codex: {
        configured: Boolean(deps.config.codex.daemonSocket || deps.config.codex.daemonUrl),
        connected: false,
      },
      antigravity: {
        configured: Boolean(deps.config.antigravity?.daemonSocket || deps.config.antigravity?.daemonUrl),
        connected: false,
      },
    })),
  });
  const gitAccounts = deps.config.gitStatusAccounts ?? [];
  const readGitRepoStatus = createGitRepoStatusReader(gitAccounts);
  const available = () => !closed && deps.available();
  const authority = new SessionReadAuthority(request => {
    if (!available()) throw new ConnectorOwnerUnavailable();
    return deps.observeActor(request);
  }, deps.diagnostics, deps.requestWaitMs);
  const original = new Hono();
  const originals = new WeakMap<Request, () => Promise<void>>();
  const system = registerSystemRoutes(original, { ...deps, readsOnly: true,
    // Do not forward a fence from a structurally compatible caller. Only this
    // composition's original credential/actor checks may enable management.
    restart: deps.commands ? { run: async (request, work) => {
      const check = originals.get(request);
      if (!available() || !check) throw new SystemRestartFenceError(503);
      try {
        return await deps.commands!.run(request, { action: 'settings', runtime: 'openclaw',
          resource: 'gateway-restart', commandKey: randomUUID(),
          payloadDigest: createHash('sha256').update('gateway-restart').digest('hex'),
        }, async scope => {
          await scope.authorize('prepare'); await check(); scope.local();
          return work(async () => {
            await scope.authorize('effect'); await check(); scope.local();
          });
        });
      } catch (error) {
        if (error instanceof ApplicationCommandScopeError || error instanceof ReadRequestError)
          throw new SystemRestartFenceError(error instanceof ReadRequestError ? error.status
            : error.code === 'unauthorized' ? 403 : error.code === 'cancelled' ? 408 : error.code === 'invalid' ? 400 : 503);
        throw error;
      }
    } } : undefined,
  });
  const dispatch = async (c: import('hono').Context) => {
      c.header('Cache-Control', 'no-store');
      if (!available()) return c.json({ error: 'server_draining' }, 503);
      if (c.req.header('x-agentopsdeck-execution-grant') !== undefined || c.req.header(EXPECTED_NODE_HEADER) !== undefined)
        return c.json({ error: 'Invalid local system authority' }, 403);
      // Fresh immutable original user evidence; no private transport token.
      const headers = new Headers();
      for (const name of ['authorization', 'x-agentopsdeck-key', 'cookie', 'content-type']) {
        const value = c.req.header(name); if (value !== undefined) headers.set(name, value);
      }
      const authRequest = new Request(c.req.url, { method: c.req.method, headers, signal: c.req.raw.signal });
      const response = c.req.path === '/api/health' ? await original.fetch(authRequest) : await authority.run(authRequest, async check => {
        let forward = authRequest;
        if (c.req.method === 'PUT' && (c.req.path === '/api/antigravity/quota-guard' || c.req.path === '/api/antigravity/session-quota-budget')) {
          let parsed: unknown;
          try {
            parsed = await readJsonBody(c.req.raw, 4096, 5000);
          } catch {
            return new Response(JSON.stringify({ error: 'invalid_quota_guard_policy' }), {
              status: 400,
              headers: { 'content-type': 'application/json' },
            });
          }
          await check();
          const forwardHeaders = new Headers(headers);
          forwardHeaders.set('content-type', 'application/json');
          forward = new Request(c.req.url, {
            method: c.req.method,
            headers: forwardHeaders,
            body: JSON.stringify(parsed),
            signal: c.req.raw.signal,
          });
        } else if ((c.req.method === 'POST' || c.req.method === 'PUT') && (c.req.path === '/api/system/update/apply' || c.req.path === '/api/system/update/restart' || c.req.path === '/api/system/update/check' || c.req.path === '/api/system/update/schedule')) {
          const rawContentType = c.req.header('content-type') ?? '';
          let parsed: unknown = {};
          if (rawContentType.includes('application/json')) {
            try {
              parsed = await readJsonBody(c.req.raw, 4096, 5000);
            } catch {
              return new Response(JSON.stringify({ error: 'invalid_self_update_request' }), {
                status: 400,
                headers: { 'content-type': 'application/json' },
              });
            }
          }
          await check();
          const forwardHeaders = new Headers(headers);
          forwardHeaders.set('content-type', 'application/json');
          forward = new Request(c.req.url, {
            method: c.req.method,
            headers: forwardHeaders,
            body: JSON.stringify(parsed),
            signal: c.req.raw.signal,
          });
        }
        originals.set(forward, check);
        try { return await original.fetch(forward); }
        finally { originals.delete(forward); }
      });
      // Returning another Hono application's Response does not inherit this
      // context's prepared headers. Apply the cache policy to the actual wire.
      const headersOut = new Headers(response.headers); headersOut.set('Cache-Control', 'no-store');
      return new Response(response.body, { status: response.status, statusText: response.statusText, headers: headersOut });
  };
  original.get('/api/antigravity/usage', async context => {
    if (!quotaGuard) return context.json({ usage: null });
    try {
      const { usage, quotaGuard: guardSnapshot } = await quotaGuard.readUsageAndSnapshot();
      const burnSummary = burnTracker?.getSummary();
      return context.json({ usage: burnSummary ? { ...usage, burnSummary } : usage, quotaGuard: guardSnapshot });
    } catch { return context.json({ error: 'antigravity_usage_unavailable' }, 503); }
  });
  original.get('/api/antigravity/quota-guard', async context => {
    if (!quotaGuard) return context.json({ quotaGuard: null });
    try {
      await quotaGuard.evaluate();
      return context.json({ quotaGuard: quotaGuard.snapshot() });
    } catch {
      return context.json({ quotaGuard: quotaGuard.snapshot() });
    }
  });
  original.put('/api/antigravity/quota-guard', async context => {
    if (!quotaGuard) return context.json({ error: 'antigravity_not_configured' }, 404);
    let parsed: unknown;
    try {
      parsed = await context.req.json();
    } catch {
      return context.json({ error: 'invalid_quota_guard_policy' }, 400);
    }
    const policy = parseAntigravityWeeklyQuotaGuardPolicy(parsed);
    if (!policy) return context.json({ error: 'invalid_quota_guard_policy' }, 400);
    try {
      const snapshot = await quotaGuard.updatePolicy(policy);
      return context.json({ quotaGuard: snapshot });
    } catch {
      return context.json({ error: 'quota_guard_update_failed' }, 500);
    }
  });
  original.get('/api/antigravity/session-quota-budget', context => {
    const sessionKey = normalizeAntigravityBudgetSessionKey(context.req.query('sessionKey') ?? '');
    if (!sessionKey) {
      return context.json({ error: 'invalid_session_key' }, 400);
    }
    if (!sessionQuotaBudget) return context.json({ budget: null });
    return context.json({ budget: sessionQuotaBudget.get(sessionKey) });
  });
  original.put('/api/antigravity/session-quota-budget', async context => {
    if (!sessionQuotaBudget) return context.json({ error: 'antigravity_not_configured' }, 404);
    let parsed: unknown;
    try {
      parsed = await context.req.json();
    } catch {
      return context.json({ error: 'invalid_session_quota_budget' }, 400);
    }
    const record = parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined;
    const sessionKey = normalizeAntigravityBudgetSessionKey(record?.sessionKey);
    const policy = parseAntigravitySessionQuotaBudgetPolicy(record ? { budgetPercent: record.budgetPercent } : undefined);
    if (!sessionKey || !policy) {
      return context.json({ error: 'invalid_session_quota_budget' }, 400);
    }
    try {
      const budget = sessionQuotaBudget.setBudget(sessionKey, policy);
      return context.json({ budget });
    } catch {
      return context.json({ error: 'session_quota_budget_update_failed' }, 500);
    }
  });
  original.get('/api/git/accounts', context => {
    return context.json({ accounts: publicGitAccountOptions(gitAccounts) });
  });
  original.get('/api/git/repo-status', async context => {
    const repo = context.req.query('repo') ?? '';
    const accountId = context.req.query('account') || undefined;
    const refresh = context.req.query('refresh') === '1' || context.req.query('refresh') === 'true';
    try {
      const status = await readGitRepoStatus({ repo, ...(accountId ? { accountId } : {}), refresh, signal: context.req.raw.signal });
      return context.json({ status });
    } catch (error) {
      if (error instanceof GitRepoStatusError) {
        if (error.retryAfterSeconds !== undefined) context.header('Retry-After', String(error.retryAfterSeconds));
        return context.json({ error: error.code, ...(error.retryAfterSeconds !== undefined ? { retryAfterSeconds: error.retryAfterSeconds } : {}) }, error.status);
      }
      return context.json({ error: 'git_repo_status_unavailable' }, 503);
    }
  });
  original.get('/api/system/update/status', async context => {
    const activeSessions = selfUpdate.isDraining() ? await selfUpdate.refreshDrainStatus() : undefined;
    return context.json({
      update: selfUpdate.snapshot(),
      ...(activeSessions ? { activeSessions } : {}),
    });
  });
  original.post('/api/system/update/check', async context => {
    let rawBody: unknown = {};
    try {
      rawBody = await context.req.json();
    } catch {
      rawBody = {};
    }
    const parsed = parseAodSelfUpdateCheckRequest(rawBody);
    if (!parsed) {
      return context.json({ error: 'invalid_self_update_request' }, 400);
    }
    try {
      const update = await selfUpdate.check(context.req.raw.signal, parsed);
      return context.json({ update });
    } catch (error) {
      if (error instanceof AodSelfUpdateError) {
        return context.json({ error: error.code, message: error.message, update: selfUpdate.snapshot() }, error.status);
      }
      return context.json({ error: 'self_update_check_failed' }, 503);
    }
  });
  original.post('/api/system/update/apply', async context => {
    const check = originals.get(context.req.raw);
    if (!deps.commands || !available() || !check) {
      return context.json({ error: 'self_update_unavailable' }, 503);
    }
    let rawBody: unknown = {};
    try {
      rawBody = await context.req.json();
    } catch {
      rawBody = {};
    }
    const parsed = parseAodSelfUpdateApplyRequest(rawBody);
    if (!parsed) {
      return context.json({ error: 'invalid_self_update_request' }, 400);
    }
    try {
      const result = await deps.commands.run(context.req.raw, {
        action: 'settings',
        runtime: 'openclaw',
        resource: 'aod-self-update',
        commandKey: randomUUID(),
        payloadDigest: createHash('sha256').update(JSON.stringify(parsed)).digest('hex'),
      }, async scope => {
        await scope.authorize('prepare');
        await check();
        scope.local();
        await scope.authorize('effect');
        await check();
        scope.local();
        return selfUpdate.startUpdate(parsed);
      });
      return context.json(result, 202);
    } catch (error) {
      if (error instanceof AodSelfUpdateError) {
        return context.json({ error: error.code, message: error.message, update: selfUpdate.snapshot() }, error.status);
      }
      if (error instanceof ApplicationCommandScopeError || error instanceof ReadRequestError) {
        const status = error instanceof ReadRequestError ? error.status
          : error.code === 'unauthorized' ? 403 : error.code === 'cancelled' ? 408 : error.code === 'invalid' ? 400 : 503;
        return context.json({ error: 'self_update_unauthorized' }, status);
      }
      return context.json({ error: 'self_update_failed' }, 500);
    }
  });
  const handleUpdateSchedule = async (context: import('hono').Context) => {
    const check = originals.get(context.req.raw);
    if (!deps.commands || !available() || !check) {
      return context.json({ error: 'self_update_unavailable' }, 503);
    }
    let rawBody: unknown;
    try {
      rawBody = await context.req.json();
    } catch {
      return context.json({ error: 'invalid_self_update_schedule' }, 400);
    }
    const policy = parseAodAutoUpdateSchedulePolicy(rawBody);
    if (!policy) {
      return context.json({ error: 'invalid_self_update_schedule' }, 400);
    }
    try {
      const update = await deps.commands.run(context.req.raw, {
        action: 'settings',
        runtime: 'openclaw',
        resource: 'aod-self-update-schedule',
        commandKey: randomUUID(),
        payloadDigest: createHash('sha256').update(JSON.stringify(policy)).digest('hex'),
      }, async scope => {
        await scope.authorize('prepare');
        await check();
        scope.local();
        await scope.authorize('effect');
        await check();
        scope.local();
        return selfUpdate.updateAutoUpdateSchedule(policy);
      });
      return context.json({ update });
    } catch (error) {
      if (error instanceof ApplicationCommandScopeError || error instanceof ReadRequestError) {
        const status = error instanceof ReadRequestError ? error.status
          : error.code === 'unauthorized' ? 403 : error.code === 'cancelled' ? 408 : error.code === 'invalid' ? 400 : 503;
        return context.json({ error: 'self_update_unauthorized' }, status);
      }
      return context.json({ error: 'self_update_schedule_failed' }, 500);
    }
  };
  original.post('/api/system/update/drain', async context => {
    const check = originals.get(context.req.raw);
    if (!deps.commands || !available() || !check) {
      return context.json({ error: 'self_update_unavailable' }, 503);
    }
    let rawBody: unknown = {};
    try {
      rawBody = await context.req.json();
    } catch {
      rawBody = {};
    }
    const parsed = parseAodSelfUpdateDrainRequest(rawBody);
    if (!parsed) {
      return context.json({ error: 'invalid_self_update_request' }, 400);
    }
    try {
      const result = await deps.commands.run(context.req.raw, {
        action: 'settings',
        runtime: 'openclaw',
        resource: 'aod-self-drain',
        commandKey: randomUUID(),
        payloadDigest: createHash('sha256').update(JSON.stringify(parsed)).digest('hex'),
      }, async scope => {
        await scope.authorize('prepare');
        await check();
        scope.local();
        await scope.authorize('effect');
        await check();
        scope.local();
        return selfUpdate.beginDrain(parsed);
      });
      return context.json(result);
    } catch (error) {
      if (error instanceof AodSelfUpdateError) {
        return context.json({ error: error.code, message: error.message, update: selfUpdate.snapshot() }, error.status);
      }
      if (error instanceof ApplicationCommandScopeError || error instanceof ReadRequestError) {
        const status = error instanceof ReadRequestError ? error.status
          : error.code === 'unauthorized' ? 403 : error.code === 'cancelled' ? 408 : error.code === 'invalid' ? 400 : 503;
        return context.json({ error: 'self_update_unauthorized' }, status);
      }
      return context.json({ error: 'self_update_drain_failed' }, 500);
    }
  });
  original.post('/api/system/update/drain/cancel', async context => {
    const check = originals.get(context.req.raw);
    if (!deps.commands || !available() || !check) {
      return context.json({ error: 'self_update_unavailable' }, 503);
    }
    try {
      const result = await deps.commands.run(context.req.raw, {
        action: 'settings',
        runtime: 'openclaw',
        resource: 'aod-self-drain-cancel',
        commandKey: randomUUID(),
        payloadDigest: createHash('sha256').update('cancel').digest('hex'),
      }, async scope => {
        await scope.authorize('prepare');
        await check();
        scope.local();
        await scope.authorize('effect');
        await check();
        scope.local();
        return selfUpdate.cancelDrain();
      });
      return context.json(result);
    } catch (error) {
      if (error instanceof AodSelfUpdateError) {
        return context.json({ error: error.code, message: error.message, update: selfUpdate.snapshot() }, error.status);
      }
      if (error instanceof ApplicationCommandScopeError || error instanceof ReadRequestError) {
        const status = error instanceof ReadRequestError ? error.status
          : error.code === 'unauthorized' ? 403 : error.code === 'cancelled' ? 408 : error.code === 'invalid' ? 400 : 503;
        return context.json({ error: 'self_update_unauthorized' }, status);
      }
      return context.json({ error: 'self_update_drain_cancel_failed' }, 500);
    }
  });
  original.post('/api/system/update/restart', async context => {
    const check = originals.get(context.req.raw);
    if (!deps.commands || !available() || !check) {
      return context.json({ error: 'self_update_unavailable' }, 503);
    }
    let rawBody: unknown = {};
    try {
      rawBody = await context.req.json();
    } catch {
      rawBody = {};
    }
    const parsed = parseAodSelfUpdateApplyRequest(rawBody);
    if (!parsed) {
      return context.json({ error: 'invalid_self_update_request' }, 400);
    }
    try {
      const result = await deps.commands.run(context.req.raw, {
        action: 'settings',
        runtime: 'openclaw',
        resource: 'aod-self-restart',
        commandKey: randomUUID(),
        payloadDigest: createHash('sha256').update(JSON.stringify(parsed)).digest('hex'),
      }, async scope => {
        await scope.authorize('prepare');
        await check();
        scope.local();
        await scope.authorize('effect');
        await check();
        scope.local();
        return selfUpdate.startRestart(parsed);
      });
      return context.json(result, 202);
    } catch (error) {
      if (error instanceof AodSelfUpdateError) {
        return context.json({ error: error.code, message: error.message, update: selfUpdate.snapshot() }, error.status);
      }
      if (error instanceof ApplicationCommandScopeError || error instanceof ReadRequestError) {
        const status = error instanceof ReadRequestError ? error.status
          : error.code === 'unauthorized' ? 403 : error.code === 'cancelled' ? 408 : error.code === 'invalid' ? 400 : 503;
        return context.json({ error: 'self_update_unauthorized' }, status);
      }
      return context.json({ error: 'self_update_failed' }, 500);
    }
  });
  original.put('/api/system/update/schedule', handleUpdateSchedule);
  original.post('/api/system/update/schedule', handleUpdateSchedule);
  for (const route of ['/api/health', '/api/config/debug', '/api/gateway/status', '/api/antigravity/usage', '/api/antigravity/quota-guard', '/api/antigravity/session-quota-budget', '/api/git/accounts', '/api/git/repo-status', '/api/system/update/status']) app.get(route, dispatch);
  app.put('/api/antigravity/quota-guard', dispatch);
  app.put('/api/antigravity/session-quota-budget', dispatch);
  app.post('/api/system/update/check', dispatch);
  if (deps.commands) {
    app.post('/api/gateway/restart', dispatch);
    app.post('/api/system/update/apply', dispatch);
    app.post('/api/system/update/drain', dispatch);
    app.post('/api/system/update/drain/cancel', dispatch);
    app.post('/api/system/update/restart', dispatch);
    app.put('/api/system/update/schedule', dispatch);
    app.post('/api/system/update/schedule', dispatch);
  }
  let closing: Promise<void> | undefined;
  return Object.freeze({ close: () => {
    closed = true;
    if (ownsBurnTracker) burnTracker?.close();
    if (ownsQuotaGuard) quotaGuard?.close();
    if (ownsSelfUpdate) selfUpdate.close();
    // Both admission lanes freeze synchronously; retain physical provider work
    // in addition to any bounded request that already returned a deadline.
    return closing ??= Promise.all([authority.close(), system.close()]).then(() => undefined);
  } });
}
