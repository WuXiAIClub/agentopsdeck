import { currentProcessHealth } from './lifecycle/process-faults.js';
import { createHash } from 'node:crypto';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ServerConfig } from './config.js';
import { shouldRegisterConnectorRoutes, shouldRegisterHubRoutes } from './server-role.js';
import { createApplicationHttpShell } from './application-http-shell.js';
import { AsyncHubMemberOwner } from './hub/async-member-owner.js';
import { AsyncHubAuthRoutePort } from './hub/async-auth-route-port.js';
import { hubDefaultConnection } from './hub/member-owner-bootstrap.js';
import { createHubAdministrativeServices } from './hub/administrative-route-services.js';
import { createHubConnectorReadServices } from './hub/connector-read-services.js';
import { createHubEventFeedPort } from './hub/async-event-feed.js';
import { AsyncHubExecutionLeases } from './hub/async-execution-leases.js';
import { AsyncHubExecutionIssuers } from './hub/async-execution-issuers.js';
import { HubExecutionSync } from './hub/execution-sync.js';
import { HubExecutionWorker } from './hub/execution-worker.js';
import { HubExecutionUsage } from './hub/execution-usage.js';
import { WebsiteGateway } from './hub/website-gateway.js';
import { registerApplicationAuthorization } from './auth/application-authorization.js';
import { createApplicationAuthObservations } from './auth/application-auth-observations.js';
import { createApplicationCommandScopes } from './auth/application-command-scope.js';
import type { ApplicationTransactionAuthEndpoint } from './auth/application-transaction-gate.js';
import { AuthPersistenceError } from './auth/private-store.js';
import { registerAuthRoutes } from './routes/auth.js';
import { registerOriginalLocalPreferences, type LocalPreferenceProjection } from './auth/local-preference-http.js';
import type { LocalPreferenceSnapshot } from './auth/local-preference-domain.js';
import { hubMemberEvidence } from './hub/member-owner-domain.js';
import { registerAsyncHubRoutes } from './routes/hub-async.js';
import { registerWorkspaceAgentRoutes } from './routes/workspace-agent.js';
import { createIndependentDrain } from './lifecycle/independent-drain.js';
import { createShutdownCleanup } from './lifecycle/shutdown-cleanup.js';
import { startupApplicationCleanup } from './lifecycle/startup-cleanup.js';
import { registerWebBundle } from './web-bundle.js';
import type { createAsyncConnectorSurface } from './connector/async-connector-surface.js';

type ConnectorSurface = Awaited<ReturnType<typeof createAsyncConnectorSurface>>;
type LocalHubLink = ReturnType<ConnectorSurface['localHubLink']>;
type MemberRouter = typeof import('./federation/member-http.js').memberHttp;
export type FederationImport = (hubId: string) => {
  mounts: Parameters<MemberRouter>[2];
  dispatch: Parameters<MemberRouter>[3];
  peers?: Parameters<MemberRouter>[4];
  management?: Parameters<MemberRouter>[5];
  importManagement?: Parameters<MemberRouter>[7];
  close(): Promise<void>;
} | undefined;
type LocalHubOptions = {
  publication?: import('./federation/runtime.js').LocalPublication;
  federationImport?: FederationImport | undefined;
  deferActivation?: boolean;
  signedStream?: (request: Request) => boolean;
  proxyReady?: () => boolean;
  applicationTransactions?: ApplicationTransactionAuthEndpoint;
  /** Original local read lanes, including physical work after HTTP timeout.
   * Must not await the entire Connector surface close (parent/child cycle). */
  legacyConsumersDrain?: () => Promise<void>;
  preferences?: LocalPreferenceProjection & { install(snapshot: LocalPreferenceSnapshot): void };
};

/** Real Hub-only process root. Auth and Hub retain their original files and
 * one co-located worker owner. Never open a synchronous peer or recover a
 * failed worker startup by entering the legacy application constructor. */
export async function createAsyncHubApplication(config: ServerConfig, federationImport?: FederationImport) {
  if (!shouldRegisterHubRoutes(config) || shouldRegisterConnectorRoutes(config)) {
    throw Error('Async Hub application requires the Hub-only server role');
  }
  const { app, websiteGateway, close } = await assembleAsyncHub(config, undefined, { federationImport });
  return { app, websiteGateway, close };
}

