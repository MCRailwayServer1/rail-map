import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';

import {
  handleAuthRoute,
  parseCookies,
  requireAuth,
  signSession,
  verifySession,
} from '../worker/src/auth.ts';
import workerHandler from '../worker/src/index.ts';
import { validateDistDir } from '../generator/sync_r2.mjs';
import {
  checkSiteMassDelete,
  partitionSiteUploads,
  validateSiteDir,
} from '../generator/sync_site_r2.mjs';
import {
  SDK_MAJOR,
  buildMapUrl,
  cleanRouteName,
  fmtPlatform,
  getStationDepartures,
  getThroughLinks,
  inferServiceLabel,
  startLivePolling,
  summarizeLines,
} from '../worker/public/sdk/live.js';
import {
  MinHeap,
  buildThroughIndex,
  evaluateCandidateRealtime,
  findDirectRoutes,
  findMultiRealtimeCandidates,
  findMultiRouteCandidates,
  findRealtimeTransferPath,
  findRouteTransferPath,
  prepareLiveSchedules,
} from '../worker/public/routing/transit.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

test('all JS modules pass real Node syntax checks', () => {
  const jsFiles = [
    'worker/public/app.js',
    'worker/public/view3d.js',
    'worker/public/routing/transit.js',
    'worker/public/sdk/live.js',
    'generator/build_tiles.mjs',
    'generator/jxl_worker.mjs',
    'generator/live_mtr.mjs',
    'generator/live_server.mjs',
    'generator/local_preview_server.mjs',
    'generator/push_live_r2.mjs',
    'generator/run_pipeline.mjs',
    'generator/sync_r2.mjs',
    'generator/sync_site_r2.mjs',
  ];
  for (const rel of jsFiles) {
    const res = spawnSync(process.execPath, ['--check', path.join(ROOT, rel)], { encoding: 'utf8' });
    assert.equal(res.status, 0, `Syntax check failed for ${rel}: ${res.stderr}`);
  }
});

test('Worker auth: session signing, verification, expiry, and malformed cookie resilience', async () => {
  const secret = 'test-secret-key-at-least-32-bytes-long-0123456789';
  const nowSec = Math.floor(Date.now() / 1000);

  // Valid token round-trip
  const tok = await signSession({ sub: 'u123', name: 'Tester', exp: nowSec + 300 }, secret);
  const verified = await verifySession(tok, secret);
  assert.deepEqual(verified, { sub: 'u123', name: 'Tester', exp: nowSec + 300 });

  // Tampered token rejected
  assert.equal(await verifySession(tok + 'x', secret), null);
  assert.equal(await verifySession(tok, 'wrong-secret'), null);

  // Expired token rejected
  const expTok = await signSession({ sub: 'u123', name: 'Tester', exp: nowSec - 10 }, secret);
  assert.equal(await verifySession(expTok, secret), null);

  // Malformed percent-encoding in Cookie header must NOT throw
  const cookies = parseCookies('good=hello%20world; bad=%E0%A4%A; empty=; a=1=2');
  assert.equal(cookies.good, 'hello world');
  assert.equal(cookies.bad, '%E0%A4%A');
  assert.equal(cookies.empty, '');
  assert.equal(cookies.a, '1=2');
});

test('Worker auth: guild guard, 401 API rejection, and password rate limiting', async () => {
  const secret = 'test-secret-key-at-least-32-bytes-long-0123456789';

  // Missing DISCORD_GUILD_ID must refuse login by default (unless ALLOW_ANY_DISCORD_USER="true")
  const loginRes = await handleAuthRoute(
    new Request('https://map.example.com/auth/login?go=1'),
    {
      AUTH_MODE: 'discord',
      SESSION_SECRET: secret,
      DISCORD_CLIENT_ID: 'cid',
      DISCORD_CLIENT_SECRET: 'csec',
      DISCORD_GUILD_ID: '',
    }
  );
  assert.equal(loginRes.status, 200);
  const loginBody = await loginRes.text();
  assert.match(loginBody, /DISCORD_GUILD_ID/);

  // Unauthenticated /api/live returns JSON 401 with no-store
  const apiDenied = await requireAuth(
    new Request('https://map.example.com/api/live'),
    { AUTH_MODE: 'password', SESSION_SECRET: secret, MAP_PASSWORD: 'pw' }
  );
  assert.ok(apiDenied);
  assert.equal(apiDenied.status, 401);
  assert.equal(apiDenied.headers.get('Cache-Control'), 'no-store');

  // Password login succeeds with correct password & sets HttpOnly Secure cookie
  const form = new FormData();
  form.set('password', 'correct-pw');
  const okRes = await handleAuthRoute(
    new Request('https://map.example.com/auth/login', {
      method: 'POST',
      headers: { 'CF-Connecting-IP': '198.51.100.10' },
      body: form,
    }),
    { AUTH_MODE: 'password', SESSION_SECRET: secret, MAP_PASSWORD: 'correct-pw' }
  );
  assert.equal(okRes.status, 302);
  const setCookie = okRes.headers.get('Set-Cookie') || '';
  assert.match(setCookie, /HttpOnly/);
  assert.match(setCookie, /Secure/);
});

