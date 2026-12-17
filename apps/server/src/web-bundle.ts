import { existsSync } from 'node:fs';
import { readdir, readFile, stat } from 'node:fs/promises';
import { basename, join, relative, resolve } from 'node:path';
import { serveStatic } from '@hono/node-server/serve-static';
import type { Hono } from 'hono';

const IMMUTABLE_ASSET_PATH = /^\/assets\/([^/]+-[A-Za-z0-9_-]{8}\.(?:js|css))$/;
const SIBLING_ROOTS_CACHE_TTL_MS = 30_000;

async function resolveSiblingReleaseRoots(directory: string, fallbackRoots?: readonly string[]): Promise<string[]> {
  if (fallbackRoots) return [...fallbackRoots];
  const activeDir = resolve(directory);
  const releasesRoot = resolve(activeDir, '..', '..', '..', '..');
  if (basename(releasesRoot) !== 'releases') return [];
  try {
    const entries = await readdir(releasesRoot, { withFileTypes: true });
    const dirs = entries.filter(entry => entry.isDirectory());
    const candidates = await Promise.all(dirs.map(async entry => {
      const assetsDir = join(releasesRoot, entry.name, 'apps', 'web', 'dist', 'assets');
      try {
        const info = await stat(assetsDir);
        return info.isDirectory() ? { assetsDir, mtimeMs: info.mtimeMs } : undefined;
      } catch {
        return undefined;
      }
    }));
    return candidates
      .filter((item): item is { assetsDir: string; mtimeMs: number } => item !== undefined)
      .sort((first, second) => second.mtimeMs - first.mtimeMs)
      .map(item => item.assetsDir);
  } catch {
    return [];
  }
}

async function findSiblingReleaseAsset(roots: readonly string[], fileName: string): Promise<string | undefined> {
  for (const assetsDir of roots) {
    const candidate = join(assetsDir, fileName);
    try {
      if ((await stat(candidate)).isFile()) return candidate;
    } catch {}
  }
  return undefined;
}

