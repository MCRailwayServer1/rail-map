import assert from 'node:assert/strict';
import test from 'node:test';

import {
  VEHICLE_BADGE_LABELS,
  VEHICLE_MAX_JSON_BYTES,
  VehicleDiagnostics,
  VehiclePoller,
  VehicleSyncState,
  buildCarGeometry,
  computeTrainBodyCenterFromSegments,
  computeVehicleRetryDelayMs,
  evaluateDiagnosticOverlayAvailability,
  evaluateVehicleEstimateComparison,
  normalizeRouteId,
  parseVehicleSnapshotText,
  resolveCarInterpolation,
  routeColorToCss,
  selectVehicleSource,
  validateVehicleSnapshot,
} from '../worker/public/routing/vehicle-sync.js';

const DIM = 'minecraft:overworld';
const T0 = 1_800_000_000_000;
const SESSION_A = '76ba2eb1-0b74-4cc5-a5e9-05129660a7e1';
const SESSION_B = '86ba2eb1-0b74-4cc5-a5e9-05129660a7e2';

function car(index, x, z, overrides = {}) {
  return {
    index,
    anchor1: [x, 65, z],
    anchor2: [x + 14, 65, z],
    length: 20,
    width: 2.8,
    ...overrides,
  };
}

function vehicle(id, cars, overrides = {}) {
  return {
    id,
    routeId: '0000000000000001',
    routeName: '特別快速',
    routeNumber: 'A',
    routeColor: 16711680,
    destination: '中央駅',
    nextStation: '新中央駅',
    speedKmh: 60,
    deviationMillis: 1000,
    scheduleAvailable: true,
    realTimeSchedule: true,
    cars,
    ...overrides,
  };
}

function snapshot(overrides = {}) {
  return {
    schemaVersion: 1,
    sessionId: SESSION_A,
    sequence: 1,
    capturedAt: T0,
    dimension: DIM,
    partial: false,
    vehicles: [vehicle('845782369104582', [car(0, 100, 200), car(1, 80, 200)])],
    ...overrides,
  };
}

test('vehicle-sync validation: 64-bit IDs stay strings, duplicate IDs/indexes reject, null route/zero cars valid', () => {
  const big = snapshot({
    vehicles: [
      vehicle('9223372036854775807', []),
      vehicle('-845782369104582', [car(0, 0, 0, { routeId: null, routeColor: null })], { routeId: null, routeColor: null, routeName: null }),
    ],
  });
  const res = validateVehicleSnapshot(big);
  assert.equal(res.valid, true);
  assert.equal(res.snapshot.vehicles[0].id, '9223372036854775807');
  assert.equal(res.snapshot.vehicles[1].id, '-845782369104582');
  assert.equal(normalizeRouteId('000000000000000a'), '000000000000000A');
  assert.equal(routeColorToCss(16711680), '#ff0000');
  assert.equal(routeColorToCss(-1), null);

  for (const bad of [
    snapshot({ vehicles: [vehicle('1', [car(0, 0, 0)]), vehicle('1', [car(0, 0, 0)])] }),
    snapshot({ vehicles: [vehicle('1', [car(0, 0, 0), car(0, 1, 0)])] }),
    snapshot({ vehicles: [vehicle('1', [car(0, 0, 0), car(0, 1, 0)])] }),
    snapshot({ vehicles: [vehicle('9223372036854775808', [])] }),
    snapshot({ dimension: 'minecraft:the_nether' }),
    snapshot({ partial: true, vehicles: [{ ...vehicle('1', []), cars: null }] }),
  ]) {
    assert.equal(validateVehicleSnapshot(bad).valid, false);
  }
  assert.equal(parseVehicleSnapshotText('{bad', {}).error, 'invalid_json');
  assert.equal(parseVehicleSnapshotText('x'.repeat(VEHICLE_MAX_JSON_BYTES + 1), {}).error, 'payload_too_large');
  assert.equal(validateVehicleSnapshot(snapshot({ vehicles: [] })).valid, true);
  assert.equal(validateVehicleSnapshot(snapshot({
    vehicles: [vehicle('1', [car(0, 0, 0)], { deviationMillis: null, scheduleAvailable: false, realTimeSchedule: null })],
  })).valid, true, 'null deviation/realTimeSchedule accepted per External API v1');
  assert.equal(validateVehicleSnapshot(snapshot({
    vehicles: [vehicle('1', [car(0, 0, 0)], { deviationMillis: 'x' })],
  })).valid, false);
  assert.equal(validateVehicleSnapshot(snapshot({
    vehicles: [vehicle('1', [car(0, 0, 0)], { realTimeSchedule: 'false' })],
  })).valid, false);
});

test('vehicle-sync state: conservative age/RTT, sequence duplicates, session rollback, capture reset', () => {
  const state = new VehicleSyncState();
  let now = 100;
  const r1 = state.applySnapshot(snapshot(), { ageMs: 100, rttMs: 50, nowPerf: now });
  assert.equal(r1.accepted, true);
  assert.equal(r1.ageMs, 150);
  assert.equal(state.getAgeMs(now), 150);
  assert.equal(state.isFresh(now), true);

  // Same sequence re-received does not reset freshness or interpolation anchor.
  now += 500;
  const dup = state.applySnapshot(snapshot(), { ageMs: 10, rttMs: 0, nowPerf: now });
  assert.equal(dup.accepted, false);
  assert.equal(dup.reason, 'duplicate_sequence');
  assert.equal(state.getAgeMs(now), 650);

  // Fails freshness after 2 s monotonic age.
  now += 1500;
  assert.equal(state.isFresh(now), false);
  assert.equal(state.getSource(now, { liveAvailable: true, liveFresh: true }).source, 'estimate');

  // Lower sequence ignored.
  now = 200;
  const state2 = new VehicleSyncState();
  state2.applySnapshot(snapshot({ sequence: 10 }), { ageMs: 0, rttMs: 0, nowPerf: now });
  const lower = state2.applySnapshot(snapshot({ sequence: 9 }), { ageMs: 0, rttMs: 0, nowPerf: now + 10 });
  assert.equal(lower.accepted, false);
  assert.equal(lower.reason, 'stale_sequence');

  // Sequence gap allowed.
  const gap = state2.applySnapshot(snapshot({ sequence: 15, capturedAt: T0 + 1000 }), { ageMs: 0, rttMs: 0, nowPerf: now + 20 });
  assert.equal(gap.accepted, true);

  // New session clears history; delayed old-session response cannot roll back.
  const sessionB = state2.applySnapshot(
    snapshot({ sessionId: SESSION_B, sequence: 1, capturedAt: T0 + 5000 }),
    { ageMs: 0, rttMs: 0, nowPerf: now + 30 }
  );
  assert.equal(sessionB.accepted, true);
  assert.equal(sessionB.sessionChanged, true);
  assert.equal(state2.getPreviousEntry(), null);
  const lateOld = state2.applySnapshot(
    snapshot({ sessionId: SESSION_A, sequence: 999, capturedAt: T0 + 9000 }),
    { ageMs: 0, rttMs: 0, nowPerf: now + 40 }
  );
  assert.equal(lateOld.accepted, false);
  assert.equal(lateOld.reason, 'stale_session');

  // CapturedAt regression resets interpolation history to single generation.
  const state3 = new VehicleSyncState();
  state3.applySnapshot(snapshot({ sequence: 1, capturedAt: T0 + 5000 }), { ageMs: 0, rttMs: 0, nowPerf: 0 });
  state3.applySnapshot(snapshot({ sequence: 2, capturedAt: T0 + 4000 }), { ageMs: 0, rttMs: 0, nowPerf: 100 });
  assert.equal(state3.getEntries().length, 1);
  assert.equal(state3.getInterpolationState(100).hasPair, false);
});

