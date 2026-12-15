/**
 * Pure, zero-dependency MTR 4 physical track geometry & piecewise speed-limit kinematics
 * sourced directly from `/data/network.json` (schemaVersion 1).
 *
 * Guarantees:
 *   - L-01: Per-hop independent polylines & contiguous resolved runs (`runId`). Never bridges or
 *     interpolates coordinates (neither train center nor front/back car ends) across unresolved hops.
 *     Atomic hop construction discards partial geometry on any edge/connectivity error.
 *   - L-03: Strict stop-by-stop alignment verification (`validateOverlayNetworkRouteAlignment`)
 *     comparing station hex IDs and platform names at every original index (including missing stops).
 *   - L-04: Exact forward/backward braking-envelope piecewise speed-limit kinematics with explicit
 *     physical-constraint feasibility detection (`constraintStatus`, `exceedsPhysicalLimits`, `timeScale`).
 *     Never silently clamps display speed to hide duration-vs-physics discrepancies.
 *   - L-05: Strict directional traversability (`allowUV`/`allowVU` and directional `speedUV`/`speedVU`).
 *     Never substitutes opposite-direction speed or hardcoded fallback on a blocked direction; verifies
 *     consecutive 3D node connectivity and platform endpoint alignment.
 *   - L-10: Exact inverse kinematics (`evalPiecewiseKinematicsAtDist`) mapping rendered distance back
 *     to elapsed time, remaining ETA, speed, and acceleration phase using the same kinematic model.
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
  if (pts.length === 0) return { first: [], second: [], mid: [0, 0, 70], angle: 0, total: 0 };
  if (pts.length === 1) return { first: [pts[0]], second: [pts[0]], mid: pts[0], angle: 0, total: 0 };
  const { cum, total } = polylineCumLen(pts);
  if (total <= 1e-6) {
    const mid = pts[0];
    return { first: [mid], second: [mid], mid, angle: 0, total: 0 };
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
  const angle = Math.atan2(pts[lo + 1][1] - pts[lo][1], pts[lo + 1][0] - pts[lo][0]);
  const first = pts.slice(0, lo + 1);
  first.push(mid);
  const second = [mid, ...pts.slice(lo + 1)];
  return { first, second, mid, angle, total };
}

function appendDedupPts(target, pts) {
  let addedLen = 0;
  for (let i = 0; i < pts.length; i++) {
    const p = pts[i];
    if (target.length > 0) {
      const prev = target[target.length - 1];
      const d2 = Math.hypot(p[0] - prev[0], p[1] - prev[1]);
      if (d2 < 0.05 && Math.abs(p[2] - prev[2]) < 0.05) continue;
      addedLen += d2;
    }
    target.push(p);
  }
  return addedLen;
}

/**
 * Strictly validate directional traversability and directional speed limit (L-05).
 * - Never substitutes opposite-direction speed or a default value when travel is disallowed (`allow === false` or `speed <= 0`).
 * - Returns `{ ok: true, speedKmh, speedMps, speedEstimated }` or `{ ok: false, reason }`.
 */
export function validateDirectedEdgeSpeed(edge, dir) {
  if (!edge || (dir !== 'uv' && dir !== 'vu')) {
    return { ok: false, reason: 'invalid_edge_or_dir' };
  }
  const hasAllowField = dir === 'vu' ? typeof edge.allowVU === 'boolean' : typeof edge.allowUV === 'boolean';
  const allow = dir === 'vu' ? edge.allowVU : edge.allowUV;
  const rawSpeed = dir === 'vu' ? edge.speedVU : edge.speedUV;
  const hasSpeedField = rawSpeed !== undefined && rawSpeed !== null;
  const spdNum = Number(rawSpeed);

  if (hasAllowField && !allow) {
    return { ok: false, reason: 'blocked_direction' };
  }
  if (hasSpeedField) {
    if (!Number.isFinite(spdNum) || spdNum <= 0) {
      return { ok: false, reason: 'blocked_direction' };
    }
    return { ok: true, speedKmh: spdNum, speedMps: spdNum / 3.6, speedEstimated: false };
  }
  // Only when speed metadata is literally absent (not 0) AND direction is explicitly allowed
  if (hasAllowField && allow) {
    return { ok: true, speedKmh: 80, speedMps: 80 / 3.6, speedEstimated: true };
  }
  return { ok: false, reason: 'missing_speed_metadata' };
}

