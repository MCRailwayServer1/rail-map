/**
 * Phase 7 hybrid observation-corrected train estimation (H0-H4, DOM independent).
 *
 * Responsibilities are separated:
 *  - Observation envelope validation / generation ordering / 2s freshness (never relaxed)
 *  - Directed route projection + robust consist center + association quality
 *  - Pure reference trajectory evaluation for a baseline journey
 *  - Internal corrected TrainState and a separate RenderState smoother
 *  - Bounded history/counters and fail-closed invalidation (visibility/session/auth)
 *
 * Defaults are tentative prototype values (spec R1 / Phase 7 instruction); final
 * gains, retention and thresholds require operator acceptance after measurement.
 */

export const HYBRID_DEFAULTS = Object.freeze({
  observationIntervalMs: 15000,
  maxObservationAgeMs: 2000,
  observationLossMs: 20000,
  stateRetentionMs: 45000,
  historyMs: 30000,
  maxHistoryEntries: 64,
  maxTracks: 256,
  matchGateM: 400,
  confirmGateM: 250,
  ambiguityMarginM: 60,
  maxProjectionErrorM: 30,
  maxCarResidualM: 18,
  minAxisCos: 0.2,
  stopSpeedMps: 0.6,
  resumeSpeedMps: 1.0,
  stationStopRadiusM: 25,
  alphaS: 0.8,
  betaV: 0.5,
  maxSpeedCorrectionMps: 15,
  speedBiasTauSec: 8,
  maxPhaseShiftMs: 120000,
  minShiftSpeedMps: 2,
  renderMaxAccelMps2: 1.5,
  renderMaxDecelMps2: 2.5,
  renderFeedbackGain: 0.8,
  renderSnapM: 150,
  renderStopSnapM: 40,
  statusProbeStoppedMs: 60000,
});

const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const finite = (v) => typeof v === 'number' && Number.isFinite(v);

/** Canonicalize visibility generation tokens across SSE (`g0`) and HTTP headers (`0`). */
export function normalizeVisibilityGeneration(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return `g${Math.trunc(value)}`;
  if (typeof value === 'string') {
    const v = value.trim();
    if (!v) return null;
    if (/^\d+$/.test(v)) return `g${v}`;
    return v;
  }
  return value === undefined ? undefined : null;
}
function median(values) {
  const a = values.filter(finite).sort((x, y) => x - y);
  if (!a.length) return NaN;
  const m = Math.floor(a.length / 2);
  return a.length % 2 ? a[m] : (a[m - 1] + a[m]) / 2;
}

/** Minimal local copy of piecewise kinematic evaluation (avoid extra module identity). */
function evalProfileKinematics(profile, elapsedSec) {
  if (!profile || !(profile.totalDist > 1e-4) || !Array.isArray(profile.phases) || !profile.phases.length) {
    return { dist: 0, speedMps: 0, phase: 'stopped' };
  }
  const effDur = profile.physDurSec / Math.max(1e-6, profile.evalScale);
  if (elapsedSec <= 0) return { dist: 0, speedMps: 0, phase: 'accel' };
  if (elapsedSec >= effDur) return { dist: profile.totalDist, speedMps: 0, phase: 'stopped' };
  const tPhys = elapsedSec * profile.evalScale;
  const phases = profile.phases;
  let lo = 0, hi = phases.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (phases[mid].t1 < tPhys) lo = mid + 1; else hi = mid;
  }
  const p = phases[lo];
  const u = clamp(tPhys - p.t0, 0, p.t1 - p.t0);
  const dist = clamp(p.d0 + p.v0 * u + 0.5 * p.acc * u * u, p.d0, p.d1);
  const speedMps = Math.max(0, (p.v0 + p.acc * u) * profile.evalScale);
  return { dist, speedMps, phase: p.phase };
}

function stopName(stop) {
  return String(stop?.name || '').split('|')[0];
}

/**
 * Pure reference trajectory evaluation for one baseline journey at an arbitrary upstream time.
 * `descriptor` fields:
 *   routeId, rt, routeLive, track, useNetwork, durs, dwells, nHops, dwell0, totalDur,
 *   rel, dev, serverTimeMs, hopProfiles, carsN, carLen
 */
export function evaluateBaselineProgress(descriptor, timeMs) {
  if (!descriptor || !finite(timeMs)) return { ok: false, reason: 'invalid_descriptor_or_time' };
  const serverTime = descriptor.serverTimeMs ?? descriptor.serverTime;
  if (!finite(serverTime) || !finite(descriptor.rel) || !finite(descriptor.dev)) {
    return { ok: false, reason: 'invalid_timing' };
  }
  const rt = descriptor.rt;
  const track = descriptor.track || null;
  const stops = rt?.stops || [];
  const durs = descriptor.durs || [];
  const dwells = descriptor.dwells || [];
  const nHops = descriptor.nHops ?? durs.length;
  const dwell0 = descriptor.dwell0 ?? (dwells[0] || 0);
  let totalDur = descriptor.totalDur;
  if (!finite(totalDur)) {
    totalDur = 0;
    for (let k = 0; k < nHops; k++) totalDur += (Number(durs[k]) || 0) + (Number(dwells[k + 1]) || 0);
  }
  const elapsed = (timeMs - serverTime) - (descriptor.rel + descriptor.dev);
  if (!(nHops > 0) || elapsed < -dwell0 || elapsed > totalDur) {
    return { ok: false, reason: 'inactive', elapsed };
  }
  const useNetwork = descriptor.useNetwork !== undefined ? Boolean(descriptor.useNetwork) : Boolean(track?.runs?.length);
  if (useNetwork && (!track || !Array.isArray(track.runs) || !Array.isArray(track.hops))) {
    return { ok: false, reason: 'missing_track' };
  }
  const hopProfiles = descriptor.hopProfiles || null;
  const accel = Number(rt?.accel || 1.96) / 20; // fallback approximation only when no profile exists
  void accel;

  const evalHop = (k, remMs) => {
    const hopDur = Math.max(1, Number(durs[k] || 0));
    let hopDist, runId = -1, runStartDist = 0, runMax = 0;
    if (useNetwork) {
      const nh = track.hops[k];
      if (!nh || !nh.resolved) return { ok: false, reason: 'unresolved_hop' };
      hopDist = Math.max(0, Number(nh.length) || 0);
      const run = track.runs[nh.runId];
      if (!run) return { ok: false, reason: 'missing_run' };
      runId = nh.runId;
      runStartDist = nh.runStartDist;
      runMax = run.totalArc;
    } else {
      const d0 = rt?._stopDists?.[k];
      const d1 = rt?._stopDists?.[k + 1];
      if (!finite(d0) || !finite(d1)) return { ok: false, reason: 'missing_overlay_distance' };
      hopDist = Math.max(0, d1 - d0);
      runId = 0;
      runMax = rt._totalArc ?? d1;
    }
    const prof = hopProfiles?.[k];
    let kin;
    if (prof && Array.isArray(prof.phases) && prof.phases.length) {
      kin = evalProfileKinematics(prof, remMs / 1000);
    } else {
      const frac = clamp(remMs / hopDur, 0, 1);
      kin = { dist: hopDist * frac, speedMps: hopDist / (hopDur / 1000), phase: 'cruise' };
    }
    const rawCenterDist = useNetwork ? runStartDist + kin.dist : (rt._stopDists[k] + kin.dist);
    const hopFrac = hopDist > 1e-4 ? clamp(kin.dist / hopDist, 0, 1) : clamp(remMs / hopDur, 0, 1);
    return {
      ok: true, rawCenterDist, runId, runMax, curStopIdx: k, hopFrac,
      speedKmh: Math.round(kin.speedMps * 3.6), phase: kin.phase,
      nextStopName: stopName(stops[k + 1]) || '終点',
      etaSec: Math.max(0, Math.round((hopDur - remMs) / 1000)),
    };
  };

  if (elapsed < 0) {
    let runId = 0, standaloneStopIdx = -1, s = 0, runMax = useNetwork ? 0 : (rt?._totalArc || 0);
    if (useNetwork) {
      const st0 = track.stops?.[0];
      if (!st0 || st0.missing) return { ok: false, reason: 'missing_start_stop' };
      if (st0.runId >= 0) { runId = st0.runId; s = st0.runDist; runMax = track.runs[runId]?.totalArc ?? 0; }
      else { standaloneStopIdx = 0; s = st0.midDistStandalone ?? 0; }
    } else s = rt?._stopDists?.[0] ?? 0;
    const rawState = {
      rawCenterDist: s, stopped: true, speedKmh: 0, phase: 'stopped', curStopIdx: 0, hopFrac: 0,
      atStopName: stopName(stops[0]), nextStopName: stopName(stops[1]) || '終点',
      etaSec: Math.max(0, Math.round(-elapsed / 1000)),
    };
    return { ok: true, s, runId, runMax, standaloneStopIdx, elapsed, hopIndex: 0, rawState, useNetwork };
  }

  let rem = elapsed;
  for (let k = 0; k < nHops; k++) {
    const hopDur = Math.max(1, Number(durs[k] || 0));
    if (rem < hopDur) {
      const h = evalHop(k, rem);
      if (!h.ok) return h;
      const rawState = {
        rawCenterDist: h.rawCenterDist, stopped: false, speedKmh: h.speedKmh, phase: h.phase,
        curStopIdx: k, hopFrac: h.hopFrac, atStopName: '', nextStopName: h.nextStopName, etaSec: h.etaSec,
      };
      return { ok: true, s: h.rawCenterDist, runId: h.runId, runMax: h.runMax, standaloneStopIdx: -1, elapsed, hopIndex: k, rawState, useNetwork };
    }
    rem -= hopDur;
    const dw = Number(dwells[k + 1] || 0);
    if (rem <= dw || k === nHops - 1) {
      let runId = 0, standaloneStopIdx = -1, s = 0, runMax = useNetwork ? 0 : (rt?._totalArc || 0);
      if (useNetwork) {
        const st = track.stops?.[k + 1];
        if (!st || st.missing) return { ok: false, reason: 'missing_stop' };
        if (st.runId >= 0) { runId = st.runId; s = st.runDist; runMax = track.runs[runId]?.totalArc ?? 0; }
        else { standaloneStopIdx = k + 1; s = st.midDistStandalone ?? 0; }
      } else s = rt?._stopDists?.[k + 1] ?? 0;
      const rawState = {
        rawCenterDist: s, stopped: true, speedKmh: 0, phase: 'stopped', curStopIdx: k + 1, hopFrac: 0,
        atStopName: stopName(stops[k + 1]), nextStopName: stopName(stops[k + 2]) || '終点',
        etaSec: Math.max(0, Math.round((dw - rem) / 1000)),
      };
      return { ok: true, s, runId, runMax, standaloneStopIdx, elapsed, hopIndex: k + 1, rawState, useNetwork };
    }
    rem -= dw;
  }
  return { ok: false, reason: 'inactive', elapsed };
}

