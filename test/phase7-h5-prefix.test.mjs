import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import { spawn } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { HybridTrainEngine, resolveObservationAgeUpperMs } from '../worker/public/routing/hybrid-train.js';
import { HybridStreamTransport, SseEventParser } from '../worker/public/routing/hybrid-transport.js';
import { SharedStreamHub } from '../generator/stream_hub.mjs';
import { createMcwwStatusProbe, normalizeMcwwStatus } from '../generator/mcww_status_probe.mjs';
import { createLiveVehiclesClient } from '../generator/live_vehicles.mjs';
import workerHandler from '../worker/src/index.ts';
import { signSession } from '../worker/src/auth.ts';

const T0 = 1_800_000_000_000;
const ROUTE = '1111111111111111';
const DIM = 'minecraft:overworld';
const flush = async () => { for (let i = 0; i < 8; i++) await new Promise(r => setImmediate(r)); };

function makeTrack() {
  return {
    runs: [{ runId: 0, pts: [[0, 0, 70], [2000, 0, 70]], cum: new Float64Array([0, 2000]), ys: new Float32Array([70, 70]), totalArc: 2000 }],
    hops: [{ index: 0, resolved: true, length: 2000, runId: 0, runStartDist: 0, runEndDist: 2000 }],
    stops: [{ index: 0, missing: false, runId: 0, runDist: 0, name: 'A' }, { index: 1, missing: false, runId: 0, runDist: 2000, name: 'B' }],
    nHops: 1, allResolved: true,
  };
}
function makeBaselineModel(track) {
  return {
    uid: 'journey-1', routeId: ROUTE, track,
    evaluateAt(timeMs) {
      const s = Math.max(0, Math.min(2000, 10 * ((timeMs - T0) / 1000)));
      const stopped = s >= 2000;
      return {
        ok: true, s, runId: 0, runMax: 2000, standaloneStopIdx: -1,
        rawState: {
          rawCenterDist: s, stopped, speedKmh: stopped ? 0 : 36, phase: stopped ? 'stopped' : 'cruise',
          curStopIdx: 0, hopFrac: s / 2000, atStopName: stopped ? 'B' : '', nextStopName: 'B', etaSec: 0,
        },
      };
    },
  };
}
function snapshot(seq, capturedAt, centerS, sessionId = 'sess-A') {
  const cars = [0, 1].map((index) => {
    const cx = centerS + (0.5 - index) * 20;
    return { index, anchor1: [cx - 6, 70, 0], anchor2: [cx + 6, 70, 0], length: 20, width: 2.8 };
  });
  return {
    schemaVersion: 1, sessionId, sequence: seq, capturedAt, dimension: DIM, partial: false,
    vehicles: [{ id: '900000000000000001', routeId: ROUTE, routeName: '試験線', routeNumber: 'T', routeColor: 1, destination: 'B', nextStation: 'B', speedKmh: 36, deviationMillis: null, scheduleAvailable: true, realTimeSchedule: null, cars }],
  };
}

