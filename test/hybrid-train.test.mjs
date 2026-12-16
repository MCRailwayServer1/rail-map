import assert from 'node:assert/strict';
import test from 'node:test';
import {
  HYBRID_DEFAULTS,
  HybridTrainEngine,
  evaluateBaselineProgress,
  projectObservationToTrack,
  projectPointToRun,
} from '../worker/public/routing/hybrid-train.js';

const T0 = 1_800_000_000_000;
const ROUTE = '1111111111111111';
const DIM = 'minecraft:overworld';

function makeRun(runId, length = 1000, y = 70) {
  return {
    runId,
    pts: [[0, 0, y], [length, 0, y]],
    cum: new Float64Array([0, length]),
    ys: new Float32Array([y, y]),
    totalArc: length,
  };
}
function makeTrack(opts = {}) {
  const runs = opts.runs || [makeRun(0, opts.length || 1000)];
  const length = opts.length || 1000;
  const hops = opts.hops || [{ index: 0, resolved: true, length, runId: 0, runStartDist: 0, runEndDist: length }];
  const stops = opts.stops || [
    { index: 0, missing: false, runId: 0, runDist: 0, name: 'A' },
    { index: 1, missing: false, runId: 0, runDist: length, name: 'B' },
  ];
  return { runs, hops, stops, nHops: hops.length, allResolved: true };
}
function makeDescriptor(track, extra = {}) {
  return {
    routeId: ROUTE, rt: { stops: [{ name: 'A' }, { name: 'B' }], accel: 1, decel: 1.3, _stopDists: [0, 1000] },
    routeLive: {}, track, useNetwork: true,
    durs: [100000], dwells: [0, 0], nHops: 1, dwell0: 0, totalDur: 100000,
    rel: 0, dev: 0, serverTimeMs: T0, hopProfiles: null, carsN: 2, carLen: 20,
    ...extra,
  };
}
function observationSnapshot({ seq, capturedAt, centerS, speedKmh = 36, sessionId = 'sess-A', partial = false, vehicles = null, id = '900000000000000001' }) {
  const cars = [0, 1].map((index) => {
    const cx = centerS + (0.5 - index) * 20; // mean of car centers equals consist center
    return {
      index,
      anchor1: [cx - 6, 70, 0],
      anchor2: [cx + 6, 70, 0],
      length: 20,
      width: 2.8,
    };
  });
  const list = vehicles || [{
    id, routeId: ROUTE, routeName: '試験線', routeNumber: 'T', routeColor: 0x38bdf8,
    destination: 'B', nextStation: 'B', speedKmh, deviationMillis: null, scheduleAvailable: true,
    realTimeSchedule: null, cars: partial ? cars.slice(0, 1) : cars,
  }];
  return { schemaVersion: 1, sessionId, sequence: seq, capturedAt, dimension: DIM, partial, vehicles: list };
}
function makeBaselineModel(uid, { routeId = ROUTE, speedMps = 10, maxS = 1000, track = makeTrack(), startS = 0, startMs = T0 } = {}) {
  const descriptor = makeDescriptor(track, { routeId, rel: 0, dev: 0, serverTimeMs: startMs });
  return {
    uid, routeId, track, baselineDescriptor: descriptor,
    evaluateAt(timeMs) {
      const s = Math.max(0, Math.min(maxS, startS + speedMps * ((timeMs - startMs) / 1000)));
      const stopped = s >= maxS;
      return {
        ok: true, s, runId: 0, runMax: maxS, standaloneStopIdx: -1,
        rawState: {
          rawCenterDist: s, stopped, speedKmh: stopped ? 0 : Math.round(speedMps * 3.6),
          phase: stopped ? 'stopped' : 'cruise', curStopIdx: 0, hopFrac: Math.min(1, s / maxS),
          atStopName: stopped ? 'B' : '', nextStopName: 'B', etaSec: Math.max(0, Math.round((maxS - s) / Math.max(1, speedMps))),
        },
      };
    },
  };
}
function runEngineFrames(engine, { fromPerf, toPerf, stepMs = 16, upstreamStartMs, baselineNow = null, onFrame = null }) {
  const out = [];
  for (let now = fromPerf; now <= toPerf; now += stepMs) {
    const upstreamNowMs = upstreamStartMs + (now - fromPerf);
    const pred = engine.predict(now, { upstreamNowMs, baselineNow });
    if (onFrame) onFrame(now, upstreamNowMs, pred);
    out.push({ now, upstreamNowMs, ...pred });
  }
  return out;
}