test('vehicle-sync source selection table and badges', () => {
  assert.deepEqual(selectVehicleSource({ vehicleFresh: true, latestPartial: false, liveAvailable: true, liveFresh: true }).source, 'vehicle');
  assert.equal(selectVehicleSource({ vehicleFresh: true, latestPartial: true }).badgeLabel, VEHICLE_BADGE_LABELS.vehiclePartial);
  assert.equal(selectVehicleSource({ vehicleFresh: false, liveAvailable: true, liveFresh: true }).badgeLabel, '推定');
  assert.equal(selectVehicleSource({ vehicleFresh: false, liveAvailable: false, liveFresh: false }).badgeLabel, '取得停止');
  const auth = selectVehicleSource({ authExpired: true, vehicleFresh: false, liveAvailable: true, liveFresh: true });
  assert.equal(auth.source, 'none');
  assert.equal(auth.status, 'auth_expired');
});

test('vehicle-sync geometry and car-indexed interpolation handle curves/flip/teleport/partial', () => {
  const geom = buildCarGeometry(car(0, 100, 200));
  assert.equal(geom.directionUnknown, false);
  assert.ok(Math.abs(geom.end1.x - 97) < 1e-6);
  assert.ok(Math.abs(geom.end2.x - 117) < 1e-6);
  assert.ok(Math.abs(geom.center.y - 65) < 1e-6);
  const degenerate = buildCarGeometry(car(0, 5, 5, { anchor1: [5, 5, 5], anchor2: [5, 5, 5] }));
  assert.equal(degenerate.directionUnknown, true);
  assert.equal(degenerate.end1.x, 5);

  // Different array order but matching car index must interpolate by index.
  const prev = vehicle('1', [car(0, 100, 200), car(1, 80, 200)], { speedKmh: 100 });
  const next = vehicle('1', [car(1, 82, 200), car(0, 102, 200)], { speedKmh: 100 });
  const resolved = resolveCarInterpolation(prev, next, 0.5, { prevCapturedAt: T0, nextCapturedAt: T0 + 1000 });
  const c0 = resolved.cars.find((c) => c.index === 0);
  const c1 = resolved.cars.find((c) => c.index === 1);
  assert.ok(Math.abs(c0.anchor1[0] - 101) < 1e-6);
  assert.ok(Math.abs(c1.anchor1[0] - 81) < 1e-6);
  assert.equal(c0.snapped, false);

  // Reversed anchor order in next snapshot uses smaller-error flipped pairing.
  const flippedNext = vehicle('1', [car(0, 102, 200, { anchor1: [116, 65, 200], anchor2: [102, 65, 200] })], { speedKmh: 100 });
  const flipped = resolveCarInterpolation(
    vehicle('1', [car(0, 100, 200)], { speedKmh: 100 }),
    flippedNext,
    0.5,
    { prevCapturedAt: T0, nextCapturedAt: T0 + 1000 }
  );
  assert.equal(flipped.cars[0].reason, 'interpolated_flipped');
  assert.ok(Math.abs(flipped.cars[0].anchor1[0] - 101) < 1e-6);
  assert.ok(Math.abs(flipped.cars[0].anchor2[0] - 115) < 1e-6);

  // Large teleport snaps to latest (no extrapolation/smearing).
  const jump = resolveCarInterpolation(
    vehicle('1', [car(0, 0, 0)], { speedKmh: 0 }),
    vehicle('1', [car(0, 500, 0)], { speedKmh: 0 }),
    0.5,
    { prevCapturedAt: T0, nextCapturedAt: T0 + 1000 }
  );
  assert.equal(jump.snapped, true);
  assert.equal(jump.reason, 'discontinuity');
  assert.equal(jump.cars[0].snapped, true);
  assert.equal(jump.cars[0].anchor1[0], 500);

  // Same-point anchor snaps instead of dividing by zero; no NaN.
  const samePoint = resolveCarInterpolation(
    vehicle('1', [car(0, 0, 0)]),
    vehicle('1', [car(0, 5, 0, { anchor1: [5, 65, 0], anchor2: [5, 65, 0] })]),
    0.5,
    { prevCapturedAt: T0, nextCapturedAt: T0 + 1000 }
  );
  assert.equal(samePoint.cars[0].anchor1[0], 5);
  assert.equal(Number.isFinite(samePoint.cars[0].anchor2[0]), true);

  // Partial snapshot: only remaining cars rendered; no fabricated missing car.
  const state = new VehicleSyncState();
  state.applySnapshot(snapshot({ vehicles: [vehicle('1', [car(0, 100, 200), car(1, 80, 200)])] }), { ageMs: 0, rttMs: 0, nowPerf: 0 });
  state.applySnapshot(snapshot({
    sequence: 2,
    capturedAt: T0 + 1000,
    partial: true,
    vehicles: [vehicle('1', [car(0, 102, 200)])],
  }), { ageMs: 0, rttMs: 0, nowPerf: 1000 });
  const models = state.getRenderableVehicles(1000);
  assert.equal(models.length, 1);
  assert.equal(models[0].carSegs.length, 1);
  assert.equal(models[0].carSegs[0].index, 0);
  assert.equal(models[0].partial, true);
  assert.equal(models[0].cars, 1);

  // Render time uses interpolation delay 1500 ms: 1 s span, 1.5 s behind -> clamped alpha 0.
  const s2 = new VehicleSyncState();
  s2.applySnapshot(snapshot({ vehicles: [vehicle('1', [car(0, 0, 0)], { speedKmh: 72 })] }), { ageMs: 0, rttMs: 0, nowPerf: 0 });
  s2.applySnapshot(snapshot({
    sequence: 2,
    capturedAt: T0 + 1000,
    vehicles: [vehicle('1', [car(0, 10, 0)], { speedKmh: 72 })],
  }), { ageMs: 0, rttMs: 0, nowPerf: 1000 });
  // At perf 1000 upstream now ~ T0+1000; renderTime = T0-500 -> clamp to previous (0), not latest/negative extrapolation.
  const atRecv = s2.getInterpolationState(1000);
  assert.equal(atRecv.hasPair, true);
  assert.equal(atRecv.alpha, 0);
  assert.equal(s2.getRenderableVehicles(1000)[0].x, 7, 'alpha 0 holds previous car center');
  // At perf 2000 renderTime = T0+500 -> alpha 0.5.
  const mid = s2.getRenderableVehicles(2000)[0];
  assert.ok(Math.abs(mid.x - 12) < 1e-6, `expected midpoint x=12 got ${mid.x}`);
  // Beyond latest capture, clamps alpha 1, never extrapolates.
  const later = s2.getInterpolationState(2500);
  assert.equal(later.alpha, 1);
  assert.ok(Math.abs(s2.getRenderableVehicles(2500)[0].x - 17) < 1e-6);
  // Once stale (>2 s), source selection no longer returns vehicle models.
  assert.deepEqual(s2.getRenderableVehicles(3500), []);
});

