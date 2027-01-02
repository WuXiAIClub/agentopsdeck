import type { Hono } from 'hono';
import {
  A2A_BUNDLE_MAX_BYTES,
  A2ABundleError,
  exportBundleArchive,
  importBundleArchive,
  type BundleLandingMode,
} from './a2a-bundle-fs.js';
import { fileAuthorityPending, type ConnectorFileAuthority } from './file-authority.js';
import { resolveSafeRequestedCwd } from './session-cwd.js';

export type ConnectorA2ABundleRouteDeps = {
  tokens: ConnectorFileAuthority;
  authorizedRoots: () => readonly string[];
  blockedPaths?: readonly (string | undefined)[];
  stagingBaseDir?: string;
};

async function requireTokenScope(
  tokens: ConnectorFileAuthority,
  request: Request,
  scope: 'files:read' | 'files:write',
) {
  const authentication = tokens.authenticate(request);
  const authenticated = fileAuthorityPending(authentication) ? await authentication : authentication;
  if (!authenticated) return { status: 401 as const, actor: null };

  const authorization = tokens.requireScope(request, scope);
  const actor = fileAuthorityPending(authorization) ? await authorization : authorization;
  if (!actor) return { status: 403 as const, actor: null };

  return { status: 200 as const, actor };
}

export function registerConnectorA2ABundleRoutes(
  app: Hono,
  deps: ConnectorA2ABundleRouteDeps,
): void {
  const base = '/api/connector/v1/a2a/bundles';
  const blockedPaths = deps.blockedPaths ?? [];

  app.post(`${base}/export`, async c => {
    c.header('Cache-Control', 'no-store');
    const auth = await requireTokenScope(deps.tokens, c.req.raw, 'files:read');
    if (auth.status === 401) return c.json({ error: 'unauthorized' }, 401);
    if (auth.status === 403 || !auth.actor) {
      return c.json({ error: 'Bundle export requires files:read on the Connector token.' }, 403);
    }

    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: 'Invalid JSON body' }, 400);
    }

    const input = body as { slotPath?: unknown; relativePaths?: unknown };
    if (typeof input?.slotPath !== 'string' || !input.slotPath) {
      return c.json({ error: 'slotPath is required' }, 400);
    }
    if (!Array.isArray(input.relativePaths) || input.relativePaths.some(item => typeof item !== 'string')) {
      return c.json({ error: 'relativePaths must be an array of strings' }, 400);
    }

    let safeSlotPath: string;
    try {
      safeSlotPath = resolveSafeRequestedCwd(input.slotPath, '', blockedPaths, {
        strict: true,
        mustBeWithinAny: deps.authorizedRoots(),
      });
    } catch (error) {
      return c.json({ error: error instanceof Error ? error.message : 'Unauthorized slotPath' }, 403);
    }

    try {
      const result = await exportBundleArchive(safeSlotPath, input.relativePaths as string[]);
      if (await deps.tokens.hasScope(auth.actor.tokenId, 'files:read') !== true) {
        return c.json({ error: 'File access was revoked' }, 403);
      }
      c.header('Content-Type', 'application/gzip');
      c.header('x-aod-bundle-sha256', result.bundleSha256);
      c.header('x-aod-bundle-count', String(result.fileCount));
      c.header('x-aod-bundle-bytes', String(result.totalBytes));
      c.header('Cache-Control', 'no-store');
      return c.body(new Uint8Array(result.archive), 200);
    } catch (error) {
      if (error instanceof A2ABundleError) {
        return c.json({ error: error.message, code: error.code }, error.status);
      }
      return c.json({ error: 'Bundle export failed' }, 500);
    }
  });

  app.post(`${base}/import`, async c => {
    c.header('Cache-Control', 'no-store');
    const auth = await requireTokenScope(deps.tokens, c.req.raw, 'files:write');
    if (auth.status === 401) return c.json({ error: 'unauthorized' }, 401);
    if (auth.status === 403 || !auth.actor) {
      return c.json({ error: 'Bundle import requires files:write on the Connector token.' }, 403);
    }

    const slotPath = c.req.header('x-aod-slot-path') ?? c.req.query('slotPath') ?? '';
    if (!slotPath) {
      return c.json({ error: 'slotPath is required' }, 400);
    }

    const rawLanding = (c.req.header('x-aod-bundle-landing') ?? c.req.query('landing') ?? 'staging').trim();
    if (rawLanding !== 'staging' && rawLanding !== 'slot_overlay') {
      return c.json({ error: 'Invalid landing mode' }, 400);
    }
    const landing: BundleLandingMode = rawLanding;
    const expectedBundleSha256 = c.req.header('x-aod-bundle-sha256') ?? undefined;
    const bundleId = c.req.header('x-aod-bundle-id') ?? undefined;

    const declaredLength = Number(c.req.header('content-length') ?? '0');
    if (Number.isFinite(declaredLength) && declaredLength > A2A_BUNDLE_MAX_BYTES) {
      return c.json({ error: 'Bundle archive exceeds maximum allowed size', code: 'bundle_byte_limit_exceeded' }, 413);
    }

    let safeSlotPath: string;
    try {
      safeSlotPath = resolveSafeRequestedCwd(slotPath, '', blockedPaths, {
        strict: true,
        mustBeWithinAny: deps.authorizedRoots(),
      });
    } catch (error) {
      return c.json({ error: error instanceof Error ? error.message : 'Unauthorized slotPath' }, 403);
    }

    const arrayBuffer = await c.req.arrayBuffer();
    if (arrayBuffer.byteLength > A2A_BUNDLE_MAX_BYTES) {
      return c.json({ error: 'Bundle archive exceeds maximum allowed size', code: 'bundle_byte_limit_exceeded' }, 413);
    }

    try {
      const result = await importBundleArchive(Buffer.from(arrayBuffer), safeSlotPath, {
        landing,
        ...(deps.stagingBaseDir !== undefined ? { stagingRoot: deps.stagingBaseDir } : {}),
        ...(bundleId !== undefined ? { bundleId } : {}),
        ...(expectedBundleSha256 !== undefined ? { expectedBundleSha256 } : {}),
      });
      if (await deps.tokens.hasScope(auth.actor.tokenId, 'files:write') !== true) {
        return c.json({ error: 'File write access was revoked' }, 403);
      }
      return c.json(result, 200);
    } catch (error) {
      if (error instanceof A2ABundleError) {
        return c.json({ error: error.message, code: error.code }, error.status);
      }
      return c.json({ error: 'Bundle import failed' }, 500);
    }
  });
}