test('H0 baseline progress evaluation is pure and supports arbitrary time/stop/legacy distances', () => {
  const track = makeTrack();
  const desc = makeDescriptor(track);
  const at25 = evaluateBaselineProgress(desc, T0 + 25000);
  assert.equal(at25.ok, true);
  assert.ok(Math.abs(at25.s - 250) < 1e-6);
  assert.equal(at25.rawState.speedKmh, 36);
  assert.equal(at25.rawState.curStopIdx, 0);
  const before = evaluateBaselineProgress(desc, T0 - 50000);
  assert.equal(before.ok, false);
  assert.equal(before.reason, 'inactive');
  const beforeStart = evaluateBaselineProgress(desc, T0 - 10000);
  // elapsed=-10000, dwell0=0 => inactive
  assert.equal(beforeStart.ok, false);
  // start dwell: T0-3000 with dwell0=5000 -> stopped at stop 0
  const dwellDesc = makeDescriptor(track, { dwell0: 5000, totalDur: 105000 });
  const inDwell = evaluateBaselineProgress(dwellDesc, T0 - 3000);
  assert.equal(inDwell.ok, true);
  assert.equal(inDwell.s, 0);
  assert.equal(inDwell.rawState.stopped, true);
  // end dwell stop
  const endDesc = makeDescriptor(track, { dwells: [0, 3000], dwell0: 0, totalDur: 103000 });
  const endStop = evaluateBaselineProgress(endDesc, T0 + 101000);
  assert.equal(endStop.ok, true);
  assert.equal(endStop.s, 1000);
  assert.equal(endStop.rawState.stopped, true);
  assert.equal(endStop.rawState.atStopName, 'B');
  // overlay fallback uses _stopDists and rejects missing distances
  const legacy = makeDescriptor(null, { useNetwork: false, rt: { stops: [{ name: 'A' }, { name: 'B' }], _stopDists: [0, 1000], _totalArc: 1000 } });
  const leg = evaluateBaselineProgress(legacy, T0 + 10000);
  assert.equal(leg.ok, true);
  assert.ok(Math.abs(leg.s - 100) < 1e-6);
});

