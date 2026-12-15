import assert from 'node:assert/strict';
import test from 'node:test';

import {
  VEHICLE_ERROR_CODES,
  createLiveVehiclesClient,
  getLiveVehiclesConfig,
  isValidJavaLongString,
  validateVehicleSnapshot,
} from '../generator/live_vehicles.mjs';

const DIM = 'minecraft:overworld';
const T0 = 1_800_000_000_000;

function makeCar(index = 0, x = 100, z = 200) {
  return {
    index,
    anchor1: [x, 65, z],
    anchor2: [x + 14, 65, z],
    length: 20,
    width: 2.8,
  };
}

function makeVehicle(id = '845782369104582', overrides = {}) {
  return {
    id,
    routeId: '0000000000000001',
    routeName: '特別快速',
    routeNumber: 'A',
    routeColor: 16711680,
    destination: '中央駅',
    nextStation: '新中央駅',
    speedKmh: 118.4,
    deviationMillis: 3200,
    scheduleAvailable: true,
    realTimeSchedule: true,
    cars: [makeCar(0)],
    ...overrides,
  };
}

// Synthetic fixture matching docs/external-api.md; not captured from a live game.
function makeSnapshot(overrides = {}) {
  return {
    schemaVersion: 1,
    sessionId: '76ba2eb1-0b74-4cc5-a5e9-05129660a7e1',
    sequence: 10245,
    capturedAt: T0,
    dimension: DIM,
    partial: false,
    vehicles: [makeVehicle()],
    ...overrides,
  };
}

function jsonResponse(body, headers = {}, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', ...headers },
  });
}

function makeHarness(handler, envOverrides = {}) {
  let now = 1000;
  let calls = 0;
  const env = {
    MTR_UTILITIES_API_URL: 'http://mock.invalid',
    LIVE_VEHICLES_CACHE_MS: '250',
    LIVE_VEHICLES_TIMEOUT_MS: '1500',
    LIVE_VEHICLES_VISIBILITY: 'all',
    ...envOverrides,
  };
  const client = createLiveVehiclesClient({
    nowPerf: () => now,
    env: () => env,
    fetchImpl: async (url, init) => {
      calls++;
      return handler(url, init, calls);
    },
    log: { info() {}, error() {} },
  });
  return {
    client,
    env,
    advance(ms) { now += ms; },
    get calls() { return calls; },
    get now() { return now; },
  };
}

test('live_vehicles validation accepts contract fixture, null route, partial and empty; rejects malformed whole snapshots', () => {
  assert.equal(validateVehicleSnapshot(makeSnapshot()).valid, true);
  assert.equal(validateVehicleSnapshot(makeSnapshot({ partial: true, vehicles: [] })).valid, true);
  assert.equal(validateVehicleSnapshot(makeSnapshot({ vehicles: [] })).valid, true);
  assert.equal(validateVehicleSnapshot(makeSnapshot({
    vehicles: [makeVehicle('9223372036854775807', { routeId: null, routeName: null, routeColor: null })],
  })).valid, true);
  assert.equal(validateVehicleSnapshot(makeSnapshot({
    vehicles: [makeVehicle('1', { deviationMillis: null, scheduleAvailable: false, realTimeSchedule: null })],
  })).valid, true, 'unscheduled vehicle null deviation/realTimeSchedule matches MOD serializer contract');
  assert.equal(validateVehicleSnapshot(makeSnapshot({
    vehicles: [makeVehicle('-9223372036854775808')],
  })).valid, true);

  // Distinct signed 64-bit IDs beyond Number precision must remain exact strings.
  const big = validateVehicleSnapshot(makeSnapshot({
    vehicles: [
      makeVehicle('9223372036854775807'),
      makeVehicle('9223372036854775806'),
      makeVehicle('-845782369104582'),
    ],
  }));
  assert.equal(big.valid, true);
  assert.deepEqual(big.snapshot.vehicles.map((v) => v.id), [
    '9223372036854775807', '9223372036854775806', '-845782369104582',
  ]);

  assert.equal(isValidJavaLongString('9223372036854775808'), false);
  assert.equal(isValidJavaLongString('-9223372036854775809'), false);
  assert.equal(isValidJavaLongString('001'), false);
  assert.equal(isValidJavaLongString(123), false);

  const invalid = [
    makeSnapshot({ schemaVersion: 2 }),
    makeSnapshot({ sequence: -1 }),
    makeSnapshot({ sequence: 1.5 }),
    makeSnapshot({ capturedAt: 'bad' }),
    makeSnapshot({ dimension: 'minecraft:the_nether' }),
    makeSnapshot({ partial: 'false' }),
    makeSnapshot({ vehicles: {} }),
    makeSnapshot({ vehicles: [makeVehicle('1'), makeVehicle('1')] }),
    makeSnapshot({ vehicles: [makeVehicle('001')] }),
    makeSnapshot({ vehicles: [makeVehicle('1', { routeId: '1234' })] }),
    makeSnapshot({ vehicles: [makeVehicle('1', { deviationMillis: '0' })] }),
    makeSnapshot({ vehicles: [makeVehicle('1', { realTimeSchedule: 'false' })] }),
    makeSnapshot({ vehicles: [makeVehicle('1', { scheduleAvailable: null })] }),
    makeSnapshot({ vehicles: [makeVehicle('1', { speedKmh: -1 })] }),
    makeSnapshot({ vehicles: [makeVehicle('1', { speedKmh: Infinity })] }),
    makeSnapshot({ vehicles: [makeVehicle('1', { cars: [makeCar(0), makeCar(0)] })] }),
    makeSnapshot({ vehicles: [makeVehicle('1', { cars: [makeCar(0, NaN, 0)] })] }),
    makeSnapshot({ vehicles: [makeVehicle('1', { cars: [makeCar(-1)] })] }),
    makeSnapshot({ vehicles: [makeVehicle('1', { cars: [{ ...makeCar(), length: 0 }] })] }),
    makeSnapshot({ vehicles: [makeVehicle('1', { cars: [{ ...makeCar(), width: -2 }] })] }),
  ];
  for (const payload of invalid) {
    assert.equal(validateVehicleSnapshot(payload).valid, false, JSON.stringify(payload));
  }
});

test('synthetic vehicle fixtures: complete/partial/empty/restart valid, duplicate car index rejected', async () => {
  const fs = await import('node:fs');
  const path = await import('node:path');
  const { fileURLToPath } = await import('node:url');
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const load = (name) => JSON.parse(fs.readFileSync(path.join(root, 'test/fixtures/vehicles', name), 'utf8'));
  for (const name of ['valid-complete.json', 'valid-partial.json', 'valid-empty.json', 'session-restart.json']) {
    assert.equal(validateVehicleSnapshot(load(name)).valid, true, name);
  }
  assert.equal(validateVehicleSnapshot(load('invalid-duplicate.json')).valid, false);
});

