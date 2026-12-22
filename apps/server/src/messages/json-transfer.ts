import type { MiddlewareHandler } from 'hono';
import { compress } from 'hono/compress';
import { Readable, pipeline } from 'node:stream';
import { constants, createBrotliCompress } from 'node:zlib';

// Allowlist large read-only Hub JSON endpoints; never buffer SSE, Range/media, auth, or internal Connector routes.
const COMPRESSIBLE_HUB_JSON = /^\/api\/hub\/v1\/(?:sessions\/(?:state|directory)|agents|workspace\/(?:preferences|layouts?(?:\/[^/]+)?|boards?(?:\/[^/]+)?)|notebooks?(?:\/[^/]+)?|federation\/(?:mounts(?:\/[^/]+(?:\/(?:meta|participation|snapshot|detail\/[^/]+|models|resource\/[^/]+))?)?|sharing(?:\/sessions)?|inbox|layouts|audit|publishers|pairing\/bundle))$/;
const FEDERATION_JSON = /^\/api\/hub\/v1\/federation\//;
const compressJson = compress({ contentTypeFilter: /^application\/json(?:;|$)/i });

function acceptsBrotli(header: string | undefined): boolean {
  if (!header) return false;
  for (const part of header.split(',')) {
    const [rawName, ...params] = part.trim().toLowerCase().split(';');
    if (rawName?.trim() !== 'br') continue;
    let q = 1;
    for (const p of params) {
      const m = /^q\s*=\s*(\d(?:\.\d{0,3})?)$/.exec(p.trim());
      if (m) q = Number(m[1]);
    }
    if (q > 0) return true;
  }
  return false;
}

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
  const ct = c.res.headers.get('content-type') ?? '';
  if (!/^application\/json(?:;|$)/i.test(ct) || !c.res.body) return;
  if (FEDERATION_JSON.test(c.req.path) && acceptsBrotli(c.req.header('accept-encoding'))) {
    const nodeStream = Readable.fromWeb(c.res.body as import('node:stream/web').ReadableStream);
    const br = createBrotliCompress({ params: { [constants.BROTLI_PARAM_QUALITY]: 4 } });
    pipeline(nodeStream, br, () => { /* Errors propagate through the output stream. */ });
    const headers = new Headers(c.res.headers);
    headers.set('content-encoding', 'br');
    headers.delete('content-length');
    c.res = new Response(Readable.toWeb(br) as ReadableStream<Uint8Array>, { status: c.res.status, headers });
    return;
  }
  await compressJson(c, async () => {});
};