test('pre-fix: visibility expiry clears old observations, fresh normal observation with valid metadata recovers', () => {
  const track = makeTrack();
  const baseline = makeBaselineModel(track);
  const engine = new HybridTrainEngine({ nowPerf: () => 0, routeTrackProvider: () => track, alphaS: 1 });
  let r = engine.ingestSnapshot(snapshot(1, T0 + 15000, 150), {
    nowPerf: 15000, ageUpperMs: 100, baselineAtObservation: [baseline],
    visibility: { generation: 'g1', validUntilPerf: 30000 },
  });
  assert.equal(r.accepted, true);
  assert.equal(r.summary.confirmed, 1);
  let p = engine.predict(29000, { upstreamNowMs: T0 + 29000 });
  assert.equal(p.tracks.length, 1);
  // After allowlist expiry: old predicted observation must disappear fail-closed.
  p = engine.predict(31000, { upstreamNowMs: T0 + 31000 });
  assert.equal(p.tracks.length, 0);
  assert.equal(engine.getMetrics().visibilityStale, true);
  assert.equal(engine.getMetrics().stats.visibilityInvalidations, 1);
  // A new normal observation with authoritative valid visibility metadata recovers (no permanent latch).
  r = engine.ingestSnapshot(snapshot(2, T0 + 45000, 450), {
    nowPerf: 46000, ageUpperMs: 100, baselineAtObservation: [baseline],
    visibility: { generation: 'g1', validUntilPerf: 90000 },
  });
  assert.equal(r.accepted, true);
  assert.equal(r.summary.confirmed, 1);
  assert.equal(engine.getMetrics().visibilityStale, false);
  assert.equal(engine.getMetrics().stats.visibilityRecoveries, 1);
  p = engine.predict(47000, { upstreamNowMs: T0 + 47000 });
  assert.equal(p.tracks.length, 1);
  assert.equal(p.tracks[0].status, 'observation_corrected');
  // Expired incoming visibility metadata is still rejected fail-closed.
  p = engine.predict(95000, { upstreamNowMs: T0 + 95000 });
  assert.equal(p.tracks.length, 0);
  r = engine.ingestSnapshot(snapshot(3, T0 + 90000, 900), {
    nowPerf: 96000, ageUpperMs: 100, baselineAtObservation: [baseline],
    visibility: { generation: 'g1', validUntilPerf: 95000 },
  });
  assert.equal(r.accepted, false);
  assert.equal(r.reason, 'visibility_expired');
  // Fresh metadata without validUntilPerf cannot recover from stale state.
  r = engine.ingestSnapshot(snapshot(4, T0 + 105000, 999), {
    nowPerf: 106000, ageUpperMs: 100, baselineAtObservation: [baseline],
    visibility: { generation: 'g2' },
  });
  assert.equal(r.accepted, false);
  assert.equal(r.reason, 'visibility_stale');
  // Missing visibility metadata also stays fail-closed while stale.
  r = engine.ingestSnapshot(snapshot(5, T0 + 120000, 1200), {
    nowPerf: 121000, ageUpperMs: 100, baselineAtObservation: [baseline],
  });
  assert.equal(r.accepted, false);
  assert.equal(r.reason, 'visibility_stale');
});

test('pre-fix: visibility generation change invalidates prior tracks and accepts new generation atomically', () => {
  const track = makeTrack();
  const baseline = makeBaselineModel(track);
  const engine = new HybridTrainEngine({ nowPerf: () => 0, routeTrackProvider: () => track, alphaS: 1 });
  let r = engine.ingestSnapshot(snapshot(1, T0 + 15000, 150), {
    nowPerf: 15000, ageUpperMs: 100, baselineAtObservation: [baseline],
    visibility: { generation: 'g1', validUntilPerf: 60000 },
  });
  assert.equal(r.accepted, true);
  assert.equal(engine.getTracks().length, 1);
  r = engine.ingestSnapshot(snapshot(2, T0 + 30000, 300), {
    nowPerf: 30000, ageUpperMs: 100, baselineAtObservation: [baseline],
    visibility: { generation: 'g2', validUntilPerf: 90000 },
  });
  assert.equal(r.accepted, true);
  assert.equal(engine.getMetrics().lastInvalidation, 'visibility_generation_changed');
  assert.equal(engine.getMetrics().stats.visibilityInvalidations, 1);
  assert.equal(engine.getTracks().length, 1);
  assert.equal(engine.getTracks()[0].correctedState.s, 300);
  assert.equal(engine.getMetrics().visibility.generation, 'g2');
});

