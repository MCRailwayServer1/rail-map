import { AuthEnv, handleAuthRoute, requireAuth } from './auth';

export interface Env extends AuthEnv {
  ASSETS: Fetcher;
  MAP_BUCKET: R2Bucket;
  R2_PREFIX?: string;
  TILE_CACHE_SECONDS?: string;
}

const TILE_RE = /^\/tiles\/(\d+)\/(-?\d+)\/(-?\d+)\.(jxl|webp|auto)$/;
const HM_RE = /^\/hm\/(-?\d+)\/(-?\d+)\.bin$/;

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

    if (url.pathname === '/manifest.json') {
      return serveFromR2(request, env, 'manifest.json', 60);
    }

    if (url.pathname === '/data/overlay.json') {
      return serveFromR2(request, env, 'data/overlay.json', 60);
    }

    const hm = url.pathname.match(HM_RE);
    if (hm) {
      const [, rx, rz] = hm;
      return serveFromR2(request, env, `hm/${rx}/${rz}.bin`, tileCache);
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