/** Evaluate a baseline model at an arbitrary upstream time (supports app descriptor and simple test adapters). */
export function evaluateBaselineModelAt(model, timeMs) {
  if (!model) return null;
  try {
    if (typeof model.evaluateAt === 'function') {
      const r = model.evaluateAt(timeMs);
      if (!r || r.ok === false) return null;
      return normalizeRefResult(r);
    }
    const desc = model.baselineDescriptor || model.descriptor || model.baselineRef || null;
    if (desc) {
      const r = evaluateBaselineProgress(desc, timeMs);
      return r.ok ? normalizeRefResult(r) : null;
    }
    const s = finite(model.s) ? model.s : (finite(model.rawDist) ? model.rawDist : null);
    if (s === null) return null;
    return normalizeRefResult({
      ok: true, s, runId: model.runId ?? 0, runMax: model.runMax ?? Infinity,
      standaloneStopIdx: model.standaloneStopIdx ?? -1,
      rawState: model.rawState || {
        rawCenterDist: s, stopped: Boolean(model.stopped), speedKmh: Number(model.speedKmh || 0),
        phase: model.phase || (model.stopped ? 'stopped' : 'cruise'),
        curStopIdx: model.curStopIdx ?? 0, hopFrac: model.hopFrac ?? 0,
        atStopName: model.atStopName || '', nextStopName: model.nextStopName || '', etaSec: model.etaSec ?? null,
      },
    });
  } catch { return null; }
}

function normalizeRefResult(r) {
  const s = finite(r.s) ? r.s : (finite(r.rawDist) ? r.rawDist : null);
  if (s === null || !r.rawState) return null;
  const speedKmh = finite(r.rawState.speedKmh) ? r.rawState.speedKmh : (finite(r.speedKmh) ? r.speedKmh : 0);
  return {
    s,
    vMps: finite(r.vMps) ? r.vMps : Math.max(0, speedKmh / 3.6),
    runId: r.runId ?? 0,
    runMax: finite(r.runMax) ? r.runMax : Infinity,
    standaloneStopIdx: r.standaloneStopIdx ?? -1,
    rawState: { ...r.rawState, rawCenterDist: s, speedKmh },
    elapsed: r.elapsed,
    hopIndex: r.hopIndex ?? r.rawState.curStopIdx ?? 0,
  };
}

/** Closest point on a contiguous directed run (pts = [x,z,y], cumulative distance is XZ). */
export function projectPointToRun(run, point) {
  if (!run || !Array.isArray(run.pts) || run.pts.length === 0 || !run.cum || run.cum.length !== run.pts.length) {
    return null;
  }
  const [px, py, pz] = point;
  if (!finite(px) || !finite(py) || !finite(pz)) return null;
  if (run.pts.length === 1) {
    const p = run.pts[0];
    const surfY = finite(p[2]) ? p[2] : py;
    return {
      s: 0, distance3d: Math.hypot(py - surfY, 0), horizontalDistance: 0, yDiff: surfY - py,
      surfaceY: surfY, tangentX: 0, tangentZ: 0, segmentIndex: 0,
    };
  }
  let best = null;
  for (let i = 0; i < run.pts.length - 1; i++) {
    const a = run.pts[i], b = run.pts[i + 1];
    const ax = a[0], az = a[1], ay = finite(a[2]) ? a[2] : py;
    const bx = b[0], bz = b[1], by = finite(b[2]) ? b[2] : py;
    const dx = bx - ax, dz = bz - az;
    const len2 = dx * dx + dz * dz;
    const t = len2 > 1e-9 ? clamp(((px - ax) * dx + (pz - az) * dz) / len2, 0, 1) : 0;
    const qx = ax + dx * t, qz = az + dz * t, qy = ay + (by - ay) * t;
    const horiz = Math.hypot(px - qx, pz - qz);
    const yDiff = qy - py;
    const d3 = Math.hypot(horiz, yDiff);
    if (!best || d3 < best.distance3d) {
      const segLen = Math.sqrt(len2);
      const sBase = finite(run.cum[i]) ? run.cum[i] : 0;
      const sNext = finite(run.cum[i + 1]) ? run.cum[i + 1] : sBase + segLen;
      best = {
        s: sBase + (sNext - sBase) * t,
        distance3d: d3,
        horizontalDistance: horiz,
        yDiff,
        surfaceY: qy,
        tangentX: segLen > 1e-9 ? dx / segLen : 0,
        tangentZ: segLen > 1e-9 ? dz / segLen : 0,
        segmentIndex: i,
      };
    }
  }
  return best;
}