test('pre-fix: SSE delivery freshness accounts for connection latency plus server allowance and rejects >2s', async () => {
  // Unit helper covers combined age upper bound.
  assert.equal(resolveObservationAgeUpperMs({ ageUpperMs: 1400, deliveryAllowanceMs: 550 }), 1950);
  assert.equal(resolveObservationAgeUpperMs({ ageUpperMs: 1400, deliveryAllowanceMs: 600 }), 2000);
  assert.equal(resolveObservationAgeUpperMs({ ageUpperMs: 1400, deliveryAllowanceMs: NaN }), null);

  let now = 0;
  let push = null;
  const timers = [];
  const transport = new HybridStreamTransport({
    fetchImpl: async () => {
      // Simulate 350ms connection latency before response headers arrive.
      now = 350;
      const stream = new ReadableStream({ start(c) { push = c; } });
      return new Response(stream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
    },
    nowPerf: () => now,
    setTimer: (fn, ms) => { const id = { fn, at: now + ms, cleared: false }; timers.push(id); return id; },
    clearTimer: (id) => { if (id) id.cleared = true; },
  });
  const delivered = [];
  transport.onVehicles = (data, meta) => delivered.push({ data, meta });
  transport.start(true);
  await flush();
  assert.equal(transport.state.mode, 'sse');
  now = 360; // 10ms event loop delay after headers
  // Include connect latency after response headers? connect latency measured at headers = 350ms.
  push.enqueue(new TextEncoder().encode(`id: v1\nevent: vehicles\ndata: ${JSON.stringify({
    schema: 'rail-map.sse/1', type: 'vehicles', emittedAtMs: T0 + 100,
    ageUpperMs: 1500, deliveryAllowanceMs: 250, visibility: { generation: 'g1', validUntilMs: T0 + 60000 },
    payload: snapshot(1, T0, 100),
  })}\n\n`));
  await flush();
  assert.equal(delivered.length, 1);
  const meta = delivered[0].meta;
  assert.equal(meta.connectLatencyMs, 350);
  assert.equal(meta.deliveryAllowanceMs, 600); // 250 server margin + 350 measured connection RTT
  assert.equal(resolveObservationAgeUpperMs({ ageUpperMs: meta.ageUpperMs, deliveryAllowanceMs: meta.deliveryAllowanceMs }) > 2000, true);

  // Engine rejects when the conservative age exceeds 2000ms with delivery allowance.
  const track = makeTrack();
  const engine = new HybridTrainEngine({ nowPerf: () => 0, routeTrackProvider: () => track });
  const rejected = engine.ingestSnapshot(delivered[0].data, {
    nowPerf: 500, ageUpperMs: meta.ageUpperMs, deliveryAllowanceMs: meta.deliveryAllowanceMs,
    baselineAtObservation: [makeBaselineModel(track)],
  });
  assert.equal(rejected.accepted, false);
  assert.equal(rejected.reason, 'stale_observation');
  // Smaller event age accepted.
  const ok = engine.ingestSnapshot(delivered[0].data, {
    nowPerf: 500, ageUpperMs: 1000, deliveryAllowanceMs: meta.deliveryAllowanceMs,
    baselineAtObservation: [makeBaselineModel(track)],
  });
  assert.equal(ok.accepted, true);
  transport.stop();
});

test('pre-fix: HTTP fallback carries visibility headers/errors and Worker forwards visibility headers', async () => {
  // Worker /api/vehicles forwards public allowlist metadata headers.
  const secret = 'phase7-h5-session-secret-at-least-32-bytes!!';
  const token = await signSession({ sub: 'u1', name: 'tester', exp: Math.floor(Date.now() / 1000) + 3600 }, secret);
  const originalFetch = globalThis.fetch;
  const env = {
    AUTH_MODE: 'password', SESSION_SECRET: secret, MAP_PASSWORD: 'pw',
    LIVE_VEHICLES_UPSTREAM_URL: 'https://tunnel.example.test/api/vehicles',
    LIVE_UPSTREAM_SECRET: 'shared-secret', ASSETS: { fetch: async () => new Response('') }, MAP_BUCKET: {},
  };
  try {
    globalThis.fetch = async () => new Response(JSON.stringify(snapshot(1, T0, 100)), {
      status: 200,
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        'X-Vehicle-Age-Ms': '120',
        'X-Vehicle-Visibility-Generation': 'g3',
        'X-Vehicle-Visibility-Epoch': '7',
        'X-Vehicle-Visibility-Valid-Until-Ms': String(Date.now() + 50000),
        'X-Vehicle-Visibility-Valid-For-Ms': '50000',
        'X-Secret-Leak': 'must-not-forward',
      },
    });
    const res = await workerHandler.fetch(new Request('https://map.example.test/api/vehicles', { headers: { Cookie: `rail_map_session=${token}` } }), env);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('X-Vehicle-Visibility-Generation'), 'g3');
    assert.equal(res.headers.get('X-Vehicle-Visibility-Epoch'), '7');
    assert.equal(res.headers.get('X-Vehicle-Visibility-Valid-For-Ms'), '50000');
    assert.equal(res.headers.get('X-Secret-Leak'), null);
    await res.body?.cancel?.();
  } finally {
    globalThis.fetch = originalFetch;
  }

  // HTTP fallback success meta contains visibility metadata; error carries fixed code for invalidation.
  function makeScheduler() {
    let seq = 1;
    const timers = [];
    const scheduler = {
      now: 0,
      setTimer(fn, ms) {
        const id = seq++;
        timers.push({ id, fn, at: scheduler.now + Math.max(0, Number(ms) || 0), cancelled: false });
        return id;
      },
      clearTimer(id) {
        const t = timers.find(x => x.id === id);
        if (t) t.cancelled = true;
      },
      async advance(ms) {
        const target = scheduler.now + ms;
        for (;;) {
          const due = timers.filter(t => !t.cancelled && t.at <= target).sort((a, b) => a.at - b.at || a.id - b.id)[0];
          if (!due) break;
          scheduler.now = due.at;
          due.cancelled = true;
          due.fn();
          await flush();
        }
        scheduler.now = target;
        await flush();
      },
    };
    return scheduler;
  }

  const sched1 = makeScheduler();
  const requests = [];
  const transport = new HybridStreamTransport({
    fetchImpl: async (url) => {
      requests.push(url);
      if (url === '/api/stream') return new Response('{}', { status: 404, headers: { 'Content-Type': 'application/json' } });
      if (url === '/api/live') return new Response(JSON.stringify({ ok: true, serverTime: 1000, routes: {} }), { status: 200, headers: { 'Content-Type': 'application/json', 'X-Server-Time': '1000' } });
      return new Response(JSON.stringify(snapshot(1, T0, 100)), {
        status: 200,
        headers: {
          'Content-Type': 'application/json', 'X-Vehicle-Age-Ms': '50',
          'X-Vehicle-Visibility-Generation': 'g5', 'X-Vehicle-Visibility-Epoch': '2',
          'X-Vehicle-Visibility-Valid-Until-Ms': String(Date.now() + 30000),
          'X-Vehicle-Visibility-Valid-For-Ms': '30000',
        },
      });
    },
    nowPerf: () => sched1.now,
    setTimer: sched1.setTimer,
    clearTimer: sched1.clearTimer,
    random: () => 0,
  });
  const delivered = [];
  const errors = [];
  transport.onVehicles = (data, meta) => delivered.push({ data, meta });
  transport.onError = (e) => errors.push(e);
  transport.start(true);
  await flush();
  assert.equal(requests[0], '/api/stream');
  assert.equal(requests[1], '/api/live');
  assert.equal(transport.state.fallback, true);
  await sched1.advance(2000);
  assert.equal(requests[2], '/api/vehicles');
  assert.equal(delivered.length, 1);
  assert.equal(delivered[0].meta.source, 'http-fallback');
  assert.equal(delivered[0].meta.visibility.generation, 'g5');
  assert.equal(delivered[0].meta.visibility.epoch, '2');
  assert.equal(delivered[0].meta.visibility.validForMs, 30000);
  assert.equal(Number.isFinite(delivered[0].meta.visibility.validUntilMs), true);
  assert.equal(Number.isFinite(delivered[0].meta.rttMs) && delivered[0].meta.rttMs >= 0, true);
  transport.stop();

  const sched2 = makeScheduler();
  const transport2 = new HybridStreamTransport({
    fetchImpl: async (url) => {
      if (url === '/api/stream') return new Response('{}', { status: 404, headers: { 'Content-Type': 'application/json' } });
      if (url === '/api/live') return new Response(JSON.stringify({ ok: true, serverTime: 1000, routes: {} }), { status: 200, headers: { 'Content-Type': 'application/json', 'X-Server-Time': '1000' } });
      return new Response(JSON.stringify({ ok: false, error: 'VEHICLES_VISIBILITY_CHANGED' }), { status: 503, headers: { 'Content-Type': 'application/json' } });
    },
    nowPerf: () => sched2.now,
    setTimer: sched2.setTimer,
    clearTimer: sched2.clearTimer,
    random: () => 0,
  });
  const errors2 = [];
  transport2.onError = (e) => errors2.push(e);
  transport2.start(true);
  await flush();
  await sched2.advance(2000);
  const vehErr = errors2.find(e => e.scope === 'http-fallback' && e.kind === 'vehicles');
  assert.ok(vehErr);
  assert.equal(vehErr.code, 'VEHICLES_VISIBILITY_CHANGED');
  assert.equal(vehErr.status, 503);
  transport2.stop();

});