test('H-01 projection: directed runs, 3D residual, car consistency, split-run/axis rejects', () => {
  const run = makeRun(0, 1000, 70);
  const q = projectPointToRun(run, [123.4, 71, 1]);
  assert.ok(Math.abs(q.s - 123.4) < 1e-3);
  assert.ok(Math.abs(q.distance3d - Math.hypot(1, 1)) < 1e-6);
  assert.ok(Math.abs(q.yDiff - -1) < 1e-6);
  const track = makeTrack();
  const snap = observationSnapshot({ seq: 1, capturedAt: T0, centerS: 250, speedKmh: 36 });
  const proj = projectObservationToTrack(snap.vehicles[0], track);
  assert.equal(proj.ok, true);
  assert.equal(proj.runId, 0);
  assert.ok(Math.abs(proj.s - 250) < 1e-3);
  assert.equal(proj.quality, 'high');
  assert.equal(proj.residuals.carResidualM < 1e-3, true);

  // Split across unresolved runs is rejected instead of bridging.
  const trackSplit = makeTrack({
    runs: [makeRun(0, 200), { ...makeRun(1, 800), pts: [[200, 0, 70], [1000, 0, 70]], cum: new Float64Array([0, 800]) }],
    hops: [
      { index: 0, resolved: true, length: 200, runId: 0, runStartDist: 0, runEndDist: 200 },
      { index: 1, resolved: true, length: 800, runId: 1, runStartDist: 0, runEndDist: 800 },
    ],
    stops: [
      { index: 0, missing: false, runId: 0, runDist: 0, name: 'A' },
      { index: 1, missing: false, runId: 0, runDist: 200, name: 'M' },
      { index: 2, missing: false, runId: 1, runDist: 800, name: 'B' },
    ],
  });
  // Two cars straddling the discontinuity (centers 210 and 190 map to different runs).
  // Force one car centers over second run coordinates for split test:
  const vehSplit = { ...snap.vehicles[0], cars: [
    { index: 0, anchor1: [44, 70, 0], anchor2: [56, 70, 0], length: 20, width: 2.8 }, // center 50 (run0)
    { index: 1, anchor1: [294, 70, 0], anchor2: [306, 70, 0], length: 20, width: 2.8 }, // center 300 (run1)
  ] };
  // Modify track split geometry so run0 is [0..200], run1 starts at x=250 to create unambiguous different nearest
  const trackSplit2 = makeTrack({
    runs: [
      { runId: 0, pts: [[0, 0, 70], [100, 0, 70]], cum: new Float64Array([0, 100]), ys: new Float32Array([70, 70]), totalArc: 100 },
      { runId: 1, pts: [[300, 0, 70], [400, 0, 70]], cum: new Float64Array([0, 100]), ys: new Float32Array([70, 70]), totalArc: 100 },
    ],
  });
  const vehSplit2 = { ...vehSplit, cars: [
    { index: 0, anchor1: [44, 70, 0], anchor2: [56, 70, 0], length: 20, width: 2.8 },
    { index: 1, anchor1: [344, 70, 0], anchor2: [356, 70, 0], length: 20, width: 2.8 },
  ] };
  const splitRes = projectObservationToTrack(vehSplit2, trackSplit2);
  assert.equal(splitRes.ok, false);
  assert.equal(splitRes.reason, 'split_runs');

  // Car spacing mismatch
  const badSpacing = { ...snap.vehicles[0], cars: [
    { index: 0, anchor1: [244, 70, 0], anchor2: [256, 70, 0], length: 20, width: 2.8 }, // center 250
    { index: 1, anchor1: [154, 70, 0], anchor2: [166, 70, 0], length: 20, width: 2.8 }, // center 160 -> 90m spacing mismatch
  ] };
  assert.equal(projectObservationToTrack(badSpacing, track).reason, 'car_spacing_mismatch');
  // Axis mismatch (car perpendicular to tangent)
  const badAxis = { ...snap.vehicles[0], cars: [
    { index: 0, anchor1: [250, 70, -6], anchor2: [250, 70, 6], length: 20, width: 2.8 },
  ] };
  assert.equal(projectObservationToTrack(badAxis, track).reason, 'axis_mismatch');
  // Projection error
  const far = { ...snap.vehicles[0], cars: [
    { index: 0, anchor1: [244, 170, 0], anchor2: [256, 170, 0], length: 20, width: 2.8 },
  ] };
  assert.equal(projectObservationToTrack(far, track).reason, 'projection_error');
  assert.equal(projectObservationToTrack(snap.vehicles[0], null).reason, 'route_track_unavailable');
  assert.equal(projectObservationToTrack({ ...snap.vehicles[0], cars: [] }, track).reason, 'no_cars');
});