function edgeStartNode(edge, dir) {
  return dir === 'vu' ? edge.v : edge.u;
}

function edgeEndNode(edge, dir) {
  return dir === 'vu' ? edge.u : edge.v;
}

function platformDirTowardExit(pfEdge, exitNodeId) {
  if (!pfEdge) return null;
  if (pfEdge.v === exitNodeId) return 'uv';
  if (pfEdge.u === exitNodeId) return 'vu';
  return null;
}

/**
 * Verify stop-by-stop alignment between an Overlay route and a Network route (L-03).
 * Compares route ID, exact stop count, every stop's station hex ID (preserving nulls/missing at original index),
 * and platform names (when both sides have non-empty platform names).
 */
export function validateOverlayNetworkRouteAlignment(ovRoute, netRoute, overlayStations, platformById) {
  if (!ovRoute || !netRoute) {
    return { ok: false, reason: 'missing_route' };
  }
  if (ovRoute.id !== netRoute.id) {
    return { ok: false, reason: 'route_id_mismatch' };
  }
  const ovStops = Array.isArray(ovRoute.stops) ? ovRoute.stops : [];
  const netPlats = Array.isArray(netRoute.platforms) ? netRoute.platforms : [];
  if (ovStops.length < 2 || netPlats.length < 2) {
    return { ok: false, reason: 'insufficient_stops' };
  }
  if (ovStops.length !== netPlats.length) {
    return { ok: false, reason: 'stop_count_mismatch' };
  }

  for (let i = 0; i < ovStops.length; i++) {
    const os = ovStops[i];
    const np = netPlats[i];
    if (!np || np.missing) {
      return { ok: false, reason: 'missing_platform_in_network' };
    }
    const ovHex = (os.sid != null && overlayStations?.[os.sid]?.hexId) ? overlayStations[os.sid].hexId : null;
    const netHex = np.stationId || null;
    if (ovHex !== netHex) {
      return { ok: false, reason: 'station_sequence_mismatch' };
    }
    const ovPf = String(os.pf || '').trim();
    const pfObj = platformById?.get?.(np.platformId);
    const netPf = String(pfObj?.name || '').trim();
    if (ovPf && netPf && ovPf !== netPf) {
      return { ok: false, reason: 'platform_mismatch' };
    }
  }
  return { ok: true, reason: 'ok' };
}

/**
 * Sample a polyline (`pts` = `[x, z, y][]`, `cum` = Float64Array, `ys` = Float32Array) at `targetDist`.
 */
export function samplePolylineAtDist(pts, cum, ys, totalArc, targetDist) {
  if (!pts || pts.length === 0) return { x: 0, y: 70, z: 0, angle: 0 };
  if (pts.length === 1 || totalArc <= 1e-6) {
    return { x: pts[0][0], y: ys ? ys[0] : (pts[0][2] ?? 70), z: pts[0][1], angle: 0 };
  }
  const target = Math.max(0, Math.min(totalArc, targetDist));
  let lo = 0;
  let hi = cum.length - 1;
  while (lo + 1 < hi) {
    const mid = (lo + hi) >> 1;
    if (cum[mid] <= target) lo = mid;
    else hi = mid;
  }
  const segLen = Math.max(1e-6, cum[hi] - cum[lo]);
  const t = Math.max(0, Math.min(1, (target - cum[lo]) / segLen));
  const x = pts[lo][0] + (pts[hi][0] - pts[lo][0]) * t;
  const z = pts[lo][1] + (pts[hi][1] - pts[lo][1]) * t;
  const y = ys ? (ys[lo] + (ys[hi] - ys[lo]) * t) : ((pts[lo][2] ?? 70) + ((pts[hi][2] ?? 70) - (pts[lo][2] ?? 70)) * t);
  const angle = Math.atan2(pts[hi][1] - pts[lo][1], pts[hi][0] - pts[lo][0]);
  return { x, y, z, angle };
}

function finalizePolyline(pts) {
  if (!pts || pts.length === 0) {
    return { pts: [], cum: new Float64Array(0), ys: new Float32Array(0), totalArc: 0 };
  }
  const cum = new Float64Array(pts.length);
  const ys = new Float32Array(pts.length);
  let acc = 0;
  ys[0] = pts[0][2] ?? 70;
  for (let i = 1; i < pts.length; i++) {
    acc += Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]);
    cum[i] = acc;
    ys[i] = pts[i][2] ?? 70;
  }
  return { pts, cum, ys, totalArc: acc };
}