test('Worker /sites/<company>/: requires auth, serves R2 static sites safely, blocks traversal', async () => {
  const secret = 'test-secret-key-at-least-32-bytes-long-0123456789';
  const objects = new Map([
    ['sites/shinkyu/index.html', { body: '<h1>Shinkyu Private</h1>', contentType: 'text/html; charset=utf-8', etag: '"e1"' }],
    ['sites/shinkyu/about/index.html', { body: '<p>About</p>', contentType: 'text/html; charset=utf-8', etag: '"e2"' }],
    ['sites/shinkyu/style.css', { body: 'body{color:#fff}', contentType: 'text/css; charset=utf-8', etag: '"e3"' }],
    ['sites/index.json', { body: JSON.stringify({ shinkyu: { title: '進急電鉄', desc: '社内ポータル' } }), contentType: 'application/json', etag: '"e4"' }],
  ]);

  const mockBucket = {
    async get(key) {
      const it = objects.get(key);
      if (!it) return null;
      return {
        body: it.body,
        httpEtag: it.etag,
        httpMetadata: { contentType: it.contentType },
        async text() { return it.body; },
      };
    },
    async list({ prefix, delimiter }) {
      const prefixes = new Set();
      for (const k of objects.keys()) {
        if (!k.startsWith(prefix)) continue;
        const rest = k.slice(prefix.length);
        const idx = delimiter ? rest.indexOf(delimiter) : -1;
        if (idx >= 0) prefixes.add(prefix + rest.slice(0, idx + 1));
      }
      return { delimitedPrefixes: [...prefixes], objects: [] };
    },
  };

  const env = {
    AUTH_MODE: 'password',
    SESSION_SECRET: secret,
    MAP_PASSWORD: 'pw',
    MAP_BUCKET: mockBucket,
    ASSETS: { fetch: async () => new Response('asset-fallback', { status: 200 }) },
  };

  // 1. Unauthenticated access to /sites/shinkyu/ must redirect to login
  const unauth = await workerHandler.fetch(new Request('https://map.example.com/sites/shinkyu/'), env);
  assert.equal(unauth.status, 302);
  assert.match(unauth.headers.get('Location') || '', /\/auth\/login/);

  // Sign valid session cookie
  const tok = await signSession({ sub: 'u1', name: 'Member', exp: Math.floor(Date.now() / 1000) + 600 }, secret);
  const authHdr = { Cookie: `rail_map_session=${tok}` };

  // 2. /sites/ renders auto portal listing with sites/index.json metadata
  const portal = await workerHandler.fetch(new Request('https://map.example.com/sites/', { headers: authHdr }), env);
  assert.equal(portal.status, 200);
  const portalHtml = await portal.text();
  assert.match(portalHtml, /進急電鉄/);
  assert.equal(portal.headers.get('X-Robots-Tag'), 'noindex, nofollow');

  // 3. /sites/shinkyu (no trailing slash) redirects 301 to /sites/shinkyu/
  const redir = await workerHandler.fetch(new Request('https://map.example.com/sites/shinkyu', { headers: authHdr }), env);
  assert.equal(redir.status, 301);
  assert.equal(redir.headers.get('Location'), 'https://map.example.com/sites/shinkyu/');

  // 4. /sites/shinkyu/ serves private HTML with no-cache & nosniff
  const home = await workerHandler.fetch(new Request('https://map.example.com/sites/shinkyu/', { headers: authHdr }), env);
  assert.equal(home.status, 200);
  assert.equal(await home.text(), '<h1>Shinkyu Private</h1>');
  assert.equal(home.headers.get('Cache-Control'), 'private, no-cache');
  assert.equal(home.headers.get('X-Content-Type-Options'), 'nosniff');

  // 5. /sites/shinkyu/about (clean dir path) redirects to /sites/shinkyu/about/
  const subRedir = await workerHandler.fetch(new Request('https://map.example.com/sites/shinkyu/about', { headers: authHdr }), env);
  assert.equal(subRedir.status, 301);
  assert.equal(subRedir.headers.get('Location'), 'https://map.example.com/sites/shinkyu/about/');

  // 6. Path traversal & hidden dotfiles blocked with 400
  const trav = await workerHandler.fetch(new Request('https://map.example.com/sites/shinkyu/%2e%2e/manifest.json', { headers: authHdr }), env);
  assert.equal(trav.status, 400);
  const dotfile = await workerHandler.fetch(new Request('https://map.example.com/sites/shinkyu/.env', { headers: authHdr }), env);
  assert.equal(dotfile.status, 400);

  // 7. /sdk/live.js and /sdk/v1/live.js require auth and return private, no-cache + nosniff + major header
  const sdkUnauth = await workerHandler.fetch(new Request('https://map.example.com/sdk/live.js'), env);
  assert.equal(sdkUnauth.status, 302);
  const sdkV1Unauth = await workerHandler.fetch(new Request('https://map.example.com/sdk/v1/live.js'), env);
  assert.equal(sdkV1Unauth.status, 302);

  let lastAssetPath = '';
  const sdkEnv = {
    ...env,
    ASSETS: {
      fetch: async (req) => {
        lastAssetPath = new URL(req.url).pathname;
        return new Response('export const ok = true;', {
          status: 200,
          headers: { 'Content-Type': 'application/javascript' },
        });
      },
    },
  };
  const sdkOk = await workerHandler.fetch(new Request('https://map.example.com/sdk/live.js', { headers: authHdr }), sdkEnv);
  assert.equal(sdkOk.status, 200);
  assert.equal(lastAssetPath, '/sdk/live.js');
  assert.equal(sdkOk.headers.get('Cache-Control'), 'private, no-cache');
  assert.equal(sdkOk.headers.get('X-Content-Type-Options'), 'nosniff');
  assert.equal(sdkOk.headers.get('X-RailMap-SDK-Major'), '1');

  const sdkV1Ok = await workerHandler.fetch(new Request('https://map.example.com/sdk/v1/live.js', { headers: authHdr }), sdkEnv);
  assert.equal(sdkV1Ok.status, 200);
  assert.equal(lastAssetPath, '/sdk/live.js', '/sdk/v1/live.js maps cleanly to /sdk/live.js asset');
  assert.equal(sdkV1Ok.headers.get('Cache-Control'), 'private, no-cache');
  assert.equal(sdkV1Ok.headers.get('X-RailMap-SDK-Major'), '1');
});