test('vehicle-sync high-speed straight travel keeps anchor pairing; reversed labels and true sharp turns handled', () => {
  const prev = vehicle('1', [car(0, 0, 0, { anchor1: [0, 65, 0], anchor2: [14, 65, 0] })], { speedKmh: 90 });
  // Near-tie: slight curve perturbation makes swappedError marginally smaller (real
  // telemetry at > bogie spacing looks like this). Axis continuity must keep direct pairing.
  const nearTieNext = vehicle('1', [car(0, 0, 0, { anchor1: [20, 65, 0], anchor2: [34, 65, 0.05] })], { speedKmh: 90 });
  const straight = resolveCarInterpolation(prev, nearTieNext, 0.5, { prevCapturedAt: T0, nextCapturedAt: T0 + 1000 });
  assert.equal(straight.snapped, false);
  assert.equal(straight.cars[0].reason, 'interpolated');
  assert.ok(Math.abs(straight.cars[0].anchor1[0] - 10) < 0.01);
  assert.ok(Math.abs(straight.cars[0].anchor2[0] - 24) < 0.01);

  // High-speed reversed anchor labels (same endpoint-sum tie) are still paired as flipped
  // when that preserves axis continuity.
  const reversedHighSpeed = vehicle('1', [car(0, 0, 0, { anchor1: [34, 65, 0], anchor2: [20, 65, 0] })], { speedKmh: 90 });
  const flipped = resolveCarInterpolation(prev, reversedHighSpeed, 0.5, { prevCapturedAt: T0, nextCapturedAt: T0 + 1000 });
  assert.equal(flipped.snapped, false);
  assert.equal(flipped.cars[0].reason, 'interpolated_flipped');
  assert.ok(Math.abs(flipped.cars[0].anchor1[0] - 10) < 1e-6);
  assert.ok(Math.abs(flipped.cars[0].anchor2[0] - 24) < 1e-6);

  // A genuine ~90 degree rotation in one interval still snaps with sharp_turn.
  const turned = vehicle('1', [car(0, 0, 0, { anchor1: [0, 65, 15], anchor2: [0, 65, 29] })], { speedKmh: 100 });
  const sharp = resolveCarInterpolation(prev, turned, 0.5, { prevCapturedAt: T0, nextCapturedAt: T0 + 1000 });
  assert.equal(sharp.snapped, true);
  assert.equal(sharp.reason, 'sharp_turn');
  assert.ok(sharp.cars.every((c) => c.snapped && c.reason === 'sharp_turn'));
});

test('vehicle-sync render clock is monotonic and smooth with variable age/RTT delay', () => {
  const T_BASE = 1_800_000_000_000;
  const speedKmh = 100;
  const speedMps = speedKmh / 3.6;
  const state = new VehicleSyncState();
  const snapAt = (seq, capturedAt, ageMs, rttMs, nowPerf) => {
    const x = ((capturedAt - T_BASE) / 1000) * speedMps;
    const res = state.applySnapshot(snapshot({
      sequence: seq,
      capturedAt,
      vehicles: [vehicle('1', [car(0, 0, 0, { anchor1: [x, 65, 0], anchor2: [x + 14, 65, 0] })], { speedKmh })],
    }), { ageMs, rttMs, nowPerf });
    assert.equal(res.accepted, true);
  };
  snapAt(1, T_BASE, 100, 30, 0);
  const arrivals = [
    { at: 1000, seq: 2, cap: T_BASE + 1000, age: 400, rtt: 120 },
    { at: 2000, seq: 3, cap: T_BASE + 2000, age: 60, rtt: 20 },
    { at: 3000, seq: 4, cap: T_BASE + 3000, age: 350, rtt: 90 },
    { at: 4000, seq: 5, cap: T_BASE + 4000, age: 80, rtt: 25 },
  ];
  let applied = 0;
  let prevRenderTime = null;
  let prevNow = null;
  let prevX = null;
  let maxStepErrorMs = 0;
  let backwardSteps = 0;
  let maxFrameDisplacement = 0;
  let modelFrames = 0;
  for (let frame = 1; frame <= 312; frame++) {
    const now = frame * 16;
    while (applied < arrivals.length && now >= arrivals[applied].at) {
      const a = arrivals[applied++];
      snapAt(a.seq, a.cap, a.age, a.rtt, now);
    }
    const interp = state.getInterpolationState(now);
    assert.ok(interp.hasPair || state.getEntries().length === 1);
    if (prevRenderTime !== null) {
      const dRender = interp.renderTimeMs - prevRenderTime;
      if (dRender < -0.01) backwardSteps++;
      maxStepErrorMs = Math.max(maxStepErrorMs, Math.abs(dRender - (now - prevNow)));
    }
    const models = state.getRenderableVehicles(now);
    assert.equal(models.length, 1);
    if (prevX !== null) maxFrameDisplacement = Math.max(maxFrameDisplacement, Math.abs(models[0].x - prevX));
    prevX = models[0].x;
    prevRenderTime = interp.renderTimeMs;
    prevNow = now;
    modelFrames++;
  }
  assert.equal(backwardSteps, 0, 'render time must never step backward');
  assert.ok(maxStepErrorMs < 10, `expected bounded smooth clock step error, got ${maxStepErrorMs}ms`);
  assert.ok(maxFrameDisplacement < 0.7, `expected continuous vehicle motion, got ${maxFrameDisplacement}m`);
  assert.equal(modelFrames, 312);
  // Freshness remains conservative (unchanged ageHeader + RTT semantics).
  const latest = state.getLatestEntry();
  assert.equal(state.getAgeMs(5000), latest.baseAgeMs + (5000 - latest.receivedPerf));
  assert.equal(state.isFresh(5000), true);
});

test('vehicle-sync 3D/car frames keep per-car dimensions and Y, representative center stable', () => {
  const state = new VehicleSyncState();
  state.applySnapshot(snapshot({
    vehicles: [
      vehicle('1', [
        car(0, 100, 200, { length: 20, width: 2.8, anchor1: [100, 70, 200], anchor2: [114, 70, 200] }),
        car(1, 80, 200, { length: 18, width: 2.6, anchor1: [80, 72, 200], anchor2: [94, 72, 200] }),
      ], { speedKmh: 0 }),
    ],
  }), { ageMs: 0, rttMs: 0, nowPerf: 0 });
  const [m] = state.getRenderableVehicles(0);
  assert.equal(m.x, 97); // average of car centers 107 and 87
  assert.equal(m.y, 71);
  assert.equal(m.carSegs[0].width, 2.8);
  assert.equal(m.carSegs[1].width, 2.6);
  assert.equal(m.carSegs[0].length, 20);
  assert.equal(m.stopped, true);
  assert.equal(m.source, 'vehicle');
  assert.equal(m.uid, 'veh:1');
  assert.equal(m.routeIdNormalized, '0000000000000001');
});

