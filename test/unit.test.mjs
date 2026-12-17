import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';
import sharp from 'sharp';

import {
  handleAuthRoute,
  parseCookies,
  requireAuth,
  signSession,
  verifySession,
} from '../worker/src/auth.ts';
import workerHandler from '../worker/src/index.ts';
import {
  checkMissingOptionalLayers,
  checkNetworkShrinkage,
  collectManifestFiles,
  validateDistDir,
  validateNetworkData,
} from '../generator/sync_r2.mjs';
import { RailMap3D } from '../worker/public/view3d.js';
import {
  DEFAULT_LIVE_STALE_MS,
  assignFrameTrainUids,
  computeLiveSnapshotAnchor,
  deriveTrainStateAtDist,
  evaluateLiveFreshness,
  inferTrainServiceType,
  makeLiveTrainUid,
  TrainVisualSmoother,
} from '../worker/public/routing/live-sync.js';
import {
  buildPiecewiseKinematicsProfile,
  buildRouteTrackFromNetwork,
  evalPiecewiseKinematics,
  evalPiecewiseKinematicsAtDist,
  sampleStoppedTrainOnNetworkTrack,
  sampleTrainOnNetworkTrack,
  validateDirectedEdgeSpeed,
  validateOverlayNetworkRouteAlignment,
} from '../worker/public/routing/network-track.js';
import {
  checkSiteMassDelete,
  companyMetaKey,
  parseArgs as parseSiteArgs,
  partitionSiteUploads,
  resolveSiteConfig,
  validateSiteDir,
  writeCompanyMeta,
} from '../generator/sync_site_r2.mjs';
import {
  SDK_MAJOR,
  buildMapUrl,
  cleanRouteName,
  extractCompanyNetwork,
  fetchLive,
  fetchNetwork,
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
  getRouteTiming,
  hasLiveTimingRouteConflict,
  prepareLiveSchedules,
  validateLiveRouteCompatibility,
} from '../worker/public/routing/transit.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

