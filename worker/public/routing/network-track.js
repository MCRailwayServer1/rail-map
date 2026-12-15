/**
 * Pure, zero-dependency MTR 4 physical track geometry & piecewise speed-limit kinematics
 * sourced directly from `/data/network.json` (schemaVersion 1).
 *
 * Solves:
 *   - B-01: Uses verified `/data/network.json` directed edge sequences as the single source of truth
 *     for live train paths (strictly respecting directional speed limits, tangent continuity,
 *     and unresolved-hop boundaries — never fabricating straight-line fallback paths).
 *   - B-02: Computes exact forward/backward braking-envelope piecewise kinematics per hop using
 *     each physical rail edge's directional speed limit (`speedUV` / `speedVU`), time-scaled to
 *     match MTR 4's actual inter-station duration.
 */

function orientedEdgePtsXZY(edge, dir) {
  const raw = edge?.pts;
  if (!Array.isArray(raw) || raw.length === 0) return [];
  const out = new Array(raw.length);
  if (dir === 'vu') {
    for (let i = 0; i < raw.length; i++) {
      const p = raw[raw.length - 1 - i];
      out[i] = [p[0], p[2], p[1]];
    }
  } else {
    for (let i = 0; i < raw.length; i++) {
      const p = raw[i];
      out[i] = [p[0], p[2], p[1]];
    }
  }
  return out;
}

function polylineCumLen(pts) {
  const cum = new Float64Array(pts.length);
  let acc = 0;
  for (let i = 1; i < pts.length; i++) {
    acc += Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]);
    cum[i] = acc;
  }
  return { cum, total: acc };
}

function splitPolylineAtMid(pts) {
  if (pts.length === 0) return { first: [], second: [], mid: [0, 0, 70], total: 0 };
  if (pts.length === 1) return { first: [pts[0]], second: [pts[0]], mid: pts[0], total: 0 };
  const { cum, total } = polylineCumLen(pts);
  if (total <= 1e-6) {
    const mid = pts[0];
    return { first: [mid], second: [mid], mid, total: 0 };
  }
  const half = total * 0.5;
  let lo = 0;
  while (lo + 1 < pts.length - 1 && cum[lo + 1] < half) lo++;
  const segLen = Math.max(1e-6, cum[lo + 1] - cum[lo]);
  const t = Math.max(0, Math.min(1, (half - cum[lo]) / segLen));
  const mid = [
    pts[lo][0] + (pts[lo + 1][0] - pts[lo][0]) * t,
    pts[lo][1] + (pts[lo + 1][1] - pts[lo][1]) * t,
    pts[lo][2] + (pts[lo + 1][2] - pts[lo][2]) * t,
  ];
  const first = pts.slice(0, lo + 1);
  first.push(mid);
  const second = [mid, ...pts.slice(lo + 1)];
  return { first, second, mid, total };
}

function appendUniquePts(target, pts) {
  for (let i = 0; i < pts.length; i++) {
    const p = pts[i];
    if (target.length > 0) {
      const prev = target[target.length - 1];
      if (Math.hypot(p[0] - prev[0], p[1] - prev[1]) < 0.05 && Math.abs(p[2] - prev[2]) < 0.05) {
        continue;
      }
    }
    target.push(p);
  }
}

function edgeSpeedKmh(edge, dir) {
  if (!edge) return 80;
  const spd = dir === 'vu' ? Number(edge.speedVU || 0) : Number(edge.speedUV || 0);
  if (spd > 0) return spd;
  const alt = dir === 'vu' ? Number(edge.speedUV || 0) : Number(edge.speedVU || 0);
  return alt > 0 ? alt : 80;
}

/**
 * Determine orientation ('uv' | 'vu') for a platform edge so its EXIT end matches `exitNodeId`.
 */
function platformDirTowardExit(pfEdge, exitNodeId) {
  if (!pfEdge) return 'uv';
  if (pfEdge.v === exitNodeId) return 'uv';
  if (pfEdge.u === exitNodeId) return 'vu';
  return 'uv';
}

/**
 * Build continuous 3D polyline, exact stop distances, per-hop resolvability flags,
 * and per-hop directional speed-limit segment tables from a `/data/network.json` route.
 *
 * Returns `null` if the route has fewer than 2 platforms or no usable physical geometry.
 */