test('vehicle-sync poller is serialized, aborts when inactive, backs off with cap/jitter, and stops on 401/disabled', async () => {
  assert.deepEqual([1, 2, 3, 4, 5, 6].map((n) => computeVehicleRetryDelayMs(n, () => 0)), [1000, 2000, 4000, 8000, 15000, 15000]);
  assert.ok(computeVehicleRetryDelayMs(5, () => 1) <= 15000);

  let now = 0;
  const timers = [];
  let seq = 1;
  let inflightCount = 0;
  let maxInflight = 0;
  let mode = 'ok';
  const state = new VehicleSyncState({ nowPerf: () => now });
  const poller = new VehiclePoller({
    state,
    nowPerf: () => now,
    random: () => 0,
    setTimer: (fn, ms) => {
      const id = { ms, cleared: false, fired: false, fn: () => { id.fired = true; fn(); } };
      timers.push(id);
      return id;
    },
    clearTimer: (id) => { if (id) { id.cleared = true; } },
    fetchImpl: async (_url, init) => {
      inflightCount++;
      maxInflight = Math.max(maxInflight, inflightCount);
      try {
        if (mode === 'auth') return new Response('', { status: 401 });
        if (mode === 'disabled') return Response.json({ ok: false, error: 'VEHICLES_DISABLED' }, { status: 404 });
        if (mode === 'fail') return Response.json({ ok: false, error: 'VEHICLES_STALE' }, { status: 503 });
        if (mode === 'hang') {
          return await new Promise((_, reject) => {
            init.signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })));
          });
        }
        await Promise.resolve();
        const body = snapshot({
          sequence: seq,
          capturedAt: T0 + (seq - 1) * 1000,
          vehicles: [vehicle('1', [car(0, 100 + (seq - 1) * 5, 200)])],
        });
        seq++;
        return Response.json(body, { status: 200, headers: { 'X-Vehicle-Age-Ms': '50' } });
      } finally {
        inflightCount--;
      }
    },
  });
  let snaps = 0;
  let errors = 0;
  poller.onSnapshot = () => { snaps++; };
  poller.onError = () => { errors++; };
  poller.start(false);
  // Inactive: no request/timer.
  assert.equal(poller.requestCount, 0);
  poller.setActive(true);
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(poller.requestCount, 1);
  assert.equal(maxInflight, 1);
  assert.equal(snaps, 1);
  assert.equal(timers.filter((t) => !t.cleared && !t.fired).length, 1);
  assert.equal(timers.at(-1).ms, 1000);

  // Next scheduled run sends sequence 2.
  now += 1000;
  const nextTimer = timers.find((t) => !t.cleared && !t.fired);
  nextTimer.fn();
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(poller.requestCount, 2);
  assert.equal(state.getLatestEntry().sequence, 2);

  // Failure schedules backoff 1s then 2s.
  mode = 'fail';
  poller.refreshNow();
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(errors, 1);
  assert.equal(timers.at(-1).ms, 1000);
  mode = 'ok';
  now += 1000;
  timers.at(-1).fn();
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(poller.requestCount, 4);

  // Inactive aborts in-flight and stops scheduling.
  mode = 'hang';
  const before = poller.requestCount;
  poller.refreshNow();
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(poller.requestCount, before + 1);
  poller.setActive(false);
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(poller.getStatus().inflight, false);
  assert.equal(timers.filter((t) => !t.cleared && !t.fired).length, 0);

  // Resume after long idle resets interpolation history.
  now += 5000;
  mode = 'ok';
  poller.setActive(true);
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(state.getPreviousEntry(), null);

  // Timeout schedules backoff.
  mode = 'hang';
  poller.refreshNow();
  // trigger timeout timer (last timer created)
  const timeoutTimer = timers.filter((t) => !t.cleared && !t.fired).at(-1);
  timeoutTimer.fn();
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(state.lastError.code, 'VEHICLES_TIMEOUT');

  // 401 stops terminal and never falls back.
  mode = 'auth';
  poller._clearScheduled();
  poller.refreshNow();
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(state.authExpired, true);
  assert.equal(state.getSource(now, { liveAvailable: true, liveFresh: true }).source, 'none');

  // Disabled 404 marks disabled and stops retry timers.
  const disabledState = new VehicleSyncState({ nowPerf: () => 0 });
  const disabledPoller = new VehiclePoller({
    state: disabledState,
    nowPerf: () => 0,
    fetchImpl: async () => Response.json({ ok: false, error: 'VEHICLES_DISABLED' }, { status: 404 }),
  });
  let disabledEvents = 0;
  disabledPoller.onDisabled = () => { disabledEvents++; };
  disabledPoller.start(true);
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(disabledState.disabled, true);
  assert.equal(disabledEvents, 1);
  assert.equal(disabledPoller.getStatus().nextDelayMs, null);
});

test('vehicle-sync diagnostics are bounded, manual-correspondence only, and compute median/p95/max/unmatched', () => {
  const diag = new VehicleDiagnostics({ maxSamples: 4 });
  diag.recordComparison({ correspondence: 'manual' });
  assert.equal(diag.samples.length, 0, 'disabled diagnostics record nothing');
  diag.setEnabled(true);
  assert.equal(diag.recordComparison({ correspondence: 'auto', key: 'a', vehiclePosition: { x: 0, y: 0, z: 0 }, estimatePosition: { x: 1, y: 0, z: 0 } }), false);
  for (let i = 1; i <= 6; i++) {
    diag.recordComparison({
      key: `s${i}`,
      correspondence: 'manual',
      capturedAt: T0 + i,
      vehicleUid: 'veh:1',
      estimateUid: 'e1',
      vehiclePosition: { x: 0, y: 64, z: 0 },
      estimatePosition: { x: i, y: 64 + i * 0.5, z: 0 },
      vehicleSpeedKmh: 60,
      estimateSpeedKmh: 50,
    });
  }
  assert.equal(diag.samples.length, 4, 'fixed 256/configured sample cap drops oldest');
  assert.equal(diag.recordComparison({
    key: 's6', correspondence: 'manual',
    vehiclePosition: { x: 0, y: 0, z: 0 }, estimatePosition: { x: 1, y: 0, z: 0 },
  }), false, 'duplicate sample key deduplicated');
  diag.recordUnmatched(2);
  const stats = diag.getStats();
  assert.equal(stats.comparison.count, 4);
  assert.equal(stats.comparison.unmatched, 2);
  assert.equal(stats.comparison.distance3d.count, 4);
  assert.equal(stats.comparison.horizontalDistance.median, 4);
  assert.equal(stats.comparison.horizontalDistance.max, 6);
  assert.equal(stats.comparison.speedDiffKmh.max, 10);
  assert.equal(stats.comparison.autoCount, 0);
  assert.equal(stats.comparison.autoMatchingEnabled, false);
  const exported = JSON.parse(diag.exportJson());
  assert.equal(exported.samples.length, 4);
});