export function registerWebBundle(app: Hono, directory: string, options?: { fallbackAssetDirectories?: readonly string[]; publicBaseUrl?: string | undefined; importReady?: boolean }) {
  const index = join(directory, 'index.html');
  if (!existsSync(index)) return false;
  let resourceOrigin = '';
  try {
    const url = new URL(options?.publicBaseUrl ?? '');
    if (['http:', 'https:'].includes(url.protocol) && !url.username && !url.password && !url.search && !url.hash) resourceOrigin = url.origin;
  } catch {}
  let cachedEntryHtml: { mtimeMs: number; size: number; html: string } | undefined;
  const entryHtml = async () => {
    const info = await stat(index);
    if (cachedEntryHtml && cachedEntryHtml.mtimeMs === info.mtimeMs && cachedEntryHtml.size === info.size) {
      return cachedEntryHtml.html;
    }
    const entry = await readFile(index, 'utf8');
    const raw = options?.importReady === true
      ? entry.replace(/<\/head\s*>/i, '<meta name="aod-federation-import" content="enabled"></head>') : entry;
    const html = resourceOrigin
      ? raw.replace(/<\/head\s*>/i, () => `<meta name="agentopsdeck-resource-origin" content="${resourceOrigin.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;')}"></head>`)
      : raw;
    cachedEntryHtml = { mtimeMs: info.mtimeMs, size: info.size, html };
    return html;
  };
  const MAX_FALLBACK_CACHE_ENTRIES = 256;
  const fallbackCache = new Map<string, string>();
  const rememberFallback = (fileName: string, resolvedPath: string) => {
    fallbackCache.delete(fileName);
    fallbackCache.set(fileName, resolvedPath);
    while (fallbackCache.size > MAX_FALLBACK_CACHE_ENTRIES) {
      const oldest = fallbackCache.keys().next().value;
      if (oldest === undefined) break;
      fallbackCache.delete(oldest);
    }
  };
  let cachedRoots: { roots: string[]; expiresAt: number } | undefined;
  const getSiblingRoots = async () => {
    const now = Date.now();
    if (cachedRoots && now < cachedRoots.expiresAt) return cachedRoots.roots;
    const roots = await resolveSiblingReleaseRoots(directory, options?.fallbackAssetDirectories);
    cachedRoots = { roots, expiresAt: now + SIBLING_ROOTS_CACHE_TTL_MS };
    return roots;
  };
  app.use('/*', async (c, next) => {
    await next();
    c.header('X-Content-Type-Options', 'nosniff');
    // An entry page pins all lazy chunk names. Never reuse it after a release.
    if (c.res.headers.get('content-type')?.includes('text/html')) {
      c.header('Cache-Control', 'no-store');
      if (!c.res.headers.has('X-Frame-Options')) c.header('X-Frame-Options', 'DENY');
      if (!c.res.headers.has('Content-Security-Policy')) c.header('Content-Security-Policy', "default-src 'self'; script-src 'self' 'unsafe-inline' https://static.cloudflareinsights.com; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; connect-src 'self' ws: wss:; worker-src 'self' blob:; frame-ancestors 'none'");
      if (!c.res.headers.has('Referrer-Policy')) c.header('Referrer-Policy', 'strict-origin-when-cross-origin');
    }
    // Vite content hashes change with the bundle; only successful build assets
    // get long-lived caching. Preserve explicit policies and missing chunks.
    else if ((c.req.method === 'GET' || c.req.method === 'HEAD') && c.res.status === 200
      && IMMUTABLE_ASSET_PATH.test(c.req.path)
      && /^(?:text\/javascript|application\/javascript|text\/css)(?:;|$)/.test(c.res.headers.get('content-type') ?? '')
      && !c.res.headers.has('Cache-Control')) {
      c.header('Cache-Control', 'public, max-age=31536000, immutable');
    }
  });
  app.on(['GET', 'HEAD'], ['/', '/index.html'], async c => c.html(await entryHtml()));
  app.use('/*', serveStatic({ root: relative(process.cwd(), directory) || '.' }));
  app.on(['GET', 'HEAD'], '*', async c => {
    const path = c.req.path;
    const match = IMMUTABLE_ASSET_PATH.exec(path);
    if (match) {
      const fileName = match[1]!;
      let resolved = fallbackCache.get(fileName);
      let content: Buffer<ArrayBuffer> | undefined;
      if (resolved) {
        try {
          content = await readFile(resolved) as Buffer<ArrayBuffer>;
          rememberFallback(fileName, resolved);
        } catch {
          fallbackCache.delete(fileName);
          resolved = undefined;
        }
      }
      if (!resolved) {
        const roots = await getSiblingRoots();
        resolved = await findSiblingReleaseAsset(roots, fileName);
        if (resolved) {
          try {
            content = await readFile(resolved) as Buffer<ArrayBuffer>;
            rememberFallback(fileName, resolved);
          } catch {
            fallbackCache.delete(fileName);
            content = undefined;
          }
        }
      }
      if (content) {
        const contentType = fileName.endsWith('.css') ? 'text/css; charset=utf-8' : 'text/javascript; charset=utf-8';
        return c.newResponse(c.req.method === 'HEAD' ? null : content, 200, {
          'Content-Type': contentType,
          'Content-Length': String(content.byteLength),
        });
      }
    }
    if (path === '/api' || path.startsWith('/api/') || path === '/assets' || path.startsWith('/assets/')
      || /\.(?:[cm]?js|tsx?|jsx|css|map|json|wasm|png|jpe?g|svg|ico|woff2?|webmanifest)$/i.test(path)) {
      // Old tabs can still request removed lazy chunks. HTML here produces an
      // opaque MIME error and may be cached by a CDN as a successful script.
      c.header('Cache-Control', 'no-store');
      return c.notFound();
    }
    return c.html(await entryHtml());
  });
  return true;
}