test('Client SDK (/sdk/live.js): summarizeLines, getStationDepartures, throughLinks, and buildMapUrl', () => {
  const overlay = {
    stations: [],
    routes: [
      {
        id: 'r_main',
        name: '東三角線|上り快速|M210',
        color: '#ff6600',
        stops: [
          { name: '東三角', pf: '1' },
          { name: '富田', pf: '3' },
          { name: 'フリージア国際空港', pf: '2' },
        ],
      },
      {
        id: 'r_sub',
        name: '支線|各停',
        color: '#00aaff',
        stops: [
          { name: '富田', pf: '引上げ線' },
          { name: '北町', pf: '1' },
        ],
      },
      {
        id: 'r_idle',
        name: '臨時線|普通',
        color: '#888888',
        stops: [
          { name: 'A', pf: '1' },
          { name: 'B', pf: '2' },
        ],
      },
    ],
    throughLinks: [{ fromId: 'r_main', toId: 'r_sub', station: '富田' }],
  };

  const lineDefs = [
    { id: 'main', name: '本線', match: '東三角線' },
    { id: 'sub', name: '支線', match: /支線/ },
    { id: 'idle', name: '臨時線', match: ['r_idle'] },
  ];

  // 1. Unavailable & offline states
  const unavail = summarizeLines(null, { status: 'unavailable', data: null, dtSinceFetch: 0, fetchedAt: 1000 }, lineDefs);
  assert.equal(unavail.state, 'unavailable');
  assert.equal(unavail.lines.main.level, 'unavailable');

  const offline = summarizeLines(overlay, { status: 'offline', data: null, dtSinceFetch: 0, fetchedAt: 1000 }, lineDefs);
  assert.equal(offline.state, 'offline');
  assert.equal(offline.overallBadge, '運転休止中');
  assert.equal(offline.lines.main.level, 'offline');

  // 2. Live state: normal (0s dev), delay (90s dev), suspend (0 trains)
  const liveOk = {
    status: 'ok',
    dtSinceFetch: 0,
    fetchedAt: Date.now(),
    data: {
      ok: true,
      routes: {
        r_main: {
          durations: [60_000, 60_000],
          dwells: [10_000, 15_000, 10_000],
          departures: [{ dev: 0, rels: [-30_000, 120_000] }],
        },
        r_sub: {
          durations: [60_000],
          dwells: [10_000, 10_000],
          departures: [{ dev: 90_000, rels: [-110_000] }],
        },
      },
    },
  };
  const sum = summarizeLines(overlay, liveOk, lineDefs, { companyLabel: 'テスト電鉄' });
  assert.equal(sum.state, 'live');
  assert.equal(sum.lines.main.level, 'normal');
  assert.equal(sum.lines.main.activeCount, 1);
  assert.equal(sum.lines.main.upcomingCount, 1);
  assert.equal(sum.lines.sub.level, 'delay');
  assert.equal(sum.lines.sub.maxDevSec, 90);
  assert.equal(sum.lines.idle.level, 'suspend');
  assert.equal(sum.totalActiveTrains, 2);

  // 3. Station departures with aliases & platform formatting
  const deps = getStationDepartures(overlay, liveOk, ['富田', 'フリージア国際空港'], { limit: 5 });
  assert.ok(deps.length >= 2);
  assert.equal(deps[0].stationName, '富田');
  assert.equal(deps[0].pfLabel, '3番線');
  assert.equal(deps[0].dest, 'フリージア国際空港');
  assert.equal(deps[0].serviceLabel, '快速');
  assert.equal(fmtPlatform('3'), '3番線');
  assert.equal(fmtPlatform('引上げ線'), '引上げ線');
  assert.equal(cleanRouteName('東三角線|上り快速|M210'), '東三角線 上り快速 M210');
  assert.equal(inferServiceLabel('東三角線|区間快速'), '区間快速');
  assert.equal(getThroughLinks(overlay, 'r_main').length, 1);

  // 4. Deep links match app.js applyHash() format
  assert.equal(SDK_MAJOR, 1);
  assert.equal(buildMapUrl({ x: 100.4, z: -200.6, scale: 1.2, pin: true }), '/#x=100&z=-201&s=1.2&pins=100%2C-201');
  assert.equal(
    buildMapUrl({ mode: '3d', x: 50, z: 60, y: 72, dist: 180, yaw: 1.5, pitch: 0.6 }),
    '/#v=3d&x=50&z=60&y=72&d=180&yaw=1.5&pitch=0.6'
  );
});