/**
 * Project a validated vehicle observation onto all contiguous runs of its directed route track.
 * Rejects unresolved/split runs, poor projections, inconsistent car spacing, and axis mismatch.
 */
export function projectObservationToTrack(vehicle, track, opts = {}) {
  const o = { ...HYBRID_DEFAULTS, ...opts };
  if (!vehicle || !Array.isArray(vehicle.cars) || vehicle.cars.length === 0) {
    return { ok: false, reason: 'no_cars' };
  }
  if (!track || !Array.isArray(track.runs) || track.runs.length === 0) {
    return { ok: false, reason: 'route_track_unavailable' };
  }
  const projected = [];
  let maxProj = 0;
  let minAxisCos = 1;
  for (const car of vehicle.cars) {
    if (!car || !Array.isArray(car.anchor1) || !Array.isArray(car.anchor2)) {
      return { ok: false, reason: 'invalid_car' };
    }
    const p = [0, 1, 2].map((i) => (car.anchor1[i] + car.anchor2[i]) * 0.5);
    const axis = [0, 1, 2].map((i) => car.anchor2[i] - car.anchor1[i]);
    const axisXZ = Math.hypot(axis[0], axis[2]);
    if (!(axisXZ > 1e-3)) return { ok: false, reason: 'degenerate_axis' };
    let best = null;
    for (const run of track.runs) {
      const q = projectPointToRun(run, p);
      if (!q) continue;
      if (!best || q.distance3d < best.q.distance3d) best = { runId: run.runId, runMax: run.totalArc, q };
    }
    if (!best) return { ok: false, reason: 'projection_failed' };
    if (best.q.distance3d > o.maxProjectionErrorM) {
      return { ok: false, reason: 'projection_error', maxProjectionErrorM: best.q.distance3d };
    }
    const tangentLen = Math.hypot(best.q.tangentX, best.q.tangentZ);
    const cos = tangentLen > 1e-6
      ? Math.abs((axis[0] * best.q.tangentX + axis[2] * best.q.tangentZ) / (axisXZ * tangentLen))
      : 1;
    if (cos < o.minAxisCos) return { ok: false, reason: 'axis_mismatch', axisCos: cos };
    minAxisCos = Math.min(minAxisCos, cos);
    maxProj = Math.max(maxProj, best.q.distance3d);
    projected.push({
      index: car.index, length: Number(car.length) || 0, width: Number(car.width) || 0,
      runId: best.runId, runMax: best.runMax, s: best.q.s, distance3d: best.q.distance3d,
      horizontalDistance: best.q.horizontalDistance, yDiff: best.q.yDiff, axisCos: cos,
    });
  }
  const runIds = new Set(projected.map((p) => p.runId));
  if (runIds.size !== 1) return { ok: false, reason: 'split_runs' };
  const runId = projected[0].runId;
  const runMax = projected[0].runMax;
  const lengths = projected.map((p) => p.length).filter((v) => v > 0);
  const stride = lengths.length ? median(lengths) : 20;
  const medIdx = median(projected.map((p) => p.index));
  const candidates = [1, -1].map((sign) => {
    const centers = projected.map((p) => p.s - (p.index - medIdx) * stride * sign);
    const center = median(centers);
    const residuals = projected.map((p) => p.s - (center + (p.index - medIdx) * stride * sign));
    const medAbs = median(residuals.map((v) => Math.abs(v)));
    const maxAbs = Math.max(...residuals.map((v) => Math.abs(v)));
    return { sign, center, medAbs: finite(medAbs) ? medAbs : 0, maxAbs: finite(maxAbs) ? maxAbs : 0 };
  }).sort((a, b) => a.medAbs - b.medAbs);
  const best = candidates[0];
  if (best.medAbs > o.maxCarResidualM) {
    return { ok: false, reason: 'car_spacing_mismatch', carResidualM: best.medAbs };
  }
  if (!finite(best.center) || best.center < -1 || best.center > runMax + 1) {
    return { ok: false, reason: 'out_of_run_bounds', s: best.center, runMax };
  }
  const ratio = Math.max(
    maxProj / Math.max(1, o.maxProjectionErrorM),
    best.medAbs / Math.max(1, o.maxCarResidualM),
    1 - minAxisCos
  );
  const quality = ratio <= 0.35 ? 'high' : (ratio <= 0.7 ? 'medium' : 'low');
  return {
    ok: true,
    routeId: vehicle.routeId,
    runId,
    runMax,
    s: clamp(best.center, 0, runMax),
    sign: best.sign,
    quality,
    residuals: {
      projectionErrorM: Number(maxProj.toFixed(3)),
      carResidualM: Number(best.medAbs.toFixed(3)),
      axisMinCos: Number(minAxisCos.toFixed(3)),
    },
    projectedCars: projected.map((p) => ({
      index: p.index, runId: p.runId, s: Number(p.s.toFixed(3)),
      distance3d: Number(p.distance3d.toFixed(3)), axisCos: Number(p.axisCos.toFixed(3)),
    })),
  };
}

/** Event envelope validation helper for HTTP fallback and SSE events. */
export function resolveObservationAgeUpperMs(meta = {}) {
  if (finite(meta.ageUpperMs) && meta.ageUpperMs >= 0) {
    let age = meta.ageUpperMs;
    if (meta.deliveryAllowanceMs !== undefined) {
      if (!finite(meta.deliveryAllowanceMs) || meta.deliveryAllowanceMs < 0) return null;
      age += meta.deliveryAllowanceMs;
    }
    return age;
  }
  const age = finite(meta.ageMs) ? meta.ageMs : (finite(meta.relayAgeMs) ? meta.relayAgeMs : NaN);
  const rtt = finite(meta.rttMs) ? Math.max(0, meta.rttMs) : 0;
  if (!finite(age) || age < 0) return null;
  return age + rtt;
}

export class HybridTrainEngine {
  constructor(opts = {}) {
    this.opts = { ...HYBRID_DEFAULTS, ...opts };
    this._nowPerf = opts.nowPerf || (() => (typeof performance !== 'undefined' ? performance.now() : Date.now()));
    this._routeTrackProvider = opts.routeTrackProvider || null;
    this.reset({ reason: 'init' });
  }

  reset(extra = {}) {
    this._tracks = new Map();
    this._sessionId = null;
    this._supersededSessions = new Set();
    this._lastSequence = -1;
    this._lastCapturedAt = null;
    this._sessionEpoch = 0;
    this._lastInvalidation = extra.reason || null;
    this._authExpired = Boolean(extra.authExpired);
    this._visibility = { generation: null, validUntilPerf: Infinity };
    this._visibilityStale = false;
    this._holdoutSamples = [];
    this._holdoutCauses = {};
    this._stats = {
      snapshotsAccepted: 0, snapshotsRejected: 0, observationsProcessed: 0,
      confirmed: 0, tentative: 0, unmatched: 0,
      rejectReasons: {}, associationReasons: {}, presenceRemovals: 0,
      duplicateSequences: 0, sequenceGaps: 0, staleSequences: 0,
      correctionsApplied: 0, maxHistoryEntries: 0,
      visibilityInvalidations: 0, visibilityRecoveries: 0,
      holdoutSamples: 0, holdoutImproved: 0,
    };
    this._resetReason = extra.reason || 'init';
  }

  _rejectSnapshot(reason, extra = {}) {
    this._stats.snapshotsRejected++;
    this._stats.rejectReasons[reason] = (this._stats.rejectReasons[reason] || 0) + 1;
    return { accepted: false, reason, ...extra };
  }

  _invalidate(reason, extra = {}) {
    this._tracks.clear();
    this._lastInvalidation = reason;
    this._stats.associationReasons[`invalidate:${reason}`] = (this._stats.associationReasons[`invalidate:${reason}`] || 0) + 1;
    return { cleared: true, reason, ...extra };
  }