test('all JS modules pass real Node syntax checks', () => {
  const jsFiles = [
    'worker/public/app.js',
    'worker/public/view3d.js',
    'worker/public/routing/live-sync.js',
    'worker/public/routing/vehicle-sync.js',
    'worker/public/routing/transit.js',
    'worker/public/routing/data-urls.js',
    'worker/public/routing/data-update.js',
    'worker/public/routing/tile-zoom.js',
    'worker/public/sdk/live.js',
    'generator/bench_cache.mjs',
    'generator/bench_vehicles.mjs',
    'generator/build_tiles.mjs',
    'generator/data_versions.mjs',
    'generator/finalize_manifest.mjs',
    'generator/encode_ground_webp.mjs',
    'generator/jxl_worker.mjs',
    'generator/live_mtr.mjs',
    'generator/live_vehicles.mjs',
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

  // 4. --config site.config.json resolution & dry-run CLI check
  const tmpSite = fs.mkdtempSync(path.join(os.tmpdir(), 'rail-map-site-cfg-'));
  try {
    fs.mkdirSync(path.join(tmpSite, 'site'), { recursive: true });
    fs.writeFileSync(path.join(tmpSite, 'site/index.html'), '<h1>Test</h1>');
    const cfgFile = path.join(tmpSite, 'site.config.json');
    fs.writeFileSync(cfgFile, JSON.stringify({ company: 'test-rail', title: 'テスト鉄道', description: '説明', sourceDir: 'site' }));
    const resolved = resolveSiteConfig(parseSiteArgs(['--config', cfgFile]), {});
    assert.equal(resolved.company, 'test-rail');
    assert.equal(resolved.title, 'テスト鉄道');
    assert.equal(resolved.srcDir, path.join(tmpSite, 'site'));

    const dry = spawnSync(process.execPath, [path.join(ROOT, 'generator/sync_site_r2.mjs'), '--config', cfgFile, '--dry-run'], {
      encoding: 'utf8',
      env: { PATH: process.env.PATH || '' },
    });
    assert.equal(dry.status, 0, `sync_site_r2 --dry-run failed: ${dry.stderr}\n${dry.stdout}`);
    assert.match(dry.stdout, /DRY-RUN.*company=test-rail/);
  } finally {
    fs.rmSync(tmpSite, { recursive: true, force: true });
  }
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

    // 5b. Entire ground/ layer disappearance guard (R-04)
    fs.writeFileSync(path.join(outDir, 'bldg/index.json'), JSON.stringify({ regions: [-1, -1], hasGround: true }));
    fs.rmSync(path.join(outDir, 'ground'), { recursive: true, force: true });
    assert.throws(() => validateDistDir(outDir), /hasGround=true/, 'rejects missing ground/ when bldg/index.json declares hasGround=true');
    fs.writeFileSync(path.join(outDir, 'bldg/index.json'), JSON.stringify({ regions: [-1, -1] }));

    const prevWithGround = { 'bldg/index.json': { hash: 'a' }, 'ground/-1/-1.webp': { hash: 'b' } };
    assert.throws(
      () => checkMissingOptionalLayers(prevWithGround, new Set(['bldg/index.json']), ''),
      /natural ground texture layer/,
      'rejects silent disappearance of entire ground/ layer compared to prevScope'
    );
    assert.doesNotThrow(
      () => checkMissingOptionalLayers(prevWithGround, new Set(['bldg/index.json']), '', { allowMassDelete: true }),
      'allows intentional ground/ disable with --allow-mass-delete'
    );
    assert.doesNotThrow(
      () => checkMissingOptionalLayers(prevWithGround, new Set(['bldg/index.json', 'ground/-1/-1.webp']), ''),
      'accepts intact ground/ layer'
    );

    fs.unlinkSync(path.join(outDir, 'tiles/0/-1/-1.webp'));
    assert.throws(() => validateDistDir(outDir), /missing or invalid/, 'rejects manifest with missing tile');
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});
test('3D building GPU cache budget: nearest-priority eviction, thrash prevention, and full release on close (R-05)', () => {
  const deleted = [];
  const mockView = Object.create(RailMap3D.prototype);
  mockView.gl = { deleteBuffer: (b) => deleted.push(b) };
  mockView.targetX = 256; // region (0, 0)
  mockView.targetZ = 256;
  mockView.maxBldgRegions = 48;
  mockView.maxBldgBytes = 100; // 100-byte synthetic budget
  mockView.bldgBytes = 90;
  mockView._bldgInflight = new Set();
  mockView.bldgCache = new Map([
    ['0,0', { state: 'ready', opaqueVbo: 'vbo_center', glassVbo: null, bytes: 50, ts: 10 }],
    ['1,0', { state: 'ready', opaqueVbo: 'vbo_near', glassVbo: null, bytes: 40, ts: 20 }],
  ]);

  // Requesting a far region (2,0) needing 30 bytes (targetBytes=70) with minEvictDist=2 MUST NOT evict closer (0,0)/(1,0)
  const fitsFar = mockView._evictBldgCache('2,0', 48, 70, 2);
  assert.equal(fitsFar, false, 'must not evict closer visible regions for a farther region');
  assert.equal(mockView.bldgCache.size, 2);
  assert.equal(mockView.bldgBytes, 90);

  // Requesting a closer region (0,0) needing 60 bytes (targetBytes=40) with minEvictDist=0 evicts farther (1,0)
  const fitsNear = mockView._evictBldgCache('0,0', 48, 50, 0);
  assert.equal(fitsNear, true);
  assert.equal(mockView.bldgCache.has('1,0'), false);
  assert.equal(mockView.bldgBytes, 50);
  assert.deepEqual(deleted, ['vbo_near']);

  // Closing 3D mode releases all remaining VBOs and resets bldgBytes to 0
  mockView._clearBldgCache();
  assert.equal(mockView.bldgCache.size, 0);
  assert.equal(mockView.bldgBytes, 0);
  assert.deepEqual(deleted, ['vbo_near', 'vbo_center']);
});

test('3D building fetch retry: auto-recovers staggered visible errors, ignores offscreen/budget/oversize, pauses in hidden tab, cleans up on close (P3-01)', async () => {
  const mockView = Object.create(RailMap3D.prototype);
  mockView.gl = { deleteBuffer: () => {} };
  mockView.active = true;
  mockView.targetX = 256; // region (0, 0)
  mockView.targetZ = 256;
  mockView.dist = 650; // rad = 1 -> visible [-1..1, -1..1]
  mockView.bldgBytes = 0;
  mockView._bldgInflight = new Set();
  mockView._bldgRetryTimer = 0;
  mockView._bldgRetryAt = Infinity;
  let renders = 0;
  mockView.scheduleRender = () => { renders++; };

  const t0 = performance.now();
  mockView.bldgCache = new Map([
    ['0,0', { state: 'err', retryAt: t0 + 30 }],          // visible, due first
    ['1,0', { state: 'err', retryAt: t0 + 210 }],         // visible, due second (staggered)
    ['5,5', { state: 'err', retryAt: t0 + 10 }],          // offscreen -> must NOT trigger render
    ['-1,0', { state: 'budget', retryAt: 0, budgetCam: '0,0,1' }],   // GPU budget skip -> must NOT be retried
    ['0,-1', { state: 'oversize', retryAt: 0 }],          // oversize -> must NOT be retried
  ]);

  // 1. Only offscreen error alone must NOT schedule a timer
  const offOnly = Object.create(RailMap3D.prototype);
  offOnly.active = true;
  offOnly.targetX = 256;
  offOnly.targetZ = 256;
  offOnly.dist = 650;
  offOnly._bldgRetryTimer = 0;
  offOnly._bldgRetryAt = Infinity;
  offOnly.bldgCache = new Map([['5,5', { state: 'err', retryAt: t0 + 10 }]]);
  offOnly._scheduleBldgRetry();
  assert.equal(offOnly._bldgRetryTimer, 0, 'offscreen err must not arm a retry timer');

  // 2. Hidden tab must NOT arm a retry timer
  const prevDoc = globalThis.document;
  globalThis.document = { hidden: true };
  try {
    mockView._scheduleBldgRetry();
    assert.equal(mockView._bldgRetryTimer, 0, 'hidden tab must not schedule retry timer');
  } finally {
    if (prevDoc === undefined) delete globalThis.document;
    else globalThis.document = prevDoc;
  }

  // 3. Visible staggered errors recover sequentially and leave budget/oversize untouched
  mockView._scheduleBldgRetry();
  assert.ok(mockView._bldgRetryTimer, 'visible err must arm retry timer');
  await new Promise((r) => setTimeout(r, 175));
  assert.equal(mockView.bldgCache.has('0,0'), false, 'first visible err cleared after retryAt');
  assert.equal(mockView.bldgCache.has('1,0'), true, 'second staggered err still waiting');
  assert.equal(renders, 1, 'scheduleRender triggered once for first visible recovery');
  assert.equal(mockView.bldgCache.get('-1,0')?.state, 'budget', 'budget state preserved');
  assert.equal(mockView.bldgCache.get('0,-1')?.state, 'oversize', 'oversize state preserved');

  await new Promise((r) => setTimeout(r, 220));
  assert.equal(mockView.bldgCache.has('1,0'), false, 'second staggered err cleared after retryAt');
  assert.equal(renders, 2, 'scheduleRender triggered again for second staggered recovery');
  assert.equal(mockView._bldgRetryTimer, 0, 'no dangling timer once visible errors are cleared');

  // 4. _clearBldgCache cancels pending timer on 3D close
  mockView.bldgCache.set('0,0', { state: 'err', retryAt: performance.now() + 5000 });
  mockView._scheduleBldgRetry();
  assert.ok(mockView._bldgRetryTimer);
  mockView._clearBldgCache();
  assert.equal(mockView._bldgRetryTimer, 0, 'close must clear retry timer');
  assert.equal(mockView._bldgRetryAt, Infinity);
});

test('Company portal metadata (P2-01): concurrent independent writes, error safety, and Worker portal fallback/isolation', async () => {
  // 1. Concurrent writeCompanyMeta writes independent keys without clobbering
  const stored = new Map();
  const mockS3 = {
    async send(cmd) {
      const { Key, Body } = cmd.input;
      if (Key.includes('failco')) throw new Error('AccessDenied');
      await new Promise((r) => setTimeout(r, Key.includes('shinkyu') ? 20 : 5));
      stored.set(Key, JSON.parse(Buffer.from(Body).toString('utf8')));
      return {};
    },
  };

  await Promise.all([
    writeCompanyMeta(mockS3, 'rail-map-sites', 'sites', 'shinkyu', { title: '進急電鉄', description: '本線・空港線' }),
    writeCompanyMeta(mockS3, 'rail-map-sites', 'sites', 'wasabi', { title: 'わさび鉄道', description: '地方路線' }),
  ]);
  assert.equal(stored.get(companyMetaKey('sites', 'shinkyu'))?.title, '進急電鉄');
  assert.equal(stored.get(companyMetaKey('sites', 'wasabi'))?.title, 'わさび鉄道');

  // 2. Auth/network error propagates loudly and NEVER corrupts other companies' metadata
  await assert.rejects(
    () => writeCompanyMeta(mockS3, 'rail-map-sites', 'sites', 'failco', { title: '失敗社' }),
    /AccessDenied/
  );
  assert.equal(stored.get(companyMetaKey('sites', 'shinkyu'))?.title, '進急電鉄');
  assert.equal(stored.get(companyMetaKey('sites', 'wasabi'))?.title, 'わさび鉄道');

  // 3. Worker /sites/ prefers sites/_meta/<slug>.json, falls back to legacy sites/index.json,
  //    tolerates malformed per-company JSON, hides _meta from listing, and blocks /sites/_meta/*
  const secret = 'test-secret-key-at-least-32-bytes-long-0123456789';
  const objects = new Map([
    ['sites/shinkyu/index.html', { body: '<h1>Shinkyu</h1>', contentType: 'text/html', etag: '"1"' }],
    ['sites/legacyco/index.html', { body: '<h1>Legacy</h1>', contentType: 'text/html', etag: '"2"' }],
    ['sites/brokenco/index.html', { body: '<h1>Broken</h1>', contentType: 'text/html', etag: '"3"' }],
    ['sites/index.json', { body: JSON.stringify({ shinkyu: { title: '旧進急' }, legacyco: { title: 'レガシー鉄道', desc: '旧形式' } }), contentType: 'application/json', etag: '"4"' }],
    ['sites/_meta/shinkyu.json', { body: JSON.stringify({ title: '新・進急電鉄', desc: '独立メタデータ' }), contentType: 'application/json', etag: '"5"' }],
    ['sites/_meta/brokenco.json', { body: '{malformed json', contentType: 'application/json', etag: '"6"' }],
  ]);
  const mockBucket = {
    async get(key) {
      const it = objects.get(key);
      if (!it) return null;
      return { body: it.body, httpEtag: it.etag, httpMetadata: { contentType: it.contentType }, async text() { return it.body; } };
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
    SITES_BUCKET: mockBucket,
    ASSETS: { fetch: async () => new Response('ok', { status: 200 }) },
  };
  const tok = await signSession({ sub: 'u1', name: 'Member', exp: Math.floor(Date.now() / 1000) + 600 }, secret);
  const authHdr = { Cookie: `rail_map_session=${tok}` };

  const portal = await workerHandler.fetch(new Request('https://map.example.com/sites/', { headers: authHdr }), env);
  assert.equal(portal.status, 200);
  const html = await portal.text();
  assert.match(html, /新・進急電鉄/, 'per-company _meta overrides legacy index.json');
  assert.match(html, /レガシー鉄道/, 'falls back to legacy index.json when _meta is absent');
  assert.match(html, /\/sites\/brokenco\//, 'broken _meta does not break portal rendering');
  assert.doesNotMatch(html, /\/sites\/_meta\//, '_meta directory is never listed as a company');

  const metaBlocked = await workerHandler.fetch(new Request('https://map.example.com/sites/_meta/shinkyu.json', { headers: authHdr }), env);
  assert.equal(metaBlocked.status, 400, 'direct access to /sites/_meta/* is rejected');
});

test('3D terrain 65x65 stitching: seamless region edges/corners and async neighbor restitch', () => {
  const uploaded = new Map();
  const mockView = Object.create(RailMap3D.prototype);
  let nextId = 1;
  mockView.gl = {
    ARRAY_BUFFER: 1,
    STATIC_DRAW: 2,
    createBuffer: () => `vbo_${nextId++}`,
    bindBuffer: (_t, b) => { mockView._bound = b; },
    bufferData: (_t, data) => { uploaded.set(mockView._bound, new Float32Array(data)); },
  };
  const mkHm = (base, sx, sz) => {
    const a = new Int16Array(64 * 64);
    for (let z = 0; z < 64; z++) {
      for (let x = 0; x < 64; x++) {
        a[z * 64 + x] = base + x * sx + z * sz;
      }
    }
    return a;
  };
  mockView.terrainCache = new Map();
  const loadRegion = (rx, rz, hm) => {
    const entry = { state: 'ready', hm, vbo: null };
    mockView.terrainCache.set(`${rx},${rz}`, entry);
    mockView._uploadTerrainVbo(rx, rz, entry);
    mockView._restitchTerrainNeighbors(rx, rz);
    return entry;
  };

  // Load 4 adjacent regions in arbitrary order with sharp height contrasts across borders
  const e00 = loadRegion(0, 0, mkHm(64, 1, 0));
  const e11 = loadRegion(1, 1, mkHm(130, -1, 1));
  const e10 = loadRegion(1, 0, mkHm(110, 0, 1));
  const e01 = loadRegion(0, 1, mkHm(80, 1, -1));

  const v00 = uploaded.get(e00.vbo);
  const v10 = uploaded.get(e10.vbo);
  const v01 = uploaded.get(e01.vbo);
  const v11 = uploaded.get(e11.vbo);
  const vertAt = (buf, gx, gz) => {
    const o = (gz * 65 + gx) * 5;
    return [buf[o], buf[o + 1], buf[o + 2]];
  };

  // East edge of (0,0) must match West edge of (1,0) bit-for-bit across all 65 vertices
  for (let gz = 0; gz <= 64; gz++) {
    assert.deepEqual(vertAt(v00, 64, gz), vertAt(v10, 0, gz), `E/W seam mismatch at gz=${gz}`);
  }
  // South edge of (0,0) must match North edge of (0,1) bit-for-bit across all 65 vertices
  for (let gx = 0; gx <= 64; gx++) {
    assert.deepEqual(vertAt(v00, gx, 64), vertAt(v01, gx, 0), `S/N seam mismatch at gx=${gx}`);
  }
  // 4-way corner (512, 512) must match across all 4 regions bit-for-bit
  const c00 = vertAt(v00, 64, 64);
  assert.deepEqual(vertAt(v10, 0, 64), c00, 'SE/SW corner match');
  assert.deepEqual(vertAt(v01, 64, 0), c00, 'SE/NE corner match');
  assert.deepEqual(vertAt(v11, 0, 0), c00, 'SE/NW corner match');
  assert.equal(c00[0], 512);
  assert.equal(c00[2], 512);

  // Also ensure index.html uses the transferred MCRailwayServer1/rail-map repository URL
  const html = fs.readFileSync(path.join(ROOT, 'worker/public/index.html'), 'utf8');
  assert.doesNotMatch(html, /github\.com\/liquidcatmofu\/rail-map/);
  assert.match(html, /github\.com\/MCRailwayServer1\/rail-map/);
});

test('Live clock sync & anti-rewind train smoother (live-sync.js + /api/live X-Server-Time)', async () => {
  // 1. Worker /api/live includes X-Server-Time header alongside private, no-store
  const secret = 'test-secret-key-at-least-32-bytes-long-0123456789';
  const tok = await signSession({ sub: 'u1', name: 'Member', exp: Math.floor(Date.now() / 1000) + 600 }, secret);
  const env = {
    AUTH_MODE: 'password',
    SESSION_SECRET: secret,
    MAP_PASSWORD: 'pw',
    MAP_BUCKET: { get: async () => null, list: async () => ({ delimitedPrefixes: [], objects: [] }) },
    ASSETS: { fetch: async () => new Response('ok', { status: 200 }) },
  };
  const liveRes = await workerHandler.fetch(new Request('https://map.example.com/api/live', { headers: { Cookie: `rail_map_session=${tok}` } }), env);
  assert.equal(liveRes.status, 200);
  assert.equal(liveRes.headers.get('Cache-Control'), 'private, no-store');
  const srvHdr = Number(liveRes.headers.get('X-Server-Time'));
  assert.ok(Number.isFinite(srvHdr) && srvHdr > 1_700_000_000_000, 'X-Server-Time must be a valid epoch ms');

  // 2. computeLiveSnapshotAnchor uses serverTime + X-Server-Time (immune to PC clock skew & fetchedAt cache lag)
  const snap1 = { ok: true, serverTime: 1_700_000_000_000, fetchedAt: 1_700_000_008_000 }; // MTR cached 8s ago!
  const a1 = computeLiveSnapshotAnchor(snap1, null, null, {
    nowPerf: 1000,
    clientNowMs: 1_700_000_040_000, // PC clock skewed +32s ahead!
    serverNowHeaderMs: 1_700_000_008_500, // True NTP server clock = serverTime + 8.5s
    rttMs: 100,
    liveStaleMs: 95_000,
  });
  assert.equal(a1.action, 'replace');
  assert.equal(a1.baseOffsetMs, 8550, 'uses serverNowHeader + rtt/2 - serverTime (ignores +32s PC skew & fetchedAt)');

  // Identical cached serverTime snapshot -> keep existing monotonic anchor (no micro-jump)
  const aSame = computeLiveSnapshotAnchor(
    { ok: true, serverTime: 1_700_000_000_000, fetchedAt: 1_700_000_009_900 },
    snap1,
    a1,
    { nowPerf: 3000, serverNowHeaderMs: 1_700_000_010_000 }
  );
  assert.equal(aSame.action, 'keep_anchor');

  // Older out-of-order cached snapshot -> ignore completely (no rewind)
  const aOlder = computeLiveSnapshotAnchor(
    { ok: true, serverTime: 1_699_999_990_000, fetchedAt: 1_700_000_011_000 },
    snap1,
    a1,
    { nowPerf: 4000, serverNowHeaderMs: 1_700_000_011_000 }
  );
  assert.equal(aOlder.action, 'ignore');

  // 3. TrainVisualSmoother: zero lag in steady cruise, smooth convergence in BOTH directions (B-03 accuracy-first)
  const sm = new TrainVisualSmoother();
  const uid = 'r1:100';
  let t = 1000;
  // Steady cruising at 20 m/s (0.05s = +1.0m per frame) -> exact 0 lag
  sm.beginFrame();
  assert.equal(sm.step(uid, 100, t, 1000), 100);
  sm.endFrame();
  t += 50;
  sm.beginFrame();
  assert.equal(sm.step(uid, 101, t, 1000), 101);
  sm.endFrame();

  // Medium delay correction (-25m, within maxSnapDelta=40): eases smoothly rather than 1-frame teleport, and converges to true raw
  t += 50;
  sm.beginFrame();
  const afterDelay = sm.step(uid, 76, t, 1000);
  sm.endFrame();
  assert.ok(afterDelay > 95 && afterDelay < 101, `small backward shift eases gently without instant teleport (got ${afterDelay})`);

  // Subsequent normal forward motion (76 -> 136 over 3.0s): converges cleanly back to true raw position
  let raw = 76;
  let lastPos = afterDelay;
  for (let i = 0; i < 60; i++) {
    t += 50;
    raw += 1.0; // +20 m/s
    sm.beginFrame();
    lastPos = sm.step(uid, raw, t, 1000);
    sm.endFrame();
  }
  assert.ok(Math.abs(lastPos - raw) < 0.5, `expected convergence back to raw=${raw}, got ${lastPos}`);

  // Forward jump (+30m, within maxSnapDelta=40): absorbs smoothly without 1-frame teleport
  const beforeJump = lastPos;
  t += 50;
  sm.beginFrame();
  const firstStepFwd = sm.step(uid, raw + 30, t, 1000);
  sm.endFrame();
  assert.ok(firstStepFwd < beforeJump + 5, `must ease forward jump instead of teleporting (jumped ${firstStepFwd - beforeJump}m)`);

  // Large discontinuity (>40m, e.g. 50m jump or loop wrap): snaps immediately to preserve spacing & ordering
  t += 50;
  sm.beginFrame();
  assert.equal(sm.step(uid, 600, t, 1000), 600);
  sm.endFrame();
});

test('Incremental 3D building & natural ground pipeline: skip unchanged, mask/MCA change, missing output recovery, --force, and deletion (R-06)', () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'rail-map-r06-'));
  try {
    const worldDir = path.join(tmpRoot, 'world');
    const regionDir = path.join(worldDir, 'region');
    const cacheDir = path.join(tmpRoot, 'cache');
    const outDir = path.join(tmpRoot, 'dist');
    fs.mkdirSync(regionDir, { recursive: true });
    fs.mkdirSync(path.join(outDir, 'data'), { recursive: true });

    // Minimal valid NBT writer for a 1.20.1 chunk with one grass section (Y=3) + one stone_bricks section (Y=4)
    const nbtStr = (s) => {
      const b = Buffer.from(s, 'utf8');
      const h = Buffer.alloc(2);
      h.writeUInt16BE(b.length, 0);
      return Buffer.concat([h, b]);
    };
    const tag = (id, name, payload) => Buffer.concat([Buffer.from([id]), nbtStr(name), payload]);
    const tagInt = (name, v) => { const b = Buffer.alloc(4); b.writeInt32BE(v, 0); return tag(3, name, b); };
    const tagLong = (name, v) => { const b = Buffer.alloc(8); b.writeBigInt64BE(BigInt(v), 0); return tag(4, name, b); };
    const tagByte = (name, v) => tag(1, name, Buffer.from([v & 0xff]));
    const tagStr = (name, s) => tag(8, name, nbtStr(s));
    const tagCompound = (name, parts) => tag(10, name, Buffer.concat([...parts, Buffer.from([0])]));
    const tagList = (name, elemId, items) => {
      const h = Buffer.alloc(5);
      h.writeUInt8(elemId, 0);
      h.writeInt32BE(items.length, 1);
      return tag(9, name, Buffer.concat([h, ...items]));
    };

    const writeSyntheticMca = (rx, rz) => {
      const cx = rx * 32;
      const cz = rz * 32;
      const mkSection = (ySec, blockName) => Buffer.concat([
        tagByte('Y', ySec),
        tagCompound('block_states', [
          tagList('palette', 10, [Buffer.concat([tagStr('Name', blockName), Buffer.from([0])])]),
        ]),
        Buffer.from([0]),
      ]);
      const chunkNbt = tagCompound('', [
        tagInt('xPos', cx),
        tagInt('zPos', cz),
        tagStr('Status', 'minecraft:full'),
        tagLong('InhabitedTime', 500),
        tagList('sections', 10, [mkSection(3, 'minecraft:grass_block'), mkSection(4, 'minecraft:stone_bricks')]),
      ]);
      const compressed = zlib.deflateSync(chunkNbt);
      const header = Buffer.alloc(8192);
      header.writeUInt32BE((2 << 8) | 1, 0); // chunk (0,0) at sector 2, 1 sector
      const body = Buffer.alloc(4096);
      body.writeUInt32BE(compressed.length + 1, 0);
      body.writeUInt8(2, 4); // zlib
      compressed.copy(body, 5);
      fs.writeFileSync(path.join(regionDir, `r.${rx}.${rz}.mca`), Buffer.concat([header, body]));
    };

    writeSyntheticMca(0, 0);
    writeSyntheticMca(1, 0);
    const overlayPath = path.join(outDir, 'data', 'overlay.json');
    fs.writeFileSync(overlayPath, JSON.stringify({ stations: [], createStations: [], mtrRails: [], createRails: [], routes: [] }));

    const runBldg = (extra = []) => {
      const r = spawnSync('python3', [
        path.join(ROOT, 'generator/build_buildings.py'),
        '--world', worldDir, '--overlay', overlayPath, '--cache', cacheDir, '--output', outDir,
        '--min-quads', '1', '--workers', '2', ...extra,
      ], { encoding: 'utf8' });
      assert.equal(r.status, 0, `build_buildings failed: ${r.stderr}\n${r.stdout}`);
      return r.stdout;
    };
    const runGroundPy = (extra = []) => {
      const r = spawnSync('python3', [
        path.join(ROOT, 'generator/build_ground_tex.py'),
        '--world', worldDir, '--cache', cacheDir, '--output', outDir, '--workers', '2', ...extra,
      ], { encoding: 'utf8' });
      assert.equal(r.status, 0, `build_ground_tex failed: ${r.stderr}\n${r.stdout}`);
      return r.stdout;
    };
    const runGroundWebp = (extra = []) => {
      const r = spawnSync(process.execPath, [
        path.join(ROOT, 'generator/encode_ground_webp.mjs'),
        '--cache', cacheDir, '--output', outDir, '--workers', '2', ...extra,
      ], { encoding: 'utf8' });
      assert.equal(r.status, 0, `encode_ground_webp failed: ${r.stderr}\n${r.stdout}`);
      return r.stdout;
    };

    // 1. Initial full build emits both regions
    const out1 = runBldg();
    assert.match(out1, /rebuilt=2, skipped=0/);
    assert.ok(fs.existsSync(path.join(outDir, 'bldg/0/0.bin')));
    assert.ok(fs.existsSync(path.join(outDir, 'bldg/1/0.bin')));
    assert.match(runGroundPy(), /rendered=2, skipped=0/);
    assert.match(runGroundWebp(), /encoded=2, skipped=0/);
    assert.equal(JSON.parse(fs.readFileSync(path.join(outDir, 'bldg/index.json'), 'utf8')).hasGround, true);

    // 2. Unchanged re-run skips everything across all 3 stages
    assert.match(runBldg(), /rebuilt=0, skipped=2/);
    assert.match(runGroundPy(), /rendered=0, skipped=2/);
    assert.match(runGroundWebp(), /encoded=0, skipped=2/);

    // 3. Overlay station mask change in region (0,0) rebuilds ONLY (0,0)
    fs.writeFileSync(overlayPath, JSON.stringify({
      stations: [{ cx: 8, cy: 64, cz: 8 }],
      createStations: [], mtrRails: [], createRails: [], routes: [],
    }));
    assert.match(runBldg(), /rebuilt=1, skipped=1/);

    // 4. Missing output recovery: delete bldg/1/0.bin and ground_png/r.1.0.png -> auto-rebuilt!
    fs.unlinkSync(path.join(outDir, 'bldg/1/0.bin'));
    assert.match(runBldg(), /rebuilt=1, skipped=1/);
    assert.ok(fs.existsSync(path.join(outDir, 'bldg/1/0.bin')));
    fs.unlinkSync(path.join(cacheDir, 'ground_png/r.1.0.png'));
    assert.match(runGroundPy(), /rendered=1, skipped=1/);

    // 5. --force rebuilds all regions
    assert.match(runBldg(['--force']), /rebuilt=2, skipped=0/);
    assert.match(runGroundPy(['--force']), /rendered=2, skipped=0/);
    assert.match(runGroundWebp(['--force']), /encoded=2, skipped=0/);

    // 6. Deleted MCA removes region from disk, index, ground_png, and ground/*.webp
    fs.unlinkSync(path.join(regionDir, 'r.1.0.mca'));
    assert.match(runBldg(), /removed=1/);
    assert.equal(fs.existsSync(path.join(outDir, 'bldg/1/0.bin')), false);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(outDir, 'bldg/index.json'), 'utf8')).regions, [0, 0]);
    assert.match(runGroundPy(), /removed=1/);
    assert.equal(fs.existsSync(path.join(cacheDir, 'ground_png/r.1.0.png')), false);
    assert.match(runGroundWebp(), /pruned=1/);
    assert.equal(fs.existsSync(path.join(outDir, 'ground/1/0.webp')), false);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('MTR4 network topology extractor: turnout, double track, crossover, grade separation, one-way, turnback, circular, shared track, precomputed vs estimated', () => {
  const pyScript = `
import json, sys
sys.path.insert(0, ${JSON.stringify(path.join(ROOT, 'generator'))})
from extract_network import build_network_from_records, hex_id

def pt(x, y, z):
    return {"x": x, "y": y, "z": z}

def rail(p1, p2, a1="W", a2="E", s1=80, s2=80, is_pf=False, is_sd=False, turnback=False):
    return {
        "position1": pt(*p1), "position2": pt(*p2),
        "angle1": a1, "angle2": a2,
        "speedLimit1": s1, "speedLimit2": s2,
        "shape": "QUADRATIC", "verticalRadius": 0.0,
        "isPlatform": is_pf, "isSiding": is_sd, "canTurnBack": turnback,
        "canAccelerate": True, "canHaveSignal": True, "canConnectRemotely": False,
        "signalColors": [], "styles": [], "transportMode": "TRAIN",
    }

def pf(pid, name, p1, p2):
    return {"id": pid, "name": name, "position1": pt(*p1), "position2": pt(*p2), "dwellTime": 10000, "transportMode": "TRAIN"}

def st(sid, name, x1, z1, x2, z2):
    return {"id": sid, "name": name, "color": 0x0088FF, "position1": pt(x1, 0, z1), "position2": pt(x2, 255, z2), "transportMode": "TRAIN"}

def seg(p1, p2, saved_id=0, sa="W", ea="E", shape="QUADRATIC", vrad=0.0):
    return {
        "startPosition": pt(*p1), "endPosition": pt(*p2),
        "savedRailBaseId": saved_id,
        "startAngle": sa, "endAngle": ea,
        "shape": shape, "verticalRadius": vrad,
    }

# --- Topology layout ---
# Track 1 (z=0, y=64): P1 (0..20) -> [20..50] (shared trunk) -> turnout at (50,64,0)
#   Main straight: (50,64,0) -> (80,64,0) -> P2 (80..100,64,0)
#   Branch (diverges SE -> E): (50,64,0) -> (80,64,10) -> P3 (80..100,64,10)
#   Note: at (50,64,0), both straight and branch leave heading E (angle1="W", opposite of incoming "E")
#   So a train from P2 heading W into (50,64,0) enters with angle "W" and CANNOT make an acute U-turn onto branch (angle1="W")!
#
# Double track Track 2 (z=4, y=64) with diagonal crossover (20,64,0) -> (40,64,4):
#   Track 2: (0,64,4)-(20,64,4) [P4], (20,64,4)-(40,64,4), (40,64,4)-(60,64,4) [P5]
#   Crossover: (20,64,0) [ang="W"] -> (40,64,4) [ang="E"] (one-way or bidirectional)
#
# Grade separation (same x=35, z=0, DIFFERENT y=76!):
#   Upper viaduct: (35,76,-20) -> (35,76,0) -> (35,76,20) with P_UP at (35,76,0)-(35,76,20)
#   Must NEVER connect to Track 1 at y=64!
#
# One-way rail test (y=64, z=30):
#   P_OW1 (0..20,64,30) -> (20..50,64,30) [speedLimit1=80, speedLimit2=0] -> P_OW2 (50..70,64,30)
#   Also test reversed endpoint order in raw input (position1 > position2) so canonical swap is exercised!
#
# Turnback pocket test (y=64, z=50):
#   P_TB1 (0..20,64,50) -> pocket (20..40,64,50, canTurnBack=True) -> branch back (20,64,50)-(0,64,54) -> P_TB2 (-20..0,64,54)
#
# Circular loop test (y=64, z=80..90):
#   P_C1 (0..10,64,80) -> (10..20,64,80) -> P_C2 (20..30,64,80) -> (30,64,80)-(30,64,90) -> P_C3 (30..20,64,90) -> (20..0,64,90) -> (0,64,90)-(0,64,80) -> P_C1
#
# Unused orphan rail (z=120): must have usedByRouteIds == []
#
# Depot + Siding:
#   Depot D1 owns Route R_MAIN (precomputed), Route R_MIXED (1 valid hop + 1 stale hop -> mixed), and Siding S1 (pullOut + pullIn)

rails = [
    # Main + branch + crossover + double track
    rail((0,64,0), (20,64,0), "W", "E", 80, 80, is_pf=True),
    rail((20,64,0), (50,64,0), "W", "E", 80, 80),
    rail((50,64,0), (80,64,0), "W", "E", 80, 80),
    rail((80,64,0), (100,64,0), "W", "E", 80, 80, is_pf=True),
    rail((50,64,0), (80,64,10), "W", "E", 60, 60),
    rail((80,64,10), (100,64,10), "W", "E", 60, 60, is_pf=True),
    # Track 2 + crossover
    rail((0,64,4), (20,64,4), "W", "E", 80, 80, is_pf=True),
    rail((20,64,4), (40,64,4), "W", "E", 80, 80),
    rail((40,64,4), (60,64,4), "W", "E", 80, 80, is_pf=True),
    rail((20,64,0), (40,64,4), "W", "E", 45, 45),
    # Grade separation at (35, 76, 0) directly above Track 1
    rail((35,76,-20), (35,76,0), "N", "S", 80, 80),
    rail((35,76,0), (35,76,20), "N", "S", 80, 80, is_pf=True),
    # One-way (note reversed endpoints on middle rail: (50,64,30) -> (20,64,30) with s1=0, s2=80 -> only (20)->(50) allowed!)
    rail((0,64,30), (20,64,30), "W", "E", 80, 80, is_pf=True),
    rail((50,64,30), (20,64,30), "E", "W", 0, 80),
    rail((50,64,30), (70,64,30), "W", "E", 80, 80, is_pf=True),
    # Turnback pocket
    rail((0,64,50), (20,64,50), "W", "E", 80, 80, is_pf=True),
    rail((20,64,50), (40,64,50), "W", "E", 40, 40, turnback=True),
    rail((20,64,50), (0,64,54), "E", "W", 60, 60),
    rail((0,64,54), (-20,64,54), "E", "W", 60, 60, is_pf=True),
    # Circular loop (clockwise: East along z=80 -> East U-turn -> West along z=90 -> West U-turn -> back to C1)
    rail((0,64,80), (10,64,80), "E", "W", 80, 80, is_pf=True),
    rail((10,64,80), (20,64,80), "E", "W", 80, 80),
    rail((20,64,80), (30,64,80), "E", "W", 80, 80, is_pf=True),
    rail((30,64,80), (30,64,90), "E", "E", 60, 60),
    rail((30,64,90), (20,64,90), "W", "E", 80, 80, is_pf=True),
    rail((20,64,90), (0,64,90), "W", "E", 80, 80),
    rail((0,64,90), (0,64,80), "W", "W", 60, 60),
    # Siding rail + pull-out connector to P1
    rail((-40,64,0), (-20,64,0), "W", "E", 40, 40, is_sd=True),
    rail((-20,64,0), (0,64,0), "W", "E", 40, 40),
    # Unused orphan rail
    rail((0,64,120), (50,64,120), "W", "E", 80, 80),
]

stations = [
    st(1, "Alpha", -5, -5, 25, 10),
    st(2, "Beta", 75, -5, 105, 15),
    st(3, "Gamma", 35, -5, 65, 10),
]

platforms = [
    pf(101, "1", (0,64,0), (20,64,0)),
    pf(102, "2", (80,64,0), (100,64,0)),
    pf(103, "3", (80,64,10), (100,64,10)),
    pf(104, "4", (0,64,4), (20,64,4)),
    pf(105, "5", (40,64,4), (60,64,4)),
    pf(106, "UP", (35,76,0), (35,76,20)),
    pf(107, "OW1", (0,64,30), (20,64,30)),
    pf(108, "OW2", (50,64,30), (70,64,30)),
    pf(109, "TB1", (0,64,50), (20,64,50)),
    pf(110, "TB2", (0,64,54), (-20,64,54)),
    pf(111, "C1", (0,64,80), (10,64,80)),
    pf(112, "C2", (20,64,80), (30,64,80)),
    pf(113, "C3", (30,64,90), (20,64,90)),
]

routes = [
    # 1. Precomputed main route (Company A): P1 -> P2
    {"id": 201, "name": "AlphaLine Main", "routeNumber": "A1", "color": 0x112233, "hidden": False, "circularState": "NONE",
     "routePlatformData": [{"platformId": 101}, {"platformId": 102}]},
    # 2. Estimated branch route (Company B, shares trunk (20..50,64,0)): P1 -> P3
    {"id": 202, "name": "BetaLine Branch", "routeNumber": "B1", "color": 0x445566, "hidden": False, "circularState": "NONE",
     "routePlatformData": [{"platformId": 101}, {"platformId": 103}]},
    # 3. Illegal acute turnout attempt (P2 -> P3 without turnback): MUST be unresolved!
    {"id": 203, "name": "AcuteFail", "routeNumber": "", "color": 0xFF0000, "hidden": False, "circularState": "NONE",
     "routePlatformData": [{"platformId": 102}, {"platformId": 103}]},
    # 4. Crossover route (P1 -> P5 via diagonal crossover)
    {"id": 204, "name": "AlphaLine Crossover", "routeNumber": "A2", "color": 0x112233, "hidden": True, "circularState": "NONE",
     "routePlatformData": [{"platformId": 101}, {"platformId": 105}]},
    # 5. Grade separation attempt (P1 at y=64 -> P_UP at y=76): MUST be unresolved!
    {"id": 205, "name": "GradeSepFail", "routeNumber": "", "color": 0xFF0000, "hidden": False, "circularState": "NONE",
     "routePlatformData": [{"platformId": 101}, {"platformId": 106}]},
    # 6. One-way forward (P_OW1 -> P_OW2): MUST resolve
    {"id": 206, "name": "OneWayFwd", "routeNumber": "", "color": 0x00FF00, "hidden": False, "circularState": "NONE",
     "routePlatformData": [{"platformId": 107}, {"platformId": 108}]},
    # 7. One-way reverse (P_OW2 -> P_OW1): MUST be unresolved!
    {"id": 207, "name": "OneWayRevFail", "routeNumber": "", "color": 0xFF0000, "hidden": False, "circularState": "NONE",
     "routePlatformData": [{"platformId": 108}, {"platformId": 107}]},
    # 8. Turnback pocket route (P_TB1 -> P_TB2 via canTurnBack=True pocket): MUST resolve!
    {"id": 208, "name": "TurnbackOK", "routeNumber": "", "color": 0x00AAFF, "hidden": False, "circularState": "NONE",
     "routePlatformData": [{"platformId": 109}, {"platformId": 110}]},
    # 9. Circular open-ended list (C1, C2, C3, CLOCKWISE): MUST append closing hop C3 -> C1 (3 hops total)
    {"id": 209, "name": "LoopOpen", "routeNumber": "L1", "color": 0xAA00FF, "hidden": False, "circularState": "CLOCKWISE",
     "routePlatformData": [{"platformId": 111}, {"platformId": 112}, {"platformId": 113}]},
    # 10. Circular already-closed list (C1, C2, C3, C1, CLOCKWISE): MUST NOT emit bogus C1->C1 self-hop (3 hops total)
    {"id": 210, "name": "LoopClosed", "routeNumber": "L2", "color": 0xAA00FF, "hidden": False, "circularState": "CLOCKWISE",
     "routePlatformData": [{"platformId": 111}, {"platformId": 112}, {"platformId": 113}, {"platformId": 111}]},
    # 11. Mixed route (1 valid precomputed hop + 1 stale hop falling back to estimated)
    {"id": 211, "name": "MixedRoute", "routeNumber": "M1", "color": 0x999900, "hidden": False, "circularState": "NONE",
     "routePlatformData": [{"platformId": 111}, {"platformId": 112}, {"platformId": 113}]},
]

depots = [
    {
        "id": 301, "name": "Alpha Depot", "color": 0x112233, "transportMode": "TRAIN",
        "position1": pt(-50, 0, -5), "position2": pt(-15, 255, 5),
        "routeIds": [201], "lastGeneratedStatus": "SUCCESSFUL",
        "path": [
            seg((20,64,0), (50,64,0), 0),
            seg((50,64,0), (80,64,0), 0),
            seg((80,64,0), (100,64,0), 102),
        ],
    },
    {
        "id": 302, "name": "Mixed Depot", "color": 0x999900, "transportMode": "TRAIN",
        "position1": pt(-90, 0, 75), "position2": pt(-70, 255, 95),
        "routeIds": [211], "lastGeneratedStatus": "SUCCESSFUL",
        "path": [
            # Hop 1 (C1 -> C2): valid physical segments (loop uses E->W)
            seg((10,64,80), (20,64,80), 0, "E", "W"),
            seg((20,64,80), (30,64,80), 112, "E", "W"),
            # Hop 2 (C2 -> C3): stale/missing rail segment -> must fall back to estimated!
            seg((30,64,80), (999,64,999), 0, "E", "W"),
            seg((30,64,90), (20,64,90), 113, "W", "E"),
        ],
    },
]

sidings = [
    {
        "id": 401, "name": "S1", "transportMode": "TRAIN",
        "position1": pt(-40,64,0), "position2": pt(-20,64,0),
        "railLength": 20.0, "maxVehicles": 2, "acceleration": 0.000001, "deceleration": 0.000001,
        "vehicleCars": [{"length": 20}, {"length": 20}],
        "pathSidingToMainRoute": [seg((-20,64,0), (0,64,0), 0, "W", "E"), seg((0,64,0), (20,64,0), 101, "W", "E")],
        "pathMainRouteToSiding": [seg((0,64,0), (-20,64,0), 0, "E", "W"), seg((-20,64,0), (-40,64,0), 401, "E", "W")],
    },
]

net = build_network_from_records(stations, platforms, rails, sidings, depots, routes)
print(json.dumps(net))
`;
  const r = spawnSync('python3', ['-c', pyScript], { encoding: 'utf8' });
  assert.equal(r.status, 0, `extract_network test script failed: ${r.stderr}`);
  const net = JSON.parse(r.stdout);
  assert.equal(net.schemaVersion, 1);

  const byRouteName = new Map(net.routes.map((rt) => [rt.name, rt]));
  const byEdgeId = new Map(net.edges.map((e) => [e.id, e]));

  // 1. Precomputed main route
  const rMain = byRouteName.get('AlphaLine Main');
  assert.equal(rMain.pathSource, 'depot_precomputed');
  assert.equal(rMain.hops.length, 1);
  assert.equal(rMain.hops[0].source, 'depot_precomputed');
  assert.equal(rMain.hops[0].steps.length, 3);

  // 2. Estimated branch route + shared trunk edge
  const rBranch = byRouteName.get('BetaLine Branch');
  assert.equal(rBranch.pathSource, 'estimated');
  assert.equal(rBranch.hops[0].source, 'estimated');
  const sharedTrunk = byEdgeId.get('e:20,64,0~50,64,0');
  assert.ok(sharedTrunk, 'shared trunk edge exists');
  assert.ok(sharedTrunk.usedByRouteIds.includes(rMain.id), 'shared trunk records AlphaLine');
  assert.ok(sharedTrunk.usedByRouteIds.includes(rBranch.id), 'shared trunk records BetaLine');

  // 3. Turnout acute reversal prevented without canTurnBack
  const rAcute = byRouteName.get('AcuteFail');
  assert.equal(rAcute.pathSource, 'unresolved');
  assert.equal(rAcute.hops[0].source, 'unresolved');

  // 4. Crossover route (hidden=true preserved)
  const rXover = byRouteName.get('AlphaLine Crossover');
  assert.equal(rXover.hidden, true);
  assert.equal(rXover.pathSource, 'estimated');
  assert.ok(rXover.usedEdgeIds.includes('e:20,64,0~40,64,4'), 'crossover edge traversed');

  // 5. Grade separation strictly isolated (same x/z, different y)
  const rGrade = byRouteName.get('GradeSepFail');
  assert.equal(rGrade.pathSource, 'unresolved');
  assert.ok(net.nodes.some((n) => n.id === 'n:35,76,0'), 'upper viaduct node exists');
  assert.ok(!net.nodes.some((n) => n.id === 'n:35,64,0'), 'no synthetic merge node created at y=64');

  // 6 & 7. One-way rail (with reversed raw endpoints verifying canonical swap)
  const owEdge = byEdgeId.get('e:20,64,30~50,64,30');
  assert.equal(owEdge.allowUV, true, '20->50 allowed after canonical swap');
  assert.equal(owEdge.allowVU, false, '50->20 blocked after canonical swap');
  assert.equal(owEdge.speedUV, 80);
  assert.equal(owEdge.speedVU, 0);
  assert.equal(byRouteName.get('OneWayFwd').pathSource, 'estimated');
  assert.equal(byRouteName.get('OneWayRevFail').pathSource, 'unresolved');

  // 8. Turnback pocket rail
  const rTb = byRouteName.get('TurnbackOK');
  assert.equal(rTb.pathSource, 'estimated');
  assert.ok(rTb.usedEdgeIds.includes('e:20,64,50~40,64,50'), 'turnback pocket edge used');

  // 9 & 10. Circular routes (open vs already-closed)
  const rLoopOpen = byRouteName.get('LoopOpen');
  assert.equal(rLoopOpen.pathSource, 'estimated');
  assert.equal(rLoopOpen.hops.length, 3, 'open circular list appends closing hop C3->C1');
  assert.equal(rLoopOpen.hops[2].fromPlatformIndex, 2);
  assert.equal(rLoopOpen.hops[2].toPlatformIndex, 0);

  const rLoopClosed = byRouteName.get('LoopClosed');
  assert.equal(rLoopClosed.pathSource, 'estimated');
  assert.equal(rLoopClosed.hops.length, 3, 'already-closed circular list does not emit bogus self-hop');

  // 11. Mixed route (hop 0 precomputed, hop 1 stale -> estimated)
  const rMixed = byRouteName.get('MixedRoute');
  assert.equal(rMixed.pathSource, 'mixed');
  assert.equal(rMixed.hops[0].source, 'depot_precomputed');
  assert.equal(rMixed.hops[1].source, 'estimated');

  // 12. Siding pullOut / pullIn + unused orphan rail never guessed
  assert.equal(net.sidings.length, 1);
  assert.equal(net.sidings[0].pullOut.source, 'siding_precomputed');
  assert.equal(net.sidings[0].pullIn.source, 'siding_precomputed');
  const pullConn = byEdgeId.get('e:-20,64,0~0,64,0');
  assert.deepEqual(pullConn.usedBySidingPullOutIds, [net.sidings[0].id]);
  assert.deepEqual(pullConn.usedBySidingPullInIds, [net.sidings[0].id]);

  const orphan = byEdgeId.get('e:0,64,120~50,64,120');
  assert.deepEqual(orphan.usedByRouteIds, [], 'unused rail has empty usedByRouteIds');

  // 13. SDK extractCompanyNetwork: usage vs ownership separation, shared tracks, hidden routes, no orphan guess
  const alphaView = extractCompanyNetwork(net, {
    routeMatch: 'AlphaLine',
    includeHidden: true,
    includeSidingPaths: true,
  });
  assert.equal(alphaView.serviceRoutes.length, 1);
  assert.equal(alphaView.hiddenRoutes.length, 1);
  assert.equal(alphaView.depots.length, 1);
  assert.equal(alphaView.sidings.length, 1);
  assert.ok(alphaView.sharedEdgeIds.includes('e:20,64,0~50,64,0'), 'shared trunk classified in sharedEdgeIds');
  assert.ok(!alphaView.exclusiveUsedEdgeIds.includes('e:20,64,0~50,64,0'), 'shared trunk excluded from exclusiveUsedEdgeIds');
  const sharedEntry = alphaView.sharedEdges.find((s) => s.edge.id === 'e:20,64,0~50,64,0');
  assert.deepEqual(sharedEntry.otherRouteIds, [rBranch.id]);
  assert.ok(alphaView.sidingPathEdgeIds.includes('e:-20,64,0~0,64,0'), 'siding pull-out/in edge tracked');
  assert.ok(!alphaView.usedEdgeIds.includes('e:0,64,120~50,64,120'), 'unused orphan rail never attributed to company');
});

test('Worker /data/network.json: enforces auth boundary and serves R2 dataset without breaking overlay/live', async () => {
  const secret = 'test-secret-0123456789abcdef0123456789abcdef';
  const networkPayload = JSON.stringify({
    schemaVersion: 1,
    generatedAt: '2026-12-15T00:00:00Z',
    nodes: [],
    edges: [],
    stations: [],
    platforms: [],
    sidings: [],
    depots: [],
    routes: [],
  });
  const overlayPayload = JSON.stringify({ stations: [], createStations: [], mtrRails: [], routes: [] });
  const r2Store = new Map([
    ['data/network.json', { body: networkPayload, contentType: 'application/json; charset=utf-8', etag: '"net-v1"' }],
    ['data/overlay.json', { body: overlayPayload, contentType: 'application/json; charset=utf-8', etag: '"ov-v1"' }],
  ]);

  const env = {
    AUTH_MODE: 'password',
    SESSION_SECRET: secret,
    MAP_PASSWORD: 'pw',
    MAP_BUCKET: {
      async get(key) {
        const entry = r2Store.get(key);
        if (!entry) return null;
        return {
          body: entry.body,
          httpEtag: entry.etag,
          httpMetadata: { contentType: entry.contentType },
          size: Buffer.byteLength(entry.body),
          writeHttpMetadata(headers) {
            headers.set('Content-Type', entry.contentType);
          },
        };
      },
    },
    ASSETS: {
      async fetch() {
        return new Response('asset', { status: 200 });
      },
    },
  };

  // Unauthenticated request to /data/network.json is rejected (401 on non-HTML / JSON path)
  const unauthRes = await workerHandler.fetch(new Request('https://map.example.com/data/network.json'), env);
  assert.ok(unauthRes.status === 401 || unauthRes.status === 302, `expected auth gate, got ${unauthRes.status}`);

  // Authenticated request succeeds for /data/network.json and /data/overlay.json
  const token = await signSession({ sub: 'u1', name: 'Tester', exp: Math.floor(Date.now() / 1000) + 600 }, secret);
  const authHeaders = { Cookie: `rail_map_session=${token}` };

  const netRes = await workerHandler.fetch(
    new Request('https://map.example.com/data/network.json', { headers: authHeaders }),
    env
  );
  assert.equal(netRes.status, 200);
  assert.match(netRes.headers.get('Cache-Control') || '', /private/);
  const parsed = await netRes.json();
  assert.equal(parsed.schemaVersion, 1);

  const ovRes = await workerHandler.fetch(
    new Request('https://map.example.com/data/overlay.json', { headers: authHeaders }),
    env
  );
  assert.equal(ovRes.status, 200);
});

test('R2 sync validation & SDK fetchNetwork for data/network.json', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'rail-map-net-sync-'));
  try {
    fs.mkdirSync(path.join(tmpRoot, 'data'), { recursive: true });
    fs.mkdirSync(path.join(tmpRoot, 'tiles/0/0'), { recursive: true });
    fs.mkdirSync(path.join(tmpRoot, 'hm/0'), { recursive: true });
    const manifest = { primaryExt: 'webp', availableExts: ['webp'], tileIndex: { '0': [0, 0] } };
    fs.writeFileSync(path.join(tmpRoot, 'manifest.json'), JSON.stringify(manifest));
    fs.writeFileSync(path.join(tmpRoot, 'tiles/0/0/0.webp'), Buffer.alloc(16));
    fs.writeFileSync(path.join(tmpRoot, 'hm/0/0.bin'), Buffer.alloc(8192));
    fs.writeFileSync(
      path.join(tmpRoot, 'data/overlay.json'),
      JSON.stringify({ stations: [], createStations: [], mtrRails: [], routes: [] })
    );

    // Without network.json: valid and not collected
    assert.ok(validateDistDir(tmpRoot));
    assert.ok(!collectManifestFiles(tmpRoot, manifest).some((f) => f.rel === 'data/network.json'));

    // With malformed / invalid schemaVersion network.json: rejected
    fs.writeFileSync(path.join(tmpRoot, 'data/network.json'), '{bad');
    assert.throws(() => validateDistDir(tmpRoot), /malformed data\/network\.json/);
    fs.writeFileSync(path.join(tmpRoot, 'data/network.json'), JSON.stringify({ schemaVersion: 99 }));
    assert.throws(() => validateDistDir(tmpRoot), /unsupported schemaVersion/);
    fs.writeFileSync(path.join(tmpRoot, 'data/network.json'), JSON.stringify({ schemaVersion: 1, nodes: [] }));
    assert.throws(() => validateDistDir(tmpRoot), /missing required array "edges"/);

    // With valid schemaVersion 1 network.json: accepted and collected
    const validNet = {
      schemaVersion: 1,
      generatedAt: '2026-12-15T00:00:00Z',
      nodes: [], edges: [], stations: [], platforms: [], sidings: [], depots: [], routes: [],
    };
    fs.writeFileSync(path.join(tmpRoot, 'data/network.json'), JSON.stringify(validNet));
    assert.ok(validateDistDir(tmpRoot));
    assert.ok(collectManifestFiles(tmpRoot, manifest).some((f) => f.rel === 'data/network.json'));

    // Disappearance guard if previously published
    const prevScope = { 'data/network.json': { hash: 'abc' } };
    assert.throws(
      () => checkMissingOptionalLayers(prevScope, new Set(['data/overlay.json']), ''),
      /network topology dataset/
    );
    assert.doesNotThrow(
      () => checkMissingOptionalLayers(prevScope, new Set(['data/overlay.json']), '', { allowMassDelete: true })
    );

    // SDK fetchNetwork validates schemaVersion and caches result
    const origFetch = globalThis.fetch;
    let calls = 0;
    globalThis.fetch = async () => {
      calls++;
      return new Response(JSON.stringify(validNet), { status: 200 });
    };
    try {
      const a = await fetchNetwork({ force: true });
      const b = await fetchNetwork();
      assert.equal(a?.schemaVersion, 1);
      assert.equal(b, a, 'in-memory cache reused');
      assert.equal(calls, 1);
    } finally {
      globalThis.fetch = origFetch;
    }
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('N-01: precomputed path strict verification rejects stale one-way, angle/shape/attr mismatch, gaps, illegal reversals, ambiguity, and bad anchors', () => {
  const pyScript = `
import json, sys
sys.path.insert(0, ${JSON.stringify(path.join(ROOT, 'generator'))})
from extract_network import build_network_from_records

def pt(x, y, z): return {"x": x, "y": y, "z": z}
def rail(p1, p2, a1, a2, s1=80, s2=80, shape="QUADRATIC", is_pf=False, is_sd=False, turnback=False):
    return {
        "position1": pt(*p1), "position2": pt(*p2),
        "angle1": a1, "angle2": a2, "speedLimit1": s1, "speedLimit2": s2,
        "shape": shape, "verticalRadius": 0.0,
        "isPlatform": is_pf, "isSiding": is_sd, "canTurnBack": turnback,
        "canAccelerate": True, "canHaveSignal": True, "canConnectRemotely": False,
        "signalColors": [], "styles": [], "transportMode": "TRAIN",
    }
def pf(pid, name, p1, p2):
    return {"id": pid, "name": name, "position1": pt(*p1), "position2": pt(*p2), "dwellTime": 5000, "transportMode": "TRAIN"}
def seg(p1, p2, saved=0, sa="E", ea="W", shape="QUADRATIC"):
    d = {"startPosition": pt(*p1), "endPosition": pt(*p2), "savedRailBaseId": saved, "verticalRadius": 0.0}
    if sa is not None: d["startAngle"] = sa
    if ea is not None: d["endAngle"] = ea
    if shape is not None: d["shape"] = shape
    return d

rails = [
    # Case A (z=0): rail turned ONE-WAY blocking forward travel (s1=0, s2=80)
    rail((0,64,0), (10,64,0), "E", "W", 80, 80, is_pf=True),
    rail((10,64,0), (30,64,0), "E", "W", 0, 80),
    rail((30,64,0), (40,64,0), "E", "W", 80, 80, is_pf=True),
    # Case B (z=20): valid physical rail with TWO_RADII shape (stale depot says QUADRATIC)
    rail((0,64,20), (10,64,20), "E", "W", 80, 80, is_pf=True),
    rail((10,64,20), (30,64,20), "E", "W", 80, 80, shape="TWO_RADII"),
    rail((30,64,20), (40,64,20), "E", "W", 80, 80, is_pf=True),
    # Case C (z=40): ambiguous duplicate rails sharing exact endpoints, angles, shape
    rail((0,64,40), (10,64,40), "E", "W", 80, 80, is_pf=True),
    rail((10,64,40), (30,64,40), "E", "W", 80, 80),
    rail((10,64,40), (30,64,40), "E", "W", 80, 80),
    rail((30,64,40), (40,64,40), "E", "W", 80, 80, is_pf=True),
    # Case D (z=60): valid MTR4 NEE <-> SWW 16-compass rail chain
    rail((0,64,60), (20,64,50), "NEE", "SWW", 80, 80, is_pf=True),
    rail((20,64,50), (40,64,40), "NEE", "SWW", 80, 80),
    rail((40,64,40), (60,64,30), "NEE", "SWW", 80, 80, is_pf=True),
    # Case E (z=80): gap / illegal reversal test + broken siding pullOut/pullIn
    rail((0,64,80), (10,64,80), "E", "W", 80, 80, is_pf=True),
    rail((10,64,80), (20,64,80), "E", "W", 80, 80), # canTurnBack=False!
    rail((20,64,80), (30,64,80), "E", "W", 80, 80),
    rail((30,64,80), (40,64,80), "E", "W", 80, 80, is_pf=True),
    rail((-20,64,80), (-10,64,80), "E", "W", 40, 40, is_sd=True),
    rail((-10,64,80), (0,64,80), "E", "W", 0, 40), # blocked for pullOut (-10 -> 0)!
]

platforms = [
    pf(1, "A1", (0,64,0), (10,64,0)), pf(2, "A2", (30,64,0), (40,64,0)),
    pf(3, "B1", (0,64,20), (10,64,20)), pf(4, "B2", (30,64,20), (40,64,20)),
    pf(5, "C1", (0,64,40), (10,64,40)), pf(6, "C2", (30,64,40), (40,64,40)),
    pf(7, "D1", (0,64,60), (20,64,50)), pf(8, "D2", (40,64,40), (60,64,30)),
    pf(9, "E1", (0,64,80), (10,64,80)), pf(10, "E2", (30,64,80), (40,64,80)),
]

routes = [
    {"id": 11, "name": "R_OneWayStale", "routePlatformData": [{"platformId": 1}, {"platformId": 2}]},
    {"id": 12, "name": "R_ShapeMismatch", "routePlatformData": [{"platformId": 3}, {"platformId": 4}]},
    {"id": 13, "name": "R_Ambiguous", "routePlatformData": [{"platformId": 5}, {"platformId": 6}]},
    {"id": 14, "name": "R_Mtr4NEE", "routePlatformData": [{"platformId": 7}, {"platformId": 8}]},
    {"id": 15, "name": "R_MissingAttr", "routePlatformData": [{"platformId": 9}, {"platformId": 10}]},
    {"id": 16, "name": "R_BrokenGap", "routePlatformData": [{"platformId": 9}, {"platformId": 10}]},
    {"id": 17, "name": "R_IllegalRev", "routePlatformData": [{"platformId": 9}, {"platformId": 10}]},
    {"id": 18, "name": "R_BadAnchor", "routePlatformData": [{"platformId": 9}, {"platformId": 10}]},
]

depots = [
    # One-way blocked stale path -> must NOT be depot_precomputed (and Dijkstra also fails -> unresolved)
    {"id": 51, "name": "D1", "routeIds": [11], "position1": pt(0,0,0), "position2": pt(1,1,1),
     "path": [seg((10,64,0),(30,64,0)), seg((30,64,0),(40,64,0), 2)]},
    # Shape mismatch -> must NOT be depot_precomputed (falls back cleanly to estimated!)
    {"id": 52, "name": "D2", "routeIds": [12], "position1": pt(0,0,20), "position2": pt(1,1,21),
     "path": [seg((10,64,20),(30,64,20), 0, "E", "W", "QUADRATIC"), seg((30,64,20),(40,64,20), 4)]},
    # Ambiguous parallel rails -> must NOT be depot_precomputed (falls back to estimated)
    {"id": 53, "name": "D3", "routeIds": [13], "position1": pt(0,0,40), "position2": pt(1,1,41),
     "path": [seg((10,64,40),(30,64,40)), seg((30,64,40),(40,64,40), 6)]},
    # Valid MTR4 NEE/SWW path -> MUST be accepted as depot_precomputed!
    {"id": 54, "name": "D4", "routeIds": [14], "position1": pt(0,0,60), "position2": pt(1,1,61),
     "path": [seg((20,64,50),(40,64,40), 0, "NEE", "SWW"), seg((40,64,40),(60,64,30), 8, "NEE", "SWW")]},
    # Missing startAngle attribute -> rejected from depot_precomputed (falls back to estimated)
    {"id": 55, "name": "D5", "routeIds": [15], "position1": pt(0,0,80), "position2": pt(1,1,81),
     "path": [seg((10,64,80),(20,64,80), 0, None, "W"), seg((20,64,80),(30,64,80)), seg((30,64,80),(40,64,80), 10)]},
    # Broken chain gap (skips 20..30) -> rejected from depot_precomputed
    {"id": 56, "name": "D6", "routeIds": [16], "position1": pt(0,0,80), "position2": pt(1,1,81),
     "path": [seg((10,64,80),(20,64,80)), seg((30,64,80),(40,64,80), 10)]},
    # Illegal reversal on non-turnback rail (10->20 then 20->10) -> rejected from depot_precomputed
    {"id": 57, "name": "D7", "routeIds": [17], "position1": pt(0,0,80), "position2": pt(1,1,81),
     "path": [seg((10,64,80),(20,64,80)), seg((20,64,80),(10,64,80), 0, "W", "E"), seg((10,64,80),(20,64,80)), seg((20,64,80),(30,64,80)), seg((30,64,80),(40,64,80), 10)]},
    # Bad start anchor (starts at 20 instead of platform E1 endpoints 0/10) -> rejected from depot_precomputed
    {"id": 58, "name": "D8", "routeIds": [18], "position1": pt(0,0,80), "position2": pt(1,1,81),
     "path": [seg((20,64,80),(30,64,80)), seg((30,64,80),(40,64,80), 10)]},
]

sidings = [
    {"id": 61, "name": "S_Blocked", "position1": pt(-20,64,80), "position2": pt(-10,64,80),
     "pathSidingToMainRoute": [seg((-10,64,80),(0,64,80)), seg((0,64,80),(10,64,80), 9)],
     "pathMainRouteToSiding": [seg((0,64,80),(-10,64,80), 0, "W", "E"), seg((-10,64,80),(-20,64,80), 61, "W", "E")]},
]

net = build_network_from_records([], platforms, rails, sidings, depots, routes)
print(json.dumps(net))
`;
  const r = spawnSync('python3', ['-c', pyScript], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  const net = JSON.parse(r.stdout);
  const byName = new Map(net.routes.map((rt) => [rt.name, rt]));
  const byEdge = new Map(net.edges.map((e) => [e.id, e]));

  assert.equal(byName.get('R_OneWayStale').pathSource, 'unresolved', 'one-way blocked stale depot path must NOT be adopted');
  assert.equal(byName.get('R_ShapeMismatch').pathSource, 'estimated', 'shape mismatch rejected from depot_precomputed and estimated cleanly');
  assert.equal(byName.get('R_Ambiguous').pathSource, 'estimated', 'ambiguous parallel rails rejected from depot_precomputed');
  assert.equal(byName.get('R_Mtr4NEE').pathSource, 'depot_precomputed', 'valid MTR4 NEE/SWW path accepted as depot_precomputed');
  assert.equal(byName.get('R_MissingAttr').pathSource, 'estimated', 'missing startAngle rejected from depot_precomputed');
  assert.equal(byName.get('R_BrokenGap').pathSource, 'estimated', 'broken gap chain rejected from depot_precomputed');
  assert.equal(byName.get('R_IllegalRev').pathSource, 'estimated', 'illegal reversal without canTurnBack rejected from depot_precomputed');
  assert.equal(byName.get('R_BadAnchor').pathSource, 'estimated', 'start platform mismatch rejected from depot_precomputed');

  // Siding pullOut blocked by one-way rail -> unresolved & zero polluted edges; pullIn valid -> siding_precomputed
  assert.equal(net.sidings[0].pullOut.source, 'unresolved');
  assert.deepEqual(net.sidings[0].pullOut.steps, []);
  assert.deepEqual(byEdge.get('e:-10,64,80~0,64,80').usedBySidingPullOutIds, []);
  assert.equal(net.sidings[0].pullIn.source, 'siding_precomputed');
  assert.deepEqual(byEdge.get('e:-10,64,80~0,64,80').usedBySidingPullInIds, [net.sidings[0].id]);
});

test('N-02: missing platforms preserve original order, never fabricate bridging hops, keep valid hops, and work on circular routes + SDK', () => {
  const pyScript = `
import json, sys
sys.path.insert(0, ${JSON.stringify(path.join(ROOT, 'generator'))})
from extract_network import build_network_from_records, hex_id

def pt(x, y, z): return {"x": x, "y": y, "z": z}
def rail(p1, p2, a1="E", a2="W", is_pf=False):
    return {
        "position1": pt(*p1), "position2": pt(*p2), "angle1": a1, "angle2": a2,
        "speedLimit1": 80, "speedLimit2": 80, "shape": "QUADRATIC", "verticalRadius": 0.0,
        "isPlatform": is_pf, "isSiding": False, "canTurnBack": False,
        "canAccelerate": True, "canHaveSignal": True, "canConnectRemotely": False,
        "signalColors": [], "styles": [], "transportMode": "TRAIN",
    }
def pf(pid, name, p1, p2):
    return {"id": pid, "name": name, "position1": pt(*p1), "position2": pt(*p2), "dwellTime": 5000, "transportMode": "TRAIN"}

rails = [
    # Linear A -> (missing B) -> C -> D (even though A->C is physically reachable, MUST NOT bridge across missing B!)
    rail((0,64,0), (10,64,0), "E", "W", is_pf=True),
    rail((10,64,0), (20,64,0), "E", "W"),
    rail((20,64,0), (30,64,0), "E", "W", is_pf=True),
    rail((30,64,0), (40,64,0), "E", "W"),
    rail((40,64,0), (50,64,0), "E", "W", is_pf=True),
    # Circular loop with missing middle platform: L1 -> MISSING -> L3 -> (closing) L1
    rail((0,64,40), (10,64,40), "E", "W", is_pf=True),
    rail((10,64,40), (10,64,50), "E", "E"),
    rail((10,64,50), (0,64,50), "W", "E", is_pf=True),
    rail((0,64,50), (0,64,40), "W", "W"),
]
platforms = [
    pf(1, "A", (0,64,0), (10,64,0)),
    pf(3, "C", (20,64,0), (30,64,0)),
    pf(4, "D", (40,64,0), (50,64,0)),
    pf(10, "L1", (0,64,40), (10,64,40)),
    pf(12, "L3", (10,64,50), (0,64,50)),
]
routes = [
    {"id": 100, "name": "LinearMissing", "circularState": "NONE",
     "routePlatformData": [{"platformId": 1}, {"platformId": 999999}, {"platformId": 3}, {"platformId": 4}]},
    {"id": 101, "name": "CircularMissing", "circularState": "CLOCKWISE",
     "routePlatformData": [{"platformId": 10}, {"platformId": 888888}, {"platformId": 12}]},
]
net = build_network_from_records([], platforms, rails, [], [], routes)
print(json.dumps({"net": net, "missingHex": hex_id(999999)}))
`;
  const r = spawnSync('python3', ['-c', pyScript], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  const { net, missingHex } = JSON.parse(r.stdout);
  assert.equal(net.stats.missingPlatformRefs, 2);

  const lin = net.routes.find((rt) => rt.name === 'LinearMissing');
  assert.equal(lin.platforms.length, 4, 'missing platform preserved in order');
  assert.deepEqual(lin.platforms.map((p) => p.index), [0, 1, 2, 3]);
  assert.equal(lin.platforms[1].platformId, missingHex);
  assert.equal(lin.platforms[1].missing, true);
  assert.equal(lin.platforms[1].stationId, null);
  assert.equal(lin.hops.length, 3, 'no fabricated A->C bridging hop');
  assert.equal(lin.hops[0].source, 'unresolved');
  assert.equal(lin.hops[0].unresolvedReason, 'missing_platform');
  assert.equal(lin.hops[1].source, 'unresolved');
  assert.equal(lin.hops[1].unresolvedReason, 'missing_platform');
  assert.equal(lin.hops[2].source, 'estimated', 'valid hop C->D preserved despite earlier missing platform');
  assert.equal(lin.pathSource, 'mixed');
  assert.ok(!lin.usedEdgeIds.includes('e:10,64,0~20,64,0'), 'edge between A and C not spuriously bridged');

  const circ = net.routes.find((rt) => rt.name === 'CircularMissing');
  assert.equal(circ.hops.length, 3);
  assert.equal(circ.hops[0].unresolvedReason, 'missing_platform');
  assert.equal(circ.hops[1].unresolvedReason, 'missing_platform');
  assert.equal(circ.hops[2].source, 'estimated', 'closing hop L3->L1 still resolves cleanly');
  assert.equal(circ.pathSource, 'mixed');

  // R2 validation & SDK both handle missing platforms cleanly
  assert.ok(validateNetworkData(net));
  const view = extractCompanyNetwork(net, 'LinearMissing');
  assert.equal(view.routes.length, 1);
  assert.equal(view.platforms.length, 3, 'only existing platforms returned without crashing');
});

test('N-03: extract_network.py refuses to overwrite existing network.json on input errors & sync_r2 enforces referential integrity + shrinkage guard', () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'rail-map-n03-'));
  try {
    const outDir = path.join(tmpRoot, 'dist');
    fs.mkdirSync(path.join(outDir, 'data'), { recursive: true });
    const existingPath = path.join(outDir, 'data', 'network.json');
    const sentinel = '{"sentinel":"healthy-network"}';
    fs.writeFileSync(existingPath, sentinel);

    // 1. Missing world directory -> non-zero exit & existing network.json untouched
    const rMiss = spawnSync('python3', [
      path.join(ROOT, 'generator/extract_network.py'),
      '--world', path.join(tmpRoot, 'no-such-world'),
      '--output', outDir,
    ], { encoding: 'utf8' });
    assert.notEqual(rMiss.status, 0);
    assert.match(rMiss.stderr, /World directory does not exist/);
    assert.equal(fs.readFileSync(existingPath, 'utf8'), sentinel, 'existing healthy network.json preserved');

    // 2. World exists but mtr/ dir missing -> non-zero exit & existing network.json untouched
    const badWorld = path.join(tmpRoot, 'bad-world');
    fs.mkdirSync(badWorld, { recursive: true });
    const rNoMtr = spawnSync('python3', [
      path.join(ROOT, 'generator/extract_network.py'),
      '--world', badWorld,
      '--output', outDir,
    ], { encoding: 'utf8' });
    assert.notEqual(rNoMtr.status, 0);
    assert.match(rNoMtr.stderr, /MTR4 data directory not found/);
    assert.equal(fs.readFileSync(existingPath, 'utf8'), sentinel);

    // 3. Corrupt msgpack file inside rails/ -> non-zero exit, error logged, existing network.json untouched
    const corruptWorld = path.join(tmpRoot, 'corrupt-world');
    fs.mkdirSync(path.join(corruptWorld, 'mtr/minecraft/overworld/rails'), { recursive: true });
    fs.writeFileSync(path.join(corruptWorld, 'mtr/minecraft/overworld/rails/bad.dat'), Buffer.from([0xc1, 0xff, 0xff]));
    const rCorrupt = spawnSync('python3', [
      path.join(ROOT, 'generator/extract_network.py'),
      '--world', corruptWorld,
      '--output', outDir,
    ], { encoding: 'utf8' });
    assert.notEqual(rCorrupt.status, 0);
    assert.match(rCorrupt.stderr, /decodeErrors=1/);
    assert.equal(fs.readFileSync(existingPath, 'utf8'), sentinel);

    // 4. Referential integrity & duplicate ID checks in validateNetworkData
    const baseValid = () => ({
      schemaVersion: 1,
      stats: { nodes: 2, edges: 1, stations: 0, platforms: 1, sidings: 0, depots: 0, routes: 1 },
      nodes: [
        { id: 'n:0,64,0', x: 0, y: 64, z: 0, edgeIds: ['e:0,64,0~10,64,0'] },
        { id: 'n:10,64,0', x: 10, y: 64, z: 0, edgeIds: ['e:0,64,0~10,64,0'] },
      ],
      edges: [{
        id: 'e:0,64,0~10,64,0', u: 'n:0,64,0', v: 'n:10,64,0',
        platformId: 'P1', sidingId: null, usedByRouteIds: ['R1'],
        usedBySidingPullOutIds: [], usedBySidingPullInIds: [],
      }],
      stations: [],
      platforms: [{ id: 'P1', stationId: null, edgeId: 'e:0,64,0~10,64,0', u: 'n:0,64,0', v: 'n:10,64,0' }],
      sidings: [],
      depots: [],
      routes: [{
        id: 'R1', depotIds: [], platforms: [{ index: 0, platformId: 'P1', missing: false }],
        hops: [], usedEdgeIds: ['e:0,64,0~10,64,0'],
      }],
    });
    assert.ok(validateNetworkData(baseValid()));

    const dupNode = baseValid();
    dupNode.nodes.push({ ...dupNode.nodes[0] });
    assert.throws(() => validateNetworkData(dupNode), /duplicate nodes id/);

    const badNodeRef = baseValid();
    badNodeRef.edges[0].v = 'n:999,64,999';
    assert.throws(() => validateNetworkData(badNodeRef), /missing endpoint node/);

    const badEdgeRef = baseValid();
    badEdgeRef.routes[0].usedEdgeIds.push('e:missing');
    assert.throws(() => validateNetworkData(badEdgeRef), /missing edge "e:missing"/);

    const unflaggedMissingPf = baseValid();
    unflaggedMissingPf.routes[0].platforms.push({ index: 1, platformId: 'P_GHOST', missing: false });
    assert.throws(() => validateNetworkData(unflaggedMissingPf), /without missing=true/);

    const statsMismatch = baseValid();
    statsMismatch.stats.edges = 999;
    assert.throws(() => validateNetworkData(statsMismatch), /stats\.edges/);

    // 5. Abnormal shrinkage guard
    const prevScope = {
      'data/network.json': { hash: 'h', meta: { nodes: 2000, edges: 2500, platforms: 250, routes: 75 } },
    };
    assert.throws(
      () => checkNetworkShrinkage(prevScope, { nodes: 0, edges: 0, platforms: 0, routes: 0 }, ''),
      /dropped abruptly from 2500 to 0/
    );
    assert.throws(
      () => checkNetworkShrinkage(prevScope, { nodes: 500, edges: 800, platforms: 200, routes: 70 }, ''),
      /dropped by >50%/
    );
    assert.doesNotThrow(
      () => checkNetworkShrinkage(prevScope, { nodes: 500, edges: 800, platforms: 200, routes: 70 }, '', { allowMassDelete: true })
    );
    assert.doesNotThrow(
      () => checkNetworkShrinkage(prevScope, { nodes: 1800, edges: 2100, platforms: 220, routes: 65 }, '')
    );
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('N-04: SDK extractCompanyNetwork classifies siding pullOut/pullIn sharing, shared depots, unattributed sidings, and service vs hidden vs siding usage', () => {
  const network = {
    schemaVersion: 1,
    nodes: [
      { id: 'n:0,64,0', x: 0, y: 64, z: 0, edgeIds: [] },
      { id: 'n:10,64,0', x: 10, y: 64, z: 0, edgeIds: [] },
      { id: 'n:20,64,0', x: 20, y: 64, z: 0, edgeIds: [] },
      { id: 'n:30,64,0', x: 30, y: 64, z: 0, edgeIds: [] },
      { id: 'n:40,64,0', x: 40, y: 64, z: 0, edgeIds: [] },
    ],
    stations: [],
    platforms: [],
    depots: [
      { id: 'D_A', name: 'Alpha Depot', routeIds: ['R_A_SVC', 'R_A_HID'] },
      { id: 'D_B', name: 'Beta Depot', routeIds: ['R_B_SVC'] },
      { id: 'D_SHARED', name: 'Joint Depot', routeIds: ['R_A_SVC', 'R_B_SVC'] },
    ],
    sidings: [
      { id: 'S_A', name: 'Alpha Siding', depotId: 'D_A', edgeId: 'E_A_ONLY', pullOut: { steps: [{ edgeId: 'E_A_ONLY', dir: 'uv' }] }, pullIn: { steps: [] } },
      { id: 'S_B', name: 'Beta Siding', depotId: 'D_B', edgeId: null, pullOut: { steps: [{ edgeId: 'E_OTHER_SIDING', dir: 'uv' }] }, pullIn: { steps: [] } },
      { id: 'S_JOINT', name: 'Joint Siding', depotId: 'D_SHARED', edgeId: 'E_JOINT_DEPOT', pullOut: { steps: [{ edgeId: 'E_JOINT_DEPOT', dir: 'uv' }] }, pullIn: { steps: [] } },
      { id: 'S_ORPHAN', name: 'No-Depot Siding', depotId: null, edgeId: null, pullOut: { steps: [] }, pullIn: { steps: [{ edgeId: 'E_UNATTR_SIDING', dir: 'vu' }] } },
    ],
    edges: [
      // Used ONLY by Alpha hidden route + Alpha exclusive siding -> exclusiveUsedEdgeIds
      { id: 'E_A_ONLY', u: 'n:0,64,0', v: 'n:10,64,0', sidingId: 'S_A', usedByRouteIds: ['R_A_HID'], usedBySidingPullOutIds: ['S_A'], usedBySidingPullInIds: [] },
      // Used by Alpha service route AND Beta's siding pullOut ONLY (no Beta route!) -> MUST be shared!
      { id: 'E_OTHER_SIDING', u: 'n:10,64,0', v: 'n:20,64,0', sidingId: null, usedByRouteIds: ['R_A_SVC'], usedBySidingPullOutIds: ['S_B'], usedBySidingPullInIds: [] },
      // Used by Joint Depot's siding -> MUST be shared (never exclusive to Alpha)!
      { id: 'E_JOINT_DEPOT', u: 'n:20,64,0', v: 'n:30,64,0', sidingId: 'S_JOINT', usedByRouteIds: [], usedBySidingPullOutIds: ['S_JOINT'], usedBySidingPullInIds: [] },
      // Used by Alpha service route AND unattributed siding (depotId=null) pullIn -> MUST be shared!
      { id: 'E_UNATTR_SIDING', u: 'n:30,64,0', v: 'n:40,64,0', sidingId: null, usedByRouteIds: ['R_A_SVC'], usedBySidingPullOutIds: [], usedBySidingPullInIds: ['S_ORPHAN'] },
    ],
    routes: [
      { id: 'R_A_SVC', name: 'Alpha Express', hidden: false, depotIds: ['D_A', 'D_SHARED'], platforms: [], usedEdgeIds: ['E_OTHER_SIDING', 'E_UNATTR_SIDING'] },
      { id: 'R_A_HID', name: 'Alpha Deadhead', hidden: true, depotIds: ['D_A'], platforms: [], usedEdgeIds: ['E_A_ONLY'] },
      { id: 'R_B_SVC', name: 'Beta Local', hidden: false, depotIds: ['D_B', 'D_SHARED'], platforms: [], usedEdgeIds: [] },
    ],
  };

  const view = extractCompanyNetwork(network, { routeMatch: 'Alpha', includeHidden: true, includeSidingPaths: true });
  assert.deepEqual(view.sharedDepotIds, ['D_SHARED']);
  assert.deepEqual(view.exclusiveUsedEdgeIds, ['E_A_ONLY'], 'only strictly exclusive Alpha edge is exclusive');
  assert.deepEqual(view.sharedEdgeIds.sort(), ['E_JOINT_DEPOT', 'E_OTHER_SIDING', 'E_UNATTR_SIDING']);

  const shOtherSiding = view.sharedEdges.find((s) => s.edge.id === 'E_OTHER_SIDING');
  assert.equal(shOtherSiding.sharedByRoutes, false);
  assert.equal(shOtherSiding.sharedBySidings, true);
  assert.deepEqual(shOtherSiding.otherSidingPullOutIds, ['S_B']);

  const shUnattr = view.sharedEdges.find((s) => s.edge.id === 'E_UNATTR_SIDING');
  assert.equal(shUnattr.sharedBySidings, true);
  assert.deepEqual(shUnattr.otherSidingPullInIds, ['S_ORPHAN']);

  // Service vs hidden vs siding breakdown preserved
  assert.deepEqual(view.serviceRouteEdgeIds.sort(), ['E_OTHER_SIDING', 'E_UNATTR_SIDING']);
  assert.deepEqual(view.hiddenRouteEdgeIds, ['E_A_ONLY']);
  assert.deepEqual(view.edgeUsage['E_A_ONLY'].hiddenRouteIds, ['R_A_HID']);
  assert.deepEqual(view.edgeUsage['E_A_ONLY'].sidingPullOutIds, ['S_A']);
  assert.equal(view.edgeUsage['E_A_ONLY'].isShared, false);
});

test('N-05: LIVE snapshot freshness parity (expired age preserved, boundary, future/invalid ts, PC clock skew, repeated/out-of-order, recovery)', async () => {
  const T0 = 1_700_000_000_000;

  // 1. Stale snapshot (> liveStaleMs) MUST preserve true age (NEVER reset baseOffsetMs to 0!)
  const stale = computeLiveSnapshotAnchor(
    { ok: true, serverTime: T0, fetchedAt: T0 },
    null,
    null,
    { nowPerf: 1000, serverNowHeaderMs: T0 + 180_000, rttMs: 40, liveStaleMs: DEFAULT_LIVE_STALE_MS }
  );
  assert.equal(stale.action, 'replace');
  assert.equal(stale.isStale, true);
  assert.equal(stale.baseOffsetMs, 180_020, 'expired age preserved rather than reset to 0');

  // 2. Exact boundary: 95_000ms fresh, 95_001ms stale
  const atLimit = evaluateLiveFreshness({ ok: true, serverTime: T0 }, { serverNowHeaderMs: T0 + 95_000, rttMs: 0, liveStaleMs: 95_000 });
  assert.equal(atLimit.isStale, false);
  const pastLimit = evaluateLiveFreshness({ ok: true, serverTime: T0 }, { serverNowHeaderMs: T0 + 95_001, rttMs: 0, liveStaleMs: 95_000 });
  assert.equal(pastLimit.isStale, true);

  // 3. Invalid/missing timestamp & wildly future timestamp (>10s ahead) -> stale; tiny negative jitter (-500ms) -> clamped to 0 & fresh
  assert.equal(evaluateLiveFreshness({ ok: true }, { serverNowHeaderMs: T0 }).isStale, true);
  assert.equal(evaluateLiveFreshness({ ok: true, serverTime: T0 + 30_000 }, { serverNowHeaderMs: T0 }).isStale, true);
  const minorJitter = evaluateLiveFreshness({ ok: true, serverTime: T0 + 500 }, { serverNowHeaderMs: T0, rttMs: 0 });
  assert.equal(minorJitter.isStale, false);
  assert.equal(minorJitter.baseOffsetMs, 0);

  // 4. Repeated identical snapshot does NOT extend freshness across 100s
  const snap1 = { ok: true, serverTime: T0 };
  const a1 = computeLiveSnapshotAnchor(snap1, null, null, { nowPerf: 1000, serverNowHeaderMs: T0 + 5_000, rttMs: 0, liveStaleMs: 95_000 });
  assert.equal(a1.isStale, false);
  const aRepeatExpired = computeLiveSnapshotAnchor(snap1, snap1, a1, { nowPerf: 101_000, serverNowHeaderMs: T0 + 105_000, rttMs: 0, liveStaleMs: 95_000 });
  assert.equal(aRepeatExpired.action, 'keep_anchor');
  assert.equal(aRepeatExpired.ageMs, 105_000);
  assert.equal(aRepeatExpired.isStale, true, 'identical snapshot re-delivery must not extend freshness');

  // 5. Recovery after server resumes with newer serverTime -> fresh again
  const aRecovered = computeLiveSnapshotAnchor(
    { ok: true, serverTime: T0 + 200_000 },
    snap1,
    a1,
    { nowPerf: 201_000, serverNowHeaderMs: T0 + 201_000, rttMs: 0, liveStaleMs: 95_000 }
  );
  assert.equal(aRecovered.action, 'replace');
  assert.equal(aRecovered.isStale, false);
  assert.equal(aRecovered.baseOffsetMs, 1000);

  // 6. SDK fetchLive enforces identical freshness rules (stale, invalid ts, future ts, X-Server-Time clock skew immunity)
  const origFetch = globalThis.fetch;
  try {
    globalThis.fetch = async () => new Response(JSON.stringify({ ok: true, serverTime: T0 }), {
      status: 200,
      headers: { 'X-Server-Time': String(T0 + 180_000) },
    });
    const sdkStale = await fetchLive({ staleMs: 95_000 });
    assert.equal(sdkStale.status, 'offline', 'SDK marks >95s snapshot offline');

    globalThis.fetch = async () => new Response(JSON.stringify({ ok: true }), {
      status: 200,
      headers: { 'X-Server-Time': String(T0) },
    });
    const sdkMissingTs = await fetchLive({ staleMs: 95_000 });
    assert.equal(sdkMissingTs.status, 'offline', 'SDK rejects missing timestamp');

    globalThis.fetch = async () => new Response(JSON.stringify({ ok: true, serverTime: T0 + 30_000 }), {
      status: 200,
      headers: { 'X-Server-Time': String(T0) },
    });
    const sdkFuture = await fetchLive({ staleMs: 95_000 });
    assert.equal(sdkFuture.status, 'offline', 'SDK rejects wildly future timestamp');

    // Client PC clock skewed (Date.now() far from T0), X-Server-Time says fresh (2s old)
    globalThis.fetch = async () => new Response(JSON.stringify({ ok: true, serverTime: T0 }), {
      status: 200,
      headers: { 'X-Server-Time': String(T0 + 2_000) },
    });
    const sdkFresh = await fetchLive({ staleMs: 95_000 });
    assert.equal(sdkFresh.status, 'ok', 'X-Server-Time makes SDK immune to PC clock skew');
  } finally {
    globalThis.fetch = origFetch;
  }

  // 7. SDK startLivePolling ignores out-of-order older snapshots and ages repeated identical snapshots to offline
  const updates = [];
  const queue = [
    { status: 'ok', data: { ok: true, serverTime: T0 + 10_000 }, dtSinceFetch: 1000, fetchedAt: T0 + 11_000, serverTime: T0 + 10_000 },
    { status: 'ok', data: { ok: true, serverTime: T0 + 5_000 }, dtSinceFetch: 1000, fetchedAt: T0 + 12_000, serverTime: T0 + 5_000 }, // out-of-order older -> ignored!
    { status: 'ok', data: { ok: true, serverTime: T0 + 10_000 }, dtSinceFetch: 0, fetchedAt: T0 + 13_000, serverTime: T0 + 10_000 },    // identical repeated -> exceeds staleMs=10!
    { status: 'ok', data: { ok: true, serverTime: T0 + 20_000 }, dtSinceFetch: 2, fetchedAt: T0 + 20_002, serverTime: T0 + 20_000 },    // newer -> recovers to ok!
  ];
  let qIdx = 0;
  let stop;
  await new Promise((resolve) => {
    stop = startLivePolling(
      (payload) => {
        updates.push(payload.live.status);
        if (qIdx >= queue.length) resolve();
      },
      {
        intervalMs: 20,
        staleMs: 10,
        immediate: true,
        fetchOverlayFn: async () => ({ stations: [], routes: [] }),
        fetchLiveFn: async () => queue[Math.min(qIdx++, queue.length - 1)],
      }
    );
  });
  stop();
  assert.deepEqual(updates, ['ok', 'offline', 'ok'], 'tick 0=ok, tick 1(older)=ignored, tick 2(repeat)=offline, tick 3(newer)=ok');
});

// ============================================================================
// L-11: Modular regression suite for L-01..L-10 & B-01..B-08
// ============================================================================

function makeLinearNetworkFixture() {
  // 5 stops A -> B -> C -> D -> E along X axis (with gap potential between stops)
  const edgeById = new Map([
    ['E_PA', { id: 'E_PA', u: 'n:0,64,0', v: 'n:100,64,0', length: 100, allowUV: true, allowVU: true, speedUV: 80, speedVU: 80, pts: [[0, 64, 0], [100, 64, 0]] }],
    ['E_AB', { id: 'E_AB', u: 'n:100,64,0', v: 'n:600,64,0', length: 500, allowUV: true, allowVU: true, speedUV: 80, speedVU: 80, pts: [[100, 64, 0], [600, 64, 0]] }],
    ['E_PB', { id: 'E_PB', u: 'n:600,64,0', v: 'n:700,64,0', length: 100, allowUV: true, allowVU: true, speedUV: 80, speedVU: 80, pts: [[600, 64, 0], [700, 64, 0]] }],
    ['E_BC', { id: 'E_BC', u: 'n:700,64,0', v: 'n:1200,64,0', length: 500, allowUV: true, allowVU: true, speedUV: 40, speedVU: 40, pts: [[700, 64, 0], [1200, 64, 0]] }],
    ['E_PC', { id: 'E_PC', u: 'n:1200,64,0', v: 'n:1300,64,0', length: 100, allowUV: true, allowVU: true, speedUV: 80, speedVU: 80, pts: [[1200, 64, 0], [1300, 64, 0]] }],
    ['E_CD', { id: 'E_CD', u: 'n:1300,64,0', v: 'n:1800,64,0', length: 500, allowUV: true, allowVU: true, speedUV: 120, speedVU: 120, pts: [[1300, 64, 0], [1800, 64, 0]] }],
    ['E_PD', { id: 'E_PD', u: 'n:1800,64,0', v: 'n:1900,64,0', length: 100, allowUV: true, allowVU: true, speedUV: 80, speedVU: 80, pts: [[1800, 64, 0], [1900, 64, 0]] }],
    ['E_DE', { id: 'E_DE', u: 'n:1900,64,0', v: 'n:2400,64,0', length: 500, allowUV: true, allowVU: true, speedUV: 100, speedVU: 100, pts: [[1900, 64, 0], [2400, 64, 0]] }],
    ['E_PE', { id: 'E_PE', u: 'n:2400,64,0', v: 'n:2500,64,0', length: 100, allowUV: true, allowVU: true, speedUV: 80, speedVU: 80, pts: [[2400, 64, 0], [2500, 64, 0]] }],
  ]);
  const pfById = new Map([
    ['PF_A', { id: 'PF_A', name: '1', stationId: 'ST_A', u: 'n:0,64,0', v: 'n:100,64,0', edgeId: 'E_PA' }],
    ['PF_B', { id: 'PF_B', name: '1', stationId: 'ST_B', u: 'n:600,64,0', v: 'n:700,64,0', edgeId: 'E_PB' }],
    ['PF_C', { id: 'PF_C', name: '2', stationId: 'ST_C', u: 'n:1200,64,0', v: 'n:1300,64,0', edgeId: 'E_PC' }],
    ['PF_D', { id: 'PF_D', name: '2', stationId: 'ST_D', u: 'n:1800,64,0', v: 'n:1900,64,0', edgeId: 'E_PD' }],
    ['PF_E', { id: 'PF_E', name: '3', stationId: 'ST_E', u: 'n:2400,64,0', v: 'n:2500,64,0', edgeId: 'E_PE' }],
  ]);
  return { edgeById, pfById };
}

test('L-01: network-track builds per-hop polylines and contiguous runs without bridging unresolved gaps or leaking cars', () => {
  const { edgeById, pfById } = makeLinearNetworkFixture();

  // 1. Middle unresolved hop: A->B resolved, B->C unresolved, C->D resolved -> 2 separate runs, NO fabricated bridge!
  const midGapRoute = {
    id: 'R_MID_GAP',
    pathSource: 'depot_precomputed',
    platforms: [
      { index: 0, platformId: 'PF_A', stationId: 'ST_A', missing: false },
      { index: 1, platformId: 'PF_B', stationId: 'ST_B', missing: false },
      { index: 2, platformId: 'PF_C', stationId: 'ST_C', missing: false },
      { index: 3, platformId: 'PF_D', stationId: 'ST_D', missing: false },
    ],
    hops: [
      { fromPlatformIndex: 0, toPlatformIndex: 1, source: 'depot_precomputed', steps: [{ edgeId: 'E_AB', dir: 'uv' }, { edgeId: 'E_PB', dir: 'uv' }] },
      { fromPlatformIndex: 1, toPlatformIndex: 2, source: 'unresolved', unresolvedReason: 'disconnected', steps: [] },
      { fromPlatformIndex: 2, toPlatformIndex: 3, source: 'depot_precomputed', steps: [{ edgeId: 'E_CD', dir: 'uv' }, { edgeId: 'E_PD', dir: 'uv' }] },
    ],
  };
  const midTrack = buildRouteTrackFromNetwork(midGapRoute, edgeById, pfById);
  assert.ok(midTrack);
  assert.deepEqual(midTrack.hopResolved, [true, false, true]);
  assert.equal(midTrack.allResolved, false);
  assert.equal(midTrack.fullPts, null, 'partial route must NOT expose a single bridged fullPts polyline');
  assert.equal(midTrack.runs.length, 2, 'middle unresolved hop splits track into 2 independent contiguous runs');
  assert.equal(midTrack.hops[0].runId, 0);
  assert.equal(midTrack.hops[1].runId, -1);
  assert.equal(midTrack.hops[2].runId, 1);

  // Car clamping at the boundary of run 0: a long train near B (run 0 end = 650m) must NEVER spill past x=700 into gap (700..1200)
  const nearGapEnd = sampleTrainOnNetworkTrack(midTrack, 0, midTrack.runs[0].totalArc - 5, 6, 20);
  assert.ok(nearGapEnd);
  for (const seg of nearGapEnd.carSegs) {
    assert.ok(seg.x1 <= 700.01 && seg.x2 <= 700.01, `car must clamp at run 0 boundary x<=700 (got x1=${seg.x1}, x2=${seg.x2})`);
    assert.ok(seg.x1 >= 0 && seg.x2 >= 0);
  }

  // 2. Consecutive unresolved hops (B->C and C->D both unresolved): stop C still works standalone for stopped trains
  const dblGapRoute = {
    id: 'R_DBL_GAP',
    platforms: [
      { index: 0, platformId: 'PF_A', stationId: 'ST_A', missing: false },
      { index: 1, platformId: 'PF_B', stationId: 'ST_B', missing: false },
      { index: 2, platformId: 'PF_C', stationId: 'ST_C', missing: false },
      { index: 3, platformId: 'PF_D', stationId: 'ST_D', missing: false },
      { index: 4, platformId: 'PF_E', stationId: 'ST_E', missing: false },
    ],
    hops: [
      { fromPlatformIndex: 0, toPlatformIndex: 1, source: 'depot_precomputed', steps: [{ edgeId: 'E_AB', dir: 'uv' }, { edgeId: 'E_PB', dir: 'uv' }] },
      { fromPlatformIndex: 1, toPlatformIndex: 2, source: 'unresolved', unresolvedReason: 'gap1', steps: [] },
      { fromPlatformIndex: 2, toPlatformIndex: 3, source: 'unresolved', unresolvedReason: 'gap2', steps: [] },
      { fromPlatformIndex: 3, toPlatformIndex: 4, source: 'depot_precomputed', steps: [{ edgeId: 'E_DE', dir: 'uv' }, { edgeId: 'E_PE', dir: 'uv' }] },
    ],
  };
  const dblTrack = buildRouteTrackFromNetwork(dblGapRoute, edgeById, pfById);
  assert.deepEqual(dblTrack.hopResolved, [true, false, false, true]);
  assert.equal(dblTrack.stops[2].runId, -1, 'isolated middle stop C is not attached to any run');
  const stoppedAtC = sampleStoppedTrainOnNetworkTrack(dblTrack, 2, 4, 20);
  assert.ok(stoppedAtC, 'train stopped at isolated platform C can still be placed on its physical platform rail');
  assert.ok(Math.abs(stoppedAtC.headPos.x - 1250) < 0.5, `stop C midpoint must be x=1250 (got ${stoppedAtC.headPos.x})`);

  // 3. Leading & trailing unresolved hops + atomic rejection when a middle step in a hop is missing
  const edgeCasesRoute = {
    id: 'R_LEAD_TRAIL_ATOMIC',
    platforms: [
      { index: 0, platformId: 'PF_MISSING', stationId: null, missing: true },
      { index: 1, platformId: 'PF_B', stationId: 'ST_B', missing: false },
      { index: 2, platformId: 'PF_C', stationId: 'ST_C', missing: false },
      { index: 3, platformId: 'PF_D', stationId: 'ST_D', missing: false },
    ],
    hops: [
      { fromPlatformIndex: 0, toPlatformIndex: 1, source: 'unresolved', unresolvedReason: 'missing_platform', steps: [] },
      { fromPlatformIndex: 1, toPlatformIndex: 2, source: 'depot_precomputed', steps: [{ edgeId: 'E_BC', dir: 'uv' }, { edgeId: 'E_PC', dir: 'uv' }] },
      // Trailing hop references a nonexistent edge after a valid step -> MUST be rejected atomically!
      { fromPlatformIndex: 2, toPlatformIndex: 3, source: 'depot_precomputed', steps: [{ edgeId: 'E_CD', dir: 'uv' }, { edgeId: 'E_NO_SUCH', dir: 'uv' }] },
    ],
  };
  const edgeTrack = buildRouteTrackFromNetwork(edgeCasesRoute, edgeById, pfById);
  assert.deepEqual(edgeTrack.hopResolved, [false, true, false]);
  assert.equal(edgeTrack.hops[2].resolved, false);
  assert.equal(edgeTrack.hops[2].reason, 'missing_edge');
  assert.deepEqual(edgeTrack.hops[2].pts, [], 'atomic rejection discards all partial vertices of failed hop');
  assert.equal(edgeTrack.runs.length, 1);
  assert.deepEqual(edgeTrack.stationHexIds, [null, 'ST_B', 'ST_C', 'ST_D'], 'preserves original stop index alignment including nulls');
});

test('L-02 & L-09: app.js network load/fallback state machine, zero retained raw networkData, and profile caching invariants', () => {
  const appSrc = fs.readFileSync(path.join(ROOT, 'worker/public/app.js'), 'utf8');
  assert.ok(!/\blet\s+networkData\s*=/.test(appSrc), 'app.js must NOT retain raw networkData at module scope (L-09)');
  assert.ok(appSrc.includes("networkLoadState === 'unavailable_legacy'"), 'legacy Overlay fallback must be gated strictly on unavailable_legacy (404) (L-02)');
  assert.ok(appSrc.includes("networkLoadState = 'fetch_error'") && appSrc.includes("networkLoadState = 'invalid_schema'"), 'must distinguish fetch_error and invalid_schema without falling back to Overlay (L-02)');
  assert.ok(appSrc.includes('loadNetworkTracksAsync'), 'network.json must load asynchronously without blocking initial 2D render (L-09)');
  assert.ok(appSrc.includes('rt._fullPts = null'), 'network-backed routes must release redundant legacy _fullPts arrays (L-09)');
  assert.ok(appSrc.includes('rt._profileCache'), 'unchanged hop durations must reuse cached kinematics profiles (L-09)');
  assert.ok(appSrc.includes("tr.phase === 'brake' || tr.phase === 'decel'"), 'detail panel must display 減速中 for both brake and decel phases (L-10)');
  assert.ok(appSrc.includes('推定'), 'detail panel must label estimated speed/ETA clearly (L-10)');
});

test('L-03: validateOverlayNetworkRouteAlignment strictly checks station sequence, platform names, stop counts, and circular routes', () => {
  const { pfById } = makeLinearNetworkFixture();
  const ovStations = [
    { id: 0, hexId: 'ST_A', name: 'A' },
    { id: 1, hexId: 'ST_B', name: 'B' },
    { id: 2, hexId: 'ST_C', name: 'C' },
  ];
  const baseOvRoute = {
    id: 'R_ALIGN',
    stops: [
      { sid: 0, pf: '1' },
      { sid: 1, pf: '1' },
      { sid: 2, pf: '2' },
    ],
  };
  const baseNetRoute = {
    id: 'R_ALIGN',
    platforms: [
      { index: 0, platformId: 'PF_A', stationId: 'ST_A', missing: false },
      { index: 1, platformId: 'PF_B', stationId: 'ST_B', missing: false },
      { index: 2, platformId: 'PF_C', stationId: 'ST_C', missing: false },
    ],
  };
  assert.equal(validateOverlayNetworkRouteAlignment(baseOvRoute, baseNetRoute, ovStations, pfById).ok, true);

  // Same stop count (3) but swapped station sequence -> MUST fail!
  const swappedNet = {
    id: 'R_ALIGN',
    platforms: [
      { index: 0, platformId: 'PF_A', stationId: 'ST_A', missing: false },
      { index: 1, platformId: 'PF_C', stationId: 'ST_C', missing: false },
      { index: 2, platformId: 'PF_B', stationId: 'ST_B', missing: false },
    ],
  };
  assert.equal(validateOverlayNetworkRouteAlignment(baseOvRoute, swappedNet, ovStations, pfById).reason, 'station_sequence_mismatch');

  // Same stop count & same stations, but different platform name -> MUST fail!
  const wrongPfOv = {
    id: 'R_ALIGN',
    stops: [
      { sid: 0, pf: '1' },
      { sid: 1, pf: '9' }, // PF_B is '1'
      { sid: 2, pf: '2' },
    ],
  };
  assert.equal(validateOverlayNetworkRouteAlignment(wrongPfOv, baseNetRoute, ovStations, pfById).reason, 'platform_mismatch');

  // Missing platform in network -> rejected
  const missingPfNet = {
    id: 'R_ALIGN',
    platforms: [
      { index: 0, platformId: 'PF_A', stationId: 'ST_A', missing: false },
      { index: 1, platformId: 'PF_X', stationId: null, missing: true },
      { index: 2, platformId: 'PF_C', stationId: 'ST_C', missing: false },
    ],
  };
  assert.equal(validateOverlayNetworkRouteAlignment(baseOvRoute, missingPfNet, ovStations, pfById).reason, 'missing_platform_in_network');

  // Circular route (A -> B -> A) with matching stops & platforms -> accepted!
  const circOv = { id: 'R_CIRC', stops: [{ sid: 0, pf: '1' }, { sid: 1, pf: '1' }, { sid: 0, pf: '1' }] };
  const circNet = {
    id: 'R_CIRC',
    platforms: [
      { index: 0, platformId: 'PF_A', stationId: 'ST_A', missing: false },
      { index: 1, platformId: 'PF_B', stationId: 'ST_B', missing: false },
      { index: 2, platformId: 'PF_A', stationId: 'ST_A', missing: false },
    ],
  };
  assert.equal(validateOverlayNetworkRouteAlignment(circOv, circNet, ovStations, pfById).ok, true);
});

test('L-04: buildPiecewiseKinematicsProfile respects speed limits, detects duration_shorter_than_physics, preserves d(dist)/dt === speedMps, and supports strict_physics', () => {
  const segs = [
    { len: 550, speedMps: 80 / 3.6 },
    { len: 500, speedMps: 40 / 3.6 },
    { len: 550, speedMps: 120 / 3.6 },
  ];

  // 1. Feasible duration (130s > physDurSec): slows down in 40 km/h bottleneck & speeds up in 120 km/h zone
  const feas = buildPiecewiseKinematicsProfile(segs, 130, 1.0, 1.3);
  assert.equal(feas.constraintStatus, 'feasible');
  assert.equal(feas.exceedsPhysicalLimits, false);
  assert.ok(feas.timeScale <= 1.001);
  assert.equal(evalPiecewiseKinematics(feas, 0).dist, 0);
  assert.ok(Math.abs(evalPiecewiseKinematics(feas, 130).dist - 1600) < 0.05);

  const v80 = evalPiecewiseKinematicsAtDist(feas, 300).speedMps * 3.6;
  const v40 = evalPiecewiseKinematicsAtDist(feas, 800).speedMps * 3.6;
  const v120 = evalPiecewiseKinematicsAtDist(feas, 1350).speedMps * 3.6;
  assert.ok(v40 < v80 * 0.7, `must slow in 40 km/h bottleneck (v80=${v80.toFixed(1)}, v40=${v40.toFixed(1)})`);
  assert.ok(v120 > v40 * 1.6, `must speed up in 120 km/h zone (v40=${v40.toFixed(1)}, v120=${v120.toFixed(1)})`);

  // 2. Infeasible duration (70s < physDurSec): detected explicitly, and d(dist)/dt === speedMps (never clamped to hide violation)
  const infeas = buildPiecewiseKinematicsProfile(segs, 70, 1.0, 1.3, { mode: 'match_duration' });
  assert.equal(infeas.constraintStatus, 'duration_shorter_than_physics');
  assert.equal(infeas.exceedsPhysicalLimits, true);
  assert.ok(infeas.timeScale > 1.2);
  assert.equal(infeas.evalScale, infeas.timeScale);
  assert.ok(Math.abs(evalPiecewiseKinematics(infeas, 70).dist - 1600) < 0.05);

  // Verify mathematical consistency speedMps === d(dist)/dt at interior sample times
  for (const t of [5, 20, 40, 58]) {
    const dt = 0.01;
    const dPrev = evalPiecewiseKinematics(infeas, t - dt).dist;
    const dNext = evalPiecewiseKinematics(infeas, t + dt).dist;
    const numVel = (dNext - dPrev) / (2 * dt);
    const repVel = evalPiecewiseKinematics(infeas, t).speedMps;
    assert.ok(Math.abs(numVel - repVel) < 0.05, `d(dist)/dt (${numVel.toFixed(3)}) must equal speedMps (${repVel.toFixed(3)}) at t=${t}`);
  }

  // 3. strict_physics mode caps evalScale at 1.0 so speed limits are never exceeded
  const strict = buildPiecewiseKinematicsProfile(segs, 70, 1.0, 1.3, { mode: 'strict_physics' });
  assert.equal(strict.exceedsPhysicalLimits, true);
  assert.equal(strict.evalScale, 1.0);
  const maxAllowedMps = 120 / 3.6 + 1e-3;
  for (let t = 0; t <= strict.physDurSec; t += 2) {
    assert.ok(evalPiecewiseKinematics(strict, t).speedMps <= maxAllowedMps, 'strict_physics must never exceed physical speed limit');
  }
  assert.ok(evalPiecewiseKinematics(strict, 70).dist < 1550, 'strict_physics does not teleport early when durSec < physDurSec');
});

test('L-05: validateDirectedEdgeSpeed & buildRouteTrackFromNetwork strictly reject one-way blocked rails, opposite-speed fallback, and disconnected chains', () => {
  // 1. Directional traversability & speed checks
  const oneWay = { id: 'E1', allowUV: true, speedUV: 120, allowVU: false, speedVU: 0 };
  const okUV = validateDirectedEdgeSpeed(oneWay, 'uv');
  assert.equal(okUV.ok, true);
  assert.equal(okUV.speedKmh, 120);
  assert.equal(okUV.speedEstimated, false);

  const badVU = validateDirectedEdgeSpeed(oneWay, 'vu');
  assert.equal(badVU.ok, false);
  assert.equal(badVU.reason, 'blocked_direction');

  // Even if speedVU were non-zero while allowVU is false -> still blocked!
  assert.equal(validateDirectedEdgeSpeed({ id: 'E2', allowVU: false, speedVU: 80 }, 'vu').reason, 'blocked_direction');
  // Even if allowUV is omitted, speedUV === 0 -> blocked (never falls back to opposite speedVU or 80 km/h)!
  assert.equal(validateDirectedEdgeSpeed({ id: 'E3', speedUV: 0, speedVU: 100 }, 'uv').reason, 'blocked_direction');
  // Missing speed metadata with explicit allowUV: true -> permitted only with speedEstimated: true
  const est = validateDirectedEdgeSpeed({ id: 'E4', allowUV: true }, 'uv');
  assert.equal(est.ok, true);
  assert.equal(est.speedEstimated, true);

  // 2. Track builder rejects hops containing blocked direction or disconnected 3D nodes
  const { edgeById, pfById } = makeLinearNetworkFixture();
  const oneWayEdges = new Map(edgeById);
  oneWayEdges.set('E_AB_ONEWAY', {
    id: 'E_AB_ONEWAY', u: 'n:100,64,0', v: 'n:600,64,0', length: 500,
    allowUV: false, allowVU: true, speedUV: 0, speedVU: 120,
    pts: [[100, 64, 0], [600, 64, 0]],
  });
  oneWayEdges.set('E_DISCONN', {
    id: 'E_DISCONN', u: 'n:750,64,0', v: 'n:1200,64,0', length: 450,
    allowUV: true, allowVU: true, speedUV: 80, speedVU: 80,
    pts: [[750, 64, 0], [1200, 64, 0]],
  });

  const netRoute = {
    id: 'R_STRICT_DIR',
    platforms: [
      { index: 0, platformId: 'PF_A', stationId: 'ST_A', missing: false },
      { index: 1, platformId: 'PF_B', stationId: 'ST_B', missing: false },
      { index: 2, platformId: 'PF_C', stationId: 'ST_C', missing: false },
    ],
    hops: [
      // Hop 0 traverses E_AB_ONEWAY in blocked 'uv' direction -> MUST fail with blocked_direction!
      { fromPlatformIndex: 0, toPlatformIndex: 1, source: 'depot_precomputed', steps: [{ edgeId: 'E_AB_ONEWAY', dir: 'uv' }, { edgeId: 'E_PB', dir: 'uv' }] },
      // Hop 1 starts at n:750 instead of PF_B endpoint n:700 -> MUST fail with disconnected_platform_exit!
      { fromPlatformIndex: 1, toPlatformIndex: 2, source: 'depot_precomputed', steps: [{ edgeId: 'E_DISCONN', dir: 'uv' }, { edgeId: 'E_PC', dir: 'uv' }] },
    ],
  };
  const trk = buildRouteTrackFromNetwork(netRoute, oneWayEdges, pfById);
  assert.equal(trk.hopResolved[0], false);
  assert.equal(trk.hops[0].reason, 'blocked_direction');
  assert.equal(trk.hopResolved[1], false);
  assert.equal(trk.hops[1].reason, 'disconnected_start_platform');
});

test('L-06: provisional UID stability, same-second duplicate ambiguity flagging, order-reversal safety, and Phase 5 vehicleId path', () => {
  const T0 = 1_700_000_000_000;

  // 1. 10s headway produces distinct unambiguous UIDs & remains stable across snapshot refresh
  const f1 = assignFrameTrainUids('R1', T0, [
    { rel: 0, elapsed: 10_000 },
    { rel: 10_000, elapsed: 20_000 },
  ]);
  assert.equal(f1[0].ambiguous, false);
  assert.equal(f1[1].ambiguous, false);
  assert.notEqual(f1[0].uid, f1[1].uid, '10s headway must produce distinct UIDs');

  const f1Refresh = assignFrameTrainUids('R1', T0 + 15_000, [
    { rel: -15_000, elapsed: 25_000 },
    { rel: -5_000, elapsed: 35_000 },
  ]);
  assert.equal(f1Refresh[0].uid, f1[0].uid, 'same train keeps identical UID across snapshot refresh');
  assert.equal(f1Refresh[1].uid, f1[1].uid);

  // 2. Same-second duplicates MUST be flagged ambiguous=true even if input order reverses or count changes
  const dupA = assignFrameTrainUids('R1', T0, [
    { rel: 0, tag: 'first' },
    { rel: 0, tag: 'second' },
  ]);
  assert.equal(dupA[0].ambiguous, true);
  assert.equal(dupA[1].ambiguous, true);
  assert.equal(dupA[0].uidSource, 'schedule_ambiguous');
  assert.notEqual(dupA[0].uid, dupA[1].uid);

  const dupReversed = assignFrameTrainUids('R1', T0, [
    { rel: 0, tag: 'second' },
    { rel: 0, tag: 'first' },
  ]);
  assert.equal(dupReversed[0].ambiguous, true);
  assert.equal(dupReversed[1].ambiguous, true);

  // Smoother disables smoothing immediately when ambiguous=true so trains never swap/glide across each other
  const sm = new TrainVisualSmoother();
  sm.beginFrame();
  assert.equal(sm.step(dupA[0].uid, 200, 0, 1000, { runId: 0 }), 200);
  sm.endFrame();
  sm.beginFrame();
  assert.equal(sm.step(dupA[0].uid, 225, 50, 1000, { runId: 0, disableSmoothing: true }), 225, 'ambiguous UID disables smoothing and returns exact rawDist');
  sm.endFrame();

  // 3. Phase 5 real vehicleId takes priority cleanly and is never ambiguous
  const realVeh = assignFrameTrainUids('R1', T0, [
    { rel: 0, vehicleId: 'MTR-42' },
    { rel: 0, vehicleId: 'MTR-99' },
  ]);
  assert.equal(realVeh[0].uid, 'veh:MTR-42');
  assert.equal(realVeh[1].uid, 'veh:MTR-99');
  assert.equal(realVeh[0].ambiguous, false);
  assert.equal(realVeh[0].uidSource, 'vehicle_id');
  assert.equal(makeLiveTrainUid('R1', T0, 0, null, 'MTR-42'), 'veh:MTR-42');
});

test('L-07: TrainVisualSmoother stopped convergence, runId reset across gaps, and same-route ordering guard (never cross-route)', () => {
  const sm = new TrainVisualSmoother();

  // 1. Stopped train jumps > maxSnapDelta (40m) -> snaps immediately with zero residual error
  sm.beginFrame(); assert.equal(sm.step('stopped_big', 150, 0, 1000, { runId: 0 }), 150); sm.endFrame();
  sm.beginFrame(); assert.equal(sm.step('stopped_big', 100, 50, 1000, { runId: 0 }), 100); sm.endFrame();

  // 2. Stopped train jumps 30m (<= 40m) -> decays smoothly to 120 while stopped
  sm.beginFrame(); assert.equal(sm.step('stopped_med', 150, 0, 1000, { runId: 0 }), 150); sm.endFrame();
  let stoppedPos = 150;
  for (let i = 1; i <= 80; i++) {
    sm.beginFrame();
    stoppedPos = sm.step('stopped_med', 120, i * 50, 1000, { runId: 0 });
    sm.endFrame();
  }
  assert.ok(Math.abs(stoppedPos - 120) < 0.2, `stopped residual error must decay to 0 (got ${stoppedPos})`);

  // 3. runId transition across an unresolved gap resets smoothing immediately (no cross-gap interpolation!)
  sm.beginFrame(); assert.equal(sm.step('gap_train', 500, 0, 1000, { runId: 0 }), 500); sm.endFrame();
  sm.beginFrame(); assert.equal(sm.step('gap_train', 515, 50, 1000, { runId: 1 }), 515, 'changing runId must snap immediately without smoothing'); sm.endFrame();

  // 4. enforceSameRouteOrdering prevents visual inversion on SAME (routeId, runId) without altering rawDist
  const entries = [
    { uid: 'A', routeId: 'R1', runId: 0, rawDist: 200, renderedDist: 235 }, // would visually pass B!
    { uid: 'B', routeId: 'R1', runId: 0, rawDist: 230, renderedDist: 225 },
    // Different route R2 with smaller rawDist & larger renderedDist -> MUST NOT be compared with R1!
    { uid: 'C', routeId: 'R2', runId: 0, rawDist: 100, renderedDist: 500 },
    // Same route R1 but different runId=1 -> MUST NOT be compared with runId=0!
    { uid: 'D', routeId: 'R1', runId: 1, rawDist: 150, renderedDist: 400 },
  ];
  sm.enforceSameRouteOrdering(entries);
  const byUid = new Map(entries.map((e) => [e.uid, e]));
  assert.ok(byUid.get('A').renderedDist <= byUid.get('B').renderedDist, 'same-(routeId, runId) visual order must preserve raw order');
  assert.equal(byUid.get('A').rawDist, 200, 'rawDist must never be modified');
  assert.equal(byUid.get('B').rawDist, 230);
  assert.equal(byUid.get('C').renderedDist, 500, 'different route must never be affected by R1 ordering guard');
  assert.equal(byUid.get('D').renderedDist, 400, 'different runId must never be affected by runId=0 ordering guard');
});

test('L-08: unified LIVE compatibility validation across routes and timings (platform length/value, non-finite values, conflict detection, legacy unverified)', () => {
  const staticRt = {
    id: 'R_TEST',
    stops: [{ sid: 0, name: 'A', pf: '1' }, { sid: 1, name: 'B', pf: '2' }, { sid: 2, name: 'C', pf: '3' }],
    estDurs: [60000, 60000],
    dwells: [10000, 10000, 10000],
    _stationHexIds: ['ST_A', 'ST_B', 'ST_C'],
    _platformNames: ['1', '2', '3'],
  };

  // 1. Valid (including trailing depot duration) -> verified=true
  const okRes = validateLiveRouteCompatibility(staticRt, {
    durations: [58000, 61000, 45000],
    dwells: [10000, 10000, 10000],
    stationIds: ['ST_A', 'ST_B', 'ST_C'],
    platformNames: ['1', '2', '3'],
  });
  assert.equal(okRes.ok, true);
  assert.equal(okRes.verified, true);

  // 2. Non-finite / negative durations & dwells rejected
  assert.equal(validateLiveRouteCompatibility(staticRt, { durations: [58000, NaN], stationIds: ['ST_A', 'ST_B', 'ST_C'] }).reason, 'invalid_duration_value');
  assert.equal(validateLiveRouteCompatibility(staticRt, { durations: [-100, 60000], stationIds: ['ST_A', 'ST_B', 'ST_C'] }).reason, 'invalid_duration_value');
  assert.equal(validateLiveRouteCompatibility(staticRt, { durations: [58000, 61000], dwells: [10000, -5, 10000], stationIds: ['ST_A', 'ST_B', 'ST_C'] }).reason, 'invalid_dwell_value');

  // 3. Platform array length mismatch & platform value mismatch both rejected
  assert.equal(validateLiveRouteCompatibility(staticRt, {
    durations: [58000, 61000], stationIds: ['ST_A', 'ST_B', 'ST_C'], platformNames: ['1', '2'],
  }).reason, 'platform_count_mismatch');
  assert.equal(validateLiveRouteCompatibility(staticRt, {
    durations: [58000, 61000], stationIds: ['ST_A', 'ST_B', 'ST_C'], platformNames: ['1', '9', '3'],
  }).reason, 'platform_mismatch');

  // 4. Legacy LIVE snapshot without stationIds -> accepted as legacy_unverified (verified: false)
  const legacyRes = validateLiveRouteCompatibility(staticRt, { durations: [58000, 61000], dwells: [10000, 10000, 10000] });
  assert.equal(legacyRes.ok, true);
  assert.equal(legacyRes.verified, false);
  assert.equal(legacyRes.reason, 'legacy_unverified');

  // 5. timings MUST NOT bypass an incompatible routes[id]
  const bypassSnap = {
    ok: true,
    routes: {
      R_TEST: {
        durations: [30000, 30000, 60000],
        dwells: [10000, 10000, 10000, 10000],
        stationIds: ['ST_A', 'ST_NEW', 'ST_B', 'ST_C'],
        platformNames: ['1', '1', '2', '3'],
        departures: [{ dev: 0, rels: [-10000] }],
      },
    },
    // Even if timings looks valid on its own, routes[id] is incompatible!
    timings: { R_TEST: { d: [58000, 61000], w: [10000, 10000, 10000], s: ['ST_A', 'ST_B', 'ST_C'], p: ['1', '2', '3'] } },
  };
  prepareLiveSchedules(bypassSnap, new Map([['R_TEST', staticRt]]));
  assert.equal(bypassSnap.routes.R_TEST._incompatible, true);
  assert.equal(getRouteTiming(staticRt, bypassSnap).source, 'est', 'timings must never bypass an incompatible routes entry');

  // 6. Conflict between individually-valid routes[id] and timings[id] -> rejected & falls back to static estDurs
  const conflictSnap = {
    ok: true,
    routes: {
      R_TEST: {
        durations: [58000, 61000],
        dwells: [10000, 10000, 10000],
        stationIds: ['ST_A', 'ST_B', 'ST_C'],
        platformNames: ['1', '2', '3'],
        departures: [{ dev: 0, rels: [-10000] }],
      },
    },
    timings: { R_TEST: { d: [40000, 40000], w: [10000, 10000, 10000], s: ['ST_A', 'ST_B', 'ST_C'], p: ['1', '2', '3'] } },
  };
  assert.equal(hasLiveTimingRouteConflict(conflictSnap.routes.R_TEST, conflictSnap.timings.R_TEST, 2), true);
  prepareLiveSchedules(conflictSnap, new Map([['R_TEST', staticRt]]));
  assert.equal(conflictSnap.routes.R_TEST._incompatible, true);
  assert.equal(conflictSnap.routes.R_TEST._incompatibleReason, 'timings_routes_conflict');
  assert.equal(getRouteTiming(staticRt, conflictSnap).source, 'est', 'routes-vs-timings conflict must fall back to estDurs');
});

test('L-10: evalPiecewiseKinematicsAtDist inverse kinematics and deriveTrainStateAtDist keep detail panel synced with piecewise model', () => {
  const segs = [
    { len: 400, speedMps: 80 / 3.6 },
    { len: 300, speedMps: 40 / 3.6 },
    { len: 500, speedMps: 120 / 3.6 },
  ];
  const prof = buildPiecewiseKinematicsProfile(segs, 100, 1.0, 1.3);

  // Round-trip accuracy across accel, cruise, and decel/brake phases
  for (const t of [4, 15, 35, 55, 78, 95]) {
    const fwd = evalPiecewiseKinematics(prof, t);
    const inv = evalPiecewiseKinematicsAtDist(prof, fwd.dist);
    assert.ok(Math.abs(inv.elapsedSec - t) < 0.05, `inverse elapsedSec mismatch at t=${t}: got ${inv.elapsedSec}`);
    assert.ok(Math.abs(inv.remSec - (100 - t)) < 0.05, `inverse remSec mismatch at t=${t}: got ${inv.remSec}`);
    assert.ok(Math.abs(inv.speedMps - fwd.speedMps) < 0.05, `inverse speedMps mismatch at t=${t}`);
    assert.equal(inv.phase, fwd.phase, `inverse phase mismatch at t=${t}`);
  }

  // deriveTrainStateAtDist with piecewise hopProfiles computes speed & ETA from piecewise model (not linear average)
  const track = {
    runs: [{ startHop: 0, endHop: 0, startStop: 0, endStop: 1, totalArc: 1200 }],
    hops: [{ resolved: true, runId: 0, runStartDist: 0, runEndDist: 1200 }],
    stops: [{ runId: 0, runDist: 0 }, { runId: 0, runDist: 1200 }],
  };
  const rtSync = { stops: [{ name: 'StationA' }, { name: 'StationB' }] };
  const sampleAt1000 = evalPiecewiseKinematicsAtDist(prof, 1000);
  const synced = deriveTrainStateAtDist(
    rtSync,
    1000,
    { rawCenterDist: 1200, stopped: true, speedKmh: 0, phase: 'stopped', curStopIdx: 1, hopFrac: 0, atStopName: 'StationB', nextStopName: '終点', etaSec: 10 },
    [100_000],
    [10_000, 10_000],
    1,
    { track, runId: 0, hopProfiles: [prof] }
  );
  assert.equal(synced.stopped, false, 'train rendered at 1000/1200m must NOT report stopped=true');
  assert.equal(synced.curStopIdx, 0);
  assert.equal(synced.nextStopName, 'StationB');
  assert.equal(synced.telemetryEstimated, true);
  assert.equal(synced.speedKmh, Math.round(sampleAt1000.speedMps * 3.6));
  assert.equal(synced.etaSec, Math.max(0, Math.round(sampleAt1000.remSec)));
  assert.equal(synced.phase, sampleAt1000.phase);
});

test('B-08: inferTrainServiceType and SDK inferServiceLabel distinguish 特別快速/特快/区間快速/通勤快速/準急/快速/普通', () => {
  assert.equal(inferTrainServiceType({ name: '進急本線|特別快速', mode: 0 }).label, '特快');
  assert.equal(inferTrainServiceType({ name: '進急本線|特快', mode: 0 }).label, '特快');
  assert.equal(inferTrainServiceType({ name: '東三角線|区間快速', mode: 0 }).label, '区間快速');
  assert.equal(inferTrainServiceType({ name: '進急本線|通勤快速', mode: 0 }).label, '通勤快速');
  assert.equal(inferTrainServiceType({ name: '進急本線|準急', mode: 0 }).label, '準急');
  assert.equal(inferTrainServiceType({ name: '東三角線|快速', mode: 0 }).label, '快速');
  assert.equal(inferTrainServiceType({ name: '東三角線|普通', mode: 0 }).label, '普通');
  assert.equal(inferServiceLabel('進急本線|特別快速'), '特快');
  assert.equal(inferServiceLabel('進急本線|準急'), '準急');
});
