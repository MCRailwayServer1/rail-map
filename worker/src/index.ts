import { type AuthEnv, handleAuthRoute, requireAuth } from './auth.ts';

export interface Env extends AuthEnv {
  ASSETS: Fetcher;
  MAP_BUCKET: R2Bucket;
  SITES_BUCKET?: R2Bucket;       // Optional dedicated R2 bucket for /sites/<company>/ (defaults to MAP_BUCKET)
  SITES_R2_PREFIX?: string;      // Optional R2 prefix for static company sites (default "sites")
  R2_PREFIX?: string;
  TILE_CACHE_SECONDS?: string;
  LIVE_UPSTREAM_URL?: string;    // Optional Cloudflare Tunnel URL serving /api/live
  LIVE_UPSTREAM_SECRET?: string; // Optional shared header secret for tunnel origin
  LIVE_CACHE_SECONDS?: string;   // Edge cache TTL for /api/live (default 10s)
  LIVE_VEHICLES_UPSTREAM_URL?: string; // Optional Tunnel URL serving Node origin /api/vehicles
  LIVE_STREAM_UPSTREAM_URL?: string; // Optional SSE endpoint (test-only named tunnel in H5)
  STREAM_MAX_LIFETIME_SECONDS?: string; // Max SSE relay connection lifetime before re-auth (default 3600)
  DEFAULT_TRAIN_MODE?: string; // Optional default display mode ("hybrid" | "estimate" | "measured")
  DISABLED_TRAIN_MODES?: string; // Optional comma-separated disabled modes (e.g. "hybrid" for rollback)
}

const FAVICON_ROUTES = new Map<string, string>([
  ['/favicon.svg', 'image/svg+xml'],
  ['/favicon.ico', 'image/x-icon'],
  ['/apple-touch-icon.png', 'image/png'],
]);
const FAVICON_CACHE_CONTROL = 'public, max-age=86400';

async function handleFaviconRequest(request: Request, env: Env, contentType: string): Promise<Response> {
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return new Response('Method Not Allowed', {
      status: 405,
      headers: { Allow: 'GET, HEAD' },
    });
  }
  const assetRes = await env.ASSETS.fetch(request);
  if (!assetRes.ok && assetRes.status !== 304) return assetRes;
  const headers = new Headers(assetRes.headers);
  headers.set('Content-Type', contentType);
  headers.set('Cache-Control', FAVICON_CACHE_CONTROL);
  headers.set('X-Content-Type-Options', 'nosniff');
  const noBody = request.method === 'HEAD' || assetRes.status === 304;
  return new Response(noBody ? null : assetRes.body, { status: assetRes.status, headers });
}

const TILE_RE = /^\/tiles\/(\d+)\/(-?\d+)\/(-?\d+)\.(jxl|webp|auto)$/;
const HM_RE = /^\/hm\/(-?\d+)\/(-?\d+)\.bin$/;
const BLDG_RE = /^\/bldg\/(-?\d+)\/(-?\d+)\.bin$/;
const GROUND_RE = /^\/ground\/(-?\d+)\/(-?\d+)\.webp$/;
const VERSIONED_TILE_RE = /^\/v\/([0-9a-f]{16,64})\/tiles\/(\d+)\/(-?\d+)\/(-?\d+)\.(jxl|webp|auto)$/;
const VERSIONED_HM_RE = /^\/v\/([0-9a-f]{16,64})\/hm\/(-?\d+)\/(-?\d+)\.bin$/;
const VERSIONED_BLDG_RE = /^\/v\/([0-9a-f]{16,64})\/bldg\/(-?\d+)\/(-?\d+)\.bin$/;
const VERSIONED_BLDG_INDEX_RE = /^\/v\/([0-9a-f]{16,64})\/bldg\/index\.json$/;
const VERSIONED_GROUND_RE = /^\/v\/([0-9a-f]{16,64})\/ground\/(-?\d+)\/(-?\d+)\.webp$/;
const VERSIONED_OVERLAY_RE = /^\/v\/([0-9a-f]{16,64})\/data\/overlay\.json$/;
const VERSIONED_NETWORK_RE = /^\/v\/([0-9a-f]{16,64})\/data\/network\.json$/;
const SITE_SLUG_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/i;
const MANIFEST_CACHE_CONTROL = 'private, no-cache';
const IMMUTABLE_CACHE_CONTROL = 'private, max-age=31536000, immutable';
const NO_STORE_CACHE_CONTROL = 'private, no-store';