test('live_vehicles client is disabled without URL and validates config', async () => {
  const harness = makeHarness(() => { throw new Error('must not fetch'); }, {
    MTR_UTILITIES_API_URL: '',
    LIVE_VEHICLES_DIMENSION: '',
  });
  const res = await harness.client.getResponse();
  assert.equal(res.ok, false);
  assert.equal(res.status, 404);
  assert.equal(res.error, VEHICLE_ERROR_CODES.DISABLED);
  assert.equal(harness.calls, 0);
  assert.equal(getLiveVehiclesConfig({}).dimension, DIM);
  assert.equal(getLiveVehiclesConfig({ MTR_UTILITIES_API_URL: 'ftp://x' }).enabled, false);
});

test('live_vehicles client single-flights concurrent requests, caches short TTL, updates age header, and never converts IDs', async () => {
  let resolveFetch;
  const gate = new Promise((r) => { resolveFetch = r; });
  const harness = makeHarness(async (url, init) => {
    assert.equal(url, 'http://mock.invalid/api/v1/vehicles?dimension=minecraft%3Aoverworld');
    assert.equal(init.headers.Authorization, 'Bearer secret-token');
    assert.equal(init.redirect, 'error');
    await gate;
    return jsonResponse(makeSnapshot(), { 'X-Server-Time': String(T0 + 120) });
  }, { MTR_UTILITIES_API_TOKEN: 'secret-token' });

  const p1 = harness.client.getResponse();
  const p2 = harness.client.getResponse();
  const p3 = harness.client.getResponse();
  await Promise.resolve();
  resolveFetch();
  const [r1, r2, r3] = await Promise.all([p1, p2, p3]);
  assert.equal(harness.calls, 1, 'concurrent requests share one upstream fetch');
  assert.equal(r1.ok, true);
  assert.equal(r2.ok, true);
  assert.equal(r3.ok, true);
  assert.equal(r1.snapshot.sessionId, makeSnapshot().sessionId);
  assert.equal(r1.snapshot.sequence, 10245);
  assert.equal(r1.snapshot.capturedAt, T0);
  assert.equal(r1.ageMs, 120, 'age = X-Server-Time - capturedAt + rtt(0)');

  // Cache hit within 250 ms uses monotonic clock; age increases, snapshot identical.
  harness.advance(100);
  const cached = await harness.client.getResponse();
  assert.equal(harness.calls, 1);
  assert.equal(cached.ok, true);
  assert.equal(cached.snapshot.capturedAt, T0);
  assert.equal(cached.ageMs, 220);

  // After TTL but while cached snapshot age still < 2s, fetch new generation.
  harness.advance(200);
  const resNew = await (async () => {
    const h2 = harness;
    // update mock response timestamp by wrapping handler? easier: new request returns same fetch handler with T0 age 420 >? still under 2s
    return h2.client.getResponse();
  })();
  assert.equal(harness.calls, 2);
  assert.equal(resNew.ok, true);

  const diag = harness.client.getDiagnostics();
  assert.equal(diag.requests, 2);
  assert.equal(diag.coalesced >= 2, true);
  assert.equal(JSON.stringify(diag).includes('secret-token'), false);
  assert.equal(harness.client.getConfig().token, '[redacted]');
});

test('live_vehicles client stale ceiling, clock anomalies, upstream 401/404, invalid JSON/schema, redirect and size limits are distinguished', async () => {
  // Already too old snapshot: 2 s ceiling -> 503 VEHICLES_STALE, never 200.
  {
    const h = makeHarness(async (_u, _i, n) => jsonResponse(
      makeSnapshot({ sequence: 100 + n, capturedAt: T0 + (n === 1 ? 0 : 3000) }),
      { 'X-Server-Time': String(T0 + 2600) }
    ));
    const r = await h.client.getResponse();
    assert.equal(r.ok, false);
    assert.equal(r.status, 503);
    assert.equal(r.error, VEHICLE_ERROR_CODES.STALE);
  }

  // Missing X-Server-Time and large negative age are clock errors; small negative skew clamps to 0.
  {
    const h = makeHarness(async () => jsonResponse(makeSnapshot()));
    const r = await h.client.getResponse();
    assert.equal(r.error, VEHICLE_ERROR_CODES.CLOCK_INVALID);
  }
  {
    const h = makeHarness(async () => jsonResponse(makeSnapshot(), { 'X-Server-Time': String(T0 - 20_000) }));
    const r = await h.client.getResponse();
    assert.equal(r.error, VEHICLE_ERROR_CODES.CLOCK_INVALID);
  }
  {
    const h = makeHarness(async () => jsonResponse(makeSnapshot(), { 'X-Server-Time': String(T0 - 500) }));
    const r = await h.client.getResponse();
    assert.equal(r.ok, true);
    assert.equal(r.ageMs, 0);
  }

  // Upstream status/errors and secret-free fixed codes.
  {
    const h = makeHarness(async () => new Response('token leaked here', { status: 401 }));
    const r = await h.client.getResponse();
    assert.equal(r.error, VEHICLE_ERROR_CODES.UPSTREAM_UNAUTHORIZED);
    assert.equal(JSON.stringify(r).includes('leaked'), false);
  }
  {
    const h = makeHarness(async () => new Response('not found', { status: 404 }));
    const r = await h.client.getResponse();
    assert.equal(r.error, VEHICLE_ERROR_CODES.UPSTREAM_NOT_FOUND);
  }
  {
    const h = makeHarness(async () => new Response('<html>', { status: 200, headers: { 'X-Server-Time': String(T0) } }));
    const r = await h.client.getResponse();
    assert.equal(r.error, VEHICLE_ERROR_CODES.INVALID_JSON);
  }
  {
    const h = makeHarness(async () => jsonResponse({ ...makeSnapshot(), schemaVersion: 9 }, { 'X-Server-Time': String(T0) }));
    const r = await h.client.getResponse();
    assert.equal(r.error, VEHICLE_ERROR_CODES.SCHEMA_MISMATCH);
  }
  {
    const h = makeHarness(async () => jsonResponse(makeSnapshot(), { 'X-Server-Time': String(T0) }, 302));
    const r = await h.client.getResponse();
    assert.equal(r.error, VEHICLE_ERROR_CODES.UPSTREAM_REDIRECT);
  }
  {
    const h = makeHarness(async () => {
      const payload = 'x'.repeat(2000);
      const stream = new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(payload));
          controller.close();
        },
      });
      return new Response(stream, { status: 200, headers: { 'X-Server-Time': String(T0) } });
    }, { LIVE_VEHICLES_MAX_BYTES: '1000' });
    const r = await h.client.getResponse();
    assert.equal(r.error, VEHICLE_ERROR_CODES.PAYLOAD_TOO_LARGE);
  }
});

