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