/**
 * Build an independent, discontinuity-safe track structure from a `/data/network.json` route (L-01 & L-05).
 *
 * Key design:
 *   - Each hop `hops[k]` is validated & constructed atomically; any missing edge, blocked direction,
 *     or broken node chain cleanly rejects ONLY that hop (`resolved: false`) without contaminating neighbors.
 *   - Contiguous resolved hops are grouped into independent `runs[]` (each run has its own `pts`, `cum`,
 *     `ys`, `totalArc`, and `stopLocalDists`), while unresolved hops separate runs so NO coordinate interpolation
 *     and NO multi-car front/back sampling EVER crosses an unresolved gap!
 *   - Every existing stop `stops[s]` preserves its exact physical platform geometry even if adjacent to an
 *     unresolved hop.
 */
export function buildRouteTrackFromNetwork(netRoute, edgeById, platformById) {
  if (!netRoute || !Array.isArray(netRoute.platforms) || netRoute.platforms.length < 2) return null;
  const pRefs = netRoute.platforms;
  const rawHops = Array.isArray(netRoute.hops) ? netRoute.hops : [];
  const nStops = pRefs.length;
  const nHops = Math.min(rawHops.length, nStops - 1);
  if (nHops <= 0) return null;

  // Preserve original-index station/platform metadata (including missing entries) for L-03 verification
  const stopMeta = new Array(nStops);
  const stationHexIds = [];
  const platformNames = [];
  let hasMissingPlatform = false;

  for (let i = 0; i < nStops; i++) {
    const pr = pRefs[i];
    const missing = Boolean(!pr || pr.missing);
    if (missing) hasMissingPlatform = true;
    const pf = !missing ? platformById.get(pr.platformId) : null;
    const pfEdge = pf?.edgeId ? edgeById.get(pf.edgeId) : null;
    const pfName = String(pf?.name || '');
    const stHex = !missing && pr.stationId ? pr.stationId : null;
    stationHexIds.push(stHex);
    platformNames.push(pfName);
    stopMeta[i] = {
      index: i,
      missing,
      platformId: pr?.platformId || null,
      stationId: stHex,
      platformName: pfName,
      pf,
      pfEdge,
      // Default standalone platform geometry (oriented uv; refined by connected hops below)
      standalone: pfEdge ? finalizePolyline(orientedEdgePtsXZY(pfEdge, 'uv')) : null,
      midDistStandalone: 0,
      runId: -1,
      runDist: 0,
    };
    if (stopMeta[i].standalone) {
      stopMeta[i].midDistStandalone = stopMeta[i].standalone.totalArc * 0.5;
    }
  }

  // Step 1: Atomically build & validate every hop independently (L-01 & L-05)
  const hops = new Array(nHops);
  const hopResolved = new Array(nHops).fill(false);
  const hopSegments = new Array(nHops);
  let resolvedCount = 0;

  for (let k = 0; k < nHops; k++) {
    const rawHop = rawHops[k];
    const fromSt = stopMeta[k];
    const toSt = stopMeta[k + 1];

    const rejectHop = (reason) => {
      hopResolved[k] = false;
      hopSegments[k] = [];
      hops[k] = {
        index: k,
        resolved: false,
        reason,
        length: 0,
        pts: [],
        segments: [],
        depDir: null,
        arrDir: null,
        runId: -1,
        runStartDist: 0,
        runEndDist: 0,
      };
    };

    if (fromSt.missing || toSt.missing) {
      rejectHop('missing_platform');
      continue;
    }
    if (!rawHop || (rawHop.source !== 'depot_precomputed' && rawHop.source !== 'estimated')) {
      rejectHop(rawHop?.unresolvedReason || 'unresolved');
      continue;
    }
    if (!Array.isArray(rawHop.steps) || rawHop.steps.length === 0) {
      rejectHop('empty_steps');
      continue;
    }

    const fromPfEdge = fromSt.pfEdge;
    const toPfEdge = toSt.pfEdge;
    const steps = rawHop.steps;
    const firstStep = steps[0];
    const firstEdge = edgeById.get(firstStep?.edgeId);
    if (!firstEdge) {
      rejectHop('missing_edge');
      continue;
    }

    // Build hop geometry & segments strictly into local temporaries (atomic commit only on 100% pass!)
    const localPts = [];
    const localSegs = [];
    let depDir = null;
    let arrDir = null;
    let startStepIdx = 0;
    let prevNode = null;
    let failedReason = null;

    // 1a. Departing half of fromPlatform (validate direction, endpoint connectivity, and speed)
    if (fromPfEdge) {
      if (firstStep.edgeId === fromPfEdge.id) {
        const spdCheck = validateDirectedEdgeSpeed(fromPfEdge, firstStep.dir);
        if (!spdCheck.ok) {
          rejectHop(spdCheck.reason);
          continue;
        }
        depDir = firstStep.dir;
        const { second } = splitPolylineAtMid(orientedEdgePtsXZY(fromPfEdge, depDir));
        const len = appendDedupPts(localPts, second);
        localSegs.push({
          len: len > 0 ? len : fromPfEdge.length * 0.5,
          speedMps: spdCheck.speedMps,
          speedEstimated: spdCheck.speedEstimated,
        });
        prevNode = edgeEndNode(fromPfEdge, depDir);
        startStepIdx = 1;
      } else {
        const firstStart = edgeStartNode(firstEdge, firstStep.dir);
        depDir = platformDirTowardExit(fromPfEdge, firstStart);
        if (!depDir) {
          rejectHop('disconnected_start_platform');
          continue;
        }
        const spdCheck = validateDirectedEdgeSpeed(fromPfEdge, depDir);
        if (!spdCheck.ok) {
          rejectHop(spdCheck.reason);
          continue;
        }
        const { second } = splitPolylineAtMid(orientedEdgePtsXZY(fromPfEdge, depDir));
        const len = appendDedupPts(localPts, second);
        localSegs.push({
          len: len > 0 ? len : fromPfEdge.length * 0.5,
          speedMps: spdCheck.speedMps,
          speedEstimated: spdCheck.speedEstimated,
        });
        prevNode = firstStart;
      }
    } else {
      prevNode = edgeStartNode(firstEdge, firstStep.dir);
    }

    // 1b. Intermediate edges + arriving half of toPlatform (strict connectivity & directional speed check!)
    const lastIdx = steps.length - 1;
    for (let si = startStepIdx; si <= lastIdx; si++) {
      const stp = steps[si];
      const ed = edgeById.get(stp?.edgeId);
      if (!ed) {
        failedReason = 'missing_edge';
        break;
      }
      const spdCheck = validateDirectedEdgeSpeed(ed, stp.dir);
      if (!spdCheck.ok) {
        failedReason = spdCheck.reason;
        break;
      }
      const sNode = edgeStartNode(ed, stp.dir);
      const eNode = edgeEndNode(ed, stp.dir);
      if (prevNode !== null && sNode !== prevNode) {
        failedReason = 'disconnected_chain';
        break;
      }

      const pts = orientedEdgePtsXZY(ed, stp.dir);
      if (si === lastIdx && toPfEdge && stp.edgeId === toPfEdge.id) {
        const { first } = splitPolylineAtMid(pts);
        const len = appendDedupPts(localPts, first);
        localSegs.push({
          len: len > 0 ? len : ed.length * 0.5,
          speedMps: spdCheck.speedMps,
          speedEstimated: spdCheck.speedEstimated,
        });
        arrDir = stp.dir;
      } else {
        const len = appendDedupPts(localPts, pts);
        localSegs.push({
          len: len > 0 ? len : ed.length,
          speedMps: spdCheck.speedMps,
          speedEstimated: spdCheck.speedEstimated,
        });
        if (si === lastIdx) arrDir = stp.dir;
      }
      prevNode = eNode;
    }

    // Verify end anchor matches toPlatform if toPlatform has an edge
    if (!failedReason && toPfEdge) {
      const lastStep = steps[lastIdx];
      if (lastStep.edgeId !== toPfEdge.id) {
        // Also allow landing on toPf's endpoint if toPf wasn't included as final step
        if (prevNode !== toPfEdge.u && prevNode !== toPfEdge.v) {
          failedReason = 'disconnected_end_platform';
        }
      }
    }

    if (failedReason || localPts.length < 2 || localSegs.length === 0) {
      rejectHop(failedReason || 'empty_geometry');
      continue;
    }

    const fin = finalizePolyline(localPts);
    const segSum = localSegs.reduce((s, x) => s + x.len, 0);
    if (fin.totalArc > 1e-4 && segSum > 1e-4) {
      const ratio = fin.totalArc / segSum;
      for (const sg of localSegs) sg.len *= ratio;
    }

    resolvedCount++;
    hopResolved[k] = true;
    hopSegments[k] = localSegs;
    hops[k] = {
      index: k,
      resolved: true,
      reason: 'ok',
      length: fin.totalArc,
      pts: fin.pts,
      segments: localSegs,
      depDir,
      arrDir,
      runId: -1,
      runStartDist: 0,
      runEndDist: 0,
    };
  }

  // Step 2: Assemble contiguous resolved runs (NEVER bridging across any unresolved hop!)
  const runs = [];
  let k = 0;
  while (k < nHops) {
    if (!hops[k].resolved) {
      k++;
      continue;
    }
    const runStartHop = k;
    let runEndHop = k;
    while (runEndHop + 1 < nHops && hops[runEndHop + 1].resolved) {
      runEndHop++;
    }
    const runId = runs.length;
    const runPts = [];
    let curArc = 0;

    // Prepend entry half of run's starting platform so multi-car trains stopped at runStartHop sit on rails
    const startSt = stopMeta[runStartHop];
    if (startSt.pfEdge && hops[runStartHop].depDir) {
      const { first } = splitPolylineAtMid(orientedEdgePtsXZY(startSt.pfEdge, hops[runStartHop].depDir));
      curArc += appendDedupPts(runPts, first);
    }
    startSt.runId = runId;
    startSt.runDist = curArc;

    for (let h = runStartHop; h <= runEndHop; h++) {
      const hop = hops[h];
      hop.runId = runId;
      hop.runStartDist = curArc;
      curArc += appendDedupPts(runPts, hop.pts);
      hop.runEndDist = curArc;
      stopMeta[h + 1].runId = runId;
      stopMeta[h + 1].runDist = curArc;
    }

    // Append exit half of run's ending platform so multi-car trains stopped at terminus sit on rails
    const endSt = stopMeta[runEndHop + 1];
    if (endSt.pfEdge && hops[runEndHop].arrDir) {
      const { second } = splitPolylineAtMid(orientedEdgePtsXZY(endSt.pfEdge, hops[runEndHop].arrDir));
      curArc += appendDedupPts(runPts, second);
    }

    const finRun = finalizePolyline(runPts);
    runs.push({
      runId,
      startHop: runStartHop,
      endHop: runEndHop,
      pts: finRun.pts,
      cum: finRun.cum,
      ys: finRun.ys,
      totalArc: finRun.totalArc,
    });
    k = runEndHop + 1;
  }

  // For backwards compatibility with single-run consumers (and quick stop-distance lookups),
  // expose `stopDists` ONLY when the entire route is a single contiguous run; otherwise expose per-hop/per-run data.
  const allResolved = resolvedCount === nHops;
  const singleRun = runs.length === 1 && allResolved ? runs[0] : null;
  const stopDists = new Float64Array(nStops);
  if (singleRun) {
    for (let i = 0; i < nStops; i++) stopDists[i] = stopMeta[i].runDist;
  } else {
    for (let i = 0; i < nStops; i++) stopDists[i] = stopMeta[i].runId >= 0 ? stopMeta[i].runDist : 0;
  }

  return {
    nStops,
    nHops,
    resolvedCount,
    allResolved,
    anyResolved: resolvedCount > 0,
    hasMissingPlatform,
    hops,
    runs,
    stops: stopMeta,
    hopResolved,
    hopSegments,
    stationHexIds,
    platformNames,
    pathSource: netRoute.pathSource || 'network',
    // Legacy convenience fields (strictly populated ONLY when single contiguous run — never fabricated across gaps!)
    fullPts: singleRun ? singleRun.pts : null,
    fullCum: singleRun ? singleRun.cum : null,
    fullYs: singleRun ? singleRun.ys : null,
    stopDists,
    totalArc: singleRun ? singleRun.totalArc : 0,
  };
}