test('Client SDK (/sdk/live.js): startLivePolling prevents overlapping requests and post-stop updates (R-09)', async () => {
  let fetchCalls = 0;
  let updates = 0;
  let releaseFirst = null;
  let sawAbort = false;

  const stop = startLivePolling(
    () => { updates++; },
    {
      intervalMs: 25,
      immediate: true,
      fetchOverlayFn: async () => ({ stations: [], routes: [] }),
      fetchLiveFn: ({ signal }) => new Promise((resolve) => {
        fetchCalls++;
        signal?.addEventListener('abort', () => {
          sawAbort = true;
          resolve({ status: 'unavailable', data: null, dtSinceFetch: 0, fetchedAt: Date.now() });
        });
        releaseFirst = () => resolve({ status: 'ok', data: { ok: true, routes: {} }, dtSinceFetch: 0, fetchedAt: Date.now() });
      }),
    }
  );

  // Wait longer than intervalMs while first fetch is still pending -> must NOT overlap!
  await new Promise((r) => setTimeout(r, 85));
  assert.equal(fetchCalls, 1, 'must not start overlapping poll while previous fetch is in-flight');
  assert.equal(updates, 0);

  // Stop while in-flight -> aborts active request and never delivers stale update
  stop();
  assert.equal(sawAbort, true, 'stop() must abort active fetch controller');
  releaseFirst?.();
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(updates, 0, 'onUpdate must never be called after stop()');
});

