import type { MiddlewareHandler } from 'hono';

// Added by reverse proxies and tunnel daemons (cloudflared, devtunnel, ngrok, nginx ...).
const FORWARDING_HEADERS = [
  'forwarded',
  'x-forwarded-for',
  'x-forwarded-host',
  'x-forwarded-proto',
  'x-real-ip',
  'cf-connecting-ip',
  'cf-ray',
];

/**
 * Open mode trusts whoever can reach the loopback socket. A request that crossed a proxy or
 * tunnel is not that person, so without AOD_ACCESS_KEY it is refused outright. Connector APIs
 * keep their own Bearer authority and stay reachable through a Connector tunnel.
 */
export function openModeProxyGuard(accessKey: string | undefined): MiddlewareHandler {
  return async (c, next) => {
    if (
      !accessKey?.trim()
      && !c.req.path.startsWith('/api/connector/v1/')
      && FORWARDING_HEADERS.some(name => c.req.raw.headers.has(name))
    ) {
      return c.json(
        { error: 'AOD_ACCESS_KEY is required when AgentOpsDeck is reached through a proxy or tunnel' },
        403,
      );
    }
    await next();
  };
}