  /** Auth failure/logout/401: clear all dependent state (never estimate around authentication). */
  markAuthExpired(reason = 'auth_expired') {
    this._authExpired = true;
    return this._invalidate(reason, { authExpired: true });
  }

  /** Public visibility invalidation / allowlist change: clear observation-derived tracks immediately. */
  invalidateVisibility(reason = 'visibility_invalidated', meta = {}) {
    if (meta.generation !== undefined && meta.generation !== null) {
      this._visibility.generation = normalizeVisibilityGeneration(meta.generation);
    }
    if (finite(meta.validUntilPerf)) this._visibility.validUntilPerf = meta.validUntilPerf;
    this._visibilityStale = true;
    this._stats.visibilityInvalidations++;
    return this._invalidate(reason);
  }

  setVisibilityPolicy(policy = {}) {
    if (policy.generation !== undefined && policy.generation !== null) {
      this._visibility.generation = normalizeVisibilityGeneration(policy.generation);
    }
    if (finite(policy.validUntilPerf)) this._visibility.validUntilPerf = policy.validUntilPerf;
    if (policy.invalidate === true) return this.invalidateVisibility(policy.reason || 'visibility_changed');
    return { ok: true };
  }

  _checkVisibilityExpiry(nowPerf) {
    if (finite(this._visibility.validUntilPerf) && nowPerf > this._visibility.validUntilPerf) {
      if (!this._visibilityStale) {
        this._visibilityStale = true;
        this._stats.visibilityInvalidations++;
        this._invalidate('visibility_expired');
      }
      return false;
    }
    if (this._visibilityStale) return false;
    return true;
  }

  _trackKey(sessionId, vehicleId) {
    return `${sessionId}::${vehicleId}`;
  }

  _cleanupTrackHistory(track, nowUpstreamMs) {
    if (!track || !Array.isArray(track.history)) return;
    const cutoff = (finite(nowUpstreamMs) ? nowUpstreamMs : 0) - this.opts.historyMs;
    while (track.history.length > 0 && (
      track.history.length > this.opts.maxHistoryEntries
      || (finite(cutoff) && track.history[0].capturedAt < cutoff)
    )) {
      track.history.shift();
    }
    if (track.history.length > this._stats.maxHistoryEntries) this._stats.maxHistoryEntries = track.history.length;
  }

  _trimTracks() {
    if (this._tracks.size <= this.opts.maxTracks) return;
    const arr = Array.from(this._tracks.values()).sort((a, b) => (a.lastObservedAtMs || 0) - (b.lastObservedAtMs || 0));
    for (let i = 0; i < arr.length - this.opts.maxTracks; i++) this._tracks.delete(arr[i].trackId);
  }

  _nearestStopIndex(descriptor, refState) {
    const track = descriptor?.track;
    if (!track || !Array.isArray(track.stops)) return -1;
    const runId = refState?.runId;
    let bestIdx = -1, bestD = Infinity;
    for (let i = 0; i < track.stops.length; i++) {
      const st = track.stops[i];
      if (!st || st.missing || st.runId !== runId || !finite(st.runDist)) continue;
      const d = Math.abs(st.runDist - refState.s);
      if (d < bestD) { bestD = d; bestIdx = i; }
    }
    return { index: bestIdx, distance: bestD };
  }