test('V-R01: 3-generation history selects adjacent S0/S1 segment at T=upstream-1500 with continuity and clamps', () => {
  const T_BASE = 1_800_000_000_000;
  const speedMps = 120 / 3.6;
  const makeMoving = (seq, capturedAt) => {
    const x = ((capturedAt - T_BASE) / 1000) * speedMps;
    return snapshot({
      sequence: seq,
      capturedAt,
      vehicles: [vehicle('1', [car(0, x, 0, { anchor1: [x, 65, 0], anchor2: [x + 14, 65, 0] })], { speedKmh: 120 })],
    });
  };
  const state = new VehicleSyncState();
  assert.equal(state.applySnapshot(makeMoving(1, T_BASE), { ageMs: 0, rttMs: 0, nowPerf: 0 }).accepted, true);
  assert.equal(state.applySnapshot(makeMoving(2, T_BASE + 1000), { ageMs: 0, rttMs: 0, nowPerf: 1000 }).accepted, true);
  assert.equal(state.applySnapshot(makeMoving(3, T_BASE + 2000), { ageMs: 0, rttMs: 0, nowPerf: 2000 }).accepted, true);
  assert.equal(state.getEntries().length, 3);

  // estimated upstream time at perf 2000 is capturedAt 2000 -> render T = 500 ms; must select S0/S1, not S1/S2.
  const interp = state.getInterpolationState(2000);
  assert.equal(interp.hasPair, true);
  assert.equal(interp.previous.sequence, 1);
  assert.equal(interp.next.sequence, 2);
  assert.equal(interp.alpha, 0.5);
  const [model] = state.getRenderableVehicles(2000);
  const anchor1X = model.carSegs[0].cx - 7;
  assert.ok(Math.abs(anchor1X - (0.5 * speedMps)) < 1e-6, `expected S0/S1 anchor1=16.666 got ${anchor1X}`);
  assert.equal(model.capturedAt, T_BASE + 2000, 'model metadata capturedAt stays latest');
  assert.equal(model.renderedAt, T_BASE + 500, 'renderedAt tracks render time separately');

  // Just before next acquisition vs right after it: segment switches S0/S1 -> S1/S2 without artificial jump.
  const before = state.getRenderableVehicles(2999)[0];
  assert.equal(state.applySnapshot(makeMoving(4, T_BASE + 3000), { ageMs: 0, rttMs: 0, nowPerf: 3000 }).accepted, true);
  assert.equal(state.getEntries().length, 3);
  assert.deepEqual(state.getEntries().map((e) => e.sequence), [2, 3, 4]);
  const after = state.getRenderableVehicles(3000)[0];
  assert.ok(Math.abs(after.x - before.x) < 0.08, `expected continuous switch before=${before.x} after=${after.x}`);
  const interpAfter = state.getInterpolationState(3000);
  assert.deepEqual([interpAfter.previous.sequence, interpAfter.next.sequence], [2, 3]);

  // Clamp after latest without extrapolation (T=latest capturedAt at perf latest+1500).
  const clampedAfter = state.getInterpolationState(3000 + 1500);
  assert.equal(clampedAfter.clamped, 'after_latest');
  assert.equal(clampedAfter.alpha, 1);
  assert.equal(state.getInterpolationState(3000 + 2000).alpha, 1, 'no extrapolation beyond latest capture time');
  // Clamp before oldest (dense 500 ms captures so T=latest-1500 is before oldest).
  const bstate = new VehicleSyncState();
  for (let i = 0; i < 3; i++) {
    bstate.applySnapshot(
      snapshot({ sequence: i + 1, capturedAt: T_BASE + i * 500, vehicles: [vehicle('1', [car(0, i * 10, 0)], { speedKmh: 120 })] }),
      { ageMs: 0, rttMs: 0, nowPerf: i * 500 }
    );
  }
  const clampedBefore = bstate.getInterpolationState(1000); // T = T_BASE+1000-1500 = T_BASE-500
  assert.equal(clampedBefore.clamped, 'before_oldest');
  assert.equal(clampedBefore.alpha, 0);
  assert.ok(bstate.getMetrics().interpolationClamps.beforeOldest >= 1);
  assert.ok(state.getMetrics().interpolationClamps.afterLatest >= 1);
  assert.equal(state.getMetrics().entries, 3);

  // One and two generation cases.
  const s1 = new VehicleSyncState();
  s1.applySnapshot(makeMoving(1, T_BASE), { ageMs: 0, rttMs: 0, nowPerf: 0 });
  assert.equal(s1.getInterpolationState(0).hasPair, false);
  assert.ok(s1.getRenderableVehicles(0)[0].carSegs.length === 1);
  s1.applySnapshot(makeMoving(2, T_BASE + 1000), { ageMs: 0, rttMs: 0, nowPerf: 1000 });
  assert.equal(s1.getInterpolationState(1000).previous.sequence, 1);
});