function contentTypeFor(key: string): string {
  const lower = key.toLowerCase();
  if (lower.endsWith('.html') || lower.endsWith('.htm')) return 'text/html; charset=utf-8';
  if (lower.endsWith('.css')) return 'text/css; charset=utf-8';
  if (lower.endsWith('.js') || lower.endsWith('.mjs')) return 'application/javascript; charset=utf-8';
  if (lower.endsWith('.json') || lower.endsWith('.map')) return 'application/json; charset=utf-8';
  if (lower.endsWith('.svg')) return 'image/svg+xml';
  if (lower.endsWith('.jxl')) return 'image/jxl';
  if (lower.endsWith('.webp')) return 'image/webp';
  if (lower.endsWith('.png')) return 'image/png';
  if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) return 'image/jpeg';
  if (lower.endsWith('.gif')) return 'image/gif';
  if (lower.endsWith('.ico')) return 'image/x-icon';
  if (lower.endsWith('.avif')) return 'image/avif';
  if (lower.endsWith('.woff2')) return 'font/woff2';
  if (lower.endsWith('.woff')) return 'font/woff';
  if (lower.endsWith('.ttf')) return 'font/ttf';
  if (lower.endsWith('.otf')) return 'font/otf';
  if (lower.endsWith('.pdf')) return 'application/pdf';
  if (lower.endsWith('.txt') || lower.endsWith('.md')) return 'text/plain; charset=utf-8';
  if (lower.endsWith('.xml')) return 'application/xml; charset=utf-8';
  if (lower.endsWith('.mp4')) return 'video/mp4';
  if (lower.endsWith('.webm')) return 'video/webm';
  if (lower.endsWith('.mp3')) return 'audio/mpeg';
  if (lower.endsWith('.ogg')) return 'audio/ogg';
  if (lower.endsWith('.wasm')) return 'application/wasm';
  return 'application/octet-stream';
}

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c] || c));
}

function siteCacheControl(key: string): string {
  const lower = key.toLowerCase();
  if (lower.endsWith('.html') || lower.endsWith('.htm') || lower.endsWith('.json')) {
    return 'private, no-cache';
  }
  return 'private, max-age=300';
}

function sanitizeSiteRelPath(rawPath: string): string | null {
  let decoded: string;
  try {
    decoded = decodeURIComponent(rawPath);
  } catch {
    return null;
  }
  if (decoded.includes('\0') || decoded.includes('\\')) return null;
  const parts = decoded.split('/');
  const clean: string[] = [];
  for (const seg of parts) {
    if (!seg) continue;
    if (seg === '.' || seg === '..' || seg.startsWith('.')) return null;
    clean.push(seg);
  }
  return clean.join('/');
}

async function serveSiteObject(
  request: Request,
  bucket: R2Bucket,
  key: string,
  status = 200
): Promise<Response | null> {
  const obj = await bucket.get(key);
  if (!obj) return null;

  const baseHeaders: Record<string, string> = {
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'same-origin',
    'X-Robots-Tag': 'noindex, nofollow',
    'Cache-Control': siteCacheControl(key),
  };

  if (status === 200) {
    const etag = obj.httpEtag;
    const inm = request.headers.get('If-None-Match');
    if (inm && inm === etag) {
      return new Response(null, { status: 304, headers: { ETag: etag, ...baseHeaders } });
    }
    const headers = new Headers({
      'Content-Type': obj.httpMetadata?.contentType || contentTypeFor(key),
      ETag: etag,
      ...baseHeaders,
    });
    return new Response(request.method === 'HEAD' ? null : obj.body, { status: 200, headers });
  }

  const headers = new Headers({
    'Content-Type': obj.httpMetadata?.contentType || contentTypeFor(key),
    ...baseHeaders,
    'Cache-Control': 'private, no-store',
  });
  return new Response(request.method === 'HEAD' ? null : obj.body, { status, headers });
}