export function buildRouteTrackFromNetwork(netRoute, edgeById, platformById) {
  if (!netRoute || !Array.isArray(netRoute.platforms) || netRoute.platforms.length < 2) return null;
  const pRefs = netRoute.platforms;
  const hops = Array.isArray(netRoute.hops) ? netRoute.hops : [];
  const nStops = pRefs.length;
  const nHops = Math.min(hops.length, nStops - 1);
  if (nHops <= 0) return null;

  const fullPts = [];
  const stopDists = new Float64Array(nStops);
  const hopResolved = new Array(nHops).fill(false);
  const hopSegments = new Array(nHops);
  const stationHexIds = [];
  const platformNames = [];

  for (let i = 0; i < nStops; i++) {
    const pr = pRefs[i];
    if (pr && !pr.missing && pr.stationId) {
      stationHexIds.push(pr.stationId);
      const pf = platformById.get(pr.platformId);
      platformNames.push(String(pf?.name || ''));
    }
  }

  let cumArc = 0;
  const pushAndMeasure = (pts) => {
    for (let i = 0; i < pts.length; i++) {
      const p = pts[i];
      if (fullPts.length > 0) {
        const prev = fullPts[fullPts.length - 1];
        const dx = p[0] - prev[0];
        const dz = p[1] - prev[1];
        const d2 = Math.hypot(dx, dz);
        if (d2 < 0.05 && Math.abs(p[2] - prev[2]) < 0.05) continue;
        cumArc += d2;
      }
      fullPts.push(p);
    }
  };

  // Seed stop 0 geometry (entry half of platform 0 aligned toward hop 0's departure end)
  const pf0 = !pRefs[0].missing ? platformById.get(pRefs[0].platformId) : null;
  const pf0Edge = pf0?.edgeId ? edgeById.get(pf0.edgeId) : null;
  let pf0Dir = 'uv';
  if (pf0Edge && hops[0]?.steps?.length > 0) {
    const firstStep = hops[0].steps[0];
    const firstEdge = edgeById.get(firstStep.edgeId);
    if (firstEdge) {
      if (firstStep.edgeId === pf0Edge.id) {
        pf0Dir = firstStep.dir;
      } else {
        const exitNode = firstStep.dir === 'vu' ? firstEdge.v : firstEdge.u;
        pf0Dir = platformDirTowardExit(pf0Edge, exitNode);
      }
    }
  }
  if (pf0Edge) {
    const { first } = splitPolylineAtMid(orientedEdgePtsXZY(pf0Edge, pf0Dir));
    pushAndMeasure(first);
  }
  stopDists[0] = cumArc;

  let anyResolved = false;

  for (let k = 0; k < nHops; k++) {
    const hop = hops[k];
    const fromRef = pRefs[k];
    const toRef = pRefs[k + 1];
    const isResolved =
      hop &&
      (hop.source === 'depot_precomputed' || hop.source === 'estimated') &&
      Array.isArray(hop.steps) &&
      hop.steps.length > 0 &&
      !fromRef?.missing &&
      !toRef?.missing;

    if (!isResolved) {
      hopResolved[k] = false;
      hopSegments[k] = [];
      stopDists[k + 1] = cumArc;
      continue;
    }

    const fromPf = platformById.get(fromRef.platformId);
    const toPf = platformById.get(toRef.platformId);
    const fromPfEdge = fromPf?.edgeId ? edgeById.get(fromPf.edgeId) : null;
    const toPfEdge = toPf?.edgeId ? edgeById.get(toPf.edgeId) : null;

    const hopStartArc = cumArc;
    const segs = [];
    const steps = hop.steps;
    const firstStep = steps[0];
    const firstEdge = edgeById.get(firstStep.edgeId);
    let validSteps = Boolean(firstEdge);

    // 1. Departing half of fromPlatform (from platform midpoint to its exit node)
    let startStepIdx = 0;
    if (validSteps && fromPfEdge) {
      if (firstStep.edgeId === fromPfEdge.id) {
        // Reversal/departure back along the platform rail itself: start at midpoint in firstStep.dir
        const { second, total } = splitPolylineAtMid(orientedEdgePtsXZY(fromPfEdge, firstStep.dir));
        pushAndMeasure(second);
        const halfLen = total > 0 ? total * 0.5 : fromPfEdge.length * 0.5;
        segs.push({ len: halfLen, speedMps: edgeSpeedKmh(fromPfEdge, firstStep.dir) / 3.6 });
        startStepIdx = 1;
      } else {
        const exitNode = firstStep.dir === 'vu' ? firstEdge.v : firstEdge.u;
        const depDir = platformDirTowardExit(fromPfEdge, exitNode);
        const { second, total } = splitPolylineAtMid(orientedEdgePtsXZY(fromPfEdge, depDir));
        pushAndMeasure(second);
        const halfLen = total > 0 ? total * 0.5 : fromPfEdge.length * 0.5;
        segs.push({ len: halfLen, speedMps: edgeSpeedKmh(fromPfEdge, depDir) / 3.6 });
      }
    }

    // 2. Intermediate directed steps + arriving half of toPlatform
    const lastIdx = steps.length - 1;
    let lastArrivalDir = 'uv';
    for (let si = startStepIdx; si <= lastIdx; si++) {
      const stp = steps[si];
      const ed = edgeById.get(stp.edgeId);
      if (!ed) {
        validSteps = false;
        break;
      }
      const pts = orientedEdgePtsXZY(ed, stp.dir);
      const spdMps = edgeSpeedKmh(ed, stp.dir) / 3.6;
      if (si === lastIdx && toPfEdge && stp.edgeId === toPfEdge.id) {
        const { first, total } = splitPolylineAtMid(pts);
        pushAndMeasure(first);
        const halfLen = total > 0 ? total * 0.5 : ed.length * 0.5;
        segs.push({ len: halfLen, speedMps: spdMps });
        lastArrivalDir = stp.dir;
      } else {
        const before = cumArc;
        pushAndMeasure(pts);
        const measLen = cumArc - before;
        segs.push({ len: measLen > 0 ? measLen : ed.length, speedMps: spdMps });
        lastArrivalDir = stp.dir;
      }
    }

    if (!validSteps || segs.length === 0) {
      hopResolved[k] = false;
      hopSegments[k] = [];
      stopDists[k + 1] = cumArc;
      continue;
    }

    anyResolved = true;
    hopResolved[k] = true;
    stopDists[k + 1] = cumArc;

    // Normalize segment lengths so their sum matches the exact geometric hop arc length
    const geoHopDist = Math.max(0, cumArc - hopStartArc);
    const segSum = segs.reduce((s, x) => s + x.len, 0);
    if (geoHopDist > 1e-4 && segSum > 1e-4) {
      const ratio = geoHopDist / segSum;
      for (const sg of segs) sg.len *= ratio;
    }
    hopSegments[k] = segs;

    // On final terminus, append far half of final platform so multi-car trains sit cleanly on the rails
    if (k === nHops - 1 && toPfEdge) {
      const { second } = splitPolylineAtMid(orientedEdgePtsXZY(toPfEdge, lastArrivalDir));
      pushAndMeasure(second);
    }
  }

  if (!anyResolved || fullPts.length < 2) return null;

  const fullCum = new Float64Array(fullPts.length);
  const fullYs = new Float32Array(fullPts.length);
  let acc = 0;
  fullYs[0] = fullPts[0][2];
  for (let i = 1; i < fullPts.length; i++) {
    acc += Math.hypot(fullPts[i][0] - fullPts[i - 1][0], fullPts[i][1] - fullPts[i - 1][1]);
    fullCum[i] = acc;
    fullYs[i] = fullPts[i][2];
  }

  return {
    fullPts,
    fullCum,
    fullYs,
    stopDists,
    totalArc: acc,
    hopResolved,
    hopSegments,
    stationHexIds,
    platformNames,
    pathSource: netRoute.pathSource || 'network',
  };
}

