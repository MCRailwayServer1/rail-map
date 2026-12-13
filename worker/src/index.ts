import { AuthEnv, handleAuthRoute, requireAuth } from './auth';

export interface Env extends AuthEnv {
  ASSETS: Fetcher;
  MAP_BUCKET: R2Bucket;
  R2_PREFIX?: string;
  TILE_CACHE_SECONDS?: string;
  LIVE_UPSTREAM_URL?: string;    // Optional Cloudflare Tunnel URL serving /api/live
  LIVE_UPSTREAM_SECRET?: string; // Optional shared header secret for tunnel origin
  LIVE_CACHE_SECONDS?: string;   // Edge cache TTL for /api/live (default 10s)
}

const TILE_RE = /^\/tiles\/(\d+)\/(-?\d+)\/(-?\d+)\.(jxl|webp|auto)$/;
const HM_RE = /^\/hm\/(-?\d+)\/(-?\d+)\.bin$/;
const BLDG_RE = /^\/bldg\/(-?\d+)\/(-?\d+)\.bin$/;
const GROUND_RE = /^\/ground\/(-?\d+)\/(-?\d+)\.webp$/;

function contentTypeFor(key: string): string {
  if (key.endsWith('.jxl')) return 'image/jxl';
  if (key.endsWith('.webp')) return 'image/webp';
  if (key.endsWith('.json')) return 'application/json; charset=utf-8';
  return 'application/octet-stream';
}

async function serveFromR2(
  request: Request,
  env: Env,
  relKey: string,
  cacheSeconds: number,
  extraHeaders?: Record<string, string>
): Promise<Response> {
  const prefix = (env.R2_PREFIX || '').replace(/^\/+|\/+$/g, '');
  const key = prefix ? `${prefix}/${relKey}` : relKey;

  const obj = await env.MAP_BUCKET.get(key);
  if (!obj) {
    return new Response('Not Found', { status: 404 });
  }

  const etag = obj.httpEtag;
  const inm = request.headers.get('If-None-Match');
  if (inm && inm === etag) {
    return new Response(null, {
      status: 304,
      headers: {
        ETag: etag,
        'Cache-Control': `private, max-age=${cacheSeconds}`,
        ...(extraHeaders || {}),
      },
    });
  }

  const headers = new Headers({
    'Content-Type': obj.httpMetadata?.contentType || contentTypeFor(key),
    ETag: etag,
    'Cache-Control': `private, max-age=${cacheSeconds}`,
    ...(extraHeaders || {}),
  });
  return new Response(obj.body, { status: 200, headers });
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname === '/healthz') {
      return new Response('ok', { status: 200 });
    }

    if (url.pathname.startsWith('/auth/')) {
      return handleAuthRoute(request, env);
    }

    const denied = await requireAuth(request, env);
    if (denied) return denied;

    const tileCache = Number(env.TILE_CACHE_SECONDS || 3600);

    if (url.pathname === '/api/live') {
      const liveCacheSec = Math.max(3, Number(env.LIVE_CACHE_SECONDS || 10));
      const clientLiveHeaders = {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'private, no-store',
      };
      if (env.LIVE_UPSTREAM_URL) {
        // Method 1: Cloudflare Tunnel / upstream origin with internal Edge Cache (0 R2 writes!)
        // Important: separate internal cache headers from client response headers (always private, no-store!)
        const cache = (caches as unknown as { default: Cache }).default;
        const cacheKey = new Request(`${url.origin}/__internal_live_cache`, { method: 'GET' });
        const cached = await cache.match(cacheKey);
        if (cached) {
          return new Response(cached.body, { status: 200, headers: clientLiveHeaders });
        }

        try {
          const hdrs: Record<string, string> = { Accept: 'application/json' };
          if (env.LIVE_UPSTREAM_SECRET) hdrs['X-Live-Secret'] = env.LIVE_UPSTREAM_SECRET;
          const upRes = await fetch(env.LIVE_UPSTREAM_URL, {
            headers: hdrs,
            signal: AbortSignal.timeout(4500),
          });
          if (upRes.ok) {
            const body = await upRes.text();
            const internalCacheRes = new Response(body, {
              status: 200,
              headers: {
                'Content-Type': 'application/json; charset=utf-8',
                'Cache-Control': `public, max-age=${liveCacheSec}`,
              },
            });
            await cache.put(cacheKey, internalCacheRes);
            return new Response(body, { status: 200, headers: clientLiveHeaders });
          }
        } catch {
          // Fall through to R2 or offline payload
        }
      }
      // Method 2: R2 live.json pushed by generator/push_live_r2.mjs (never shared-cached)
      const r2Res = await serveFromR2(request, env, 'live.json', 0, {
        'Cache-Control': 'private, no-store',
      });
      if (r2Res.status !== 404) return r2Res;
      return new Response(JSON.stringify({ ok: false, routes: {}, players: [] }), {
        status: 200,
        headers: clientLiveHeaders,
      });
    }

    if (url.pathname === '/manifest.json') {
      return serveFromR2(request, env, 'manifest.json', 60);
    }

    if (url.pathname === '/data/overlay.json') {
      return serveFromR2(request, env, 'data/overlay.json', 60);
    }

    if (url.pathname === '/bldg/index.json') {
      return serveFromR2(request, env, 'bldg/index.json', 60);
    }

    const hm = url.pathname.match(HM_RE);
    if (hm) {
      const [, rx, rz] = hm;
      return serveFromR2(request, env, `hm/${rx}/${rz}.bin`, tileCache);
    }

    const bm = url.pathname.match(BLDG_RE);
    if (bm) {
      const [, rx, rz] = bm;
      return serveFromR2(request, env, `bldg/${rx}/${rz}.bin`, tileCache);
    }

    const gm = url.pathname.match(GROUND_RE);
    if (gm) {
      const [, rx, rz] = gm;
      return serveFromR2(request, env, `ground/${rx}/${rz}.webp`, tileCache);
    }

    const tm = url.pathname.match(TILE_RE);
    if (tm) {
      const [, z, tx, ty, reqExt] = tm;
      if (reqExt === 'auto') {
        const accept = request.headers.get('Accept') || '';
        const prefersJxl = accept.includes('image/jxl');
        const primary = prefersJxl ? 'jxl' : 'webp';
        const fallback = prefersJxl ? 'webp' : 'jxl';
        const res = await serveFromR2(request, env, `tiles/${z}/${tx}/${ty}.${primary}`, tileCache, {
          Vary: 'Accept',
        });
        if (res.status !== 404) return res;
        return serveFromR2(request, env, `tiles/${z}/${tx}/${ty}.${fallback}`, tileCache, {
          Vary: 'Accept',
        });
      }
      return serveFromR2(request, env, `tiles/${z}/${tx}/${ty}.${reqExt}`, tileCache);
    }

    return env.ASSETS.fetch(request);
  },
};