async function handleCompanySites(request: Request, env: Env, url: URL): Promise<Response> {
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return new Response('Method Not Allowed', { status: 405, headers: { Allow: 'GET, HEAD' } });
  }

  const bucket = env.SITES_BUCKET || env.MAP_BUCKET;
  const mapPrefix = (env.R2_PREFIX || '').replace(/^\/+|\/+$/g, '');
  const siteRoot = (env.SITES_R2_PREFIX || 'sites').replace(/^\/+|\/+$/g, '');
  const basePrefix = !env.SITES_BUCKET && mapPrefix ? `${mapPrefix}/${siteRoot}` : siteRoot;

  if (url.pathname === '/sites') {
    return Response.redirect(`${url.origin}/sites/${url.search}`, 301);
  }

  // Portal index: /sites/ (prefer custom sites/index.html in R2, otherwise render auto directory index)
  if (url.pathname === '/sites/') {
    const customIndex = await serveSiteObject(request, bucket, `${basePrefix}/index.html`);
    if (customIndex) return customIndex;

    const listed = await bucket.list({ prefix: `${basePrefix}/`, delimiter: '/' });
    const companies = (listed.delimitedPrefixes || [])
      .map((p) => p.slice(`${basePrefix}/`.length).replace(/\/+$/, ''))
      .filter((slug) => SITE_SLUG_RE.test(slug))
      .sort();

    // Optional legacy fallback file sites/index.json + race-free per-company sites/_meta/<slug>.json
    let legacyMeta: Record<string, { title?: string; desc?: string }> = {};
    const metaObj = await bucket.get(`${basePrefix}/index.json`);
    if (metaObj) {
      try {
        const parsed = JSON.parse(await metaObj.text());
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          legacyMeta = parsed;
        }
      } catch {
        // Ignore malformed optional legacy metadata
      }
    }

    const perCompanyMeta = await Promise.all(
      companies.map(async (slug): Promise<[string, { title?: string; desc?: string } | null]> => {
        try {
          const obj = await bucket.get(`${basePrefix}/_meta/${slug}.json`);
          if (!obj) return [slug, null];
          const parsed = JSON.parse(await obj.text());
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            return [slug, {
              title: typeof parsed.title === 'string' ? parsed.title : undefined,
              desc: typeof parsed.desc === 'string' ? parsed.desc : undefined,
            }];
          }
        } catch {
          // Malformed or unreadable single-company metadata must not break the portal or other companies
        }
        return [slug, null];
      })
    );
    const meta: Record<string, { title?: string; desc?: string }> = { ...legacyMeta };
    for (const [slug, info] of perCompanyMeta) {
      if (info) meta[slug] = info;
    }

    const cards = companies.length
      ? companies
          .map((slug) => {
            const info = meta[slug] || {};
            const title = escapeHtml(info.title || slug);
            const desc = info.desc ? `<div class="desc">${escapeHtml(info.desc)}</div>` : '';
            return `<a class="card" href="/sites/${encodeURIComponent(slug)}/"><div class="title">${title}</div><div class="slug">/sites/${escapeHtml(slug)}/</div>${desc}</a>`;
          })
          .join('')
      : '<div class="empty">まだサイトが公開されていません。</div>';

    const html = `<!doctype html>
<html lang="ja"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex,nofollow"><title>会社サイト一覧</title>
<style>
  body{margin:0;background:#0d1117;color:#e6edf3;font-family:system-ui,-apple-system,sans-serif;padding:28px 18px}
  main{max-width:760px;margin:0 auto}
  header{display:flex;align-items:center;justify-content:space-between;gap:12px;margin-bottom:20px}
  h1{margin:0;font-size:20px}
  a.back{color:#7dd3fc;text-decoration:none;font-size:13px;padding:6px 10px;border:1px solid rgba(125,211,252,.35);border-radius:6px}
  .grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(220px,1fr));gap:12px}
  .card{display:block;padding:14px 16px;border-radius:10px;background:#161b22;border:1px solid #30363d;text-decoration:none;color:inherit}
  .card:hover{border-color:#38bdf8;background:#1c232e}
  .title{font-weight:700;font-size:15px;color:#f8fafc}
  .slug{font-size:12px;color:#7dd3fc;margin-top:2px;font-family:monospace}
  .desc{font-size:12px;color:#94a3b8;margin-top:6px;line-height:1.45}
  .empty{color:#94a3b8;padding:24px;border:1px dashed #30363d;border-radius:10px;text-align:center}
</style></head><body><main>
<header><h1>会社サイト一覧</h1><a class="back" href="/">← 鉄道路線図へ戻る</a></header>
<div class="grid">${cards}</div>
</main></body></html>`;

    return new Response(request.method === 'HEAD' ? null : html, {
      status: 200,
      headers: {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'private, no-cache',
        'X-Content-Type-Options': 'nosniff',
        'Referrer-Policy': 'same-origin',
        'X-Robots-Tag': 'noindex, nofollow',
      },
    });
  }

  // Parse /sites/<company>[/<rest>]
  const restAfterSites = url.pathname.slice('/sites/'.length);
  const slashIdx = restAfterSites.indexOf('/');
  if (slashIdx < 0) {
    if (!SITE_SLUG_RE.test(restAfterSites)) {
      return new Response('Bad Request', { status: 400 });
    }
    return Response.redirect(`${url.origin}/sites/${restAfterSites}/${url.search}`, 301);
  }

  const company = restAfterSites.slice(0, slashIdx);
  if (!SITE_SLUG_RE.test(company)) {
    return new Response('Bad Request', { status: 400 });
  }

  const rawSub = restAfterSites.slice(slashIdx + 1);
  const trailingSlash = rawSub === '' || rawSub.endsWith('/');
  const cleanSub = sanitizeSiteRelPath(rawSub);
  if (cleanSub === null) {
    return new Response('Bad Request', { status: 400 });
  }

  const siteBase = `${basePrefix}/${company}`;
  const candidateKeys: string[] = [];
  if (trailingSlash) {
    candidateKeys.push(cleanSub ? `${siteBase}/${cleanSub}/index.html` : `${siteBase}/index.html`);
  } else {
    candidateKeys.push(`${siteBase}/${cleanSub}`);
    const lastSeg = cleanSub.split('/').pop() || '';
    if (!lastSeg.includes('.')) {
      candidateKeys.push(`${siteBase}/${cleanSub}/index.html`);
    }
  }

  for (let i = 0; i < candidateKeys.length; i++) {
    const res = await serveSiteObject(request, bucket, candidateKeys[i]);
    if (res) {
      // Redirect clean directory URL without trailing slash -> trailing slash so relative links work
      if (!trailingSlash && i === 1) {
        return Response.redirect(`${url.origin}${url.pathname}/${url.search}`, 301);
      }
      return res;
    }
  }

  const custom404 = await serveSiteObject(request, bucket, `${siteBase}/404.html`, 404);
  if (custom404) return custom404;

  return new Response('Not Found', {
    status: 404,
    headers: {
      'Cache-Control': 'private, no-store',
      'X-Content-Type-Options': 'nosniff',
      'X-Robots-Tag': 'noindex, nofollow',
    },
  });
}

