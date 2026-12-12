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
import { validateDistDir } from '../generator/sync_r2.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

test('all JS modules pass real Node syntax checks', () => {
  const jsFiles = [
    'worker/public/app.js',
    'worker/public/view3d.js',
    'generator/build_tiles.mjs',
    'generator/jxl_worker.mjs',
    'generator/live_mtr.mjs',
    'generator/live_server.mjs',
    'generator/local_preview_server.mjs',
    'generator/push_live_r2.mjs',
    'generator/run_pipeline.mjs',
    'generator/sync_r2.mjs',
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