/** Private Hub sub-application for the combined parent. The caller owns the
 * ready Connector and MUST drain this layer before closing that surface.
 * This does not publish an all-role process root or its legacy write routes. */
export async function createAsyncLocalHubLayer(config: ServerConfig,
  connector: Pick<ConnectorSurface, 'ready' | 'localHubLink'> & Partial<Pick<ConnectorSurface, 'prepared'>>,
  options: LocalHubOptions = {}) {
  startupApplicationCleanup.assertAvailable();
  if (config.serverRole !== 'all' || !shouldRegisterHubRoutes(config)
    || !(connector.ready === true || options.deferActivation === true && connector.prepared === true)) {
    throw Error('Local Hub layer requires an all-role ready Connector');
  }
  const link = connector.localHubLink(options.deferActivation ? { allowPrepared: true } : undefined);
  if (link.local.connectionId !== config.hub.defaultConnectionId) {
    throw Error('Local Hub connection binding mismatch');
  }
  return assembleAsyncHub(config, link, options);
}

async function assembleAsyncHub(config: ServerConfig, link?: LocalHubLink, options: LocalHubOptions = {}) {
  startupApplicationCleanup.assertAvailable();
  if (config.websiteGateway && config.websiteGateway.port === config.port) {
    throw Error('Website gateway requires an enabled Hub and a separate listening port');
  }
  let frozen = false, active = false, physicalActivation: Promise<void> | undefined;
  let activating: Promise<void> | undefined, executionWorker: HubExecutionWorker | undefined;
  const legacyConsumersDrain = options.legacyConsumersDrain;
  const preferenceProjection = options.preferences;
  const drains: (() => void | Promise<void>)[] = [() => { frozen = true; active = false; },
    () => physicalActivation?.then(() => {}, () => {}), () => executionWorker?.close(),
    () => legacyConsumersDrain?.()];
  const cleanups: (() => void | Promise<void>)[] = [];
  try {
    const digest = config.accessKey ? createHash('sha256').update(config.accessKey).digest('hex') : undefined;
    const owner = new AsyncHubMemberOwner({ file: config.hub.databaseFile,
      ...(config.hub.vaultSecret === undefined ? {} : { encryptionSecret: config.hub.vaultSecret }),
      ...(config.hub.lifecycleEndpoints === undefined ? {} : { lifecycleEndpoints: config.hub.lifecycleEndpoints }),
      ...(config.accessKey === undefined ? {} : { administratorKey: config.accessKey }), loginLimiter: config.authRateLimit,
      auth: config.authSqliteFile ? { file: config.authSqliteFile,
        legacyFiles: [config.passkeysFile, config.authSessionsFile] }
        : { kind: 'json', passkeysFile: config.passkeysFile, sessionsFile: config.authSessionsFile },
      bootstrap: { legacyPreferences: { hidden: config.hiddenSessionsFile,
        archived: config.archivedSessionsFile, pinned: config.pinnedSessionsFile },
        ...(preferenceProjection ? { ownLocalPreferences: true as const } : {}),
        ...(config.hub.legacyPreferencesOwner === undefined ? {} : { legacyPreferencesOwner: config.hub.legacyPreferencesOwner }),
        ...(hubDefaultConnection(config) ? { defaultConnection: hubDefaultConnection(config)! } : {}) },
    }, undefined, undefined, 30_000, options.applicationTransactions);
    cleanups.push(() => owner.closeForShutdown());
    await owner.open();
    if (preferenceProjection) {
      const snapshot = await owner.command('legacyAuth', { kind: 'localPreferenceSnapshot', input: {} });
      if (snapshot.kind !== 'localPreferenceSnapshot') throw new AuthPersistenceError();
      preferenceProjection.install(snapshot.value);
    }
    const hubId = owner.metadata.hubId;
    const auth = new AsyncHubAuthRoutePort(owner, digest);
    // Configuration mutation must not leave the old constructor Key accepted.
    // Rotation is a private owner epoch operation, never a cached HTTP grant.
    const assertKeyBinding = () => {
      const current = config.accessKey ? createHash('sha256').update(config.accessKey).digest('hex') : undefined;
      if (current !== digest) throw new AuthPersistenceError();
    };
    const administrative = createHubAdministrativeServices(owner);
    drains.push(() => administrative.close());
    const principal = async (request: Request) => {
      assertKeyBinding();
      const actor = await administrative.authIdentity.requestPrincipal(request);
      // An original worker ACK is not authority for a different configured
      // owner. The Key can change while this physical observation is pending.
      assertKeyBinding();
      return actor;
    };
    const assertAvailable = () => {
      if (!active || frozen) throw new AuthPersistenceError();
      // Shared by asynchronous admission/rechecks AND the synchronous final
      // effect fence; never leave a previously authorized scope usable after
      // an owner-binding change. Committed ACK projection does not call this.
      assertKeyBinding();
    };
    const authorizeCommand = async (request: Request) => {
      assertAvailable();
      const actor = await principal(request);
      assertAvailable();
      return actor?.admin === true;
    };
    const commands = createApplicationCommandScopes({ authorize: authorizeCommand, assertAvailable });
    drains.push(() => commands.close());
    // Only the original application administrator can observe local legacy
    // sessions. This observation is NOT a Connector transaction/native grant.
    const observeActor = async (request: Request) => {
      assertAvailable();
      const actor = await principal(request);
      assertAvailable();
      return actor?.admin === true ? `administrator:${actor.userId}` : undefined;
    };
    const observations = createApplicationAuthObservations({ hasHub: true, principal,
      standaloneAuthorization: request => auth.authority.authorize(request),
      memberIdentity: request => administrative.authIdentity.memberIdentity(request),
      keyIdentity: key => administrative.authIdentity.keyIdentity(key),
      recoveryScope: (actor, request) => administrative.authIdentity.recoveryScope(request, actor),
    });
    const leases = new AsyncHubExecutionLeases(owner);
    const issuers = new AsyncHubExecutionIssuers(owner, link?.local);
    const issuerClient = (lease: import('./hub/execution-leases.js').ExecutionLease) => issuers.clientFor(lease);
    const revokeRetiredLocal = link?.operator ? async (
      lease: import('./hub/execution-leases.js').ExecutionLease,
      binding: { principalId: string; grantKey: string; version: number; runtime: string | undefined; sessionKey: string | undefined },
    ) => {
      if (!issuers.isLocalLease(lease) || !link.operator.revokeRetiredGrant) return undefined;
      const reply = await link.operator.revokeRetiredGrant({
        expectedNode: lease.nodeId,
        issuerTokenId: lease.issuerId,
        hubId,
        body: binding,
      });
      return reply.status === 200 ? reply.value : undefined;
    } : undefined;
    const executionSync = new HubExecutionSync(leases, hubId, issuerClient, undefined, undefined, undefined, revokeRetiredLocal);
    drains.push(() => executionSync.close());
    const reads = createHubConnectorReadServices(owner, link?.local, undefined, executionSync, link?.operator);
    drains.push(() => reads.close());
    const websiteGateway = config.websiteGateway ? new WebsiteGateway(config.websiteGateway) : undefined;
    if (websiteGateway) drains.push(() => websiteGateway.close());
    const { app, stopAdmissions, allowedBrowserOrigin } = createApplicationHttpShell(config);
    drains.push(() => stopAdmissions());
    app.use('*', async (c, next) => {
      if (!active || frozen) return c.json({ error: 'server_not_ready' }, 503);
      return next();
    });
    const internalHubProxyRequests = new WeakSet<Request>();
    const authorization = registerApplicationAuthorization(app, { hasHub: true, principal,
      authorize: observations.observeAuthorization, recordActivity: request => administrative.activity.recordActivity(request),
      audit: administrative.audit, signedStream: options.signedStream ?? (() => false), allowedBrowserOrigin,
      internalRequests: internalHubProxyRequests });
    drains.push(() => authorization.close());
    registerWorkspaceAgentRoutes(app, administrative.boardMachine);
    const authRoutes = registerAuthRoutes(app, {
      get accessKey() { return config.accessKey; },
      passkeys: auth.passkeys, sessions: auth.sessions, authority: auth.authority, ...observations,
      auditLog: administrative.audit, loginLimiter: administrative.loginLimiter,
      lockoutSeconds: Math.ceil(config.authRateLimit.lockoutMs / 1000),
      memberLogin: (key, request) => administrative.authSessions.memberLogin(key, request),
      revokeMemberSession: (token, request) => administrative.authSessions.revokeMemberSession(token, request),
    });
    drains.push(() => authRoutes.close());
    let importReady = false;
    if (options.federationImport || config.federation) {
      try {
        if (options.federationImport) {
          const { memberHttp } = await import('./federation/member-http.js');
          const service = options.federationImport(hubId);
          if (service) {
            drains.push(() => service.close());
            app.route('/api/hub/v1/federation', memberHttp(hubId, administrative.members,
              service.mounts, service.dispatch, service.peers, service.management, options.publication?.nodeId, service.importManagement));
            importReady = true;
          }
        } else {
          const { startAsyncFederation } = await import('./federation/async-federation-owner.js');
          const { normalizeAllowedHubProxyPath } = await import('./federation/hub-proxy-path.js');
          const MAX_CONCURRENT_HUB_PROXY = 8;
          const MAX_INFLIGHT_HUB_PROXY_BYTES = 128 * 1024 * 1024;
          let activeHubProxyRequests = 0;
          let inflightHubProxyBytes = 0;
          const hubProxy = config.accessKey
            ? async (input: { method: string; path: string; contentType?: string; ifNoneMatch?: string; historyDelta?: string; notebookFormat?: 'styled-markdown-v2'; body?: Uint8Array; signal: AbortSignal }) => {
                // Never invoke app.fetch before the combined parent finishes
                // registering all routes (Hono freezes SmartRouter on first fetch).
                const proxyIsReady = () => active && !frozen && (!options.proxyReady || options.proxyReady());
                if (!proxyIsReady()) {
                  return { status: 503, contentType: 'application/json', body: new Uint8Array(Buffer.from('{"error":"server_not_ready"}')) };
                }
                const safePath = normalizeAllowedHubProxyPath(input.path);
                if (!safePath) {
                  return { status: 403, contentType: 'application/json', body: new Uint8Array(Buffer.from('{"error":"Path not allowed"}')) };
                }
                if (activeHubProxyRequests >= MAX_CONCURRENT_HUB_PROXY || inflightHubProxyBytes >= MAX_INFLIGHT_HUB_PROXY_BYTES) {
                  return { status: 429, contentType: 'application/json', body: new Uint8Array(Buffer.from('{"error":"Too many concurrent hub proxy requests"}')) };
                }
                activeHubProxyRequests++;
                let reservedBytes = 0;
                try {
                  const authHeader = `Bearer ${config.accessKey}`;
                  const headers: Record<string, string> = { authorization: authHeader };
                  if (input.contentType) headers['content-type'] = input.contentType;
                  if (input.ifNoneMatch && input.ifNoneMatch.length <= 256 && !/[\r\n\0]/.test(input.ifNoneMatch)) {
                    headers['if-none-match'] = input.ifNoneMatch;
                  }
                  if (input.historyDelta === '1') {
                    headers['x-agentopsdeck-history-delta'] = '1';
                  }
                  if (input.notebookFormat === 'styled-markdown-v2') {
                    headers['x-agentopsdeck-notebook-format'] = 'styled-markdown-v2';
                  }
                  const scopeReq = new Request('http://local.hub/api/auth/status', { headers: { authorization: authHeader } });
                  const actor = await administrative.authIdentity.requestPrincipal(scopeReq);
                  if (actor) {
                    const recScope = await administrative.authIdentity.recoveryScope(scopeReq, actor);
                    if (recScope) headers['x-agentopsdeck-recovery-scope'] = recScope;
                  }
                  if (!proxyIsReady()) {
                    return { status: 503, contentType: 'application/json', body: new Uint8Array(Buffer.from('{"error":"server_not_ready"}')) };
                  }
                  const hasBody = input.body && input.body.byteLength > 0 && input.method !== 'GET' && input.method !== 'HEAD';
                  const internalReq = new Request('http://local.hub' + safePath, {
                    method: input.method,
                    headers,
                    signal: input.signal,
                    ...(hasBody ? { body: Buffer.from(input.body!) } : {}),
                  });
                  internalHubProxyRequests.add(internalReq);
                  const res = await app.fetch(internalReq);
                  const maxResponseBytes = 64 * 1024 * 1024;
                  const rawLen = Number(res.headers.get('content-length'));
                  if (Number.isFinite(rawLen) && rawLen > maxResponseBytes) {
                    await res.body?.cancel();
                    return { status: 413, contentType: 'application/json', body: new Uint8Array(Buffer.from('{"error":"Response too large"}')) };
                  }
                  if (Number.isFinite(rawLen) && inflightHubProxyBytes + rawLen > MAX_INFLIGHT_HUB_PROXY_BYTES) {
                    await res.body?.cancel();
                    return { status: 503, contentType: 'application/json', body: new Uint8Array(Buffer.from('{"error":"Proxy memory budget exceeded"}')) };
                  }
                  let buf: Uint8Array;
                  if (!res.body || res.status === 304 || res.status === 204) {
                    if (res.body && (res.status === 304 || res.status === 204)) await res.body.cancel().catch(() => undefined);
                    buf = new Uint8Array(0);
                  } else {
                    const reader = res.body.getReader();
                    const chunks: Buffer[] = [];
                    let total = 0;
                    try {
                      for (;;) {
                        const { done, value } = await reader.read();
                        if (done) break;
                        if (value && value.byteLength > 0) {
                          total += value.byteLength;
                          if (total > maxResponseBytes) {
                            await reader.cancel().catch(() => undefined);
                            return { status: 413, contentType: 'application/json', body: new Uint8Array(Buffer.from('{"error":"Response too large"}')) };
                          }
                          if (inflightHubProxyBytes + value.byteLength > MAX_INFLIGHT_HUB_PROXY_BYTES) {
                            await reader.cancel().catch(() => undefined);
                            return { status: 503, contentType: 'application/json', body: new Uint8Array(Buffer.from('{"error":"Proxy memory budget exceeded"}')) };
                          }
                          inflightHubProxyBytes += value.byteLength;
                          reservedBytes += value.byteLength;
                          chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
                        }
                      }
                      buf = total === 0 ? new Uint8Array(0) : new Uint8Array(Buffer.concat(chunks, total));
                    } finally {
                      reader.releaseLock();
                    }
                  }
                  const safeHeaders: Record<string, string> = {};
                  for (const key of ['content-disposition', 'content-length', 'etag', 'x-agentopsdeck-history-meta', 'x-agentopsdeck-history-delta', 'x-agentopsdeck-artifact-approval', 'x-agentopsdeck-source-approval', 'x-agentopsdeck-source-error']) {
                    const val = res.headers.get(key);
                    const maxLen = key === 'x-agentopsdeck-history-meta' ? 4096 : 1024;
                    if (val && val.length <= maxLen && !/[\r\n\0]/.test(val)) safeHeaders[key] = val;
                  }
                  return { status: res.status, contentType: res.headers.get('content-type') || 'application/octet-stream', body: buf, ...(Object.keys(safeHeaders).length ? { headers: safeHeaders } : {}) };
                } finally {
                  activeHubProxyRequests = Math.max(0, activeHubProxyRequests - 1);
                  inflightHubProxyBytes = Math.max(0, inflightHubProxyBytes - reservedBytes);
                }
              }
            : undefined;
          const service = await startAsyncFederation(config.federation!, hubId, options.publication, {
            withMemberHttp: true,
            ...(config.publicBaseUrl ? { relayOrigin: config.publicBaseUrl } : {}),
            ...(hubProxy ? { hubProxy } : {}),
          });
          drains.push(() => service.close());
          app.route('/api/hub/v1/federation', service.createMemberRouter(administrative.members));
          app.route('/api/federation/peer/v1', service.createPeerRouter());
          // Notify remote federated notebook SSE subscribers when the local publisher edits a notebook.
          app.use('/api/hub/v1/*', async (c, next) => {
            await next();
            if (c.req.method !== 'PUT' || c.res.status !== 200 || internalHubProxyRequests.has(c.req.raw)) return;
            const pathname = c.req.path;
            if (pathname === '/api/hub/v1/notebook') {
              service.notifyNotebookUpdated({ kind: 'hub', targetId: 'default' });
              return;
            }
            const hubMatch = /^\/api\/hub\/v1\/notebooks\/([^/]+)(?:\/archive)?$/.exec(pathname);
            if (hubMatch?.[1]) {
              try {
                service.notifyNotebookUpdated({ kind: 'hub', targetId: decodeURIComponent(hubMatch[1]) });
              } catch { /* ignore invalid encoding */ }
              return;
            }
            const sessionMatch = /^\/api\/hub\/v1\/sessions\/([^/]+)\/notebook(?:\/archive)?$/.exec(pathname);
            if (sessionMatch?.[1]) {
              try {
                service.notifyNotebookUpdated({ kind: 'session', targetId: decodeURIComponent(sessionMatch[1]) });
              } catch { /* ignore invalid encoding */ }
            }
          });
          importReady = true;
        }
      } catch {
        console.warn('Shared session import unavailable; continuing with personal sessions');
      }
    }
    const hub = await registerAsyncHubRoutes(app, { config, hubId, administrative, reads,
      eventFeed: userId => createHubEventFeedPort(owner, userId, link?.local),
      normalizeError: () => 'Connector request failed',
      ...(websiteGateway ? { websiteGateway } : {}),
      ...(link?.localTerminalAccess ? { localTerminalAccess: { connectionId: link.local.connectionId, controller: link.localTerminalAccess } } : {}) });
    drains.push(() => hub.close());
    // Canonical Hub session preference routes were installed above. Only raw
    // local session keys fall through to this original file-owned write lane.
    if (preferenceProjection) {
      const preferences = registerOriginalLocalPreferences(app, {
        evidence: hubMemberEvidence,
        assertAvailable() { assertAvailable(); preferenceProjection.assertAvailable(); },
        async change(input) {
          const result = await owner.command('legacyAuth', { kind: 'localPreferenceChange', input });
          if (result.kind !== 'localPreferenceChange') throw new AuthPersistenceError();
          return result.value;
        },
        project: result => preferenceProjection.project(result),
      });
      drains.push(() => preferences.close());
    }
    if (!link) {
      // The combined parent owns process health and frontend publication. A
      // Hub-only sub-app must never advertise a fully wired all-role process.
      app.get('/api/health', c => {
        const health = currentProcessHealth();
        return c.json({ ok: true, role: config.serverRole, connector: false, status: health.status, reasons: health.reasons, ts: Date.now() });
      });
      app.get('/api/health/ready', c => {
        const health = currentProcessHealth();
        return c.json({ ok: !health.fatal, role: config.serverRole, connector: false, ...health, ts: Date.now() }, health.fatal ? 503 : 200, { 'Cache-Control': 'no-store' });
      });
      const webDistAbs = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'web', 'dist');
      if (registerWebBundle(app, webDistAbs, { publicBaseUrl: config.publicBaseUrl, importReady })) console.log(`Serving web bundle from ${webDistAbs}`);
    }
    // No reconciliation timer or external route is published before ready and
    // complete assembly. Record every acquired owner before starting its peer.
    const drain = createIndependentDrain(drains, 'hub-route-drain');
    const close = createShutdownCleanup(drain, cleanups, undefined, { stopAfterFailure: true });
    const activateWork = (): Promise<void> => {
      if (frozen) return Promise.reject(Error('Hub layer is closing'));
      return physicalActivation ??= Promise.resolve().then(async () => {
        if (frozen) throw Error('Hub layer is closing');
        await hub.activate();
        if (frozen) throw Error('Hub layer is closing');
        executionWorker = new HubExecutionWorker(executionSync, 3_000,
          new HubExecutionUsage(leases, hubId, executionSync, issuerClient));
        active = true;
      });
    };
    const activate = (): Promise<void> => {
      if (frozen) return Promise.reject(Error('Hub layer is closing'));
      return activating ??= activateWork().catch(async error => {
        try { await close(); } catch { /* Retain the exact failed owner. */ }
        throw error;
      });
    };
    if (!options.deferActivation) await activateWork();
    return { app, websiteGateway, close, activate, observeActor, commands, importReady, get ready() { return active && !frozen; } };
  } catch (error) {
    // Retain exact owners before awaiting. A pending ACK fences construction;
    // cleanup failure never certifies idle or permits replacement/replay.
    startupApplicationCleanup.abandon(drains, cleanups);
    try { await startupApplicationCleanup.waitForCurrentCleanup(); } catch { /* original startup error wins */ }
    throw error;
  }
}