function normalizeEtagValue(raw: string): string {
  return String(raw || '').trim().replace(/^W\//i, '').replace(/^"|"$/g, '');
}

function parseIfNoneMatch(raw: string | null): string[] {
  if (!raw) return [];
  const out: string[] = [];
  for (const part of raw.split(',')) {
    const value = part.trim();
    if (!value) continue;
    out.push(value === '*' ? '*' : normalizeEtagValue(value));
  }
  return out;
}

function ifNoneMatchMatches(raw: string | null, etag: string): boolean {
  const candidates = parseIfNoneMatch(raw);
  if (candidates.length === 0) return false;
  const normalized = normalizeEtagValue(etag);
  return candidates.some((candidate) => candidate === '*' || candidate === normalized);
}

function singleIfNoneMatchEtag(raw: string | null): string | null {
  const candidates = parseIfNoneMatch(raw);
  if (candidates.length !== 1 || candidates[0] === '*') return null;
  return candidates[0];
}

function mapDataHeaders(
  key: string,
  obj: { httpEtag?: string; etag?: string; httpMetadata?: { contentType?: string } },
  cacheControl: string,
  extraHeaders?: Record<string, string>
): Headers {
  const etag = obj.httpEtag || (obj.etag ? `"${obj.etag}"` : '');
  return new Headers({
    'Content-Type': obj.httpMetadata?.contentType || contentTypeFor(key),
    ETag: etag,
    'Cache-Control': cacheControl,
    ...(extraHeaders || {}),
  });
}

async function serveFromR2(
  request: Request,
  env: Env,
  relKey: string,
  cacheControl: string,
  extraHeaders?: Record<string, string>
): Promise<Response> {
  const prefix = (env.R2_PREFIX || '').replace(/^\/+|\/+$/g, '');
  const key = prefix ? `${prefix}/${relKey}` : relKey;
  const inm = request.headers.get('If-None-Match');
  const isHead = request.method === 'HEAD';
  const notFound = () => new Response('Not Found', {
    status: 404,
    headers: { 'Cache-Control': NO_STORE_CACHE_CONTROL },
  });
  const notModified = (etag: string) => new Response(null, {
    status: 304,
    headers: {
      ETag: etag,
      'Cache-Control': cacheControl,
      ...(extraHeaders || {}),
    },
  });

  // HEAD avoids reading the object body from R2.
  if (isHead && typeof env.MAP_BUCKET.head === 'function') {
    const headObj = await env.MAP_BUCKET.head(key);
    if (!headObj) return notFound();
    const etag = headObj.httpEtag || (headObj.etag ? `"${headObj.etag}"` : '');
    if (ifNoneMatchMatches(inm, etag)) return notModified(etag);
    return new Response(null, {
      status: 200,
      headers: mapDataHeaders(key, headObj, cacheControl, extraHeaders),
    });
  }

  // Forward a single If-None-Match to R2's conditional GET (etagDoesNotMatch)
  // so a matching ETag returns object metadata without transferring/reading the
  // body. Mocks without `onlyIf` still work because the ETag is checked below.
  const singleEtag = singleIfNoneMatchEtag(inm);
  const obj = singleEtag
    ? await env.MAP_BUCKET.get(key, { onlyIf: { etagDoesNotMatch: singleEtag } } as R2GetOptions)
    : await env.MAP_BUCKET.get(key);
  if (!obj) return notFound();

  const etag = obj.httpEtag || (obj.etag ? `"${obj.etag}"` : '');
  const hasBody = 'body' in obj;
  if (ifNoneMatchMatches(inm, etag) || (!hasBody && singleEtag)) {
    return notModified(etag);
  }
  if (!hasBody) {
    return new Response('Upstream Error', { status: 502, headers: { 'Cache-Control': NO_STORE_CACHE_CONTROL } });
  }

  const headers = mapDataHeaders(key, obj, cacheControl, extraHeaders);
  return new Response(isHead ? null : (obj as R2ObjectBody).body, { status: 200, headers });
}

const VEHICLE_AGE_CEILING_MS = 2000;
const VEHICLE_ERROR_ALLOWLIST = new Set<string>([
  'VEHICLES_DISABLED',
  'VEHICLES_CONFIG_ERROR',
  'VEHICLES_STALE',
  'VEHICLES_TIMEOUT',
  'VEHICLES_UPSTREAM_UNAUTHORIZED',
  'VEHICLES_UPSTREAM_NOT_FOUND',
  'VEHICLES_UPSTREAM_HTTP_ERROR',
  'VEHICLES_UPSTREAM_REDIRECT',
  'VEHICLES_NETWORK_ERROR',
  'VEHICLES_INVALID_JSON',
  'VEHICLES_SCHEMA_MISMATCH',
  'VEHICLES_PAYLOAD_TOO_LARGE',
  'VEHICLES_CLOCK_INVALID',
  'VEHICLES_UPSTREAM_SEQUENCE_REGRESSION',
  'VEHICLES_UPSTREAM_INCONSISTENT',
  'VEHICLES_VISIBILITY_UNAVAILABLE',
  'VEHICLES_VISIBILITY_CHANGED',
  'VEHICLES_INVALID_AGE_HEADER',
]);

type DefaultTrainMode = 'hybrid' | 'estimate' | 'measured';

function parseDefaultTrainMode(raw: string | undefined): DefaultTrainMode | null {
  const mode = String(raw || '').trim().toLowerCase();
  if (mode === 'hybrid' || mode === 'estimate' || mode === 'measured') return mode;
  return null;
}

function parseDisabledTrainModes(raw: string | undefined): DefaultTrainMode[] {
  const out: DefaultTrainMode[] = [];
  for (const token of String(raw || '').split(',')) {
    const mode = token.trim().toLowerCase();
    if ((mode === 'hybrid' || mode === 'estimate' || mode === 'measured') && !out.includes(mode)) out.push(mode);
  }
  return out;
}

async function serveIndexWithRuntimeConfig(
  request: Request,
  env: Env,
  config: { defaultMode: DefaultTrainMode | null; disabledModes: DefaultTrainMode[] }
): Promise<Response> {
  const assetRes = await env.ASSETS.fetch(request);
  if (!assetRes.ok || request.method === 'HEAD') return assetRes;
  const scripts: string[] = [];
  if (config.defaultMode) scripts.push(`window.__RAIL_MAP_DEFAULT_TRAIN_MODE=${JSON.stringify(config.defaultMode)};`);
  if (config.disabledModes.length) scripts.push(`window.__RAIL_MAP_DISABLED_TRAIN_MODES=${JSON.stringify(config.disabledModes)};`);
  if (!scripts.length) return assetRes;
  const html = await assetRes.text();
  const configScript = `<script>${scripts.join('')}</script>`;
  const injected = html.includes('</head>')
    ? html.replace('</head>', `${configScript}\n</head>`)
    : `${configScript}\n${html}`;
  const headers = new Headers(assetRes.headers);
  headers.set('Content-Type', 'text/html; charset=utf-8');
  headers.set('Cache-Control', 'private, no-cache');
  headers.delete('Content-Length');
  headers.delete('ETag');
  return new Response(injected, { status: assetRes.status, headers });
}

function parseVehicleAgeHeader(raw: string | null): number | null {
  if (raw === null) return null;
  if (!/^(0|[1-9]\d*)$/.test(raw)) return null;
  const n = Number(raw);
  return Number.isSafeInteger(n) && n >= 0 ? n : null;
}

async function cancelBody(res: Response): Promise<void> {
  try {
    if (res.body && typeof res.body.cancel === 'function') {
      await res.body.cancel();
    } else if (res.body && typeof (res.body as ReadableStream<Uint8Array>).getReader === 'function') {
      const reader = (res.body as ReadableStream<Uint8Array>).getReader();
      await reader.cancel().catch(() => {});
    }
  } catch {
    // ignore cancellation failures
  }
}

async function readResponseTextBytesLimited(
  res: Response,
  maxBytes: number,
  deadlinePerf: number
): Promise<{ text: string; tooLarge: boolean }> {
  const contentLengthRaw = res.headers.get('Content-Length');
  if (contentLengthRaw !== null && contentLengthRaw.trim() !== '') {
    const cl = Number(contentLengthRaw);
    if (Number.isFinite(cl) && cl > maxBytes) {
      await cancelBody(res);
      return { text: '', tooLarge: true };
    }
  }
  const decoder = new TextDecoder('utf-8', { fatal: false });
  if (!res.body || typeof (res.body as ReadableStream<Uint8Array>).getReader !== 'function') {
    const buffer = await res.arrayBuffer();
    if (buffer.byteLength > maxBytes) return { text: '', tooLarge: true };
    return { text: decoder.decode(buffer), tooLarge: false };
  }
  const reader = (res.body as ReadableStream<Uint8Array>).getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    while (true) {
      const remaining = deadlinePerf - performance.now();
      if (remaining <= 0) {
        const err = new Error('timeout');
        err.name = 'TimeoutError';
        throw err;
      }
      const readPromise = reader.read();
      const timeoutPromise = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          const err = new Error('timeout');
          err.name = 'TimeoutError';
          reject(err);
        }, remaining);
      });
      let step: ReadableStreamReadResult<Uint8Array>;
      try {
        step = await Promise.race([readPromise, timeoutPromise]);
      } finally {
        if (timer !== null) {
          clearTimeout(timer);
          timer = null;
        }
      }
      if (step.done) break;
      const value = step.value;
      if (!value || value.byteLength === 0) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        try { await reader.cancel(); } catch { /* ignore */ }
        return { text: '', tooLarge: true };
      }
      chunks.push(value);
    }
  } catch (err) {
    try { await reader.cancel(); } catch { /* ignore */ }
    throw err;
  } finally {
    try { reader.releaseLock(); } catch { /* ignore */ }
  }
  const combined = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { text: decoder.decode(combined), tooLarge: false };
}