/**
 * Build a piecewise-constant-acceleration kinematic profile for a hop with per-edge speed limits.
 * Uses exact forward (acceleration) + backward (braking) envelope passes across all segment junctions,
 * then time-scales to match MTR 4's actual inter-station `hopDurSec`.
 */
export function buildPiecewiseKinematicsProfile(segments, hopDurSec, accelMps2 = 1.0, decelMps2 = 1.3) {
  const segs = (segments || []).filter((s) => Number.isFinite(s?.len) && s.len > 1e-4);
  const a = Math.max(0.2, Number(accelMps2) || 1.0);
  const d = Math.max(0.2, Number(decelMps2) || 1.3);
  const dur = Math.max(0.1, Number(hopDurSec) || 1.0);
  if (segs.length === 0) {
    return { totalDist: 0, durSec: dur, physDurSec: dur, timeScale: 1, phases: [] };
  }

  const m = segs.length;
  const vLim = new Float64Array(m);
  const lens = new Float64Array(m);
  let totalDist = 0;
  for (let i = 0; i < m; i++) {
    lens[i] = segs[i].len;
    vLim[i] = Math.max(1.0, Number(segs[i].speedMps) || 22.2);
    totalDist += lens[i];
  }

  // Junction velocities v[0..m] (start at rest, end at rest)
  const v = new Float64Array(m + 1);
  v[0] = 0;
  v[m] = 0;
  for (let i = 1; i < m; i++) {
    v[i] = Math.min(vLim[i - 1], vLim[i]);
  }
  // Forward pass (acceleration envelope)
  for (let i = 0; i < m; i++) {
    const vReach = Math.sqrt(v[i] * v[i] + 2 * a * lens[i]);
    if (v[i + 1] > vReach) v[i + 1] = vReach;
  }
  // Backward pass (braking envelope before slow curves / final stop)
  for (let i = m - 1; i >= 0; i--) {
    const vBrake = Math.sqrt(v[i + 1] * v[i + 1] + 2 * d * lens[i]);
    if (v[i] > vBrake) v[i] = vBrake;
  }

  const phases = [];
  let tCur = 0;
  let dCur = 0;

  for (let i = 0; i < m; i++) {
    const v0 = v[i];
    const v1 = v[i + 1];
    const L = lens[i];
    const vTri = Math.sqrt(Math.max(0, (2 * a * d * L + d * v0 * v0 + a * v1 * v1) / (a + d)));
    const vPeak = Math.max(v0, v1, Math.min(vLim[i], vTri));

    const distA = vPeak > v0 + 1e-4 ? (vPeak * vPeak - v0 * v0) / (2 * a) : 0;
    const distD = vPeak > v1 + 1e-4 ? (vPeak * vPeak - v1 * v1) / (2 * d) : 0;
    const distC = Math.max(0, L - distA - distD);

    if (distA > 1e-5) {
      const dtA = (vPeak - v0) / a;
      phases.push({ t0: tCur, t1: tCur + dtA, d0: dCur, d1: dCur + distA, v0, v1: vPeak, acc: a, phase: 'accel' });
      tCur += dtA;
      dCur += distA;
    }
    if (distC > 1e-5) {
      const dtC = distC / Math.max(0.5, vPeak);
      phases.push({ t0: tCur, t1: tCur + dtC, d0: dCur, d1: dCur + distC, v0: vPeak, v1: vPeak, acc: 0, phase: 'cruise' });
      tCur += dtC;
      dCur += distC;
    }
    if (distD > 1e-5) {
      const dtD = (vPeak - v1) / d;
      phases.push({ t0: tCur, t1: tCur + dtD, d0: dCur, d1: dCur + distD, v0: vPeak, v1, acc: -d, phase: 'decel' });
      tCur += dtD;
      dCur += distD;
    }
  }

  const physDurSec = Math.max(1e-4, tCur);
  const timeScale = physDurSec / dur;
  return { totalDist, durSec: dur, physDurSec, timeScale, phases };
}