  /**
   * Ingest one validated observation snapshot at capturedAt.
   * meta: { nowPerf, ageUpperMs | (ageMs + rttMs), baselineAtObservation[], visibility? }
   */
  ingestSnapshot(snapshot, meta = {}) {
    const nowPerf = finite(meta.nowPerf) ? meta.nowPerf : this._nowPerf();
    if (this._authExpired) return this._rejectSnapshot('auth_expired');
    const hadExpired = finite(this._visibility.validUntilPerf) && nowPerf > this._visibility.validUntilPerf;
    if (hadExpired) this._checkVisibilityExpiry(nowPerf);
    const ageUpperMs = resolveObservationAgeUpperMs(meta);
    if (!finite(ageUpperMs) || ageUpperMs < 0) return this._rejectSnapshot('invalid_age');
    if (ageUpperMs > this.opts.maxObservationAgeMs) {
      return this._rejectSnapshot('stale_observation', { ageUpperMs });
    }
    if (!snapshot || typeof snapshot !== 'object' || Array.isArray(snapshot)) return this._rejectSnapshot('invalid_snapshot');
    if (snapshot.schemaVersion !== 1) return this._rejectSnapshot('unsupported_schema');
    if (typeof snapshot.sessionId !== 'string' || !snapshot.sessionId) return this._rejectSnapshot('invalid_session');
    if (!Number.isSafeInteger(snapshot.sequence) || snapshot.sequence < 0) return this._rejectSnapshot('invalid_sequence');
    if (!Number.isSafeInteger(snapshot.capturedAt) || snapshot.capturedAt <= 0) return this._rejectSnapshot('invalid_captured_at');
    if (typeof snapshot.partial !== 'boolean' || !Array.isArray(snapshot.vehicles)) return this._rejectSnapshot('invalid_payload');

    // Reject delayed/stale snapshots before mutating visibility policy or clearing current tracks.
    // A delayed old event (old sequence/session or non-increasing capturedAt) must not roll back
    // the current visibility generation or invalidate newer confirmed observations.
    const sessionChangedCandidate = Boolean(this._sessionId && snapshot.sessionId !== this._sessionId);
    if (sessionChangedCandidate && this._supersededSessions.has(snapshot.sessionId)) {
      return this._rejectSnapshot('stale_session');
    }
    if (!sessionChangedCandidate && this._sessionId) {
      if (this._lastSequence >= 0 && snapshot.sequence < this._lastSequence) {
        this._stats.staleSequences++;
        return this._rejectSnapshot('stale_sequence');
      }
      if (this._lastSequence >= 0 && snapshot.sequence === this._lastSequence) {
        this._stats.duplicateSequences++;
        return this._rejectSnapshot('duplicate_sequence', { duplicate: true });
      }
      if (this._lastCapturedAt !== null && snapshot.capturedAt <= this._lastCapturedAt) {
        return this._rejectSnapshot('captured_at_not_increasing');
      }
    }

    let incomingVisibility = null;
    if (meta.visibility && typeof meta.visibility === 'object') {
      const v = meta.visibility;
      const generation = v.generation !== undefined && v.generation !== null
        ? normalizeVisibilityGeneration(v.generation) : undefined;
      if (v.invalidate === true) {
        this.invalidateVisibility(v.reason || 'visibility_changed', { generation, validUntilPerf: v.validUntilPerf });
      } else {
        if (Number.isFinite(v.validUntilPerf) && v.validUntilPerf <= nowPerf) {
          this.invalidateVisibility('visibility_expired', { generation, validUntilPerf: v.validUntilPerf });
          this._visibilityStale = true;
          return this._rejectSnapshot('visibility_expired');
        }
        if (generation !== undefined || finite(v.validUntilPerf)) {
          incomingVisibility = { ...v, generation };
        }
      }
    }
    if (this._visibilityStale) {
      // Recovery after public-policy expiry requires a fresh observation carrying authoritative,
      // not-yet-expired visibility metadata. Missing/expired metadata stays fail-closed.
      if (!incomingVisibility || !finite(incomingVisibility.validUntilPerf)) {
        return this._rejectSnapshot('visibility_stale');
      }
      if (incomingVisibility.validUntilPerf <= nowPerf) {
        return this._rejectSnapshot('visibility_expired');
      }
      const prevGen = this._visibility.generation;
      this._visibility = {
        generation: incomingVisibility.generation !== undefined ? incomingVisibility.generation : prevGen,
        validUntilPerf: incomingVisibility.validUntilPerf,
      };
      this._visibilityStale = false;
      this._stats.visibilityRecoveries++;
      this._resetReason = 'visibility_recovered';
    } else if (incomingVisibility) {
      if (incomingVisibility.generation !== undefined
        && this._visibility.generation !== null
        && incomingVisibility.generation !== this._visibility.generation) {
        this._stats.visibilityInvalidations++;
        this._invalidate('visibility_generation_changed');
      }
      if (incomingVisibility.generation !== undefined) this._visibility.generation = incomingVisibility.generation;
      if (finite(incomingVisibility.validUntilPerf)) this._visibility.validUntilPerf = incomingVisibility.validUntilPerf;
    }

    let sessionChanged = false;
    if (this._sessionId && snapshot.sessionId !== this._sessionId) {
      if (this._supersededSessions.has(snapshot.sessionId)) return this._rejectSnapshot('stale_session');
      this._supersededSessions.add(this._sessionId);
      if (this._supersededSessions.size > 16) {
        const oldest = this._supersededSessions.values().next().value;
        this._supersededSessions.delete(oldest);
      }
      this._tracks.clear();
      this._lastSequence = -1;
      this._lastCapturedAt = null;
      this._sessionEpoch++;
      this._sessionId = snapshot.sessionId;
      sessionChanged = true;
      this._resetReason = 'session_change';
    } else if (!this._sessionId) {
      this._sessionId = snapshot.sessionId;
    }
    if (this._lastSequence >= 0 && snapshot.sequence < this._lastSequence) {
      this._stats.staleSequences++;
      return this._rejectSnapshot('stale_sequence');
    }
    if (this._lastSequence >= 0 && snapshot.sequence === this._lastSequence) {
      this._stats.duplicateSequences++;
      return this._rejectSnapshot('duplicate_sequence', { duplicate: true });
    }
    if (this._lastSequence >= 0 && snapshot.sequence > this._lastSequence + 1) {
      this._stats.sequenceGaps += snapshot.sequence - this._lastSequence - 1;
    }
    if (this._lastCapturedAt !== null && snapshot.capturedAt <= this._lastCapturedAt) {
      return this._rejectSnapshot('captured_at_not_increasing');
    }
    this._lastSequence = snapshot.sequence;
    this._lastCapturedAt = snapshot.capturedAt;
    this._stats.snapshotsAccepted++;

    const baselineAtObs = Array.isArray(meta.baselineAtObservation) ? meta.baselineAtObservation : [];
    const baselineByUid = new Map(baselineAtObs.map((m) => [m.uid, m]));
    const presentIds = new Set();
    const vehicleObservations = [];
    for (const v of snapshot.vehicles) {
      if (!v || typeof v !== 'object' || typeof v.id !== 'string' || !v.id) continue;
      presentIds.add(v.id);
      vehicleObservations.push(v);
    }
    // Complete observation removes disappeared vehicle tracks; partial never treats missing as deletion.
    if (!snapshot.partial) {
      for (const [key, track] of Array.from(this._tracks.entries())) {
        if (track.sessionId !== snapshot.sessionId) continue;
        if (!presentIds.has(track.vehicleId)) {
          this._tracks.delete(key);
          this._stats.presenceRemovals++;
          this._stats.associationReasons.absent_in_complete_observation = (this._stats.associationReasons.absent_in_complete_observation || 0) + 1;
        }
      }
    }

    const summary = {
      processed: 0, confirmed: 0, tentative: 0, unmatched: 0,
      rejected: {}, association: {}, corrections: 0,
    };
    const claimedUids = new Map();
    for (const tr of this._tracks.values()) {
      if (tr.association === 'confirmed' && tr.baselineUid) claimedUids.set(tr.baselineUid, tr.vehicleKey);
    }
    for (const v of vehicleObservations) {
      summary.processed++;
      this._stats.observationsProcessed++;
      const trackKey = this._trackKey(snapshot.sessionId, v.id);
      const existing = this._tracks.get(trackKey) || null;
      let track = null;

      const routeId = typeof v.routeId === 'string' ? v.routeId : null;
      if (!routeId) {
        summary.rejected.no_route = (summary.rejected.no_route || 0) + 1;
        if (existing) { existing.association = 'unmatched'; existing.baselineUid = null; existing.motion = 'unknown'; }
        continue;
      }
      let trackData = meta.routeTracks?.[routeId] || null;
      if (!trackData && this._routeTrackProvider) {
        try { trackData = this._routeTrackProvider(routeId); } catch { trackData = null; }
      }
      if (!trackData) {
        const modelWithRoute = baselineAtObs.find((m) => m.routeId === routeId && (m.baselineDescriptor?.track || m.track));
        trackData = modelWithRoute?.baselineDescriptor?.track || modelWithRoute?.track || null;
      }
      const projection = projectObservationToTrack(v, trackData, this.opts);
      if (!projection.ok) {
        summary.rejected[projection.reason] = (summary.rejected[projection.reason] || 0) + 1;
        if (existing) {
          existing.association = 'unmatched';
          existing.baselineUid = null;
          existing.lastRejectReason = projection.reason;
          existing.motion = 'unknown';
        }
        continue;
      }

      const candidateModels = baselineAtObs.filter((m) => m && m.routeId === routeId && typeof m.uid === 'string');
      let claimedConflict = false;
      const evaluateCandidate = (m) => {
        const claimedBy = claimedUids.get(m.uid);
        if (claimedBy && claimedBy !== trackKey) { claimedConflict = true; return null; }
        const ref = evaluateBaselineModelAt(m, snapshot.capturedAt);
        if (!ref) return null;
        if (finite(ref.runId) && ref.runId !== projection.runId) return null;
        const ds = projection.s - ref.s;
        return { model: m, ref, ds, absDs: Math.abs(ds) };
      };
      let association = 'unmatched';
      let chosen = null;
      let associationReason = null;
      if (existing && existing.baselineUid && baselineByUid.has(existing.baselineUid)) {
        const contModel = baselineByUid.get(existing.baselineUid);
        const ev = evaluateCandidate(contModel);
        if (ev && ev.absDs <= this.opts.matchGateM * 1.5) {
          association = 'confirmed';
          chosen = ev;
          associationReason = 'continuation';
        } else {
          associationReason = ev ? 'continuation_gate_exceeded' : 'continuation_reference_invalid';
        }
      }
      if (association !== 'confirmed') {
        const scored = [];
        for (const m of candidateModels) {
          const ev = evaluateCandidate(m);
          if (ev && ev.absDs <= this.opts.matchGateM) scored.push(ev);
        }
        scored.sort((a, b) => a.absDs - b.absDs);
        if (scored.length === 0) {
          associationReason = associationReason || (claimedConflict ? 'candidate_already_claimed' : 'no_candidate');
        } else {
          const best = scored[0];
          const second = scored[1];
          const ambiguous = Boolean(second) && (second.absDs - best.absDs) < this.opts.ambiguityMarginM;
          if (!ambiguous && best.absDs <= this.opts.confirmGateM) {
            association = 'confirmed';
            chosen = best;
            associationReason = 'unique_match';
          } else {
            association = 'tentative';
            associationReason = ambiguous ? 'ambiguous_candidates' : 'outside_confirm_gate';
          }
        }
      }
      if (association === 'confirmed' && chosen) {
        // One-step-ahead holdout telemetry on real observations: compare the previous
        // observation's hybrid prediction at this capturedAt against the current actual
        // observation and the baseline reference at the same time. Only aggregate errors are
        // retained (no raw coordinates/IDs).
        if (existing && existing.association === 'confirmed' && existing.state
          && existing.baselineUid === chosen.model.uid && finite(chosen.ref?.s)) {
          const holdoutDtMs = snapshot.capturedAt - existing.lastObservedAtMs;
          if (holdoutDtMs > 0) {
            const priorPrediction = this._predictTrackState(existing, snapshot.capturedAt);
            if (priorPrediction && !priorPrediction.pathChanged
              && finite(priorPrediction.s) && priorPrediction.runId === projection.runId) {
              const baselineErrorM = Math.abs(projection.s - chosen.ref.s);
              const hybridErrorM = Math.abs(projection.s - priorPrediction.s);
              if (finite(baselineErrorM) && finite(hybridErrorM)) {
                this._holdoutSamples.push({ dtMs: holdoutDtMs, baselineErrorM, hybridErrorM });
                if (this._holdoutSamples.length > 512) this._holdoutSamples.shift();
                this._stats.holdoutSamples++;
                if (hybridErrorM <= baselineErrorM) this._stats.holdoutImproved++;
                const tags = [];
                if (holdoutDtMs > 20000 || (existing.lastAgeUpperMs || 0) > 1500) tags.push('observation_age_or_gap');
                if (existing.motion !== 'moving') tags.push('stopped_motion');
                if (projection.quality === 'low') tags.push('low_projection_quality');
                if (Math.abs(existing.phaseOffsetMs || 0) > 15000) tags.push('large_phase_offset');
                if (baselineErrorM > 100 && hybridErrorM > 100) tags.push('both_models_large_100m');
                else if (baselineErrorM > 100) tags.push('baseline_large_100m_hybrid_ok');
                else if (hybridErrorM > 100) tags.push('hybrid_large_100m_baseline_ok');
                else if (baselineErrorM > 30) tags.push('moderate_30_100m');
                else tags.push('small_le_30m');
                for (const tag of tags) this._holdoutCauses[tag] = (this._holdoutCauses[tag] || 0) + 1;
              }
            }
          }
        }
        const obsV = Math.max(0, Number(v.speedKmh) / 3.6);
        const ref = chosen.ref;
        const quality = projection.quality;
        const qFactor = quality === 'high' ? 1 : (quality === 'medium' ? 0.75 : 0.45);
        const alpha = clamp(this.opts.alphaS * qFactor, 0, 1);
        const beta = clamp(this.opts.betaV * qFactor, 0, 1);
        const rS = projection.s - ref.s;
        const rV = obsV - ref.vMps;
        const lastMotion = existing?.motion;
        const stopNow = obsV <= this.opts.stopSpeedMps
          || (lastMotion && lastMotion !== 'moving' && obsV < this.opts.resumeSpeedMps);
        let motion;
        let stopIdx = -1;
        if (stopNow) {
          const nearStop = this._nearestStopIndex(chosen.model.baselineDescriptor || chosen.model, ref);
          if (nearStop && nearStop.index >= 0 && nearStop.distance <= this.opts.stationStopRadiusM) {
            motion = 'station_stop';
            stopIdx = nearStop.index;
          } else {
            motion = 'interstation_stop';
          }
        } else {
          motion = 'moving';
        }
        const sCorr = ref.s + alpha * rS;
        const vCorr = motion === 'moving'
          ? clamp(ref.vMps + beta * rV, 0, Math.max(ref.vMps, obsV) + this.opts.maxSpeedCorrectionMps)
          : 0;
        let phaseOffsetMs = 0;
        let positionOffsetM = 0;
        let speedBiasMps = 0;
        let stopHoldS = null;
        if (motion === 'moving') {
          const vForShift = Math.max(ref.vMps, obsV, this.opts.minShiftSpeedMps);
          phaseOffsetMs = clamp((rS / vForShift) * 1000, -this.opts.maxPhaseShiftMs, this.opts.maxPhaseShiftMs);
          const shifted = evaluateBaselineModelAt(chosen.model, snapshot.capturedAt + phaseOffsetMs);
          if (!shifted) phaseOffsetMs = 0;
          const baseForOffset = shifted || ref;
          positionOffsetM = sCorr - baseForOffset.s;
          speedBiasMps = clamp(vCorr - baseForOffset.vMps, -this.opts.maxSpeedCorrectionMps, this.opts.maxSpeedCorrectionMps);
        } else {
          stopHoldS = sCorr;
          positionOffsetM = sCorr - ref.s;
        }
        const baselineDescriptor = chosen.model.baselineDescriptor || chosen.model.descriptor || chosen.model.baselineRef || null;
        const baselineModel = chosen.model;
        if (existing?.baselineUid && existing.baselineUid !== chosen.model.uid && claimedUids.get(existing.baselineUid) === trackKey) {
          claimedUids.delete(existing.baselineUid);
        }
        claimedUids.set(chosen.model.uid, trackKey);
        const rail = trackData?.runs?.[ref.runId];
        const runMax = finite(ref.runMax) ? ref.runMax : (finite(rail?.totalArc) ? rail.totalArc : Infinity);
        const correctedState = {
          s: sCorr, v: vCorr, a: 0, motion,
          phase: ref.rawState.phase, stateTimeMs: snapshot.capturedAt,
          pathKey: `${snapshot.sessionId}:${routeId}:${ref.runId}`,
          runId: ref.runId, runMax, progress: { hopIndex: ref.hopIndex, phaseMs: null },
          lastObservedAtMs: snapshot.capturedAt,
          positionErrorBound: Math.max(0, alpha * Math.abs(rS)),
          association: 'confirmed',
          source: 'observation_corrected',
          presence: snapshot.partial ? 'uncertain' : 'observed',
        };
        const renderState = existing?.renderState && existing.renderRunId === ref.runId
          ? existing.renderState
          : { s: sCorr, v: vCorr, lastPerf: nowPerf, lastTimeMs: snapshot.capturedAt };
        track = existing || {
          trackId: `hybrid:${snapshot.sessionId}:${v.id}`,
          vehicleKey: trackKey,
          vehicleId: v.id,
          sessionId: snapshot.sessionId,
          history: [],
          correctionCount: 0,
          createdPerf: nowPerf,
        };
        Object.assign(track, {
          routeId,
          baselineUid: chosen.model.uid,
          baselineModel,
          baselineDescriptor,
          association: 'confirmed',
          associationReason,
          quality,
          projection,
          correctedState: { ...correctedState },
          state: { ...correctedState },
          motion,
          stopHoldS,
          stopIndex: stopIdx,
          phaseOffsetMs,
          positionOffsetM,
          speedBiasMps,
          runId: ref.runId,
          runMax,
          partial: snapshot.partial,
          observedCarCount: Array.isArray(v.cars) ? v.cars.length : 0,
          observedCarIndexes: (v.cars || []).map((c) => c.index),
          lastObservedAtMs: snapshot.capturedAt,
          lastObservedReceivedPerf: nowPerf,
          lastAgeUpperMs: ageUpperMs,
          lastResidualS: rS,
          lastResidualVMps: rV,
          lastRejectedReason: null,
          renderState,
          renderRunId: ref.runId,
          status: 'observation_corrected',
        });
        track.correctionCount++;
        track.history.push({
          capturedAt: snapshot.capturedAt, sequence: snapshot.sequence, s: sCorr, v: vCorr,
          residualS: rS, residualV: rV, motion, phaseOffsetMs, quality, association: 'confirmed',
        });
        this._cleanupTrackHistory(track, snapshot.capturedAt);
        this._tracks.set(trackKey, track);
        this._stats.correctionsApplied++;
        summary.corrections++;
        summary.confirmed++;
        this._stats.confirmed++;
      } else {
        // Tentative/unmatched observations are kept bounded for diagnostics/continuity, never applied.
        track = existing || {
          trackId: `hybrid:${snapshot.sessionId}:${v.id}`,
          vehicleKey: trackKey, vehicleId: v.id, sessionId: snapshot.sessionId,
          history: [], correctionCount: 0, createdPerf: nowPerf,
        };
        Object.assign(track, {
          routeId,
          baselineUid: null,
          baselineModel: null,
          baselineDescriptor: null,
          association,
          associationReason,
          quality: projection.quality,
          projection,
          state: null,
          correctedState: null,
          motion: 'unknown',
          lastObservedAtMs: snapshot.capturedAt,
          lastObservedReceivedPerf: nowPerf,
          lastAgeUpperMs: ageUpperMs,
          partial: snapshot.partial,
          status: association === 'tentative' ? 'tentative' : 'unmatched',
          renderState: null,
          renderRunId: null,
        });
        track.history.push({
          capturedAt: snapshot.capturedAt, sequence: snapshot.sequence, s: projection.s,
          motion: 'unknown', association, quality: projection.quality,
        });
        this._cleanupTrackHistory(track, snapshot.capturedAt);
        this._tracks.set(trackKey, track);
        if (association === 'tentative') { summary.tentative++; this._stats.tentative++; }
        else { summary.unmatched++; this._stats.unmatched++; }
        summary.association[associationReason] = (summary.association[associationReason] || 0) + 1;
        this._stats.associationReasons[associationReason] = (this._stats.associationReasons[associationReason] || 0) + 1;
        continue;
      }
      summary.association[associationReason] = (summary.association[associationReason] || 0) + 1;
      this._stats.associationReasons[associationReason] = (this._stats.associationReasons[associationReason] || 0) + 1;
    }
    this._trimTracks();
    return {
      accepted: true, reason: 'accepted', sessionChanged, sessionId: snapshot.sessionId,
      sequence: snapshot.sequence, capturedAt: snapshot.capturedAt, partial: snapshot.partial,
      ageUpperMs, summary, trackCount: this._tracks.size,
    };
  }