async function handleVehiclesRoute(request: Request, env: Env): Promise<Response> {
  const jsonHeaders = {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'private, no-store',
  };
  const jsonError = (status: number, code: string, extraHeaders: Record<string, string> = {}) =>
    new Response(JSON.stringify({ ok: false, error: code }), {
      status,
      headers: { ...jsonHeaders, ...extraHeaders },
    });
  if (request.method !== 'GET') {
    return jsonError(405, 'METHOD_NOT_ALLOWED', { Allow: 'GET' });
  }
  const vehiclesUpstreamUrl = (env.LIVE_VEHICLES_UPSTREAM_URL || '').trim();
  if (!vehiclesUpstreamUrl) {
    return jsonError(404, 'VEHICLES_DISABLED');
  }

  const start = performance.now();
  const deadlinePerf = start + 2000;
  const headers: Record<string, string> = { Accept: 'application/json' };
  if (env.LIVE_UPSTREAM_SECRET) headers['X-Live-Secret'] = env.LIVE_UPSTREAM_SECRET;

  let upRes: Response;
  try {
    upRes = await fetch(vehiclesUpstreamUrl, {
      method: 'GET',
      headers,
      // Workers with compatibility_date before 2026-12-22 reject redirect:'error'
      // before sending; use manual and reject 3xx explicitly below.
      redirect: 'manual',
      signal: AbortSignal.timeout(2000),
    });
  } catch (err) {
    const timedOut = (err as { name?: string })?.name === 'TimeoutError'
      || (err as { name?: string })?.name === 'AbortError';
    return jsonError(timedOut ? 504 : 502, timedOut ? 'VEHICLES_TIMEOUT' : 'VEHICLES_UPSTREAM_ERROR');
  }

  if (upRes.redirected || (upRes.status >= 300 && upRes.status < 400)) {
    await cancelBody(upRes);
    return jsonError(502, 'VEHICLES_UPSTREAM_REDIRECT');
  }

  if (!upRes.ok) {
    const status = upRes.status;
    if (status === 401 || status === 403) {
      // Origin/tunnel auth failure is a recoverable relay failure, never the viewer's own login expiry.
      await cancelBody(upRes);
      return jsonError(502, 'VEHICLES_UPSTREAM_ERROR');
    }
    let code: string | null = null;
    let readTimedOut = false;
    try {
      const body = await readResponseTextBytesLimited(upRes, 4096, deadlinePerf);
      if (!body.tooLarge) {
        try {
          const parsed = JSON.parse(body.text) as { error?: unknown };
          if (typeof parsed?.error === 'string' && VEHICLE_ERROR_ALLOWLIST.has(parsed.error)) {
            code = parsed.error;
          }
        } catch {
          code = null;
        }
      }
    } catch (err) {
      if ((err as { name?: string })?.name === 'TimeoutError') {
        readTimedOut = true;
      }
      code = null;
    }
    if (readTimedOut) return jsonError(504, 'VEHICLES_TIMEOUT');
    if (status === 404) {
      if (code === 'VEHICLES_DISABLED') return jsonError(404, 'VEHICLES_DISABLED');
      return jsonError(502, 'VEHICLES_UPSTREAM_ERROR');
    }
    if ((status === 502 || status === 503 || status === 504) && code && code !== 'VEHICLES_DISABLED') {
      return jsonError(status, code);
    }
    return jsonError(502, 'VEHICLES_UPSTREAM_ERROR');
  }

  const originAgeMs = parseVehicleAgeHeader(upRes.headers.get('X-Vehicle-Age-Ms'));
  if (originAgeMs === null) {
    await cancelBody(upRes);
    return jsonError(502, 'VEHICLES_INVALID_AGE_HEADER');
  }
  const relayElapsedMs = Math.max(0, performance.now() - start);
  const clientAgeMs = Math.ceil(originAgeMs + relayElapsedMs);
  if (!Number.isFinite(clientAgeMs) || !Number.isSafeInteger(clientAgeMs) || clientAgeMs > VEHICLE_AGE_CEILING_MS) {
    await cancelBody(upRes);
    return jsonError(503, 'VEHICLES_STALE');
  }

  const responseHeaders: Record<string, string> = {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'private, no-store',
    'X-Vehicle-Age-Ms': String(clientAgeMs),
  };
  // Forward public-allowlist validity metadata (never secrets); HTTP fallback uses the same
  // generation/expiry policy as the SSE vehicles event.
  for (const [upName, outName] of [
    ['X-Vehicle-Visibility-Generation', 'X-Vehicle-Visibility-Generation'],
    ['X-Vehicle-Visibility-Epoch', 'X-Vehicle-Visibility-Epoch'],
    ['X-Vehicle-Visibility-Valid-Until-Ms', 'X-Vehicle-Visibility-Valid-Until-Ms'],
    ['X-Vehicle-Visibility-Valid-For-Ms', 'X-Vehicle-Visibility-Valid-For-Ms'],
  ]) {
    const value = upRes.headers.get(upName);
    if (value !== null) responseHeaders[outName] = value;
  }
  return new Response(upRes.body, { status: 200, headers: responseHeaders });
}

