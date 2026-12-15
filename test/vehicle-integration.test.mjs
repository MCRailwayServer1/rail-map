import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { parsePublicRouteAllowlist } from '../generator/live_mtr.mjs';
import { validateVehicleSnapshot as validateRelaySnapshot } from '../generator/live_vehicles.mjs';
import { signSession } from '../worker/src/auth.ts';
import workerHandler from '../worker/src/index.ts';
import { VehicleSyncState, validateVehicleSnapshot as validateBrowserSnapshot } from '../worker/public/routing/vehicle-sync.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const FIXTURE_DIR = path.join(ROOT, 'test', 'fixtures', 'vehicles');
const SESSION_SECRET = 'phase6-integration-session-secret-at-least-32-bytes';

function loadFixture(name) {
  return JSON.parse(fs.readFileSync(path.join(FIXTURE_DIR, name), 'utf8'));
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = http.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
    srv.on('error', reject);
  });
}

function waitForLine(child, needle) {
  return new Promise((resolve, reject) => {
    let out = '';
    let err = '';
    const timer = setTimeout(() => reject(new Error(`timeout waiting for ${needle}: ${out} ${err}`)), 5000);
    child.stdout.on('data', (chunk) => {
      out += chunk.toString();
      if (out.includes(needle)) { clearTimeout(timer); resolve(out); }
    });
    child.stderr.on('data', (chunk) => { err += chunk.toString(); });
    child.on('exit', (code) => {
      clearTimeout(timer);
      if (!out.includes(needle)) reject(new Error(`exited ${code}: ${out} ${err}`));
    });
  });
}

async function authHeader() {
  const token = await signSession(
    { sub: 'phase6-user', name: 'tester', exp: Math.floor(Date.now() / 1000) + 3600 },
    SESSION_SECRET
  );
  return { Cookie: `rail_map_session=${token}` };
}

test('P6-05: production MOD serializer fixtures validate across Node origin and browser validators', () => {
  for (const name of ['mod-serializer-complete.json', 'mod-serializer-partial.json']) {
    const payload = loadFixture(name);
    const relay = validateRelaySnapshot(payload);
    assert.equal(relay.valid, true, `${name}: relay validator`);
    const browser = validateBrowserSnapshot(payload);
    assert.equal(browser.valid, true, `${name}: browser validator`);
  }
  const complete = loadFixture('mod-serializer-complete.json');
  assert.equal(complete.vehicles[0].id, '845782369104582');
  assert.equal(complete.vehicles[1].id, '-9223372036854775808', 'signed 64-bit string ID preserved');
  assert.equal(complete.vehicles[1].deviationMillis, null);
  assert.equal(complete.vehicles[1].realTimeSchedule, null);
  assert.deepEqual(complete.vehicles[0].cars.map((c) => c.index), [0, 2], 'car index gaps preserved');
});