/**
 * Sample a train's head position & multi-car articulated segments strictly within a contiguous resolved run
 * (L-01: never bridges across an unresolved hop boundary — clamps cleanly at run bounds!).
 */
export function sampleTrainOnNetworkTrack(track, runId, runDist, carsN, carLen) {
  const run = track?.runs?.[runId];
  if (!run || run.pts.length === 0) return null;
  const clampedCenter = Math.max(0, Math.min(run.totalArc, runDist));
  const headPos = samplePolylineAtDist(run.pts, run.cum, run.ys, run.totalArc, clampedCenter);
  const gap = Math.min(1.1, carLen * 0.12);
  const totalTrainLen = carsN * carLen;
  const frontMost = clampedCenter + totalTrainLen * 0.5;
  const carSegs = new Array(carsN);
  for (let ci = 0; ci < carsN; ci++) {
    const dFront = Math.max(0, Math.min(run.totalArc, frontMost - ci * carLen));
    const dBack = Math.max(0, Math.min(run.totalArc, frontMost - ci * carLen - (carLen - gap)));
    const pF = samplePolylineAtDist(run.pts, run.cum, run.ys, run.totalArc, dFront);
    const pB = samplePolylineAtDist(run.pts, run.cum, run.ys, run.totalArc, dBack);
    carSegs[ci] = { x1: pF.x, y1: pF.y, z1: pF.z, x2: pB.x, y2: pB.y, z2: pB.z };
  }
  return { headPos, carSegs, clampedCenter };
}