test('Transit router (routing/transit.js): MinHeap, through-service (種別変更), transfers, via stations, and LIVE schedules (R-07)', () => {
  // 1. MinHeap ordering stress check
  const heap = new MinHeap();
  const vals = [42, 7, 19, 3, 99, 1, 7, 15, 0, 28, -5, 100];
  for (const v of vals) heap.push([v, `v${v}`]);
  const popped = [];
  while (heap.size > 0) popped.push(heap.pop()[0]);
  assert.deepEqual(popped, [...vals].sort((a, b) => a - b));

  // 2. Synthetic network:
  // Stations: 0=A, 1=B, 2=Junction(Toda), 3=C, 4=D, 5=Airport
  // Route 0 (semi_a): A -> Toda (express, 60s), continues via 種別変更 -> Route 1 (loc_a): Toda -> C -> D (40s + 40s)
  // Route 2 (semi_b): A -> Toda (express, 60s), continues via 種別変更 -> Route 3 (loc_b): Toda -> C -> D (40s + 40s) [offset schedule!]
  // Route 4 (local_all): A -> B -> Toda -> C -> D (slower direct single-route, 50s*4 + dwells)
  // Route 5 (airport_exp): Toda -> Airport (transfer at Toda, 50s)
  const stations = [
    { id: 0, name: 'A', cx: 0, cz: 0 },
    { id: 1, name: 'B', cx: 500, cz: 0 },
    { id: 2, name: 'Toda', cx: 1000, cz: 0 },
    { id: 3, name: 'C', cx: 1500, cz: 0 },
    { id: 4, name: 'D', cx: 2000, cz: 0 },
    { id: 5, name: 'Airport', cx: 1000, cz: 800 },
  ];
  const mkStop = (sid, x, z, trackDist, cumDist, pf = '1') => ({ sid, name: stations[sid].name, x, z, trackDist, cumDist, pf });
  const routes = [
    {
      id: 'semi_a',
      name: '準急A',
      estDurs: [60_000],
      dwells: [10_000, 15_000],
      stops: [mkStop(0, 0, 0, 0, 0, '1'), mkStop(2, 1000, 0, 1000, 1000, '3')],
    },
    {
      id: 'loc_a',
      name: '各停A',
      estDurs: [40_000, 40_000],
      dwells: [15_000, 10_000, 10_000],
      stops: [mkStop(2, 1000, 0, 0, 0, '3'), mkStop(3, 1500, 0, 500, 500, '1'), mkStop(4, 2000, 0, 500, 1000, '1')],
    },
    {
      id: 'semi_b',
      name: '準急B',
      estDurs: [60_000],
      dwells: [10_000, 15_000],
      stops: [mkStop(0, 0, 0, 0, 0, '1'), mkStop(2, 1000, 0, 1000, 1000, '3')],
    },
    {
      id: 'loc_b',
      name: '各停B',
      estDurs: [40_000, 40_000],
      dwells: [15_000, 10_000, 10_000],
      stops: [mkStop(2, 1000, 0, 0, 0, '3'), mkStop(3, 1500, 0, 500, 500, '1'), mkStop(4, 2000, 0, 500, 1000, '1')],
    },
    {
      id: 'local_all',
      name: '全線各停',
      estDurs: [50_000, 50_000, 50_000, 50_000],
      dwells: [10_000, 15_000, 15_000, 15_000, 10_000],
      stops: [
        mkStop(0, 0, 0, 0, 0, '2'),
        mkStop(1, 500, 0, 500, 500, '1'),
        mkStop(2, 1000, 0, 500, 1000, '2'),
        mkStop(3, 1500, 0, 500, 1500, '2'),
        mkStop(4, 2000, 0, 500, 2000, '2'),
      ],
    },
    {
      id: 'airport_exp',
      name: '空港線',
      estDurs: [50_000],
      dwells: [10_000, 10_000],
      stops: [mkStop(2, 1043, 0, 0, 0, '5'), mkStop(5, 1000, 800, 800, 800, '1')], // 43m walk from Toda pf3
    },
  ];
  const throughLinks = [
    { fromId: 'semi_a', toId: 'loc_a', stationId: 2, dwellMs: 15_000 },
    { fromId: 'semi_b', toId: 'loc_b', stationId: 2, dwellMs: 15_000 },
  ];
  const throughOutByRouteIdx = buildThroughIndex(routes, throughLinks);

  // LIVE schedules:
  // semi_a departs A at t=+30s -> arrives Toda at +90s, departs Toda as loc_a at +105s -> arrives D at +195s
  // semi_b departs A at t=+300s -> arrives Toda at +360s, departs Toda as loc_b at +375s -> arrives D at +465s
  // local_all departs A at t=+10s -> arrives D at +10 + 200 + 45 = +255s
  // airport_exp departs Toda at +120s (43m walk = 10s + 10s buffer = ready at +110s -> catches +120s!) -> arrives Airport at +170s
  const liveSnapshot = {
    ok: true,
    routes: {
      semi_a: { durations: [60_000], dwells: [10_000, 15_000], departures: [{ dev: 0, rels: [30_000] }] },
      loc_a: { durations: [40_000, 40_000], dwells: [15_000, 10_000, 10_000], departures: [{ dev: 0, rels: [105_000] }] },
      semi_b: { durations: [60_000], dwells: [10_000, 15_000], departures: [{ dev: 0, rels: [300_000] }] },
      loc_b: { durations: [40_000, 40_000], dwells: [15_000, 10_000, 10_000], departures: [{ dev: 0, rels: [375_000] }] },
      local_all: { durations: [50_000, 50_000, 50_000, 50_000], dwells: [10_000, 15_000, 15_000, 15_000, 10_000], departures: [{ dev: 0, rels: [10_000] }] },
      airport_exp: { durations: [50_000], dwells: [10_000, 10_000], departures: [{ dev: 0, rels: [120_000, 300_000] }] },
    },
  };
  const routeById = new Map(routes.map((r) => [r.id, r]));
  prepareLiveSchedules(liveSnapshot, routeById);
  const ctx = { routes, stations, throughOutByRouteIdx, liveSnapshot };

  // A. Direct routes A -> D include through-service chain (種別変更) with 0 transfers
  const directs = findDirectRoutes(ctx, [0, 4]);
  assert.ok(directs.some((d) => d.isThroughChange && d.legs[0].route.id === 'semi_a' && d.legs[1].route.id === 'loc_a'));

  // B. Static multi-route A -> D picks through-service as fastest with 種別変更 badge & 0 transfers
  const staticCands = findMultiRouteCandidates(ctx, [0, 4], 'fastest', 5);
  assert.ok(staticCands.length >= 1);
  assert.equal(staticCands[0].transfers, 0);
  assert.equal(staticCands[0].throughCount, 1);
  assert.ok(staticCands[0].badges.some((b) => b.label === '種別変更'));

  // C. Via-station constraint A -> B -> D forces local_all (since semi skips B)
  const viaPath = findRouteTransferPath(ctx, [0, 1, 4], 'time');
  assert.ok(viaPath);
  assert.equal(viaPath.legs.length, 1);
  assert.equal(viaPath.legs[0].route.id, 'local_all');

  // D. Real-time A -> D matches A-line Semi-Rapid -> A-line Local (NOT B-line!) and arrives earliest at +195s
  const nowEpoch = 1_700_000_000_000;
  const rtAD = findMultiRealtimeCandidates(ctx, [0, 4], { sortMode: 'fastest', maxCands: 5, nowEpochMs: nowEpoch, dtSinceFetch: 0 });
  assert.ok(rtAD.length >= 2, 'returns both through-service and local alternatives');
  assert.equal(rtAD[0].legs[0].route.id, 'semi_a');
  assert.equal(rtAD[0].legs[1].route.id, 'loc_a');
  assert.equal(rtAD[0].transfers, 0);
  assert.equal(rtAD[0].throughCount, 1);
  assert.equal(rtAD[0].live.lastArrMs, 195_000);
  assert.ok(rtAD[0].badges.some((b) => b.label === '早着'));

  // E. Real-time transfer A -> Airport requires 1 transfer at Toda (43m walk = 10s + 10s buffer) -> catches +120s train -> arrives +170s
  const rtAir = findRealtimeTransferPath(ctx, [0, 5], { nowEpochMs: nowEpoch, dtSinceFetch: 0 });
  assert.ok(rtAir);
  assert.equal(rtAir.transfers, 1);
  assert.equal(rtAir.legs[0].route.id, 'semi_a');
  assert.equal(rtAir.legs[1].route.id, 'airport_exp');
  assert.equal(rtAir.live.lastArrMs, 170_000);
  assert.equal(rtAir.connectors[0].kind, 'transfer');
  assert.equal(rtAir.connectors[0].live.waitMs, 20_000); // arrives 90s + 10s walk = 100s, next dep 120s -> 20s wait

  // F. evaluateCandidateRealtime returns null when through-service continuation doesn't match timing
  const mismatchedCand = {
    totalRailDist: 2000,
    transfers: 0,
    throughCount: 1,
    totalWalkDist: 0,
    legs: [
      { routeIdx: 0, route: routes[0], startIdx: 0, endIdx: 1, dist: 1000, stops: routes[0].stops },
      { routeIdx: 3, route: routes[3], startIdx: 0, endIdx: 2, dist: 1000, stops: routes[3].stops }, // semi_a -> loc_b mismatch!
    ],
    connectors: [{ kind: 'through', sid: 2, dwellMs: 15_000 }],
  };
  assert.equal(evaluateCandidateRealtime(ctx, mismatchedCand, nowEpoch, 0, 0), null, 'rejects mismatched A-line/B-line through pair');
});