test('pre-fix: SharedStreamHub links SSE visibility expiry to actual allowlist metadata and emits invalidate on generation change/error', async () => {
  let now = 0;
  const timers = [];
  const setTimer = (fn, ms) => { const id = { fn, at: now + ms, cancelled: false, id: timers.length + 1 }; timers.push(id); return id; };
  const clearTimer = (id) => { const t = timers.find(x => x.id === id); if (t) t.cancelled = true; };
  let vehicleCalls = 0;
  let mode = 'ok';
  const hub = new SharedStreamHub({
    nowMs: () => T0 + now,
    nowMonoMs: () => now,
    setTimer, clearTimer,
    intervalMs: 1000,
    heartbeatMs: 100000,
    fetchLive: async () => ({ ok: true, serverTime: T0 + now, routes: {} }),
    fetchVehicles: async () => {
      vehicleCalls++;
      if (mode === 'error') return { ok: false, status: 503, error: 'VEHICLES_VISIBILITY_UNAVAILABLE', category: 'visibility_unavailable' };
      const generation = mode === 'gen2' ? 2 : 1;
      const validUntilMs = T0 + now + 45000 + generation * 1000;
      return {
        ok: true, ageMs: 20, generatedAtMs: T0 + now - 50,
        visibilityGeneration: generation, visibilityEpoch: generation + 10,
        visibilityValidUntilMs: validUntilMs, visibilityValidForMs: validUntilMs - (T0 + now),
        snapshot: snapshot(vehicleCalls, T0 + now, 100),
      };
    },
  });
  const parser = new SseEventParser({ maxEventBytes: 256 * 1024 });
  const events = [];
  const client = { write(chunk) { for (const e of parser.feed(chunk)) events.push(e); return true; }, close() {} };
  hub.addClient(client);
  await flush();
  // live at t=0, vehicles at t=250ms (interval/4 => min 2000? interval=1000 => /4=250)
  await new Promise(r => setTimeout(r, 0));
  // manually advance helper
  const advance = async (ms) => {
    const target = now + ms;
    for (;;) {
      const due = timers.filter(t => !t.cancelled && t.at <= target).sort((a, b) => a.at - b.at || a.id - b.id)[0];
      if (!due) break;
      now = due.at; due.cancelled = true; due.fn(); await flush();
    }
    now = target; await flush();
  };
  await advance(300);
  const vehEvents = () => events.filter(e => e.event === 'vehicles');
  assert.ok(vehEvents().length >= 1);
  const v1 = vehEvents()[0].data;
  assert.equal(v1.visibility.generation, 'g1');
  assert.equal(v1.visibility.epoch, 11);
  assert.equal(v1.visibility.validUntilMs, v1.emittedAtMs + 45000 + 1000);
  assert.equal(v1.visibility.validForMs, v1.visibility.validUntilMs - v1.emittedAtMs);
  // ageUpper includes generatedAtMs to emit delay (50ms) + origin age 20.
  assert.equal(v1.ageUpperMs >= 70, true);
  // generation change triggers invalidate event before new vehicles event.
  mode = 'gen2';
  await advance(1000);
  const inv = events.find(e => e.event === 'invalidate' && e.data?.reason === 'visibility_generation_changed');
  assert.ok(inv);
  assert.equal(inv.data.generation, 'g2');
  const v2 = vehEvents().at(-1).data;
  assert.equal(v2.visibility.generation, 'g2');
  // visibility failure emits fixed error + invalidate and clears cached vehicle state.
  mode = 'error';
  await advance(1000);
  const err = events.find(e => e.event === 'error' && e.data?.scope === 'vehicles');
  assert.ok(err);
  assert.equal(err.data.code, 'VEHICLES_VISIBILITY_UNAVAILABLE');
  const inv2 = events.find(e => e.event === 'invalidate' && e.data?.reason === 'VEHICLES_VISIBILITY_UNAVAILABLE');
  assert.ok(inv2);
  assert.equal(hub.getInfo().stats.vehicleErrors >= 1, true);
  hub.closeAll();
});

