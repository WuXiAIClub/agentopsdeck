import type { MiddlewareHandler } from 'hono';
import { compress } from 'hono/compress';

// Allowlist large read-only Hub JSON endpoints; never buffer SSE, Range/media, auth, or internal Connector routes.
const COMPRESSIBLE_HUB_JSON = /^\/api\/hub\/v1\/(?:sessions\/(?:state|directory)|agents|workspace\/(?:preferences|layouts?(?:\/[^/]+)?|boards?(?:\/[^/]+)?)|notebooks?(?:\/[^/]+)?)$/;
const compressJson = compress({ contentTypeFilter: /^application\/json(?:;|$)/i });

export const jsonTransfer: MiddlewareHandler = async (c, next) => {
  if (
    c.req.method !== 'GET'
    || process.env.AOD_HTTP_COMPRESSION === '0'
    || !COMPRESSIBLE_HUB_JSON.test(c.req.path)
  ) {
    return next();
  }
  await next();
  if (c.res.status !== 200 || c.res.headers.has('content-encoding')) return;
  const vary = c.res.headers.get('vary')?.split(',').map(value => value.trim()).filter(Boolean) ?? [];
  if (!vary.some(value => value === '*' || value.toLowerCase() === 'accept-encoding')) {
    c.header('Vary', [...vary, 'Accept-Encoding'].join(', '));
  }
  await compressJson(c, async () => {});
};