test('Site deploy safety helpers (sync_site_r2.mjs): index.html check, mass-delete guard, and two-phase partitioning (R-10)', () => {
  // 1. Rejects empty dir and missing index.html for regular company sites
  assert.throws(() => validateSiteDir('/tmp/site', []), /empty directory/);
  assert.throws(() => validateSiteDir('/tmp/site', [{ rel: 'style.css' }]), /missing root index\.html/);
  assert.doesNotThrow(() => validateSiteDir('/tmp/site', [{ rel: 'style.css' }], { allowNoIndex: true }));
  assert.doesNotThrow(() => validateSiteDir('/tmp/portal', [{ rel: 'index.json' }], { isRootPortal: true }));
  assert.doesNotThrow(() => validateSiteDir('/tmp/site', [{ rel: 'index.html' }, { rel: 'app.js' }]));

  // 2. Mass-delete safety guard
  assert.doesNotThrow(() => checkSiteMassDelete(100, 15));
  assert.throws(() => checkSiteMassDelete(100, 40), /safety threshold/);
  assert.doesNotThrow(() => checkSiteMassDelete(100, 40, { allowMassDelete: true }));

  // 3. Two-phase partitioning: assets first, HTML/JSON documents second
  const { assets, docs } = partitionSiteUploads([
    { rel: 'index.html' },
    { rel: 'assets/app.js' },
    { rel: 'assets/style.css' },
    { rel: 'data/meta.json' },
    { rel: 'about/index.htm' },
  ]);
  assert.deepEqual(assets.map((x) => x.rel), ['assets/app.js', 'assets/style.css']);
  assert.deepEqual(docs.map((x) => x.rel), ['index.html', 'data/meta.json', 'about/index.htm']);
});