test('pre-fix: live_vehicles returns actual allowlist generation/expiry metadata on cache and upstream results', async () => {
  let now = 1000;
  const env = {
    MTR_API_URL: 'http://mock.invalid',
    MTR_UTILITIES_API_URL: 'http://mock.invalid',
    MTR_UTILITIES_API_TOKEN: 'token',
    LIVE_VEHICLES_CACHE_MS: '250',
    LIVE_VEHICLES_TIMEOUT_MS: '1500',
    LIVE_VEHICLES_VISIBILITY: 'public',
    LIVE_VEHICLES_VISIBILITY_TTL_MS: '60000',
  };
  const client = createLiveVehiclesClient({
    nowPerf: () => now,
    env: () => env,
    fetchImpl: async (url) => {
      const u = String(url);
      if (u.includes('stations-and-routes')) {
        return new Response(JSON.stringify({ data: { routes: [{ id: '0000000000000001', hidden: false }] } }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      return new Response(JSON.stringify(snapshot(1, T0 + now, 100)), { status: 200, headers: { 'Content-Type': 'application/json', 'X-Server-Time': String(T0 + now) } });
    },
    log: { info() {}, error() {} },
  });
  const r1 = await client.getResponse();
  assert.equal(r1.ok, true);
  assert.ok(Number.isFinite(r1.visibilityGeneration));
  assert.ok(Number.isFinite(r1.visibilityEpoch));
  assert.ok(Number.isFinite(r1.generatedAtMs));
  assert.ok(r1.visibilityValidForMs > 0 && r1.visibilityValidForMs <= 60000);
  assert.ok(Math.abs((r1.visibilityValidUntilMs - r1.generatedAtMs) - r1.visibilityValidForMs) < 5);
  now += 100; // cache hit 100ms later
  const r2 = await client.getResponse();
  assert.equal(r2.ok, true);
  assert.equal(r2.category, 'cache');
  assert.equal(r2.visibilityGeneration, r1.visibilityGeneration);
  assert.ok(r2.visibilityValidForMs < r1.visibilityValidForMs);
  assert.ok(r1.visibilityValidForMs - r2.visibilityValidForMs <= 60000);
});

test('pre-fix: mcww statusProbe read-only mapping and command invocation (never stop/start)', async () => {
  assert.equal(normalizeMcwwStatus({ exit_code: 0, data: { runtime: { state: 'running' }, minecraft: 'running', slp: { configured: true, attempted: true, reachable: true, online: 1 } } }).state, 'running');
  assert.equal(normalizeMcwwStatus({ exit_code: 0, data: { runtime: { state: 'running' }, minecraft: { state: 'starting' }, slp: {} } }).state, 'starting');
  assert.equal(normalizeMcwwStatus({ exit_code: 0, data: { runtime: { state: 'stopped' }, minecraft: 'stopped' } }).state, 'stopped');
  assert.equal(normalizeMcwwStatus({ exit_code: 0, data: { runtime: { state: 'running' }, minecraft: 'running', slp: { configured: true, attempted: true, reachable: false } } }).state, 'degraded');
  assert.equal(normalizeMcwwStatus({ exit_code: 1, data: { runtime: { state: 'stopped' } } }).state, 'degraded');
  assert.equal(normalizeMcwwStatus(null).state, 'degraded');

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcww-probe-test-'));
  try {
    const argsFile = path.join(dir, 'args.txt');
    const script = path.join(dir, 'fake-mcww');
    fs.writeFileSync(script, `#!/bin/sh\nprintf '%s\\n' "$@" > '${argsFile}'\nprintf '%s\\n' '{"data":{"runtime":{"state":"stopped"},"minecraft":"stopped"},"exit_code":0}'\n`);
    fs.chmodSync(script, 0o700);
    const probe = createMcwwStatusProbe({ command: script, server: 'rail', timeoutMs: 1000 });
    const result = await probe();
    assert.equal(result.state, 'stopped');
    assert.equal(result.readOnly, true);
    assert.deepEqual(fs.readFileSync(argsFile, 'utf8').trim().split('\n'), ['-s', 'rail', 'status', '--json']);

    const badScript = path.join(dir, 'fake-mcww-bad');
    fs.writeFileSync(badScript, '#!/bin/sh\nexit 2\n');
    fs.chmodSync(badScript, 0o700);
    assert.equal((await createMcwwStatusProbe({ command: badScript, timeoutMs: 1000 })()).state, 'degraded');
    const slowScript = path.join(dir, 'fake-mcww-slow');
    fs.writeFileSync(slowScript, '#!/bin/sh\nsleep 2\n');
    fs.chmodSync(slowScript, 0o700);
    const slow = await createMcwwStatusProbe({ command: slowScript, timeoutMs: 100 })().catch(e => ({ state: 'error', error: e }));
    assert.equal(slow.state, 'degraded');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('pre-fix: live_server /api/stream-stats is secret-protected and exposes only aggregate diagnostics', async () => {
  const port = await new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => { const p = srv.address().port; srv.close(() => resolve(p)); });
  });
  const child = spawn(process.execPath, ['generator/live_server.mjs'], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      LIVE_HOST: '127.0.0.1',
      LIVE_PORT: String(port),
      LIVE_UPSTREAM_SECRET: 'stats-test-secret',
      LIVE_STATUS_PROBE_DISABLED: 'true',
      MTR_API_URL: 'http://127.0.0.1:1',
      MTR_UTILITIES_API_URL: 'http://127.0.0.1:1',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  try {
    await new Promise((resolve, reject) => {
      let out = '';
      const timer = setTimeout(() => reject(new Error(`server did not start: ${out}`)), 5000);
      const onData = (d) => { out += d.toString(); if (out.includes('Listening')) { clearTimeout(timer); resolve(); } };
      child.stdout.on('data', onData); child.stderr.on('data', onData);
      child.once('exit', (code) => { clearTimeout(timer); reject(new Error(`server exited ${code}: ${out}`)); });
    });
    const base = `http://127.0.0.1:${port}`;
    const noSecret = await fetch(`${base}/api/stream-stats`);
    assert.equal(noSecret.status, 403);
    const post = await fetch(`${base}/api/stream-stats`, { method: 'POST', headers: { 'X-Live-Secret': 'stats-test-secret' } });
    assert.equal(post.status, 405);
    const ok = await fetch(`${base}/api/stream-stats`, { headers: { 'X-Live-Secret': 'stats-test-secret' } });
    assert.equal(ok.status, 200);
    const body = await ok.json();
    assert.equal(body.ok, true);
    assert.equal(body.statusProbeConfigured, false);
    assert.equal(body.hub.clientCount, 0);
    assert.equal(body.hub.stats.fetchLive, 0);
    assert.equal(body.hub.stats.fetchVehicles, 0);
    assert.equal(Number.isFinite(body.memory.rssBytes), true);
    assert.equal(JSON.stringify(body).includes('stats-test-secret'), false);
  } finally {
    try { child.kill('SIGTERM'); } catch { /* ignore */ }
  }
});

test('H6-03 delayed old snapshots cannot roll back visibility generation or clear current tracks', () => {
  const track = makeTrack();
  const baseline = makeBaselineModel(track);
  const engine = new HybridTrainEngine({ nowPerf: () => 0, routeTrackProvider: () => track, alphaS: 1 });
  let r = engine.ingestSnapshot(snapshot(1, T0 + 15000, 150), {
    nowPerf: 15000, ageUpperMs: 100, baselineAtObservation: [baseline],
    visibility: { generation: 'g1', validUntilPerf: 60000 },
  });
  assert.equal(r.accepted, true);
  r = engine.ingestSnapshot(snapshot(2, T0 + 30000, 300), {
    nowPerf: 30000, ageUpperMs: 100, baselineAtObservation: [baseline],
    visibility: { generation: 'g2', validUntilPerf: 90000 },
  });
  assert.equal(r.accepted, true);
  assert.equal(engine.getTracks().length, 1);
  assert.equal(engine.getMetrics().visibility.generation, 'g2');
  const invalidationsBefore = engine.getMetrics().stats.visibilityInvalidations;
  // Delayed old observation with older sequence/older generation: rejected WITHOUT mutating current state.
  r = engine.ingestSnapshot(snapshot(1, T0 + 15000, 150), {
    nowPerf: 31000, ageUpperMs: 100, baselineAtObservation: [baseline],
    visibility: { generation: 'g1', validUntilPerf: 95000 },
  });
  assert.equal(r.accepted, false);
  assert.equal(r.reason, 'stale_sequence');
  assert.equal(engine.getTracks().length, 1);
  assert.equal(engine.getMetrics().visibility.generation, 'g2');
  assert.equal(engine.getMetrics().stats.visibilityInvalidations, invalidationsBefore);
  assert.equal(engine.predict(32000, { upstreamNowMs: T0 + 32000 }).tracks.length, 1);
  // Duplicate sequence with a different generation: rejected without invalidation/rollback.
  r = engine.ingestSnapshot(snapshot(2, T0 + 30000, 300), {
    nowPerf: 32000, ageUpperMs: 100, baselineAtObservation: [baseline],
    visibility: { generation: 'g3', validUntilPerf: 120000 },
  });
  assert.equal(r.accepted, false);
  assert.equal(r.reason, 'duplicate_sequence');
  assert.equal(engine.getTracks().length, 1);
  assert.equal(engine.getMetrics().visibility.generation, 'g2');
  assert.equal(engine.getMetrics().stats.visibilityInvalidations, invalidationsBefore);
  // Switch session, then delayed old-session observation with old generation must not touch new session state.
  r = engine.ingestSnapshot(snapshot(1, T0 + 45000, 450, 'sess-B'), {
    nowPerf: 45000, ageUpperMs: 100, baselineAtObservation: [baseline],
    visibility: { generation: 'g4', validUntilPerf: 120000 },
  });
  assert.equal(r.accepted, true);
  assert.equal(r.sessionChanged, true);
  assert.equal(engine.getTracks().length, 1);
  const genAfterB = engine.getMetrics().visibility.generation;
  const invAfterB = engine.getMetrics().stats.visibilityInvalidations;
  r = engine.ingestSnapshot(snapshot(99, T0 + 60000, 600, 'sess-A'), {
    nowPerf: 60000, ageUpperMs: 100, baselineAtObservation: [baseline],
    visibility: { generation: 'g9', validUntilPerf: 180000 },
  });
  assert.equal(r.accepted, false);
  assert.equal(r.reason, 'stale_session');
  assert.equal(engine.getTracks().length, 1);
  assert.equal(engine.getTracks()[0].sessionId, 'sess-B');
  assert.equal(engine.getMetrics().visibility.generation, genAfterB);
  assert.equal(engine.getMetrics().stats.visibilityInvalidations, invAfterB);
});

test('H6-03 visibility generation normalizes SSE/HTTP token forms (g0 and 0) without spurious invalidation', () => {
  const track = makeTrack();
  const baseline = makeBaselineModel(track);
  const engine = new HybridTrainEngine({ nowPerf: () => 0, routeTrackProvider: () => track, alphaS: 1 });
  let r = engine.ingestSnapshot(snapshot(1, T0 + 15000, 150), {
    nowPerf: 15000, ageUpperMs: 100, baselineAtObservation: [baseline],
    visibility: { generation: 'g0', validUntilPerf: 90000 },
  });
  assert.equal(r.accepted, true);
  r = engine.ingestSnapshot(snapshot(2, T0 + 30000, 300), {
    nowPerf: 30000, ageUpperMs: 100, baselineAtObservation: [baseline],
    visibility: { generation: '0', validUntilPerf: 90000 },
  });
  assert.equal(r.accepted, true);
  assert.equal(engine.getMetrics().stats.visibilityInvalidations, 0);
  assert.equal(engine.getMetrics().visibility.generation, 'g0');
  assert.equal(engine.getTracks().length, 1);
  assert.equal(engine.getTracks()[0].correctionCount, 2);
  // Numeric HTTP header "1" is canonical g1 and equals SSE "g1" after change.
  r = engine.ingestSnapshot(snapshot(3, T0 + 45000, 450), {
    nowPerf: 45000, ageUpperMs: 100, baselineAtObservation: [baseline],
    visibility: { generation: '1', validUntilPerf: 120000 },
  });
  assert.equal(r.accepted, true);
  assert.equal(engine.getMetrics().stats.visibilityInvalidations, 1);
  assert.equal(engine.getMetrics().visibility.generation, 'g1');
  r = engine.ingestSnapshot(snapshot(4, T0 + 60000, 600), {
    nowPerf: 60000, ageUpperMs: 100, baselineAtObservation: [baseline],
    visibility: { generation: 'g1', validUntilPerf: 120000 },
  });
  assert.equal(r.accepted, true);
  assert.equal(engine.getMetrics().stats.visibilityInvalidations, 1);
});