test('live_vehicles client times out body reads, backs off lazily, and rejects sequence regression within a session', async () => {
  {
    const h = makeHarness(async (_u, init) => {
      return await new Promise((_, reject) => {
        init.signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })));
      });
    }, { LIVE_VEHICLES_TIMEOUT_MS: '50' });
    const r = await h.client.getResponse();
    assert.equal(r.error, VEHICLE_ERROR_CODES.TIMEOUT);
    assert.equal(r.status, 503);
  }

  // Lazy backoff: 1s first failure, no request within backoff, recovery resets.
  let fail = true;
  const h = makeHarness(async () => {
    if (fail) return new Response('', { status: 503 });
    return jsonResponse(makeSnapshot(), { 'X-Server-Time': String(T0) });
  });
  const r1 = await h.client.getResponse();
  assert.equal(r1.ok, false);
  assert.equal(h.calls, 1);
  h.advance(500);
  const r2 = await h.client.getResponse();
  assert.equal(r2.ok, false);
  assert.equal(h.calls, 1, 'no upstream fetch during failure backoff');
  h.advance(600);
  fail = false;
  const r3 = await h.client.getResponse();
  assert.equal(h.calls, 2);
  assert.equal(r3.ok, true);

  // Sequence regression in same session is rejected and old cached snapshot is not overwritten.
  let seq = 200;
  const h2 = makeHarness(async () => jsonResponse(
    makeSnapshot({ sequence: seq, capturedAt: T0 + 500 }),
    { 'X-Server-Time': String(T0 + 500) }
  ));
  const first = await h2.client.getResponse();
  assert.equal(first.ok, true);
  assert.equal(first.snapshot.sequence, 200);
  h2.advance(300);
  seq = 199;
  const regressed = await h2.client.getResponse();
  assert.equal(regressed.ok, false);
  assert.equal(regressed.error, VEHICLE_ERROR_CODES.SEQUENCE_REGRESSION);
  assert.equal(h2.client.getDiagnostics().lastError.category, 'sequence_regression');
});

import { spawn } from 'node:child_process';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
    srv.on('error', reject);
  });
}

function waitForLine(child, needle, timeoutMs = 5000) {
  return new Promise((resolve, reject) => {
    let out = '';
    const timer = setTimeout(() => reject(new Error(`timeout waiting for ${needle}: ${out}`)), timeoutMs);
    const onData = (buf) => {
      out += buf.toString();
      if (out.includes(needle)) {
        clearTimeout(timer);
        resolve(out);
      }
    };
    child.stdout.on('data', onData);
    child.stderr.on('data', (d) => { out += d.toString(); });
    child.once('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`server exited ${code}: ${out}`));
    });
  });
}

