import assert from 'node:assert/strict';
import test from 'node:test';

import {
  VEHICLE_BADGE_LABELS,
  VEHICLE_MAX_JSON_BYTES,
  VehicleDiagnostics,
  VehiclePoller,
  VehicleSyncState,
  buildCarGeometry,
  computeVehicleRetryDelayMs,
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