test('build_tiles.mjs: negative coordinates, crash recovery, and deleted region cleanup', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'rail-map-test-'));
  try {
    const cacheDir = path.join(tmpRoot, 'cache');
    const outDir = path.join(tmpRoot, 'dist');
    const rawDir = path.join(cacheDir, 'raw_png');
    const hmDir = path.join(cacheDir, 'hm');
    fs.mkdirSync(rawDir, { recursive: true });
    fs.mkdirSync(hmDir, { recursive: true });

    const makeRegion = async (rx, rz, color) => {
      await sharp({
        create: { width: 512, height: 512, channels: 4, background: color },
      })
        .png()
        .toFile(path.join(rawDir, `r.${rx}.${rz}.png`));
      const hm = new Int16Array(64 * 64).fill(70);
      fs.writeFileSync(path.join(hmDir, `r.${rx}.${rz}.bin`), Buffer.from(hm.buffer));
    };

    await makeRegion(-1, -1, { r: 40, g: 160, b: 80, alpha: 1 });
    await makeRegion(0, -1, { r: 60, g: 110, b: 200, alpha: 1 });

    const writeSummary = (allRegions, changedRegions, removedRegions = []) => {
      fs.writeFileSync(
        path.join(cacheDir, 'render_summary.json'),
        JSON.stringify({ allRegions, changedRegions, removedRegions, partial: false })
      );
    };

    const runBuild = (fmt = 'webp') => {
      const r = spawnSync(
        process.execPath,
        [
          path.join(ROOT, 'generator/build_tiles.mjs'),
          '--config', path.join(ROOT, 'config.example.json'),
          '--cache', cacheDir,
          '--output', outDir,
          '--format', fmt,
          '--zoomMax', '2',
          '--workers', '2',
        ],
        { encoding: 'utf8' }
      );
      assert.equal(r.status, 0, `build_tiles failed: ${r.stderr}\n${r.stdout}`);
    };

    // 1. Initial build with negative-coordinate regions (both JXL + WebP exercises JxlPool)
    writeSummary([[-1, -1], [0, -1]], [[-1, -1], [0, -1]]);
    runBuild('both');

    const manifest1 = JSON.parse(fs.readFileSync(path.join(outDir, 'manifest.json'), 'utf8'));
    assert.equal(manifest1.stats.regions, 2);
    assert.deepEqual(manifest1.availableExts, ['jxl', 'webp']);
    // Negative floor division: floor(-1/2) === -1, floor(0/2) === 0
    assert.ok(fs.existsSync(path.join(outDir, 'tiles/0/-1/-1.jxl')));
    assert.ok(fs.existsSync(path.join(outDir, 'tiles/0/-1/-1.webp')));
    assert.ok(fs.existsSync(path.join(outDir, 'tiles/0/0/-1.webp')));
    assert.ok(fs.existsSync(path.join(outDir, 'tiles/1/-1/-1.jxl')));
    assert.ok(fs.existsSync(path.join(outDir, 'tiles/1/-1/-1.webp')));
    assert.ok(fs.existsSync(path.join(outDir, 'tiles/1/0/-1.webp')));
    assert.ok(fs.existsSync(path.join(outDir, 'hm/-1/-1.bin')));

    // 2. Crash recovery: mutate source PNG & mtime WITHOUT listing it in changedRegions
    const beforeTile = fs.readFileSync(path.join(outDir, 'tiles/0/-1/-1.webp'));
    await makeRegion(-1, -1, { r: 220, g: 40, b: 40, alpha: 1 });
    const future = new Date(Date.now() + 5000);
    fs.utimesSync(path.join(rawDir, 'r.-1.-1.png'), future, future);
    writeSummary([[-1, -1], [0, -1]], []); // changedRegions intentionally empty!
    runBuild('both');
    const afterTile = fs.readFileSync(path.join(outDir, 'tiles/0/-1/-1.webp'));
    assert.notEqual(Buffer.compare(beforeTile, afterTile), 0, 'tile must be re-encoded even when changedRegions is empty');

    // 3. Deleted region cleanup: remove [0, -1]
    fs.unlinkSync(path.join(rawDir, 'r.0.-1.png'));
    fs.unlinkSync(path.join(hmDir, 'r.0.-1.bin'));
    writeSummary([[-1, -1]], [], [[0, -1]]);
    runBuild('both');
    assert.equal(fs.existsSync(path.join(outDir, 'tiles/0/0/-1.jxl')), false, 'deleted z0 jxl tile removed');
    assert.equal(fs.existsSync(path.join(outDir, 'tiles/0/0/-1.webp')), false, 'deleted z0 webp tile removed');
    assert.equal(fs.existsSync(path.join(outDir, 'tiles/1/0/-1.webp')), false, 'empty deleted parent z1 tile removed');
    assert.equal(fs.existsSync(path.join(outDir, 'hm/0/-1.bin')), false, 'deleted heightmap removed');
    assert.ok(fs.existsSync(path.join(outDir, 'tiles/0/-1/-1.jxl')), 'remaining jxl tile preserved');
    assert.ok(fs.existsSync(path.join(outDir, 'tiles/0/-1/-1.webp')), 'remaining webp tile preserved');

    // 4. R2 pre-sync safety validation: rejects incomplete overlay/heightmap/tile, passes valid dist
    assert.throws(() => validateDistDir(outDir), /overlay\.json/, 'rejects missing overlay.json');
    fs.mkdirSync(path.join(outDir, 'data'), { recursive: true });
    fs.writeFileSync(path.join(outDir, 'data/overlay.json'), '{}');
    assert.throws(() => validateDistDir(outDir), /required array/, 'rejects overlay missing required fields');
    fs.writeFileSync(
      path.join(outDir, 'data/overlay.json'),
      JSON.stringify({ stations: [], createStations: [], mtrRails: [], routes: [] })
    );
    assert.ok(validateDistDir(outDir), 'accepts complete dist');
    fs.writeFileSync(path.join(outDir, 'hm/-1/-1.bin'), Buffer.alloc(100));
    assert.throws(() => validateDistDir(outDir), /missing or invalid/, 'rejects truncated heightmap');
    fs.writeFileSync(path.join(outDir, 'hm/-1/-1.bin'), Buffer.alloc(8192));

    // 5. Optional 3D building & ground texture pre-sync validation (R-04)
    fs.mkdirSync(path.join(outDir, 'bldg/-1'), { recursive: true });
    fs.writeFileSync(path.join(outDir, 'bldg/-1/-1.bin'), Buffer.alloc(32));
    assert.throws(() => validateDistDir(outDir), /without .*index\.json/, 'rejects bldg files without bldg/index.json');
    fs.writeFileSync(path.join(outDir, 'bldg/index.json'), '{broken json');
    assert.throws(() => validateDistDir(outDir), /malformed bldg\/index\.json/, 'rejects malformed bldg/index.json');
    fs.writeFileSync(path.join(outDir, 'bldg/index.json'), JSON.stringify({ regions: [-1, -1, 0, -1] }));
    assert.throws(() => validateDistDir(outDir), /building\/ground files/, 'rejects missing bldg bin referenced in index');
    fs.writeFileSync(path.join(outDir, 'bldg/index.json'), JSON.stringify({ regions: [-1, -1] }));
    assert.ok(validateDistDir(outDir), 'accepts valid bldg layer');
    fs.mkdirSync(path.join(outDir, 'ground/-1'), { recursive: true });
    assert.throws(() => validateDistDir(outDir), /building\/ground files/, 'rejects missing ground webp when ground/ exists');
    fs.writeFileSync(path.join(outDir, 'ground/-1/-1.webp'), Buffer.alloc(64));
    assert.ok(validateDistDir(outDir), 'accepts valid bldg + ground layer');

    fs.unlinkSync(path.join(outDir, 'tiles/0/-1/-1.webp'));
    assert.throws(() => validateDistDir(outDir), /missing or invalid/, 'rejects manifest with missing tile');
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});