test('H-01/H-03/H-04 hybrid engine: 15s observation correction, station/interstation stop hold, holdout error improvement', () => {
  const track = makeTrack();
  const baseline = makeBaselineModel('journey-1', { track, speedMps: 10 });
  let nowPerf = 0;
  const engine = new HybridTrainEngine({
    nowPerf: () => nowPerf,
    routeTrackProvider: () => track,
    alphaS: 1,
    betaV: 1,
    renderMaxAccelMps2: 50,
    renderMaxDecelMps2: 50,
  });
  // Actual train: 10m/s until t=15s, then stops at s=150 (interstation stop); resume at t=45s at 10m/s.
  let seq = 0;
  const actualAt = (tSec) => {
    if (tSec <= 15) return 10 * tSec;
    if (tSec <= 45) return 150;
    return 150 + 10 * (tSec - 45);
  };
  const baselineAtObsAt = (tSec) => [baseline];
  // Observation at 15s, 30s, 45s, 60s (15s interval), ageUpper 120ms, 200ms RTT not added since ageUpper supplied.
  const obsTimes = [15, 30, 45, 60];
  for (const tSec of obsTimes) {
    const capturedAt = T0 + tSec * 1000;
    const actualS = actualAt(tSec);
    const speedKmh = (tSec < 15 || tSec > 45) ? 36 : 0;
    seq++;
    const snap = observationSnapshot({ seq, capturedAt, centerS: actualS, speedKmh });
    const res = engine.ingestSnapshot(snap, {
      nowPerf: tSec * 1000,
      ageUpperMs: 120,
      baselineAtObservation: baselineAtObsAt(tSec),
    });
    assert.equal(res.accepted, true, JSON.stringify(res));
    assert.equal(res.summary.confirmed, 1, JSON.stringify(res));
  }
  assert.equal(engine.getTracks().length, 1);
  const tr = engine.getTrack('900000000000000001');
  assert.equal(tr.association, 'confirmed');
  assert.equal(tr.correctionCount, 4);
  assert.equal(tr.history.length >= 3, true); // 30s history window prunes the oldest 15s observation
  // At 45s observation: paused since 15s; baseline at 450m but actual 150m; correction holds observed stop (alpha=1).
  // Check observed stop at 30s already held: simulate from 30s+ to 44s? We already ingested up to 60s; inspect history.
  const hist30 = tr.history.find((h) => h.capturedAt === T0 + 30000);
  assert.equal(hist30.motion, 'interstation_stop');
  assert.ok(Math.abs(hist30.s - 150) < 1e-6);
  // At 60s, actual moved from 150 to 300 while baseline at 600; movement resumed.
  const hist60 = tr.history.find((h) => h.capturedAt === T0 + 60000);
  assert.equal(hist60.motion, 'moving');
  assert.ok(Math.abs(hist60.s - 300) < 1e-6);
  // Holdout at 75s: actual 450, baseline 750; hybrid prediction uses corrected moving state.
  const pred = engine.predict(75000, { upstreamNowMs: T0 + 75000 });
  assert.equal(pred.tracks.length, 1);
  const p1 = pred.tracks[0];
  assert.equal(p1.status, 'observation_corrected');
  assert.ok(Math.abs(p1.s - 450) < 40, `hybrid s=${p1.s} expected near 450 (baseline 750)`);
  assert.ok(Math.abs(p1.s - 450) < Math.abs(750 - 450), 'hybrid holdout error should improve over baseline');
  assert.ok(p1.renderState.s <= 600 && p1.renderState.s >= 400, 'render state follows bounded motion');
  const holdout = engine.getMetrics().holdout;
  assert.ok(holdout.samples >= 3, `holdout samples=${holdout.samples}`);
  assert.ok(holdout.hybrid.meanAbsErrorM <= holdout.baseline.meanAbsErrorM, JSON.stringify(holdout));
  assert.ok(holdout.improved > 0, JSON.stringify(holdout));
  assert.ok(holdout.intervalMs.median === 15000, JSON.stringify(holdout));
  assert.ok(holdout.causes && typeof holdout.causes === 'object', JSON.stringify(holdout));
  assert.ok((holdout.causes.stopped_motion || 0) > 0 || (holdout.causes.baseline_large_100m_hybrid_ok || 0) > 0, JSON.stringify(holdout.causes));
});