  _predictTrackState(track, upstreamNowMs) {
    const state = track.state;
    const obsAgeMs = Math.max(0, upstreamNowMs - track.lastObservedAtMs);
    if (track.motion !== 'moving' && finite(track.stopHoldS)) {
      // Observed stop: preserve position and progress until a new observation supports movement.
      let refRaw = null;
      const shifted = evaluateBaselineModelAt(track.baselineModel, upstreamNowMs + track.phaseOffsetMs);
      if (shifted) refRaw = shifted.rawState;
      const rawState = {
        ...(refRaw || {}),
        rawCenterDist: track.stopHoldS,
        stopped: true, speedKmh: 0, phase: 'stopped',
        atStopName: track.motion === 'station_stop' && track.projection && Number.isInteger(track.stopIndex) && track.stopIndex >= 0
          ? stopName(track.baselineDescriptor?.rt?.stops?.[track.stopIndex]) : (refRaw?.atStopName || ''),
      };
      rawState.rawCenterDist = track.stopHoldS;
      rawState.stopped = true;
      rawState.speedKmh = 0;
      rawState.phase = 'stopped';
      return {
        s: track.stopHoldS, v: 0, stopped: true, phase: 'stopped',
        rawState, motion: track.motion, runId: state.runId, hopIndex: refRaw?.curStopIdx ?? state.progress?.hopIndex ?? 0,
      };
    }
    const shifted = evaluateBaselineModelAt(track.baselineModel, upstreamNowMs + track.phaseOffsetMs);
    if (!shifted) {
      // Reference not available at shifted time: extrapolate explicit state linearly (bounded), then degrade later.
      const dtSec = Math.max(0, (upstreamNowMs - state.stateTimeMs) / 1000);
      const s = clamp(state.s + Math.min(500, state.v * dtSec * 0.25), 0, finite(state.runMax) ? state.runMax : Infinity);
      return {
        s, v: state.v, stopped: state.v <= this.opts.stopSpeedMps, phase: state.phase,
        rawState: {
          rawCenterDist: s, stopped: state.v <= this.opts.stopSpeedMps, speedKmh: Math.round(state.v * 3.6),
          phase: state.phase, curStopIdx: state.progress?.hopIndex ?? 0, hopFrac: 0,
          atStopName: '', nextStopName: '', etaSec: null,
        },
        motion: 'moving', runId: state.runId, hopIndex: state.progress?.hopIndex ?? 0, degradedReference: true,
      };
    }
    if (finite(shifted.runId) && shifted.runId !== state.runId) {
      return { pathChanged: true, reason: 'reference_run_changed', s: state.s, v: 0, stopped: true, rawState: shifted.rawState, runId: shifted.runId };
    }
    const dtObsSec = Math.max(0, (upstreamNowMs - track.lastObservedAtMs) / 1000);
    const tau = Math.max(0.5, this.opts.speedBiasTauSec);
    const decay = Math.exp(-dtObsSec / tau);
    const biasContribution = track.speedBiasMps * tau * (1 - decay);
    let s = shifted.s + track.positionOffsetM + biasContribution;
    let v = Math.max(0, shifted.vMps + track.speedBiasMps * decay);
    const maxS = finite(shifted.runMax) ? shifted.runMax : (finite(state.runMax) ? state.runMax : Infinity);
    s = clamp(s, 0, maxS);
    if (shifted.rawState.stopped) {
      // Reference station stop: align to station platform instead of keeping a stale spatial offset.
      s = shifted.s;
      v = 0;
    }
    const stopped = Boolean(shifted.rawState.stopped) || v <= this.opts.stopSpeedMps;
    if (stopped) v = 0;
    return {
      s, v, stopped, phase: stopped ? 'stopped' : shifted.rawState.phase,
      rawState: { ...shifted.rawState, rawCenterDist: s, stopped, speedKmh: Math.round(v * 3.6) },
      motion: stopped ? (track.motion === 'moving' ? 'station_stop' : track.motion) : 'moving',
      runId: shifted.runId,
      hopIndex: shifted.hopIndex,
      referenceRunMax: shifted.runMax,
    };
  }