/**
 * Evaluate `(dist, speedMps, phase)` at `elapsedSec` along a prebuilt piecewise kinematics profile.
 */
export function evalPiecewiseKinematics(profile, elapsedSec) {
  if (!profile || profile.totalDist <= 1e-4 || !profile.phases || profile.phases.length === 0) {
    return { dist: 0, speedMps: 0, phase: 'stopped' };
  }
  if (elapsedSec <= 0) return { dist: 0, speedMps: 0, phase: 'accel' };
  if (elapsedSec >= profile.durSec) return { dist: profile.totalDist, speedMps: 0, phase: 'stopped' };

  const tPhys = elapsedSec * profile.timeScale;
  const phases = profile.phases;
  let lo = 0;
  let hi = phases.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (phases[mid].t1 < tPhys) lo = mid + 1;
    else hi = mid;
  }
  const p = phases[lo];
  const u = Math.max(0, Math.min(p.t1 - p.t0, tPhys - p.t0));
  const rawDist = p.d0 + p.v0 * u + 0.5 * p.acc * u * u;
  const dist = Math.max(p.d0, Math.min(p.d1, rawDist));
  const speedMps = Math.max(0, (p.v0 + p.acc * u) * profile.timeScale);
  return { dist, speedMps, phase: p.phase };
}