/**
 * Sample a train stopped at `stopIdx` (works even when the stop sits between unresolved hops,
 * using the stop's own physical platform rail!).
 */
export function sampleStoppedTrainOnNetworkTrack(track, stopIdx, carsN, carLen) {
  const st = track?.stops?.[stopIdx];
  if (!st || st.missing) return null;
  if (st.runId >= 0) {
    return sampleTrainOnNetworkTrack(track, st.runId, st.runDist, carsN, carLen);
  }
  const poly = st.standalone;
  if (!poly || poly.pts.length === 0) return null;
  const center = st.midDistStandalone;
  const headPos = samplePolylineAtDist(poly.pts, poly.cum, poly.ys, poly.totalArc, center);
  const gap = Math.min(1.1, carLen * 0.12);
  const totalTrainLen = carsN * carLen;
  const frontMost = center + totalTrainLen * 0.5;
  const carSegs = new Array(carsN);
  for (let ci = 0; ci < carsN; ci++) {
    const dFront = Math.max(0, Math.min(poly.totalArc, frontMost - ci * carLen));
    const dBack = Math.max(0, Math.min(poly.totalArc, frontMost - ci * carLen - (carLen - gap)));
    const pF = samplePolylineAtDist(poly.pts, poly.cum, poly.ys, poly.totalArc, dFront);
    const pB = samplePolylineAtDist(poly.pts, poly.cum, poly.ys, poly.totalArc, dBack);
    carSegs[ci] = { x1: pF.x, y1: pF.y, z1: pF.z, x2: pB.x, y2: pB.y, z2: pB.z };
  }
  return { headPos, carSegs, clampedCenter: center };
}

