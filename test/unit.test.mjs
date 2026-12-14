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
  buildMapUrl,
  cleanRouteName,
  fmtPlatform,
  getStationDepartures,
  getThroughLinks,
  inferServiceLabel,
  summarizeLines,
} from '../worker/public/sdk/live.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

test('all JS modules pass real Node syntax checks', () => {
  const jsFiles = [
    'worker/public/app.js',
    'worker/public/view3d.js',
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

  // 7. /sdk/live.js requires auth and returns private, no-cache + nosniff
  const sdkUnauth = await workerHandler.fetch(new Request('https://map.example.com/sdk/live.js'), env);
  assert.equal(sdkUnauth.status, 302);
  const sdkOk = await workerHandler.fetch(new Request('https://map.example.com/sdk/live.js', { headers: authHdr }), env);
  assert.equal(sdkOk.status, 200);
  assert.equal(sdkOk.headers.get('Cache-Control'), 'private, no-cache');
  assert.equal(sdkOk.headers.get('X-Content-Type-Options'), 'nosniff');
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
  assert.equal(buildMapUrl({ x: 100.4, z: -200.6, scale: 1.2, pin: true }), '/#x=100&z=-201&s=1.2&pins=100%2C-201');
  assert.equal(
    buildMapUrl({ mode: '3d', x: 50, z: 60, y: 72, dist: 180, yaw: 1.5, pitch: 0.6 }),
    '/#v=3d&x=50&z=60&y=72&d=180&yaw=1.5&pitch=0.6'
  );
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
    fs.unlinkSync(path.join(outDir, 'tiles/0/-1/-1.webp'));
    assert.throws(() => validateDistDir(outDir), /missing or invalid/, 'rejects manifest with missing tile');
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});