test('V-R01: latest generation governs presence/cars; disappear/new/missing/route change never resurrect or misinterpolate', () => {
  const T_BASE = 1_800_000_000_000;
  const mk = (seq, dt, vehicles, extra = {}) => snapshot({ sequence: seq, capturedAt: T_BASE + dt, vehicles, ...extra });
  const state = new VehicleSyncState();
  const carA = (x) => car(0, x, 0, { anchor1: [x, 65, 0], anchor2: [x + 14, 65, 0] });
  state.applySnapshot(mk(1, 0, [
    vehicle('101', [carA(0)]),
    vehicle('102', [carA(100)]),
  ]), { ageMs: 0, rttMs: 0, nowPerf: 0 });
  // Latest S1 drops B, adds C; S2 keeps A,C (B disappeared must stay gone even when segment is S0/S1).
  state.applySnapshot(mk(2, 1000, [
    vehicle('101', [carA(10)]),
    vehicle('103', [carA(200)]),
  ]), { ageMs: 0, rttMs: 0, nowPerf: 1000 });
  state.applySnapshot(mk(3, 2000, [
    vehicle('101', [carA(20)]),
    vehicle('103', [carA(210)]),
  ]), { ageMs: 0, rttMs: 0, nowPerf: 2000 });
  // At perf 2000 T=500 selects S0/S1: B existed in S0/S1 but latest S2 dropped it -> must not render.
  const models = state.getRenderableVehicles(2000);
  assert.deepEqual(models.map((m) => m.vehicleId).sort(), ['101', '103']);
  const a = models.find((m) => m.vehicleId === '101');
  const c = models.find((m) => m.vehicleId === '103');
  // A exists in S0/S1 -> interpolates S0(0)->S1(10) at 0.5 => 5; latest S2(20) metadata still capturedAt 2000.
  assert.ok(Math.abs((a.carSegs[0].cx - 7) - 5) < 1e-6);
  // C first appears in S1 and is absent from S0 -> snaps to next generation raw 200
  // (not future latest S2=210), avoiding a backward jump when interpolation begins.
  assert.ok(Math.abs((c.carSegs[0].cx - 7) - 200) < 1e-6);

  // Partial latest losing car 1: only car index 0 rendered, missing car not resurrected from older gens.
  const pstate = new VehicleSyncState();
  pstate.applySnapshot(mk(1, 0, [vehicle('101', [carA(0), car(1, 0, 10)])]), { ageMs: 0, rttMs: 0, nowPerf: 0 });
  pstate.applySnapshot(mk(2, 1000, [vehicle('101', [carA(5), car(1, 5, 10)])]), { ageMs: 0, rttMs: 0, nowPerf: 1000 });
  pstate.applySnapshot(mk(3, 2000, [vehicle('101', [carA(10)])], { partial: true }), { ageMs: 0, rttMs: 0, nowPerf: 2000 });
  const partialModels = pstate.getRenderableVehicles(2000);
  assert.equal(partialModels.length, 1);
  assert.deepEqual(partialModels[0].carSegs.map((s) => s.index), [0]);
  assert.equal(partialModels[0].partial, true);

  // Route ID change across selected interval snaps to the selected next generation raw
  // (not a future latest snapshot), then the next interval interpolates continuously.
  const rstate = new VehicleSyncState();
  rstate.applySnapshot(mk(1, 0, [vehicle('101', [carA(0)], { routeId: '0000000000000001' })]), { ageMs: 0, rttMs: 0, nowPerf: 0 });
  rstate.applySnapshot(mk(2, 1000, [vehicle('101', [carA(20)], { routeId: '0000000000000002' })]), { ageMs: 0, rttMs: 0, nowPerf: 1000 });
  rstate.applySnapshot(mk(3, 2000, [vehicle('101', [carA(30)], { routeId: '0000000000000002' })]), { ageMs: 0, rttMs: 0, nowPerf: 2000 });
  const rmodels = rstate.getRenderableVehicles(2000);
  assert.ok(Math.abs((rmodels[0].carSegs[0].cx - 7) - 20) < 1e-6);
  assert.equal(rmodels[0].interpolation.reason, 'route_change');
  rstate.applySnapshot(mk(4, 3000, [vehicle('101', [carA(40)], { routeId: '0000000000000002' })]), { ageMs: 0, rttMs: 0, nowPerf: 3000 });
  const rmodelsNext = rstate.getRenderableVehicles(3000);
  assert.equal(rmodelsNext[0].interpolation.reason, 'interpolated');
  assert.ok(rmodelsNext[0].x > rmodels[0].x);
});

test('V-R01/R03: stale incoming snapshot does not overwrite fresh generation and stale header/age forms reject', () => {
  const state = new VehicleSyncState();
  const T_BASE = 1_800_000_000_000;
  state.applySnapshot(snapshot({ sequence: 1, capturedAt: T_BASE, sessionId: SESSION_A }), { ageMs: 100, rttMs: 50, nowPerf: 0 });
  // Next generation with relay age + rtt > 2000 must be rejected before mutating sequence/history/session.
  const stale = state.applySnapshot(
    snapshot({ sequence: 2, capturedAt: T_BASE + 1000, sessionId: SESSION_B }),
    { ageMs: 1900, rttMs: 200, nowPerf: 100 }
  );
  assert.equal(stale.accepted, false);
  assert.equal(stale.reason, 'stale_snapshot');
  assert.equal(stale.error, 'VEHICLES_STALE');
  assert.equal(state.getSessionId(), SESSION_A);
  assert.equal(state.getLatestEntry().sequence, 1);
  assert.equal(state.isFresh(0), true);
  // Bad age header forms reject strictly.
  for (const bad of ['', ' 0', '1.0', '1e3', '+1', '-0', '01', 'NaN', 'Infinity', 1.5, -1, NaN, Infinity]) {
    const res = state.applySnapshot(snapshot({ sequence: 3, capturedAt: T_BASE + 3000 }), { ageMs: bad, rttMs: 0, nowPerf: 200 });
    assert.equal(res.accepted, false, `age=${JSON.stringify(bad)}`);
    assert.equal(res.reason, 'invalid_age_header');
  }
  // Zero is valid.
  const st2 = new VehicleSyncState();
  const zero = st2.applySnapshot(snapshot({ sequence: 1, capturedAt: T_BASE }), { ageMs: '0', rttMs: 0, nowPerf: 0 });
  assert.equal(zero.accepted, true);
  assert.equal(zero.entry.baseAgeMs, 0);
});

test('V-R02: comparison uses same body-center definition and excludes invalid/partial/ambiguous/consist-mismatch samples', () => {
  const seg = (x, y = 65, z = 0, index = 0) => ({ index, x1: x - 10, y1: y, z1: z, x2: x + 10, y2: y, z2: z });
  const real = { uid: 'veh:1', speedKmh: 40, carSegs: [seg(0, 65, 0, 0), seg(20, 65, 0, 1)] };
  // Estimate x/headPos intentionally different from body-center average to ensure segments are used.
  const est = { uid: 'R:1', uidAmbiguous: false, speedKmh: 30, x: 999, y: 999, z: 999, carSegs: [seg(0, 65, 0, 0), seg(20, 65, 0, 1)] };
  const rc = computeTrainBodyCenterFromSegments(real.carSegs);
  assert.deepEqual([rc.x, rc.y, rc.z], [10, 65, 0]);
  const same = evaluateVehicleEstimateComparison({ realTrain: real, estimateTrain: est });
  assert.equal(same.included, true);
  assert.equal(same.distance3d, 0, 'identical raw body endpoints compare as 0 error despite estimate headPos x');
  assert.equal(same.horizontalDistance, 0);
  assert.equal(same.yDiff, 0);
  assert.equal(same.speedDiffKmh, 10);

  const shifted = { ...est, carSegs: [seg(10, 68, 0, 0), seg(30, 68, 0, 1)] };
  const known = evaluateVehicleEstimateComparison({ realTrain: real, estimateTrain: shifted });
  assert.equal(known.included, true);
  assert.ok(Math.abs(known.distance3d - Math.hypot(10, 3, 0)) < 1e-9);
  assert.ok(Math.abs(known.horizontalDistance - 10) < 1e-9);
  assert.equal(known.yDiff, 3);

  assert.equal(evaluateVehicleEstimateComparison({ partial: true, realTrain: real, estimateTrain: est }).reason, 'partial_snapshot');
  assert.equal(evaluateVehicleEstimateComparison({ realTrain: real, estimateTrain: { ...est, uidAmbiguous: true } }).reason, 'ambiguous_uid');
  assert.equal(evaluateVehicleEstimateComparison({ realTrain: real, estimateTrain: { ...est, carSegs: [seg(0, 65, 0, 0)] } }).reason, 'consist_mismatch');
  assert.equal(evaluateVehicleEstimateComparison({ realTrain: real, estimateTrain: { ...est, carSegs: [seg(0, 65, 0, 0), seg(20, 65, 0, 9)] } }).reason, 'consist_mismatch');
  assert.equal(evaluateVehicleEstimateComparison({ realTrain: real, estimateTrain: { ...est, carSegs: [{ index: 0, x1: NaN, y1: 0, z1: 0, x2: 1, y2: 0, z2: 0 }] } }).reason, 'invalid_coords');
  assert.equal(evaluateVehicleEstimateComparison({ realTrain: real, estimateTrain: null }).reason, 'out_of_range');
  assert.equal(evaluateVehicleEstimateComparison({ realTrain: { ...real, carSegs: [] }, estimateTrain: est }).reason, 'invalid_coords');
});