/**
 * Build a piecewise-constant-acceleration kinematic profile for a hop with per-edge speed limits (L-04).
 *
 * - Exact forward (acceleration) + backward (braking) envelope passes across every segment junction.
 * - Detects physical-vs-MTR duration feasibility explicitly:
 *     - `constraintStatus: 'feasible'` when `physDurSec <= hopDurSec` (all speed/accel limits honored)
 *     - `constraintStatus: 'duration_shorter_than_physics'` when `physDurSec > hopDurSec`
 * - `opts.mode`:
 *     - `'match_duration'` (default): matches MTR4 arrival time (`evalScale = timeScale`), keeping
 *       `speedMps === d(dist)/dt` exact and flagging `exceedsPhysicalLimits: true` (never hiding it).
 *     - `'strict_physics'`: caps `evalScale = Math.min(1, timeScale)` so speed limits are never exceeded.
 */
export function buildPiecewiseKinematicsProfile(segments, hopDurSec, accelMps2 = 1.0, decelMps2 = 1.3, opts = {}) {
  const mode = opts.mode === 'strict_physics' ? 'strict_physics' : 'match_duration';
  const segs = (segments || []).filter((s) => Number.isFinite(s?.len) && s.len > 1e-4);
  const a = Math.max(0.2, Number(accelMps2) || 1.0);
  const d = Math.max(0.2, Number(decelMps2) || 1.3);
  const dur = Math.max(0.1, Number(hopDurSec) || 1.0);
  if (segs.length === 0) {
    return {
      totalDist: 0,
      durSec: dur,
      physDurSec: dur,
      timeScale: 1,
      evalScale: 1,
      mode,
      constraintStatus: 'empty',
      exceedsPhysicalLimits: false,
      hasEstimatedSpeed: false,
      phases: [],
    };
  }

  const m = segs.length;
  const vLim = new Float64Array(m);
  const lens = new Float64Array(m);
  let totalDist = 0;
  let hasEstimatedSpeed = false;
  for (let i = 0; i < m; i++) {
    lens[i] = segs[i].len;
    vLim[i] = Math.max(0.5, Number(segs[i].speedMps) || 22.2);
    if (segs[i].speedEstimated) hasEstimatedSpeed = true;
    totalDist += lens[i];
  }

  // Junction velocities v[0..m] (start at rest, end at rest)
  const v = new Float64Array(m + 1);
  v[0] = 0;
  v[m] = 0;
  for (let i = 1; i < m; i++) {
    v[i] = Math.min(vLim[i - 1], vLim[i]);
  }
  for (let i = 0; i < m; i++) {
    const vReach = Math.sqrt(v[i] * v[i] + 2 * a * lens[i]);
    if (v[i + 1] > vReach) v[i + 1] = vReach;
  }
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
  const exceedsPhysicalLimits = timeScale > 1.0 + 1e-6;
  const evalScale = mode === 'strict_physics' ? Math.min(1.0, timeScale) : timeScale;
  const constraintStatus = exceedsPhysicalLimits ? 'duration_shorter_than_physics' : 'feasible';

  return {
    totalDist,
    durSec: dur,
    physDurSec,
    timeScale,
    evalScale,
    mode,
    constraintStatus,
    exceedsPhysicalLimits,
    hasEstimatedSpeed,
    phases,
  };
}