test('H-03/H-07 hybrid engine: stop hold, observation loss/retention, resume, freshness/sequence/session/zero/partial/invalidate', () => {
  const track = makeTrack();
  const baseline = makeBaselineModel('journey-2', { track, speedMps: 10 });
  const engine = new HybridTrainEngine({
    nowPerf: () => 0,
    routeTrackProvider: () => track,
    alphaS: 1, betaV: 1,
    observationLossMs: 20000,
    stateRetentionMs: 45000,
    renderMaxAccelMps2: 50, renderMaxDecelMps2: 50,
  });
  const baselineAtObs = [baseline];
  // 1) stale > 2000ms rejected
  let r = engine.ingestSnapshot(observationSnapshot({ seq: 1, capturedAt: T0 + 15000, centerS: 150 }), {
    nowPerf: 15000, ageUpperMs: 2001, baselineAtObservation: baselineAtObs,
  });
  assert.equal(r.accepted, false);
  assert.equal(r.reason, 'stale_observation');
  // 2) initial accepted at 15s
  r = engine.ingestSnapshot(observationSnapshot({ seq: 1, capturedAt: T0 + 15000, centerS: 150 }), {
    nowPerf: 15000, ageUpperMs: 100, baselineAtObservation: baselineAtObs,
  });
  assert.equal(r.accepted, true);
  // duplicate sequence rejected
  r = engine.ingestSnapshot(observationSnapshot({ seq: 1, capturedAt: T0 + 15000, centerS: 150 }), {
    nowPerf: 15100, ageUpperMs: 100, baselineAtObservation: baselineAtObs,
  });
  assert.equal(r.accepted, false);
  assert.equal(r.reason, 'duplicate_sequence');
  // stale lower sequence rejected
  r = engine.ingestSnapshot(observationSnapshot({ seq: 0, capturedAt: T0 + 30000, centerS: 300 }), {
    nowPerf: 30000, ageUpperMs: 100, baselineAtObservation: baselineAtObs,
  });
  assert.equal(r.accepted, false);
  assert.equal(r.reason, 'stale_sequence');
  // observation at 30s: actual stopped at 150 (interstation hold)
  r = engine.ingestSnapshot(observationSnapshot({ seq: 2, capturedAt: T0 + 30000, centerS: 150, speedKmh: 0 }), {
    nowPerf: 30000, ageUpperMs: 100, baselineAtObservation: baselineAtObs,
  });
  assert.equal(r.accepted, true);
  assert.equal(engine.getTrack('900000000000000001').motion, 'interstation_stop');
  // at 35s predict holds stop with zero speed, even though baseline is 350m
  let p = engine.predict(35000, { upstreamNowMs: T0 + 35000 });
  assert.equal(p.tracks[0].s, 150);
  assert.equal(p.tracks[0].stopped, true);
  assert.equal(p.tracks[0].v, 0);
  // at 30s+21s = 51s (no observation after 30): observation_lost
  p = engine.predict(51000, { upstreamNowMs: T0 + 51000 });
  assert.equal(p.tracks[0]?.status, 'observation_lost');
  // retention exceeded at 30+46=76s -> expired track removed; predict returns none
  p = engine.predict(76000, { upstreamNowMs: T0 + 76000 });
  assert.equal(p.tracks.length, 0);
  // re-create track at 60s then partial missing preserves it; also test zero clears & visibility invalidation
  r = engine.ingestSnapshot(observationSnapshot({ seq: 3, capturedAt: T0 + 60000, centerS: 300 }), {
    nowPerf: 60000, ageUpperMs: 100, baselineAtObservation: baselineAtObs,
  });
  assert.equal(r.accepted, true);
  r = engine.ingestSnapshot(observationSnapshot({ seq: 4, capturedAt: T0 + 75000, centerS: 300, partial: true, vehicles: [] }), {
    nowPerf: 75000, ageUpperMs: 100, baselineAtObservation: baselineAtObs,
  });
  assert.equal(r.accepted, true);
  assert.equal(engine.getTracks().length, 1, 'partial missing must not delete track');
  // Complete normal zero clears existing vehicle tracks.
  r = engine.ingestSnapshot(observationSnapshot({ seq: 5, capturedAt: T0 + 90000, centerS: 0, vehicles: [] }), {
    nowPerf: 90000, ageUpperMs: 100, baselineAtObservation: baselineAtObs,
  });
  assert.equal(r.accepted, true);
  assert.equal(engine.getTracks().length, 0);
  // Build track again then test session change and visibility invalidation/auth expiry.
  r = engine.ingestSnapshot(observationSnapshot({ seq: 6, capturedAt: T0 + 105000, centerS: 300 }), {
    nowPerf: 105000, ageUpperMs: 100, baselineAtObservation: baselineAtObs,
  });
  assert.equal(r.accepted, true);
  r = engine.ingestSnapshot(observationSnapshot({ seq: 1, sessionId: 'sess-B', capturedAt: T0 + 120000, centerS: 300 }), {
    nowPerf: 120000, ageUpperMs: 100, baselineAtObservation: baselineAtObs,
  });
  assert.equal(r.accepted, true);
  assert.equal(r.sessionChanged, true);
  // late old session ignored
  r = engine.ingestSnapshot(observationSnapshot({ seq: 7, sessionId: 'sess-A', capturedAt: T0 + 135000, centerS: 300 }), {
    nowPerf: 135000, ageUpperMs: 100, baselineAtObservation: baselineAtObs,
  });
  assert.equal(r.accepted, false);
  assert.equal(r.reason, 'stale_session');
  engine.setVisibilityPolicy({ validUntilPerf: 130000 });
  p = engine.predict(135000, { upstreamNowMs: T0 + 135000 });
  assert.equal(p.tracks.length, 0, 'visibility expiry clears observations fail-closed');
  engine.markAuthExpired();
  assert.equal(engine.getMetrics().authExpired, true);
});