test('V-R02 diagnostics: excluded reasons deduped, unknown correspondence ignored, max 256 bounded', () => {
  const diag = new VehicleDiagnostics({ enabled: true, maxSamples: 256 });
  diag.recordExcluded('partial_snapshot', 1, 'seq:1:partial');
  diag.recordExcluded('partial_snapshot', 1, 'seq:1:partial');
  diag.recordExcluded('unmatched', 2, 'seq:1:unmatched');
  diag.recordUnmatched(1, 'seq:2:unmatched');
  diag.recordExcluded('consist_mismatch', 1);
  const stats = diag.getStats();
  assert.equal(stats.comparison.excluded.partial_snapshot, 1);
  assert.equal(stats.comparison.excluded.unmatched, 3);
  assert.equal(stats.comparison.unmatched, 3);
  assert.equal(stats.comparison.excluded.consist_mismatch, 1);
  assert.equal(stats.comparison.excludedTotal, 5);
  for (let i = 0; i < 300; i++) {
    diag.recordComparison({
      key: `k${i}`,
      correspondence: 'manual',
      capturedAt: T0 + i,
      vehiclePosition: { x: 0, y: 0, z: 0 },
      estimatePosition: { x: i, y: 0, z: 0 },
    });
  }
  assert.equal(diag.samples.length, 256);
  assert.equal(diag.getStats().comparison.distance3d.max, 299);
});

test('V-R03/R05 browser poller: only explicit 404 VEHICLES_DISABLED is permanent; other 404/errors back off, invalid headers reject', async () => {
  const makeTimers = () => {
    const timers = [];
    return {
      timers,
      setTimer: (fn, ms) => {
        const id = { ms, cleared: false, fired: false, fn: () => { id.fired = true; fn(); } };
        timers.push(id);
        return id;
      },
      clearTimer: (id) => { if (id) id.cleared = true; },
    };
  };
  const mkState = () => new VehicleSyncState({ nowPerf: () => 0 });

  // Non-disabled 404 is recoverable relay failure (not permanent disabled).
  {
    const t = makeTimers();
    const state = mkState();
    let calls = 0;
    const poller = new VehiclePoller({
      state,
      nowPerf: () => 0,
      random: () => 0,
      setTimer: t.setTimer,
      clearTimer: t.clearTimer,
      fetchImpl: async () => {
        calls++;
        if (calls === 1) return Response.json({ ok: false, error: 'VEHICLES_UPSTREAM_NOT_FOUND' }, { status: 404 });
        return Response.json(snapshot(), { status: 200, headers: { 'X-Vehicle-Age-Ms': '0' } });
      },
    });
    let disabledEvents = 0;
    let errors = 0;
    poller.onDisabled = () => { disabledEvents++; };
    poller.onError = () => { errors++; };
    poller.start(true);
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(errors, 1);
    assert.equal(disabledEvents, 0);
    assert.equal(state.disabled, false, 'non-disabled 404 must not permanently stop polling');
    const scheduled = t.timers.filter((x) => !x.cleared && !x.fired && x.ms > 0);
    assert.equal(scheduled.length, 1);
    assert.equal(scheduled[0].ms, 1000);
    scheduled[0].fn();
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(state.getLatestEntry().sequence, 1);
  }

  // Explicit 404 VEHICLES_DISABLED still becomes terminal disabled.
  {
    const state = mkState();
    const poller = new VehiclePoller({
      state,
      nowPerf: () => 0,
      fetchImpl: async () => Response.json({ ok: false, error: 'VEHICLES_DISABLED' }, { status: 404 }),
    });
    poller.start(true);
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(state.disabled, true);
  }

  // Invalid age header forms on 200 are failures and do not ingest data.
  for (const bad of [null, '1e3', '1.0', '-1', 'abc']) {
    const t = makeTimers();
    const state = mkState();
    const poller = new VehiclePoller({
      state,
      nowPerf: () => 0,
      setTimer: t.setTimer,
      clearTimer: t.clearTimer,
      fetchImpl: async () => new Response(JSON.stringify(snapshot()), {
        status: 200,
        headers: bad === null ? {} : { 'X-Vehicle-Age-Ms': bad },
      }),
    });
    let errCode = null;
    poller.onError = (e) => { errCode = e.code; };
    poller.start(true);
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(errCode, 'VEHICLES_INVALID_AGE_HEADER', `bad=${bad}`);
    assert.equal(state.getLatestEntry(), null);
  }

  // Stale response (age+rtt>2000) does not overwrite fresh existing generation and triggers backoff.
  {
    const timers = makeTimers();
    let now = 0;
    let call = 0;
    const state = new VehicleSyncState({ nowPerf: () => now });
    const poller = new VehiclePoller({
      state,
      nowPerf: () => now,
      setTimer: timers.setTimer,
      clearTimer: timers.clearTimer,
      fetchImpl: async () => {
        call++;
        if (call === 1) return Response.json(snapshot({ sequence: 1 }), { headers: { 'X-Vehicle-Age-Ms': '0' } });
        return Response.json(snapshot({ sequence: 2, capturedAt: T0 + 1000 }), { headers: { 'X-Vehicle-Age-Ms': '1900' } });
      },
    });
    let lastErr = null;
    poller.onError = (e) => { lastErr = e; };
    poller.start(true);
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(state.getLatestEntry().sequence, 1);
    now = 1000; // rtt=1000? We'll invoke next immediately without advancing timer time if we set timeout? fetch start now1000 end now1000 rtt0; age1900 <=2000 accepted. Need force rtt >100 via slow clock advance in fetch.
    // Instead simulate slow response: override now advance while fetch pending.
    poller.stop();
    const state2 = new VehicleSyncState({ nowPerf: () => now });
    let now2 = 0;
    let call2 = 0;
    const poller2 = new VehiclePoller({
      state: state2,
      nowPerf: () => now2,
      setTimer: makeTimers().setTimer,
      clearTimer: makeTimers().clearTimer,
      fetchImpl: async () => {
        call2++;
        if (call2 === 1) return Response.json(snapshot({ sequence: 1 }), { headers: { 'X-Vehicle-Age-Ms': '0' } });
        now2 += 200; // slow relay RTT included by browser
        return Response.json(snapshot({ sequence: 2, capturedAt: T0 + 1000 }), { headers: { 'X-Vehicle-Age-Ms': '1900' } });
      },
    });
    let err2 = null;
    poller2.onError = (e) => { err2 = e; };
    poller2.start(true);
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(state2.getLatestEntry().sequence, 1);
    assert.equal(state2.getLatestEntry().capturedAt, T0);
    poller2.refreshNow();
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(err2?.code, 'VEHICLES_STALE');
    assert.equal(state2.getLatestEntry().sequence, 1, 'stale incoming snapshot must not overwrite fresh generation');
    assert.ok(state2.isFresh(now2), 'fresh prior generation remains valid');
  }
});