function streamError(status: number, code: string, extraHeaders: Record<string, string> = {}): Response {
  return new Response(JSON.stringify({ ok: false, error: code }), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'private, no-store',
      ...extraHeaders,
    },
  });
}

async function handleStreamRoute(request: Request, env: Env): Promise<Response> {
  if (request.method !== 'GET') return streamError(405, 'METHOD_NOT_ALLOWED', { Allow: 'GET' });
  const upstreamUrl = (env.LIVE_STREAM_UPSTREAM_URL || '').trim();
  if (!upstreamUrl) return streamError(404, 'STREAM_DISABLED');
  const headers: Record<string, string> = { Accept: 'text/event-stream' };
  if (env.LIVE_UPSTREAM_SECRET) headers['X-Live-Secret'] = env.LIVE_UPSTREAM_SECRET;
  let upRes: Response;
  try {
    upRes = await fetch(upstreamUrl, { method: 'GET', headers, redirect: 'manual' });
  } catch {
    return streamError(502, 'STREAM_UPSTREAM_ERROR');
  }
  if (upRes.redirected || (upRes.status >= 300 && upRes.status < 400)) {
    await cancelBody(upRes);
    return streamError(502, 'STREAM_UPSTREAM_REDIRECT');
  }
  if (!upRes.ok || !upRes.body) {
    await cancelBody(upRes);
    return streamError(502, 'STREAM_UPSTREAM_ERROR');
  }
  const ctype = String(upRes.headers.get('content-type') || '');
  if (!ctype.includes('text/event-stream')) {
    await cancelBody(upRes);
    return streamError(502, 'STREAM_INVALID_CONTENT_TYPE');
  }
  // Relay with bounded session lifetime: clients reconnect and re-authenticate; never
  // extend a connection beyond the configured auth/session horizon.
  const configuredMax = Number(env.STREAM_MAX_LIFETIME_SECONDS || env.SESSION_TTL_SECONDS || 3600);
  const maxMs = Math.max(1, Number.isFinite(configuredMax) ? configuredMax : 3600) * 1000;
  const reader = upRes.body.getReader();
  let timer: ReturnType<typeof setTimeout> | null = null;
  let closed = false;
  const clear = () => { if (timer !== null) { clearTimeout(timer); timer = null; } };
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      timer = setTimeout(() => {
        if (closed) return;
        closed = true;
        timer = null;
        try { controller.close(); } catch { /* ignore */ }
        try { reader.cancel('stream_max_lifetime').catch(() => {}); } catch { /* ignore */ }
      }, maxMs);
    },
    async pull(controller) {
      try {
        const { done, value } = await reader.read();
        if (done) {
          clear();
          if (!closed) { closed = true; try { controller.close(); } catch { /* ignore */ } }
          return;
        }
        if (!closed && value) controller.enqueue(value);
      } catch (err) {
        clear();
        if (!closed) { closed = true; try { controller.error(err); } catch { /* ignore */ } }
      }
    },
    async cancel(reason) {
      clear();
      closed = true;
      try { await reader.cancel(reason); } catch { /* ignore */ }
    },
  });
  return new Response(body, {
    status: 200,
    headers: {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'private, no-store, no-cache, no-transform',
      'X-Accel-Buffering': 'no',
    },
  });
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

    const faviconContentType = FAVICON_ROUTES.get(url.pathname);
    if (faviconContentType) {
      return handleFaviconRequest(request, env, faviconContentType);
    }

    const denied = await requireAuth(request, env);
    if (denied) return denied;

    if (url.pathname === '/api/stream') {
      return handleStreamRoute(request, env);
    }

    if (url.pathname === '/sites' || url.pathname.startsWith('/sites/')) {
      return handleCompanySites(request, env, url);
    }

    const tileCache = Number(env.TILE_CACHE_SECONDS || 3600);

    if (url.pathname === '/api/vehicles') {
      return handleVehiclesRoute(request, env);
    }

    if (url.pathname === '/api/live') {
      const liveCacheSec = Math.max(3, Number(env.LIVE_CACHE_SECONDS || 10));
      const makeClientLiveHeaders = () => ({
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'private, no-store',
        'X-Server-Time': String(Date.now()),
      });
      if (env.LIVE_UPSTREAM_URL) {
        // Method 1: Cloudflare Tunnel / upstream origin with internal Edge Cache (0 R2 writes!)
        // Important: separate internal cache headers from client response headers (always private, no-store!)
        const cache = (caches as unknown as { default: Cache }).default;
        const cacheKey = new Request(`${url.origin}/__internal_live_cache`, { method: 'GET' });
        const cached = await cache.match(cacheKey);
        if (cached) {
          return new Response(cached.body, { status: 200, headers: makeClientLiveHeaders() });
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
            return new Response(body, { status: 200, headers: makeClientLiveHeaders() });
          }
        } catch {
          // Fall through to R2 or offline payload
        }
      }
      // Method 2: R2 live.json pushed by generator/push_live_r2.mjs (never shared-cached)
      const r2Res = await serveFromR2(request, env, 'live.json', NO_STORE_CACHE_CONTROL, {
        'X-Server-Time': String(Date.now()),
      });
      if (r2Res.status !== 404) return r2Res;
      return new Response(JSON.stringify({ ok: false, routes: {}, players: [] }), {
        status: 200,
        headers: makeClientLiveHeaders(),
      });
    }

    // Versioned immutable map data URLs (content-hash in path, written by sync_r2).
    const vTile = url.pathname.match(VERSIONED_TILE_RE);
    if (vTile) {
      const [, version, z, tx, ty, reqExt] = vTile;
      if (reqExt === 'auto') {
        const accept = request.headers.get('Accept') || '';
        const prefersJxl = accept.includes('image/jxl');
        const primary = prefersJxl ? 'jxl' : 'webp';
        const fallback = prefersJxl ? 'webp' : 'jxl';
        const res = await serveFromR2(request, env, `v/${version}/tiles/${z}/${tx}/${ty}.${primary}`, IMMUTABLE_CACHE_CONTROL, {
          Vary: 'Accept',
        });
        if (res.status !== 404) return res;
        return serveFromR2(request, env, `v/${version}/tiles/${z}/${tx}/${ty}.${fallback}`, IMMUTABLE_CACHE_CONTROL, {
          Vary: 'Accept',
        });
      }
      return serveFromR2(request, env, `v/${version}/tiles/${z}/${tx}/${ty}.${reqExt}`, IMMUTABLE_CACHE_CONTROL);
    }
    const vHm = url.pathname.match(VERSIONED_HM_RE);
    if (vHm) {
      const [, version, rx, rz] = vHm;
      return serveFromR2(request, env, `v/${version}/hm/${rx}/${rz}.bin`, IMMUTABLE_CACHE_CONTROL);
    }
    const vBldgIndex = url.pathname.match(VERSIONED_BLDG_INDEX_RE);
    if (vBldgIndex) {
      const [, version] = vBldgIndex;
      return serveFromR2(request, env, `v/${version}/bldg/index.json`, IMMUTABLE_CACHE_CONTROL);
    }
    const vBldg = url.pathname.match(VERSIONED_BLDG_RE);
    if (vBldg) {
      const [, version, rx, rz] = vBldg;
      return serveFromR2(request, env, `v/${version}/bldg/${rx}/${rz}.bin`, IMMUTABLE_CACHE_CONTROL);
    }
    const vGround = url.pathname.match(VERSIONED_GROUND_RE);
    if (vGround) {
      const [, version, rx, rz] = vGround;
      return serveFromR2(request, env, `v/${version}/ground/${rx}/${rz}.webp`, IMMUTABLE_CACHE_CONTROL);
    }
    const vOverlay = url.pathname.match(VERSIONED_OVERLAY_RE);
    if (vOverlay) {
      const [, version] = vOverlay;
      return serveFromR2(request, env, `v/${version}/data/overlay.json`, IMMUTABLE_CACHE_CONTROL);
    }
    const vNetwork = url.pathname.match(VERSIONED_NETWORK_RE);
    if (vNetwork) {
      const [, version] = vNetwork;
      return serveFromR2(request, env, `v/${version}/data/network.json`, IMMUTABLE_CACHE_CONTROL);
    }

    if (url.pathname.startsWith('/v/')) {
      return new Response('Not Found', { status: 404, headers: { 'Cache-Control': NO_STORE_CACHE_CONTROL } });
    }

    const legacyJsonCache = 'private, max-age=60';
    const legacyAssetCache = `private, max-age=${tileCache}`;

    if (url.pathname === '/manifest.json') {
      return serveFromR2(request, env, 'manifest.json', MANIFEST_CACHE_CONTROL);
    }

    if (url.pathname === '/data/overlay.json') {
      return serveFromR2(request, env, 'data/overlay.json', legacyJsonCache);
    }

    if (url.pathname === '/data/network.json') {
      return serveFromR2(request, env, 'data/network.json', legacyJsonCache);
    }

    if (url.pathname === '/bldg/index.json') {
      return serveFromR2(request, env, 'bldg/index.json', legacyJsonCache);
    }

    const hm = url.pathname.match(HM_RE);
    if (hm) {
      const [, rx, rz] = hm;
      return serveFromR2(request, env, `hm/${rx}/${rz}.bin`, legacyAssetCache);
    }

    const bm = url.pathname.match(BLDG_RE);
    if (bm) {
      const [, rx, rz] = bm;
      return serveFromR2(request, env, `bldg/${rx}/${rz}.bin`, legacyAssetCache);
    }

    const gm = url.pathname.match(GROUND_RE);
    if (gm) {
      const [, rx, rz] = gm;
      return serveFromR2(request, env, `ground/${rx}/${rz}.webp`, legacyAssetCache);
    }

    const tm = url.pathname.match(TILE_RE);
    if (tm) {
      const [, z, tx, ty, reqExt] = tm;
      if (reqExt === 'auto') {
        const accept = request.headers.get('Accept') || '';
        const prefersJxl = accept.includes('image/jxl');
        const primary = prefersJxl ? 'jxl' : 'webp';
        const fallback = prefersJxl ? 'webp' : 'jxl';
        const res = await serveFromR2(request, env, `tiles/${z}/${tx}/${ty}.${primary}`, legacyAssetCache, {
          Vary: 'Accept',
        });
        if (res.status !== 404) return res;
        return serveFromR2(request, env, `tiles/${z}/${tx}/${ty}.${fallback}`, legacyAssetCache, {
          Vary: 'Accept',
        });
      }
      return serveFromR2(request, env, `tiles/${z}/${tx}/${ty}.${reqExt}`, legacyAssetCache);
    }

    if (url.pathname === '/sdk' || url.pathname.startsWith('/sdk/')) {
      // Map versioned major alias /sdk/v1/live.js -> /sdk/live.js so sites can pin major version
      const assetReq = url.pathname === '/sdk/v1/live.js'
        ? new Request(new URL('/sdk/live.js', url.origin), request)
        : request;
      const assetRes = await env.ASSETS.fetch(assetReq);
      if (!assetRes.ok) return assetRes;
      const hdrs = new Headers(assetRes.headers);
      hdrs.set('Cache-Control', 'private, no-cache');
      hdrs.set('X-Content-Type-Options', 'nosniff');
      hdrs.set('X-RailMap-SDK-Major', '1');
      return new Response(assetRes.body, { status: assetRes.status, headers: hdrs });
    }

    const defaultTrainMode = parseDefaultTrainMode(env.DEFAULT_TRAIN_MODE);
    const disabledTrainModes = parseDisabledTrainModes(env.DISABLED_TRAIN_MODES);
    if ((defaultTrainMode || disabledTrainModes.length) && request.method === 'GET'
      && (url.pathname === '/' || url.pathname === '/index.html')) {
      return serveIndexWithRuntimeConfig(request, env, { defaultMode: defaultTrainMode, disabledModes: disabledTrainModes });
    }

    return env.ASSETS.fetch(request);
  },
};