/**
 * Evaluate `(dist, speedMps, phase)` at `elapsedSec` along a prebuilt piecewise kinematics profile.
 * Guarantees `speedMps === d(dist)/dt` (never silently clamps speed to hide constraint violation).
 */
export function evalPiecewiseKinematics(profile, elapsedSec) {
  if (!profile || profile.totalDist <= 1e-4 || !profile.phases || profile.phases.length === 0) {
    return { dist: 0, speedMps: 0, phase: 'stopped' };
  }
  const effDur = profile.physDurSec / Math.max(1e-6, profile.evalScale);
  if (elapsedSec <= 0) return { dist: 0, speedMps: 0, phase: 'accel' };
  if (elapsedSec >= effDur) return { dist: profile.totalDist, speedMps: 0, phase: 'stopped' };

  const tPhys = elapsedSec * profile.evalScale;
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
  const speedMps = Math.max(0, (p.v0 + p.acc * u) * profile.evalScale);
  return { dist, speedMps, phase: p.phase };
}

/**
 * Inverse kinematics: given a rendered `targetDist` within `[0, profile.totalDist]`,
 * recover the exact `{ elapsedSec, remSec, speedMps, phase }` using the same kinematic model (L-10).
 */
export function evalPiecewiseKinematicsAtDist(profile, targetDist) {
  if (!profile || profile.totalDist <= 1e-4 || !profile.phases || profile.phases.length === 0) {
    return { elapsedSec: 0, remSec: 0, speedMps: 0, phase: 'stopped' };
  }
  const effDur = profile.physDurSec / Math.max(1e-6, profile.evalScale);
  if (targetDist <= 1e-4) {
    return { elapsedSec: 0, remSec: effDur, speedMps: 0, phase: 'accel' };
  }
  if (targetDist >= profile.totalDist - 1e-4) {
    return { elapsedSec: effDur, remSec: 0, speedMps: 0, phase: 'stopped' };
  }

  const phases = profile.phases;
  let lo = 0;
  let hi = phases.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (phases[mid].d1 < targetDist) lo = mid + 1;
    else hi = mid;
  }
  const p = phases[lo];
  const dd = Math.max(0, Math.min(p.d1 - p.d0, targetDist - p.d0));
  let u = 0;
  if (Math.abs(p.acc) < 1e-6) {
    u = dd / Math.max(0.5, p.v0);
  } else {
    const disc = Math.max(0, p.v0 * p.v0 + 2 * p.acc * dd);
    u = (-p.v0 + Math.sqrt(disc)) / p.acc;
  }
  u = Math.max(0, Math.min(p.t1 - p.t0, u));
  const tPhys = p.t0 + u;
  const elapsedSec = tPhys / Math.max(1e-6, profile.evalScale);
  const remSec = Math.max(0, effDur - elapsedSec);
  const speedMps = Math.max(0, (p.v0 + p.acc * u) * profile.evalScale);
  return { elapsedSec, remSec, speedMps, phase: p.phase };
}