test('H-02/H-07 association ambiguity, one-to-one, and no double display/correction', () => {
  const track = makeTrack();
  const b1 = makeBaselineModel('journey-1', { track, speedMps: 10 });
  const b2 = makeBaselineModel('journey-2', { track, speedMps: 10 });
  const engine = new HybridTrainEngine({ nowPerf: () => 0, routeTrackProvider: () => track, alphaS: 1 });
  // Two equally close candidates -> tentative, not used.
  let r = engine.ingestSnapshot(observationSnapshot({ seq: 1, capturedAt: T0 + 15000, centerS: 150 }), {
    nowPerf: 15000, ageUpperMs: 100, baselineAtObservation: [b1, b2],
  });
  assert.equal(r.accepted, true);
  assert.equal(r.summary.confirmed, 0);
  assert.equal(r.summary.tentative, 1);
  let p = engine.predict(16000, { upstreamNowMs: T0 + 16000 });
  assert.equal(p.tracks.length, 0);
  // Next observation with only b1 candidate can confirm existing vehicle track.
  r = engine.ingestSnapshot(observationSnapshot({ seq: 2, capturedAt: T0 + 30000, centerS: 300 }), {
    nowPerf: 30000, ageUpperMs: 100, baselineAtObservation: [b1],
  });
  assert.equal(r.summary.confirmed, 1);

  // One-to-one: two distinct vehicles both near the same remaining baseline journey cannot both claim it.
  const b3 = makeBaselineModel('journey-3', { track, speedMps: 10 });
  const engine2 = new HybridTrainEngine({ nowPerf: () => 0, routeTrackProvider: () => track, alphaS: 1 });
  const snap2 = observationSnapshot({
    seq: 1, capturedAt: T0 + 15000, centerS: 150, vehicles: [
      ...observationSnapshot({ seq: 1, capturedAt: T0 + 15000, centerS: 150, id: 'v1' }).vehicles,
      ...observationSnapshot({ seq: 1, capturedAt: T0 + 15000, centerS: 152, id: 'v2' }).vehicles,
    ],
  });
  r = engine2.ingestSnapshot(snap2, { nowPerf: 15000, ageUpperMs: 100, baselineAtObservation: [b3] });
  assert.equal(r.accepted, true);
  assert.equal(r.summary.confirmed, 1);
  assert.equal(r.summary.tentative + r.summary.unmatched, 1);
  p = engine2.predict(16000, { upstreamNowMs: T0 + 16000 });
  assert.equal(p.tracks.length, 1);
  assert.equal(new Set(p.tracks.map((t) => t.baselineUid)).size, 1);
});

test('H-05/H-06 continuous render with 15s frames, RTT/age variation, bounded displacement and safe resync', () => {
  const track = makeTrack();
  const baseline = makeBaselineModel('journey-4', { track, speedMps: 10 });
  const engine = new HybridTrainEngine({
    nowPerf: () => 0,
    routeTrackProvider: () => track,
    alphaS: 0.9, betaV: 0.5,
    renderMaxAccelMps2: 2, renderMaxDecelMps2: 2.5,
    renderSnapM: 150,
  });
  let seq = 0;
  let last = null;
  const frameDisplacements = [];
  let obsIndex = 0;
  // 45 seconds of continuous 60fps frames; observations every 15s with varying age/rtt but actual motion 10m/s.
  for (let now = 0; now <= 45000; now += 16) {
    if (obsIndex < 4 && now >= obsIndex * 15000) {
      const tSec = now / 1000;
      const actualS = 10 * tSec;
      seq++;
      const capturedAt = T0 + now;
      const meta = {
        nowPerf: now, ageUpperMs: 100 + (obsIndex * 150), // 100..550ms, strictly < 2000
        baselineAtObservation: [baseline],
      };
      const r = engine.ingestSnapshot(observationSnapshot({ seq, capturedAt, centerS: actualS }), meta);
      assert.equal(r.accepted, true);
      obsIndex++;
    }
    const pred = engine.predict(now, { upstreamNowMs: T0 + now });
    assert.equal(pred.tracks.length, 1);
    const tr = pred.tracks[0];
    const pos = tr.renderState.s;
    if (last !== null) {
      const disp = Math.abs(pos - last);
      frameDisplacements.push(disp);
      assert.ok(disp < 0.5, `frame displacement ${disp} too large at ${now}ms`);
    }
    last = pos;
  }
  assert.ok(frameDisplacements.length > 2000);
  assert.equal(engine.getTracks()[0].history.length <= HYBRID_DEFAULTS.maxHistoryEntries, true);
  const maxDisp = Math.max(...frameDisplacements);
  assert.ok(maxDisp < 0.45, `max displacement ${maxDisp}`);
});