test('V-R09: diagnostic overlay availability follows freshness, failures, recovery, session, auth and disabled states', () => {
  const T_BASE = 1_800_000_000_000;
  let now = 0;
  const state = new VehicleSyncState({ nowPerf: () => now });
  assert.equal(evaluateDiagnosticOverlayAvailability({ enabled: false, state, nowPerf: now }).reason, 'diagnostics_off');
  assert.equal(evaluateDiagnosticOverlayAvailability({ enabled: true, state, nowPerf: now }).reason, 'no_snapshot');

  // Fresh snapshot, including normal 0-vehicle and partial snapshots.
  state.applySnapshot(snapshot({ sequence: 1, capturedAt: T_BASE }), { ageMs: 0, rttMs: 0, nowPerf: now });
  let avail = evaluateDiagnosticOverlayAvailability({ enabled: true, state, nowPerf: now });
  assert.equal(avail.current, true);
  assert.equal(avail.sequence, 1);
  assert.equal(avail.partial, false);

  // Failure within the 2 s freshness window keeps the current overlay available (no false clear).
  now = 500;
  state.markError('VEHICLES_TIMEOUT', { nowPerf: now });
  assert.equal(evaluateDiagnosticOverlayAvailability({ enabled: true, state, nowPerf: now }).current, true);
  // Beyond 2 s the previous snapshot expires and the overlay must be cleared (statistics stay in aggregator).
  now = 2001;
  avail = evaluateDiagnosticOverlayAvailability({ enabled: true, state, nowPerf: now });
  assert.equal(avail.current, false);
  assert.equal(avail.reason, 'stale');

  // Recovery with a new snapshot makes it current again for the new capturedAt/sequence.
  now = 2500;
  state.applySnapshot(snapshot({ sequence: 2, capturedAt: T_BASE + 2400 }), { ageMs: 0, rttMs: 0, nowPerf: now });
  avail = evaluateDiagnosticOverlayAvailability({ enabled: true, state, nowPerf: now });
  assert.equal(avail.current, true);
  assert.equal(avail.sequence, 2);
  assert.equal(avail.capturedAt, T_BASE + 2400);

  // Session change becomes current only for the new session.
  state.applySnapshot(
    snapshot({ sessionId: SESSION_B, sequence: 1, capturedAt: T_BASE + 3000 }),
    { ageMs: 0, rttMs: 0, nowPerf: now + 100 }
  );
  avail = evaluateDiagnosticOverlayAvailability({ enabled: true, state, nowPerf: now + 100 });
  assert.equal(avail.current, true);
  assert.equal(avail.sessionId, SESSION_B);

  // Partial and zero-vehicle snapshots remain valid current snapshots (distinguished by flags/list).
  state.applySnapshot(
    snapshot({ sessionId: SESSION_B, sequence: 2, capturedAt: T_BASE + 3500, partial: true, vehicles: [] }),
    { ageMs: 0, rttMs: 0, nowPerf: now + 200 }
  );
  avail = evaluateDiagnosticOverlayAvailability({ enabled: true, state, nowPerf: now + 200 });
  assert.equal(avail.current, true);
  assert.equal(avail.partial, true);
  assert.equal(state.getLatestRawVehicles().length, 0);

  // Tab-style interpolation reset clears the latest entry until the next accepted snapshot.
  state.resetInterpolation();
  assert.equal(evaluateDiagnosticOverlayAvailability({ enabled: true, state, nowPerf: now + 300 }).reason, 'no_snapshot');

  // Auth expiry and disabled stop overlays even while a snapshot age would otherwise be fresh.
  const stateAuth = new VehicleSyncState({ nowPerf: () => 0 });
  stateAuth.applySnapshot(snapshot(), { ageMs: 0, rttMs: 0, nowPerf: 0 });
  stateAuth.markAuthExpired({ nowPerf: 0 });
  assert.equal(evaluateDiagnosticOverlayAvailability({ enabled: true, state: stateAuth, nowPerf: 0 }).reason, 'auth_expired');
  assert.equal(stateAuth.getSource(0, { liveAvailable: true, liveFresh: true }).source, 'none');
  const stateDisabled = new VehicleSyncState({ nowPerf: () => 0 });
  stateDisabled.applySnapshot(snapshot(), { ageMs: 0, rttMs: 0, nowPerf: 0 });
  stateDisabled.markDisabled({ nowPerf: 0 });
  assert.equal(evaluateDiagnosticOverlayAvailability({ enabled: true, state: stateDisabled, nowPerf: 0 }).reason, 'disabled');
});

test('V-R09: app 2D/3D overlay is guarded by current availability and clears on recovery boundaries', async () => {
  const fs = await import('node:fs');
  const path = await import('node:path');
  const { fileURLToPath } = await import('node:url');
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const app = fs.readFileSync(path.join(root, 'worker/public/app.js'), 'utf8');
  const view3d = fs.readFileSync(path.join(root, 'worker/public/view3d.js'), 'utf8');
  const frameBody = app.slice(app.indexOf('function frame()'), app.indexOf('function resize()'));
  assert.ok(!frameBody.includes('recomputeVehicleDiagnosticsComparison'), 'no per-frame full diagnostic recompute');
  assert.ok(frameBody.includes('drawVehicleDiagnosticOverlay()'));
  const drawStart = app.indexOf('function drawVehicleDiagnosticOverlay()');
  const drawBody = app.slice(drawStart, app.indexOf('function pointToSegDist', drawStart));
  assert.ok(drawBody.includes('evaluateDiagnosticOverlayAvailability'), '2D overlay guarded per draw');
  assert.ok(drawBody.includes('if (!availability.current) return;'));
  assert.ok(app.includes("clearVehicleDiagnosticOverlay('auth_expired')"));
  assert.ok(app.includes("clearVehicleDiagnosticOverlay('inactive')"));
  assert.ok(app.includes('diagnostic: diagAvailability?.current ?'));
  assert.ok(view3d.includes("if (live.diagnostic && live.diagnostic.current !== false)"));
  const providerStart = app.indexOf('diagnostic: diagAvailability?.current ?');
  const providerBlock = app.slice(providerStart, providerStart + 500);
  for (const prop of ['pairLines: vehicleDiagPairLines', 'realCenters: vehicleDiagRealCenters', 'estimateCenters: vehicleDiagEstimateCenters']) {
    assert.ok(providerBlock.includes(prop), `3D diagnostic provider must pass ${prop}`);
  }
  assert.ok(view3d.includes('if (Array.isArray(diag.pairLines))'), '3D draws only filtered pairLines');
  assert.ok(!view3d.includes('else if (diag.manualPairs)'), 'excluded manual pairs must not be drawn as fallback');
  assert.ok(view3d.includes('realCenters.get(tr.uid)') && view3d.includes('estCenters.get(tr.uid)'));
});