test('live_server /api/vehicles integration with mock upstream HTTP origin (synthetic fixture)', async (t) => {
  let upstreamCalls = 0;
  const payload = makeSnapshot({
    capturedAt: Date.now() - 100,
    vehicles: [
      makeVehicle('9223372036854775807'),
      makeVehicle('-9223372036854775808', { routeId: null, routeColor: null }),
    ],
  });
  const upstream = http.createServer((req, res) => {
    upstreamCalls++;
    if (req.url !== '/api/v1/vehicles?dimension=minecraft%3Aoverworld' || req.headers.authorization !== 'Bearer mod-token') {
      res.writeHead(401); res.end('{}'); return;
    }
    res.writeHead(200, {
      'Content-Type': 'application/json',
      'X-Server-Time': String(Date.now()),
    });
    res.end(JSON.stringify(payload));
  });
  await new Promise((r) => upstream.listen(0, '127.0.0.1', r));
  t.after(() => new Promise((r) => upstream.close(r)));
  const upstreamPort = upstream.address().port;

  const port = await getFreePort();
  const child = spawn(process.execPath, ['generator/live_server.mjs'], {
    cwd: ROOT,
    env: {
      ...process.env,
      LIVE_HOST: '127.0.0.1',
      LIVE_PORT: String(port),
      LIVE_UPSTREAM_SECRET: 'relay-secret',
      MTR_UTILITIES_API_URL: `http://127.0.0.1:${upstreamPort}`,
      MTR_UTILITIES_API_TOKEN: 'mod-token',
      LIVE_VEHICLES_VISIBILITY: 'all',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  t.after(() => { try { child.kill('SIGTERM'); } catch { /* ignore */ } });
  await waitForLine(child, 'Listening');

  const base = `http://127.0.0.1:${port}`;
  const noSecret = await fetch(`${base}/api/vehicles`);
  assert.equal(noSecret.status, 403);
  assert.equal(upstreamCalls, 0, 'unauthorized origin access must not reach MOD');
  const noSecretBody = await noSecret.text();
  assert.equal(noSecretBody.includes('relay-secret'), false);

  const post = await fetch(`${base}/api/vehicles`, { method: 'POST', headers: { 'X-Live-Secret': 'relay-secret' } });
  assert.equal(post.status, 405);
  assert.equal(upstreamCalls, 0);

  const ok = await fetch(`${base}/api/vehicles`, { headers: { 'X-Live-Secret': 'relay-secret' } });
  assert.equal(ok.status, 200);
  assert.equal(ok.headers.get('Cache-Control'), 'private, no-store');
  const age = Number(ok.headers.get('X-Vehicle-Age-Ms'));
  assert.ok(Number.isFinite(age) && age >= 0 && age < 2000, `age=${age}`);
  const body = await ok.json();
  assert.equal(body.vehicles[0].id, '9223372036854775807');
  assert.equal(body.vehicles[1].id, '-9223372036854775808');
  assert.equal(upstreamCalls, 1);

  // Node success cache coalesces sequential requests inside 250 ms TTL.
  const ok2 = await fetch(`${base}/api/vehicles`, { headers: { 'X-Live-Secret': 'relay-secret' } });
  assert.equal(ok2.status, 200);
  assert.equal(upstreamCalls, 1);
  const body2 = await ok2.json();
  assert.equal(body2.capturedAt, payload.capturedAt);
  assert.equal(body2.sequence, payload.sequence);
});

const PUBLIC_A = '000000000000000A';
const PUBLIC_B = '000000000000000B';
const HIDDEN_C = '000000000000000C';
const UNKNOWN_D = '000000000000000D';
const NULL_ROUTE_ID = '000000000000000E';

function metadataResponse(routes) {
  return jsonResponse({ data: { routes } });
}

function publicMockHandler({ vehiclesFactory, metadataFactory, vehiclesCalls = null }) {
  return async (url) => {
    if (String(url).endsWith('/mtr/api/map/stations-and-routes')) {
      return metadataFactory ? metadataFactory() : metadataResponse([
        { id: PUBLIC_A.toLowerCase(), hidden: false, name: '公開A' },
        { id: PUBLIC_B, hidden: false, name: '公開B' },
        { id: HIDDEN_C, hidden: true, name: '非公開C' },
        { id: '00000000000000FF', name: 'hidden省略' },
        { id: '00000000000000FE', hidden: 'false', name: 'hidden不正型' },
        { id: UNKNOWN_D, hidden: false, name: '重複1' },
        { id: UNKNOWN_D, hidden: false, name: '重複2' },
        { id: 'NOT_HEX', hidden: false, name: '不正ID' },
      ]);
    }
    if (vehiclesCalls) vehiclesCalls.count++;
    return jsonResponse(vehiclesFactory(), { 'X-Server-Time': String(vehiclesFactory().capturedAt) });
  };
}

function visibilitySnapshot(overrides = {}) {
  return makeSnapshot({
    capturedAt: T0,
    vehicles: [
      makeVehicle('101', { routeId: PUBLIC_A.toLowerCase(), routeName: '公開A車両' }),
      makeVehicle('102', { routeId: HIDDEN_C, routeName: '秘密車両C' }),
      makeVehicle('103', { routeId: UNKNOWN_D, routeName: '衝突車両D' }),
      makeVehicle('104', { routeId: null, routeName: '路線なし車両' }),
      makeVehicle('105', { routeId: '00000000000000FF', routeName: 'hidden省略車両' }),
      makeVehicle('106', { routeId: '00000000000000FE', routeName: 'hidden不正車両' }),
    ],
    ...overrides,
  });
}

test('V-R04 public mode default filters to verified public allowlist, preserves partial, and fails closed without metadata', async () => {
  assert.equal(getLiveVehiclesConfig({ MTR_UTILITIES_API_URL: 'http://x' }).visibility, 'public');
  assert.equal(getLiveVehiclesConfig({ MTR_UTILITIES_API_URL: 'http://x', LIVE_VEHICLES_VISIBILITY: 'all' }).visibility, 'all');
  assert.equal(getLiveVehiclesConfig({ MTR_UTILITIES_API_URL: 'http://x', LIVE_VEHICLES_VISIBILITY: 'bad' }).enabled, false);

  // Misconfiguration returns CONFIG_ERROR and makes no fetch.
  {
    const h = makeHarness(() => { throw new Error('must not fetch'); }, {
      LIVE_VEHICLES_VISIBILITY: 'bad',
      MTR_API_URL: 'http://mtr.invalid',
    });
    const r = await h.client.getResponse();
    assert.equal(r.error, VEHICLE_ERROR_CODES.CONFIG_ERROR);
    assert.equal(h.calls, 0);
  }

  // Missing MTR_API_URL in default public mode fails closed, never fetches vehicle upstream.
  {
    const h = makeHarness(() => { throw new Error('must not fetch'); }, {
      LIVE_VEHICLES_VISIBILITY: '',
      MTR_API_URL: '',
    });
    const r = await h.client.getResponse();
    assert.equal(r.error, VEHICLE_ERROR_CODES.VISIBILITY_UNAVAILABLE);
    assert.equal(r.status, 503);
    assert.equal(h.calls, 0);
  }

  const vehiclesCalls = { count: 0 };
  const h = makeHarness(publicMockHandler({
    vehiclesFactory: () => visibilitySnapshot({ partial: false }),
    vehiclesCalls,
  }), {
    LIVE_VEHICLES_VISIBILITY: 'public',
    MTR_API_URL: 'http://mtr.invalid',
  });
  const r = await h.client.getResponse();
  assert.equal(r.ok, true);
  assert.equal(r.status, 200);
  assert.deepEqual(r.snapshot.vehicles.map((v) => v.id), ['101']);
  assert.equal(r.snapshot.vehicles[0].routeId, PUBLIC_A.toLowerCase(), 'raw route ID preserved');
  assert.equal(r.snapshot.partial, false);
  assert.equal(r.snapshot.sequence, 10245);
  const serialized = JSON.stringify(r);
  for (const forbidden of ['"102"', '"103"', '"104"', '"105"', '"106"', '秘密車両C', '衝突車両D', '路線なし車両', 'hidden省略車両']) {
    assert.equal(serialized.includes(forbidden), false, `excluded value leaked: ${forbidden}`);
  }

  // Upstream partial stays true even when filtered; all allowed excluded -> normal [] with partial true.
  const partialVehicles = { ...visibilitySnapshot({ partial: true, sequence: 10246, capturedAt: T0 + 300 }), vehicles: [makeVehicle('102', { routeId: HIDDEN_C })] };
  const h2 = makeHarness(publicMockHandler({ vehiclesFactory: () => partialVehicles }), {
    LIVE_VEHICLES_VISIBILITY: 'public',
    MTR_API_URL: 'http://mtr.invalid',
  });
  const rp = await h2.client.getResponse();
  assert.equal(rp.ok, true);
  assert.deepEqual(rp.snapshot.vehicles, []);
  assert.equal(rp.snapshot.partial, true);

  // Normal empty allowlist yields normal 200 filtered empty array (partial false), not unavailable.
  const h3 = makeHarness(publicMockHandler({
    vehiclesFactory: () => visibilitySnapshot({ sequence: 10247 }),
    metadataFactory: () => metadataResponse([{ id: HIDDEN_C, hidden: true }]),
  }), {
    LIVE_VEHICLES_VISIBILITY: 'public',
    MTR_API_URL: 'http://mtr.invalid',
  });
  const re = await h3.client.getResponse();
  assert.equal(re.ok, true);
  assert.deepEqual(re.snapshot.vehicles, []);
  assert.equal(re.snapshot.partial, false);
});

test('V-R04 all mode serves upstream-target vehicles without metadata fetch', async () => {
  const h = makeHarness(publicMockHandler({
    vehiclesFactory: () => visibilitySnapshot(),
    metadataFactory: () => { throw new Error('metadata must not be fetched'); },
  }), {
    LIVE_VEHICLES_VISIBILITY: 'all',
    MTR_API_URL: 'http://mtr.invalid',
  });
  const r = await h.client.getResponse();
  assert.equal(r.ok, true);
  assert.deepEqual(r.snapshot.vehicles.map((v) => v.id), ['101', '102', '103', '104', '105', '106']);
  assert.equal(h.calls, 1, 'only vehicle upstream fetched');
});

test('V-R04 metadata failures/expiry are fail-closed and never serve stale vehicle cache', async () => {
  for (const badMeta of [
    () => new Response('not json', { status: 200 }),
    () => jsonResponse({ data: {} }),
    () => jsonResponse({ data: { routes: 'nope' } }),
    () => new Response('', { status: 503 }),
    () => { throw new Error('network'); },
  ]) {
    let vehicleCalls = 0;
    const h = makeHarness(async (url) => {
      if (String(url).endsWith('/mtr/api/map/stations-and-routes')) return badMeta();
      vehicleCalls++;
      return jsonResponse(visibilitySnapshot(), { 'X-Server-Time': String(T0) });
    }, { LIVE_VEHICLES_VISIBILITY: 'public', MTR_API_URL: 'http://mtr.invalid' });
    const r = await h.client.getResponse();
    assert.equal(r.ok, false);
    assert.equal(r.status, 503);
    assert.equal(r.error, VEHICLE_ERROR_CODES.VISIBILITY_UNAVAILABLE);
    assert.equal(vehicleCalls, 0, 'metadata failure must prevent vehicle data response');
  }

  // Metadata expiry invalidates vehicle cache; refresh failure -> unavailable, not old 200.
  let metaFail = false;
  let metaCalls = 0;
  const h = makeHarness(async (url) => {
    if (String(url).endsWith('/mtr/api/map/stations-and-routes')) {
      metaCalls++;
      if (metaFail) return new Response('', { status: 503 });
      return metadataResponse([{ id: PUBLIC_A, hidden: false }]);
    }
    return jsonResponse(visibilitySnapshot(), { 'X-Server-Time': String(T0) });
  }, {
    LIVE_VEHICLES_VISIBILITY: 'public',
    MTR_API_URL: 'http://mtr.invalid',
    LIVE_VEHICLES_VISIBILITY_TTL_MS: '1000',
    LIVE_VEHICLES_CACHE_MS: '5000',
  });
  assert.equal((await h.client.getResponse()).ok, true);
  h.advance(500);
  assert.equal((await h.client.getResponse()).ok, true, 'still within metadata TTL');
  h.advance(600); // metadata expired (>1000), vehicle cache TTL still <5000
  metaFail = true;
  const expired = await h.client.getResponse();
  assert.equal(expired.ok, false);
  assert.equal(expired.status, 503);
  assert.equal(expired.error, VEHICLE_ERROR_CODES.VISIBILITY_UNAVAILABLE);
  assert.equal(metaCalls, 2);
});

test('V-R04 allowlist change invalidates cache, blocks old in-flight result, and waits for new sequence', async () => {
  let hiddenPublic = false; // when true, PUBLIC_A becomes hidden
  let metaCalls = 0;
  let vehicleSeq = 1;
  let gate = null;
  let signalVehicleStarted = null;
  const h = makeHarness(async (url) => {
    if (String(url).endsWith('/mtr/api/map/stations-and-routes')) {
      metaCalls++;
      return metadataResponse([
        { id: PUBLIC_A, hidden: hiddenPublic },
        { id: PUBLIC_B, hidden: false },
      ]);
    }
    if (gate) {
      if (signalVehicleStarted) { signalVehicleStarted(); signalVehicleStarted = null; }
      await gate;
    }
    const snap = makeSnapshot({
      sequence: vehicleSeq,
      capturedAt: T0 + (vehicleSeq - 1) * 1000,
      vehicles: [
        makeVehicle('101', { routeId: PUBLIC_A, routeName: 'A' }),
        makeVehicle('102', { routeId: PUBLIC_B, routeName: 'B' }),
      ],
    });
    return jsonResponse(snap, { 'X-Server-Time': String(snap.capturedAt) });
  }, {
    LIVE_VEHICLES_VISIBILITY: 'public',
    MTR_API_URL: 'http://mtr.invalid',
    LIVE_VEHICLES_VISIBILITY_TTL_MS: '1000',
    LIVE_VEHICLES_CACHE_MS: '100',
  });
  const first = await h.client.getResponse();
  assert.deepEqual(first.snapshot.vehicles.map((v) => v.id), ['101', '102']);
  assert.equal(metaCalls, 1);

  // Policy changes A -> hidden. Cache invalidated; same upstream sequence must not be served with a new filter.
  hiddenPublic = true;
  h.advance(1200);
  const blocked = await h.client.getResponse();
  assert.equal(blocked.ok, false);
  assert.equal(blocked.status, 503);
  assert.equal(blocked.error, VEHICLE_ERROR_CODES.VISIBILITY_CHANGED);
  assert.equal(metaCalls, 2);
  // No old body leaked in error result.
  assert.equal(JSON.stringify(blocked).includes('101'), false);

  // New sequence arrives; filtered response is served with B only.
  vehicleSeq = 2;
  const allowed = await h.client.getResponse();
  assert.equal(allowed.ok, true);
  assert.deepEqual(allowed.snapshot.vehicles.map((v) => v.id), ['102']);
  assert.equal(allowed.snapshot.sequence, 2);

  // In-flight request started under old policy must not revive old cache after allowlist changes.
  hiddenPublic = false;
  h.advance(1200); // metadata expired again
  // Fetch metadata/vehicles with a gated vehicle response: start request, then change policy before it resolves.
  let release;
  gate = new Promise((r) => { release = r; });
  let vehicleStartedPromise = new Promise((r) => { signalVehicleStarted = r; });
  vehicleSeq = 3;
  const inFlight = h.client.getResponse();
  await vehicleStartedPromise;
  // Metadata TTL (1000 ms) expires while the old-policy vehicle fetch is still in flight.
  h.advance(1200);
  hiddenPublic = true;
  const secondCall = h.client.getResponse();
  // Let secondCall's metadata refresh apply the new allowlist generation while the old vehicle fetch is still gated.
  await new Promise((r) => setTimeout(r, 0));
  // secondCall waits for old inflight; release old upstream response.
  release();
  gate = null;
  const [oldRes, newRes] = await Promise.all([inFlight, secondCall]);
  assert.equal(oldRes.ok, false, 'old in-flight policy result must not be returned as 200');
  assert.equal(JSON.stringify(oldRes).includes('"101"'), false);
  assert.equal(newRes.ok === true ? JSON.stringify(newRes).includes('101') : true, true);
  // A subsequent call after policy settled must not serve old A; same/new sequence rules remain.
  const after = await h.client.getResponse();
  if (after.ok) assert.equal(after.snapshot.vehicles.some((v) => v.id === '101'), false);
});

test('V-R03 Node duplicate sequence keeps monotonic age under wall-clock rollback and rejects inconsistent same generation', async () => {
  let current = makeSnapshot({ sequence: 500, capturedAt: T0, vehicles: [makeVehicle('101')] });
  let headerTime = T0;
  const h = makeHarness(async () => jsonResponse(current, { 'X-Server-Time': String(headerTime) }), {
    LIVE_VEHICLES_VISIBILITY: 'all',
    LIVE_VEHICLES_CACHE_MS: '250',
  });
  const r0 = await h.client.getResponse();
  assert.equal(r0.ok, true);
  assert.equal(r0.ageMs, 0);
  // Same sequence repeated with rolled-back MOD clock stays monotonically older (never refreshed to 0).
  h.advance(300);
  headerTime = T0 - 200; // rollback within small skew clamp
  const r1 = await h.client.getResponse();
  assert.equal(r1.ok, true);
  assert.ok(Math.abs(r1.ageMs - 300) < 1e-6, `expected monotonic 300 got ${r1.ageMs}`);
  h.advance(300);
  const r2 = await h.client.getResponse();
  assert.equal(r2.ok, true);
  assert.ok(Math.abs(r2.ageMs - 600) < 1e-6, `expected monotonic 600 got ${r2.ageMs}`);
  // Age continues past ceiling: duplicate generation must not bypass freshness.
  h.advance(1500);
  const stale = await h.client.getResponse();
  assert.equal(stale.ok, false);
  assert.equal(stale.status, 503);
  assert.equal(stale.error, VEHICLE_ERROR_CODES.STALE);

  // Same sequence with changed capturedAt or payload is inconsistent, not overwritten.
  const h2 = makeHarness(async () => jsonResponse(current, { 'X-Server-Time': String(current.capturedAt) }), {
    LIVE_VEHICLES_VISIBILITY: 'all',
    LIVE_VEHICLES_CACHE_MS: '0',
  });
  current = makeSnapshot({ sequence: 600, capturedAt: T0, vehicles: [makeVehicle('101')] });
  assert.equal((await h2.client.getResponse()).ok, true);
  h2.advance(10);
  current = makeSnapshot({ sequence: 600, capturedAt: T0 + 1, vehicles: [makeVehicle('101')] });
  const badTime = await h2.client.getResponse();
  assert.equal(badTime.ok, false);
  assert.equal(badTime.error, VEHICLE_ERROR_CODES.UPSTREAM_INCONSISTENT);
  assert.equal(h2.client.getDiagnostics().hasCachedSnapshot, true, 'old valid cache is not overwritten by inconsistent generation');

  const h3 = makeHarness(async () => jsonResponse(current, { 'X-Server-Time': String(current.capturedAt) }), {
    LIVE_VEHICLES_VISIBILITY: 'all',
    LIVE_VEHICLES_CACHE_MS: '0',
  });
  current = makeSnapshot({ sequence: 700, capturedAt: T0, vehicles: [makeVehicle('101', { routeName: '旧名' })] });
  assert.equal((await h3.client.getResponse()).ok, true);
  h3.advance(10);
  const changedPayload = makeSnapshot({ sequence: 700, capturedAt: T0, vehicles: [makeVehicle('101', { routeName: '改変名' })] });
  current = changedPayload;
  const badData = await h3.client.getResponse();
  assert.equal(badData.ok, false);
  assert.equal(badData.error, VEHICLE_ERROR_CODES.UPSTREAM_INCONSISTENT);
  // Force/recover with a new sequence; inconsistent payload never became cache.
  h3.advance(1100);
  current = makeSnapshot({ sequence: 701, capturedAt: T0 + 1000, vehicles: [makeVehicle('101', { routeName: '新世代' })] });
  const recovered = await h3.client.getResponse();
  assert.equal(recovered.ok, true);
  assert.equal(recovered.snapshot.sequence, 701);
  assert.equal(recovered.snapshot.vehicles[0].routeName, '新世代');
});

test('V-R03 Node max age setting cannot relax the 2000 ms ceiling', async () => {
  const h = makeHarness(async () => jsonResponse(
    makeSnapshot({ sequence: 1, capturedAt: T0 }),
    { 'X-Server-Time': String(T0 + 3000) }
  ), {
    LIVE_VEHICLES_VISIBILITY: 'all',
    LIVE_VEHICLES_MAX_AGE_MS: '10000',
  });
  assert.equal(h.client.getConfig().maxAgeMs, 2000);
  const r = await h.client.getResponse();
  assert.equal(r.ok, false);
  assert.equal(r.error, VEHICLE_ERROR_CODES.STALE);
});

test('V-R04 live_server public mode HTTP body excludes non-public vehicle IDs/names/coordinates', async (t) => {
  const PUBLIC = '00000000000000AA';
  const HIDDEN = '00000000000000BB';
  const nowMs = Date.now();
  const upstream = http.createServer((req, res) => {
    if (req.url === '/mtr/api/map/stations-and-routes') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ data: { routes: [
        { id: PUBLIC, hidden: false, name: '公開線' },
        { id: HIDDEN, hidden: true, name: '非公開線' },
      ] } }));
      return;
    }
    if (req.url === '/api/v1/vehicles?dimension=minecraft%3Aoverworld') {
      const payload = makeSnapshot({
        capturedAt: nowMs - 100,
        vehicles: [
          makeVehicle('101', { routeId: PUBLIC, routeName: '公開列車' }),
          makeVehicle('102', {
            routeId: HIDDEN,
            routeName: 'SECRET_ROUTE_NAME',
            destination: 'SECRET_DEST',
            cars: [{ index: 0, anchor1: [12345.5, 65, -6789.5], anchor2: [12359.5, 65, -6789.5], length: 20, width: 2.8 }],
          }),
          makeVehicle('103', { routeId: null, routeName: 'SECRET_NULL_ROUTE' }),
        ],
      });
      res.writeHead(200, { 'Content-Type': 'application/json', 'X-Server-Time': String(nowMs) });
      res.end(JSON.stringify(payload));
      return;
    }
    res.writeHead(404); res.end('{}');
  });
  await new Promise((r) => upstream.listen(0, '127.0.0.1', r));
  t.after(() => new Promise((r) => upstream.close(r)));
  const upstreamPort = upstream.address().port;
  const port = await getFreePort();
  const child = spawn(process.execPath, ['generator/live_server.mjs'], {
    cwd: ROOT,
    env: {
      ...process.env,
      LIVE_HOST: '127.0.0.1',
      LIVE_PORT: String(port),
      LIVE_UPSTREAM_SECRET: 'relay-secret',
      MTR_UTILITIES_API_URL: `http://127.0.0.1:${upstreamPort}`,
      MTR_API_URL: `http://127.0.0.1:${upstreamPort}`,
      LIVE_VEHICLES_VISIBILITY: '',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  t.after(() => { try { child.kill('SIGTERM'); } catch { /* ignore */ } });
  await waitForLine(child, 'Listening');
  const res = await fetch(`http://127.0.0.1:${port}/api/vehicles`, { headers: { 'X-Live-Secret': 'relay-secret' } });
  assert.equal(res.status, 200);
  const text = await res.text();
  const body = JSON.parse(text);
  assert.deepEqual(body.vehicles.map((v) => v.id), ['101']);
  for (const forbidden of ['"102"', '"103"', 'SECRET_ROUTE_NAME', 'SECRET_DEST', 'SECRET_NULL_ROUTE', '12345.5', '-6789.5']) {
    assert.equal(text.includes(forbidden), false, `excluded secret leaked: ${forbidden}`);
  }
});

test('V-R08: metadata expiry during an in-flight vehicle fetch fails closed (refresh failure, expiration, recovery)', async () => {
  let metaCalls = 0;
  let metaFail = false;
  let vehicleCalls = 0;
  let vehicleSeq = 1;
  let releaseVehicle = null;
  let signalVehicleStarted = null;
  const vehicleGate = new Promise((r) => { releaseVehicle = r; });
  const h = makeHarness(async (url) => {
    if (String(url).endsWith('/mtr/api/map/stations-and-routes')) {
      metaCalls++;
      if (metaFail) return new Response('', { status: 503 });
      return metadataResponse([{ id: PUBLIC_A, hidden: false }]);
    }
    vehicleCalls++;
    if (vehicleCalls === 1) {
      if (signalVehicleStarted) { signalVehicleStarted(); signalVehicleStarted = null; }
      await vehicleGate;
    }
    const seq = vehicleSeq++;
    const snap = visibilitySnapshot({ sequence: seq, capturedAt: T0 + (seq - 1) * 1000 });
    return jsonResponse(snap, { 'X-Server-Time': String(snap.capturedAt) });
  }, {
    LIVE_VEHICLES_VISIBILITY: 'public',
    MTR_API_URL: 'http://mtr.invalid',
    LIVE_VEHICLES_VISIBILITY_TTL_MS: '1000',
    LIVE_VEHICLES_CACHE_MS: '5000',
  });

  const started = new Promise((r) => { signalVehicleStarted = r; });
  const inFlight = h.client.getResponse();
  await started;
  // Metadata TTL expires while the vehicle request is still waiting on upstream.
  h.advance(1200);
  metaFail = true;
  const refreshFailed = await h.client.getResponse();
  assert.equal(refreshFailed.ok, false);
  assert.equal(refreshFailed.status, 503);
  assert.equal(refreshFailed.error, VEHICLE_ERROR_CODES.VISIBILITY_UNAVAILABLE);
  assert.equal(metaCalls, 2);

  releaseVehicle();
  const old = await inFlight;
  assert.equal(old.ok, false, 'in-flight request started before expiry must not become 200');
  assert.equal(old.status, 503);
  assert.equal(old.error, VEHICLE_ERROR_CODES.VISIBILITY_CHANGED);
  assert.equal(JSON.stringify(old).includes('"101"'), false);
  assert.equal(h.client.getDiagnostics().hasCachedSnapshot, false);

  // Retry within metadata backoff fails closed; no cached vehicle data is served.
  const duringBackoff = await h.client.getResponse();
  assert.equal(duringBackoff.ok, false);
  assert.equal(duringBackoff.status, 503);

  // After backoff, successful refresh recovers with a fresh upstream fetch.
  h.advance(1000);
  metaFail = false;
  const recovered = await h.client.getResponse();
  assert.equal(recovered.ok, true);
  assert.equal(recovered.status, 200);
  assert.deepEqual(recovered.snapshot.vehicles.map((v) => v.id), ['101']);
  assert.equal(metaCalls, 3);
});

test('V-R08: successful metadata refresh (same or changed content) invalidates old in-flight response', async () => {
  let hiddenPublic = false;
  let metaCalls = 0;
  let vehicleCalls = 0;
  let vehicleSeq = 1;
  let release = null;
  let signalStarted = null;
  let gate = null;
  const h = makeHarness(async (url) => {
    if (String(url).endsWith('/mtr/api/map/stations-and-routes')) {
      metaCalls++;
      return metadataResponse([
        { id: PUBLIC_A, hidden: hiddenPublic },
        { id: PUBLIC_B, hidden: false },
      ]);
    }
    vehicleCalls++;
    if (gate) {
      if (signalStarted) { signalStarted(); signalStarted = null; }
      await gate;
    }
    const seq = vehicleSeq++;
    const snap = visibilitySnapshot({
      sequence: seq,
      capturedAt: T0 + (seq - 1) * 1000,
      vehicles: [
        makeVehicle('101', { routeId: PUBLIC_A, routeName: 'A' }),
        makeVehicle('102', { routeId: PUBLIC_B, routeName: 'B' }),
      ],
    });
    return jsonResponse(snap, { 'X-Server-Time': String(snap.capturedAt) });
  }, {
    LIVE_VEHICLES_VISIBILITY: 'public',
    MTR_API_URL: 'http://mtr.invalid',
    LIVE_VEHICLES_VISIBILITY_TTL_MS: '1000',
    LIVE_VEHICLES_CACHE_MS: '100',
  });

  // Warm metadata and establish baseline.
  const warm = await h.client.getResponse();
  assert.equal(warm.ok, true);
  assert.equal(metaCalls, 1);

  // Same metadata content refresh while an old-policy request is in flight.
  h.advance(900);
  let releaseGate;
  gate = new Promise((r) => { releaseGate = r; });
  let startedPromise = new Promise((r) => { signalStarted = r; });
  const oldInFlight = h.client.getResponse();
  await startedPromise;
  h.advance(200); // expires metadata (TTL 1000) and vehicle cache TTL
  const refreshCall = h.client.getResponse();
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(metaCalls, 2, 'concurrent refresh uses single-flight metadata fetch with same content');
  releaseGate();
  gate = null;
  const [oldRes, newRes] = await Promise.all([oldInFlight, refreshCall]);
  assert.equal(oldRes.ok, false, 'expired-context in-flight must not return 200 after same-content refresh');
  assert.equal(oldRes.status, 503);
  assert.equal(newRes.ok, false, 'coalesced request shares the rejected in-flight result, never old 200');
  assert.equal(newRes.status, 503);

  // Next request fetches again with the current epoch and succeeds.
  const next = await h.client.getResponse();
  assert.equal(next.ok, true);
  assert.deepEqual(next.snapshot.vehicles.map((v) => v.id), ['101', '102']);

  // Changed allowlist during an in-flight vehicle fetch also blocks old 200.
  h.advance(900);
  releaseGate = null;
  gate = new Promise((r) => { releaseGate = r; });
  startedPromise = new Promise((r) => { signalStarted = r; });
  const oldInFlight2 = h.client.getResponse();
  await startedPromise;
  h.advance(200);
  hiddenPublic = true;
  const refreshCall2 = h.client.getResponse();
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(metaCalls, 3);
  releaseGate();
  gate = null;
  const [oldRes2, newRes2] = await Promise.all([oldInFlight2, refreshCall2]);
  assert.equal(oldRes2.ok, false);
  assert.equal(newRes2.ok, false);
  assert.equal(JSON.stringify(oldRes2).includes('"101"'), false);
  assert.equal(JSON.stringify(newRes2).includes('"101"'), false);
  const afterChange = await h.client.getResponse();
  assert.equal(afterChange.ok, true);
  assert.equal(afterChange.snapshot.partial, false);
  assert.equal(afterChange.snapshot.vehicles.some((v) => v.id === '101'), false, 'hidden route A must not be served');
  assert.deepEqual(afterChange.snapshot.vehicles.map((v) => v.id), ['102']);
});

test('V-R08: TTL boundary, empty allowlist, parallel requests, and all/public cache isolation', async () => {
  let metaCalls = 0;
  let vehicleCalls = 0;
  let vehicleSeq = 1;
  let metaMode = 'publicA';
  const h = makeHarness(async (url) => {
    if (String(url).endsWith('/mtr/api/map/stations-and-routes')) {
      metaCalls++;
      if (metaMode === 'empty') return metadataResponse([{ id: PUBLIC_B, hidden: true }]);
      return metadataResponse([{ id: PUBLIC_A, hidden: false }]);
    }
    vehicleCalls++;
    const seq = vehicleSeq++;
    const snap = makeSnapshot({
      sequence: seq,
      capturedAt: T0 + (seq - 1) * 100,
      vehicles: [
        makeVehicle('101', { routeId: PUBLIC_A, routeName: '公開A' }),
        makeVehicle('102', { routeId: HIDDEN_C, routeName: '秘密C' }),
      ],
    });
    return jsonResponse(snap, { 'X-Server-Time': String(snap.capturedAt) });
  }, {
    LIVE_VEHICLES_VISIBILITY: 'public',
    MTR_API_URL: 'http://mtr.invalid',
    LIVE_VEHICLES_VISIBILITY_TTL_MS: '1000',
    LIVE_VEHICLES_CACHE_MS: '0',
  });

  // TTL boundary: valid at < 1000 ms, expired at exactly 1000 ms.
  assert.equal((await h.client.getResponse()).ok, true);
  assert.equal(metaCalls, 1);
  h.advance(999);
  assert.equal((await h.client.getResponse()).ok, true);
  assert.equal(metaCalls, 1, 'still valid just before TTL');
  assert.equal(vehicleCalls, 2, 'cache TTL 0 fetches new vehicles without metadata refresh');
  h.advance(1);
  assert.equal((await h.client.getResponse()).ok, true);
  assert.equal(metaCalls, 2, 'exactly at TTL boundary refreshes metadata');

  // Multiple concurrent callers share single metadata + vehicle fetches and only see public data.
  h.advance(1100);
  const parallel = await Promise.all([
    h.client.getResponse(),
    h.client.getResponse(),
    h.client.getResponse(),
  ]);
  assert.equal(metaCalls, 3, 'parallel metadata fetch is single-flight');
  assert.equal(vehicleCalls, 4, 'parallel vehicle fetch is coalesced');
  for (const r of parallel) {
    assert.equal(r.ok, true);
    assert.deepEqual(r.snapshot.vehicles.map((v) => v.id), ['101']);
  }

  // Normal empty allowlist still returns 200 with zero visible vehicles.
  h.advance(1100);
  metaMode = 'empty';
  const empty = await h.client.getResponse();
  assert.equal(empty.ok, true);
  assert.deepEqual(empty.snapshot.vehicles, []);

  // An `all` cache entry must never be reused when the same client becomes `public`.
  metaMode = 'publicA';
  h.env.LIVE_VEHICLES_VISIBILITY = 'all';
  h.env.LIVE_VEHICLES_CACHE_MS = '5000';
  // Use a fresh client/harness to avoid zero-TTL capture above.
  const allH = makeHarness(async (url) => {
    if (String(url).endsWith('/mtr/api/map/stations-and-routes')) {
      metaCalls++;
      return metadataResponse([{ id: PUBLIC_A, hidden: false }]);
    }
    vehicleCalls++;
    const snap = makeSnapshot({
      sequence: 1,
      capturedAt: T0,
      vehicles: [
        makeVehicle('101', { routeId: PUBLIC_A }),
        makeVehicle('102', { routeId: HIDDEN_C }),
      ],
    });
    return jsonResponse(snap, { 'X-Server-Time': String(T0) });
  }, {
    LIVE_VEHICLES_VISIBILITY: 'all',
    MTR_API_URL: 'http://mtr.invalid',
    LIVE_VEHICLES_CACHE_MS: '5000',
  });
  const allRes = await allH.client.getResponse();
  assert.equal(allRes.ok, true);
  assert.deepEqual(allRes.snapshot.vehicles.map((v) => v.id), ['101', '102']);
  allH.env.LIVE_VEHICLES_VISIBILITY = 'public';
  const publicRes = await allH.client.getResponse();
  assert.equal(publicRes.ok, true);
  assert.deepEqual(publicRes.snapshot.vehicles.map((v) => v.id), ['101'], 'all cache not reused for public');
});