  _updateRenderState(track, targetS, targetV, stopped, runId, nowPerf, runMax) {
    const o = this.opts;
    let rs = track.renderState;
    if (!rs || track.renderRunId !== runId) {
      track.renderState = { s: targetS, v: stopped ? 0 : targetV, lastPerf: nowPerf };
      track.renderRunId = runId;
      return { ...track.renderState, snapped: true, reason: 'init_or_run_change' };
    }
    const dtMs = nowPerf - rs.lastPerf;
    if (!(dtMs > 0)) return { ...rs, snapped: false, reason: 'same_time' };
    if (dtMs > 2000) {
      track.renderState = { s: targetS, v: stopped ? 0 : targetV, lastPerf: nowPerf };
      return { ...track.renderState, snapped: true, reason: 'long_pause_reset' };
    }
    const dt = dtMs / 1000;
    const err = targetS - rs.s;
    if (Math.abs(err) > o.renderSnapM || (stopped && (rs.s > targetS + 0.5 && Math.abs(err) > 1.5))) {
      track.renderState = { s: targetS, v: stopped ? 0 : targetV, lastPerf: nowPerf };
      return { ...track.renderState, snapped: true, reason: Math.abs(err) > o.renderSnapM ? 'large_error_snap' : 'stop_snap' };
    }
    const maxS = finite(runMax) ? runMax : Infinity;
    let desiredV;
    if (stopped) {
      if (err <= 0.1) desiredV = 0;
      else desiredV = Math.min(Math.sqrt(Math.max(0, 2 * o.renderMaxDecelMps2 * err)), o.maxSpeedCorrectionMps ?? 30);
    } else {
      desiredV = clamp(targetV + o.renderFeedbackGain * err, 0, 120);
    }
    let a = clamp((desiredV - rs.v) / Math.max(0.05, dt), -o.renderMaxDecelMps2, o.renderMaxAccelMps2);
    let vNext = clamp(rs.v + a * dt, 0, 120);
    if (stopped && vNext * vNext > 2 * o.renderMaxDecelMps2 * Math.max(0, err)) {
      vNext = Math.min(vNext, Math.sqrt(Math.max(0, 2 * o.renderMaxDecelMps2 * Math.max(0, err))));
    }
    let sNext = rs.s + 0.5 * (rs.v + vNext) * dt;
    if (stopped && sNext > targetS) {
      sNext = targetS;
      vNext = 0;
    } else if (sNext > maxS) {
      sNext = maxS;
      vNext = 0;
    }
    // Never reverse in normal running; hold position while a small overshoot decays / next correction arrives.
    if (sNext < rs.s) sNext = rs.s;
    if (Math.abs(targetS - sNext) < 0.02 && stopped) vNext = 0;
    track.renderState = { s: sNext, v: vNext, lastPerf: nowPerf };
    return { ...track.renderState, snapped: false, reason: stopped ? 'stop_approach' : 'smooth' };
  }