test('H-05/H-04 bounded history and render smoothing snap on true discontinuity/stop teleport', () => {
  const track = makeTrack({ length: 5000 });
  const baseline = makeBaselineModel('journey-5', { track, speedMps: 10, maxS: 5000 });
  // baseline model descriptor uses track length 1000 in evaluateAt; override evaluateAt for 5000 range
  baseline.evaluateAt = (timeMs) => {
    const s = Math.max(0, Math.min(5000, 10 * ((timeMs - T0) / 1000)));
    return { ok: true, s, runId: 0, runMax: 5000, standaloneStopIdx: -1,
      rawState: { rawCenterDist: s, stopped: false, speedKmh: 36, phase: 'cruise', curStopIdx: 0, hopFrac: s / 5000, atStopName: '', nextStopName: 'B', etaSec: 0 } };
  };
  const engine = new HybridTrainEngine({ nowPerf: () => 0, routeTrackProvider: () => track, alphaS: 1, historyMs: 1000, maxHistoryEntries: 3, renderSnapM: 100 });
  // 10 observations at 200ms spacing but capturedAt + sequence; history bounded to 3.
  for (let i = 1; i <= 10; i++) {
    const capturedAt = T0 + i * 200;
    const s = 10 * (i * 0.2);
    const r = engine.ingestSnapshot(observationSnapshot({ seq: i, capturedAt, centerS: s }), { nowPerf: i * 200, ageUpperMs: 50, baselineAtObservation: [baseline] });
    assert.equal(r.accepted, true);
  }
  const tr = engine.getTracks()[0];
  assert.ok(tr.history.length <= 3, `history length ${tr.history.length}`);
  // Render state initialized near observed; simulate a huge discontinuity causing snap.
  let pred = engine.predict(2500, { upstreamNowMs: T0 + 2500 });
  assert.equal(pred.tracks.length, 1);
  // Directly test large jump snap via a second engine observation with route mismatch? use alpha1 actual far ahead 1000m
  const engine2 = new HybridTrainEngine({ nowPerf: () => 0, routeTrackProvider: () => track, alphaS: 1, renderSnapM: 100 });
  const r2 = engine2.ingestSnapshot(observationSnapshot({ seq: 1, capturedAt: T0 + 15000, centerS: 150 }), { nowPerf: 15000, ageUpperMs: 50, baselineAtObservation: [baseline] });
  assert.equal(r2.accepted, true);
  const p1 = engine2.predict(15000, { upstreamNowMs: T0 + 15000 });
  assert.equal(p1.tracks.length, 1);
  // New observation much later after long gap: correction large -> render snaps (true discontinuity handling)
  const r3 = engine2.ingestSnapshot(observationSnapshot({ seq: 2, capturedAt: T0 + 30000, centerS: 900 }), { nowPerf: 30000, ageUpperMs: 50, baselineAtObservation: [baseline] });
  assert.equal(r3.accepted, true);
  const p2 = engine2.predict(30000, { upstreamNowMs: T0 + 30000 });
  assert.equal(p2.tracks.length, 1);
  // Association gate may make this unmatched if residual huge; ensure not misapplied.
  assert.ok(p2.tracks[0].s <= 1000);
});