test('P6-05/P6-06: MOD serializer payload -> Node origin (public filter) -> Worker -> VehicleSyncState', async (t) => {
  const nowMs = Date.now();
  const complete = loadFixture('mod-serializer-complete.json');
  const partial = loadFixture('mod-serializer-partial.json');
  const PUBLIC_ROUTE = '0000000000000ABC';
  const HIDDEN_ROUTE = '0000000000000DEF';
  let requestSeq = complete.sequence;
  let fetchCount = 0;
  let lastAuth = null;

  const upstream = http.createServer((req, res) => {
    if (req.url === '/mtr/api/map/stations-and-routes') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        data: {
          routes: [
            { id: PUBLIC_ROUTE, name: '公開線', color: 16711680, number: 'A', type: 'NORMAL', circularState: 'NONE', hidden: false, stations: [], durations: [], depots: [] },
            { id: HIDDEN_ROUTE, name: '非公開線', color: 255, number: 'H', type: 'NORMAL', circularState: 'NONE', hidden: true, stations: [], durations: [], depots: [] },
          ],
        },
      }));
      return;
    }
    if (req.url === '/api/v1/vehicles?dimension=minecraft%3Aoverworld') {
      fetchCount++;
      lastAuth = req.headers.authorization || null;
      const payload = structuredClone(fetchCount === 1 ? complete : partial);
      payload.sessionId = 'phase6-integration-session';
      payload.sequence = requestSeq++;
      payload.capturedAt = Date.now() - 40;
      // Make the first vehicle public and inject a hidden vehicle derived from the same
      // production serializer output to prove Node HTTP filtering.
      payload.vehicles[0].routeId = PUBLIC_ROUTE;
      payload.vehicles.push({
        ...structuredClone(complete.vehicles[0]),
        id: '555555555555555',
        routeId: HIDDEN_ROUTE,
        routeName: 'SECRET_HIDDEN_ROUTE',
      });
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-Server-Time': String(Date.now()),
      });
      res.end(JSON.stringify(payload));
      return;
    }
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end('{"error":{"code":"NOT_FOUND","message":"not found"}}');
  });
  await new Promise((r) => upstream.listen(0, '127.0.0.1', r));
  t.after(() => new Promise((r) => upstream.close(r)));
  const upstreamPort = upstream.address().port;

  const originPort = await getFreePort();
  const child = spawn(process.execPath, ['generator/live_server.mjs'], {
    cwd: ROOT,
    env: {
      ...process.env,
      LIVE_HOST: '127.0.0.1',
      LIVE_PORT: String(originPort),
      LIVE_UPSTREAM_SECRET: 'phase6-relay-secret',
      MTR_UTILITIES_API_URL: `http://127.0.0.1:${upstreamPort}`,
      MTR_API_URL: `http://127.0.0.1:${upstreamPort}`,
      MTR_UTILITIES_API_TOKEN: 'phase6-mod-token',
      LIVE_VEHICLES_VISIBILITY: 'public',
      LIVE_VEHICLES_VISIBILITY_TTL_MS: '60000',
      LIVE_VEHICLES_CACHE_MS: '50',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  t.after(() => { try { child.kill('SIGTERM'); } catch { /* ignore */ } });
  await waitForLine(child, 'Listening');

  // Direct origin response text must not contain hidden/null-route vehicles at all.
  const originRes = await fetch(`http://127.0.0.1:${originPort}/api/vehicles`, {
    headers: { 'X-Live-Secret': 'phase6-relay-secret' },
  });
  assert.equal(originRes.status, 200);
  const originText = await originRes.text();
  assert.equal(originText.includes('555555555555555'), false, 'hidden vehicle ID leaked in Node body');
  assert.equal(originText.includes('SECRET_HIDDEN_ROUTE'), false, 'hidden route name leaked in Node body');
  assert.equal(originText.includes('-9223372036854775808'), false, 'null-route vehicle leaked in public body');
  assert.equal(lastAuth, 'Bearer phase6-mod-token');
  const originBody = JSON.parse(originText);
  assert.deepEqual(originBody.vehicles.map((v) => v.id), ['845782369104582']);
  assert.equal(originBody.vehicles[0].routeId, PUBLIC_ROUTE);
  assert.equal(originBody.capturedAt, complete.capturedAt === 0 ? 0 : originBody.capturedAt);
  assert.ok(Number.isFinite(originBody.capturedAt) && originBody.capturedAt > 0);

  const env = {
    AUTH_MODE: 'password',
    SESSION_SECRET,
    MAP_PASSWORD: 'pw',
    LIVE_VEHICLES_UPSTREAM_URL: `http://127.0.0.1:${originPort}/api/vehicles`,
    LIVE_UPSTREAM_SECRET: 'phase6-relay-secret',
    ASSETS: { fetch: async () => new Response('Not Found', { status: 404 }) },
    MAP_BUCKET: {},
  };
  const headers = await authHeader();

  // First request: production serializer complete fixture through Worker -> browser state.
  const workerRes = await workerHandler.fetch(
    new Request('https://map.example.test/api/vehicles', { headers }),
    env
  );
  assert.equal(workerRes.status, 200);
  assert.equal(workerRes.headers.get('Content-Type'), 'application/json; charset=utf-8');
  assert.equal(workerRes.headers.get('Cache-Control'), 'private, no-store');
  const workerAge = workerRes.headers.get('X-Vehicle-Age-Ms');
  assert.match(workerAge, /^(0|[1-9]\d*)$/);
  const bodyText = await workerRes.text();
  assert.equal(bodyText.includes('phase6-relay-secret'), false);
  assert.equal(bodyText.includes('phase6-mod-token'), false);
  assert.equal(bodyText.includes('555555555555555'), false);

  const state = new VehicleSyncState({ nowPerf: () => 0 });
  const applied = state.applySnapshot(bodyText, { ageMs: workerAge, rttMs: 0, nowPerf: 0, payloadBytes: bodyText.length });
  assert.equal(applied.accepted, true);
  assert.equal(state.getSessionId(), 'phase6-integration-session');
  assert.equal(state.getLatestEntry().sequence, complete.sequence);
  assert.equal(state.getLatestEntry().partial, false);
  const [model] = state.getRenderableVehicles(0);
  assert.equal(model.vehicleId, '845782369104582');
  assert.equal(model.cars, 2);
  assert.deepEqual(model.carSegs.map((s) => s.index), [0, 2], 'car index gap preserved end-to-end');
  assert.equal(model.carSegs[1].cy, 67.5, '3D Y coordinate preserved');
  assert.equal(model.routeIdNormalized, PUBLIC_ROUTE);

  // Second request after cache TTL: partial serializer fixture -> partial preserved.
  await new Promise((r) => setTimeout(r, 80));
  const partialRes = await workerHandler.fetch(
    new Request('https://map.example.test/api/vehicles', { headers }),
    env
  );
  assert.equal(partialRes.status, 200);
  const partialAge = partialRes.headers.get('X-Vehicle-Age-Ms');
  const partialText = await partialRes.text();
  const partialApplied = state.applySnapshot(partialText, { ageMs: partialAge, rttMs: 0, nowPerf: 50 });
  assert.equal(partialApplied.accepted, true);
  assert.equal(partialApplied.entry.partial, true);
  assert.equal(partialApplied.entry.sequence, complete.sequence + 1);
  const partialModels = state.getRenderableVehicles(50);
  assert.equal(partialModels.length, 1);
  assert.equal(partialModels[0].partial, true);
  assert.equal(partialModels[0].cars, 1);
  assert.equal(partialModels[0].carSegs[0].index, 0);
});

test('P6-06: MTR 4.0.5 map RouteSchema boolean hidden contract stays strict fail-closed', () => {
  // Evidence source: MTR-forge-4.0.5+1.20.1.jar RouteSchema has primitive boolean hidden
  // (constructed from Route#getHidden() and always written by writeBoolean).
  const payload = {
    data: {
      routes: [
        { id: '0000000000000ABC', name: '公開', hidden: false },
        { id: '0000000000000ABD', name: '非公開', hidden: true },
        { id: '0000000000000ABE', name: '省略', },
        { id: '0000000000000ABF', name: 'null', hidden: null },
        { id: '0000000000000AB0', name: '文字列', hidden: 'false' },
      ],
    },
  };
  const parsed = parsePublicRouteAllowlist(payload);
  assert.equal(parsed.ok, true);
  assert.deepEqual([...parsed.allowlist], ['0000000000000ABC']);
});