  /**
   * Predict current states for confirmed tracks. `upstreamNowMs` is the current common upstream time.
   * Returns { tracks, summary }. Unconfirmed tracks are never rendered/corrected.
   */
  predict(nowPerf, opts = {}) {
    const upstreamNowMs = opts.upstreamNowMs;
    if (!finite(upstreamNowMs)) {
      return { tracks: [], summary: { rejected: 'invalid_upstream_time', confirmed: 0 } };
    }
    if (!this._checkVisibilityExpiry(nowPerf)) {
      return { tracks: [], summary: { rejected: 'visibility_expired', confirmed: 0 } };
    }
    const tracksOut = [];
    const summary = {
      confirmed: 0, corrected: 0, lost: 0, expired: 0, excluded: 0,
      excludedReasons: {}, maxObservationAgeMs: 0,
    };
    for (const [key, track] of Array.from(this._tracks.entries())) {
      if (track.association !== 'confirmed' || !track.state) continue;
      const elapsedPerf = Math.max(0, nowPerf - track.lastObservedReceivedPerf);
      const conservativeAgeMs = Math.max(0, elapsedPerf + (track.lastAgeUpperMs || 0));
      const upstreamAgeMs = Math.max(0, upstreamNowMs - track.lastObservedAtMs);
      const obsAgeMs = Math.max(conservativeAgeMs, upstreamAgeMs);
      if (obsAgeMs > this.opts.stateRetentionMs) {
        this._tracks.delete(key);
        summary.expired++;
        continue;
      }
      const prediction = this._predictTrackState(track, upstreamNowMs);
      if (prediction.pathChanged) {
        summary.excluded++;
        summary.excludedReasons[prediction.reason] = (summary.excludedReasons[prediction.reason] || 0) + 1;
        continue;
      }
      const lossGroup = obsAgeMs > this.opts.observationLossMs ? 'observation_lost' : 'observation_corrected';
      const render = this._updateRenderState(
        track, prediction.s, prediction.v, prediction.stopped, prediction.runId, nowPerf, prediction.referenceRunMax ?? track.runMax
      );
      const stopped = prediction.stopped;
      track.status = lossGroup;
      track.state = {
        ...track.state,
        s: prediction.s, v: prediction.v, stopped, motion: prediction.motion,
        stateTimeMs: upstreamNowMs,
        association: 'confirmed', source: lossGroup === 'observation_lost' ? 'estimate' : 'observation_corrected',
        presence: lossGroup === 'observation_lost' ? 'uncertain' : track.state.presence,
      };
      summary.confirmed++;
      if (lossGroup === 'observation_corrected') summary.corrected++; else summary.lost++;
      summary.maxObservationAgeMs = Math.max(summary.maxObservationAgeMs, obsAgeMs);
      tracksOut.push({
        trackId: track.trackId,
        vehicleKey: track.vehicleKey,
        vehicleId: track.vehicleId,
        sessionId: track.sessionId,
        routeId: track.routeId,
        baselineUid: track.baselineUid,
        baselineModel: track.baselineModel,
        baselineDescriptor: track.baselineDescriptor,
        association: track.association,
        source: lossGroup === 'observation_lost' ? 'estimate' : 'observation_corrected',
        status: lossGroup,
        observationAgeMs: Math.round(obsAgeMs),
        ageUpperMs: track.lastAgeUpperMs,
        lastObservedAtMs: track.lastObservedAtMs,
        partial: Boolean(track.partial),
        observedCarCount: track.observedCarCount,
        quality: track.quality,
        correctionCount: track.correctionCount,
        residualS: track.lastResidualS,
        residualVMps: track.lastResidualVMps,
        phaseOffsetMs: track.phaseOffsetMs,
        motion: prediction.motion,
        runId: prediction.runId,
        s: prediction.s,
        v: prediction.v,
        stopped,
        phase: prediction.phase,
        rawState: prediction.rawState,
        renderState: {
          s: render.s, v: render.v, lastPerf: render.lastPerf,
          snapped: render.snapped, snapReason: render.reason,
          stopped,
          deltaFromInternalM: render.s - prediction.s,
        },
      });
    }
    return { tracks: tracksOut, summary };
  }

  getTrack(vehicleId, sessionId = this._sessionId) {
    return this._tracks.get(this._trackKey(sessionId, vehicleId)) || null;
  }

  getTracks() {
    return Array.from(this._tracks.values());
  }

  getMetrics() {
    const holdout = (() => {
      const samples = this._holdoutSamples;
      if (!samples.length) return { samples: 0, totalSamples: this._stats.holdoutSamples };
      const base = samples.map((x) => x.baselineErrorM).sort((a, b) => a - b);
      const hyb = samples.map((x) => x.hybridErrorM).sort((a, b) => a - b);
      const dts = samples.map((x) => x.dtMs).sort((a, b) => a - b);
      const q = (arr, p) => arr[Math.min(arr.length - 1, Math.max(0, Math.ceil(p * arr.length) - 1))];
      const mean = (arr) => arr.reduce((a, b) => a + b, 0) / arr.length;
      const summary = (arr) => ({
        meanAbsErrorM: Number(mean(arr).toFixed(3)),
        medianAbsErrorM: Number(median(arr).toFixed(3)),
        p95AbsErrorM: Number(q(arr, 0.95).toFixed(3)),
        maxAbsErrorM: Number(arr[arr.length - 1].toFixed(3)),
      });
      return {
        samples: samples.length,
        totalSamples: this._stats.holdoutSamples,
        improved: this._stats.holdoutImproved,
        improvedRatio: Number((this._stats.holdoutImproved / samples.length).toFixed(4)),
        intervalMs: { min: Math.round(dts[0]), median: Math.round(median(dts)), max: Math.round(dts[dts.length - 1]) },
        baseline: summary(base),
        hybrid: summary(hyb),
        largeErrorThresholdM: 100,
        causes: { ...this._holdoutCauses },
      };
    })();
    return {
      sessionId: this._sessionId,
      sessionEpoch: this._sessionEpoch,
      lastSequence: this._lastSequence,
      lastCapturedAt: this._lastCapturedAt,
      resetReason: this._resetReason,
      lastInvalidation: this._lastInvalidation,
      authExpired: this._authExpired,
      visibility: { ...this._visibility, stale: this._visibilityStale },
      visibilityStale: this._visibilityStale,
      holdout,
      limits: {
        observationIntervalMs: this.opts.observationIntervalMs,
        maxObservationAgeMs: this.opts.maxObservationAgeMs,
        observationLossMs: this.opts.observationLossMs,
        stateRetentionMs: this.opts.stateRetentionMs,
        historyMs: this.opts.historyMs,
        maxHistoryEntries: this.opts.maxHistoryEntries,
        maxTracks: this.opts.maxTracks,
        holdoutSamplesMax: 512,
      },
      trackCount: this._tracks.size,
      stats: {
        ...this._stats,
        rejectReasons: { ...this._stats.rejectReasons },
        associationReasons: { ...this._stats.associationReasons },
      },
    };
  }
}

// Re-export for tests/tools
export const _internal = { median, clamp, evalProfileKinematics };
