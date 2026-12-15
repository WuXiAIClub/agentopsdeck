/**
 * DNS-rebinding fence for the main listener.
 * Open mode always enforces it; keyed deployments opt in with AOD_ALLOWED_HOSTS.
 * Never reads X-Forwarded-Host.
 */
const LOOPBACK = ['localhost', '127.0.0.1', '[::1]'];

function hostnameOf(value: string | undefined): string | undefined {
  if (!value || value.length > 255) return undefined;
  try {
    return new URL(value.includes('://') ? value : `http://${value}`).hostname.toLowerCase();
  } catch {
    return undefined;
  }
}

export function allowedHostNames(input: {
  listenHost?: string | undefined;
  publicBaseUrl?: string | undefined;
  allowedOrigins: readonly string[];
  allowedHosts?: readonly string[];
}): ReadonlySet<string> {
  const names = new Set(LOOPBACK);
  const listen = input.listenHost?.includes(':') && !input.listenHost.startsWith('[')
    ? `[${input.listenHost}]`
    : input.listenHost;
  for (const value of [listen, input.publicBaseUrl, ...input.allowedOrigins, ...(input.allowedHosts ?? [])]) {
    const name = hostnameOf(value);
    if (name) names.add(name);
  }
  return names;
}

export function isAllowedHost(request: Request, names: ReadonlySet<string>) {
  const name = hostnameOf(request.headers.get('host') ?? new URL(request.url).host);
  return !!name && (names.has(name) || name.endsWith('.localhost'));
}

export function hostGuardedFetch<Args extends unknown[]>(
  fetch: (request: Request, ...args: Args) => Response | Promise<Response>,
  names: ReadonlySet<string>,
  enforce: boolean,
) {
  return (request: Request, ...args: Args): Response | Promise<Response> =>
    !enforce || isAllowedHost(request, names)
      ? fetch(request, ...args)
      : new Response(JSON.stringify({ error: 'untrusted_host' }), {
        status: 421,
        headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
      });
}
