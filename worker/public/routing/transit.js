/**
 * DOM-independent MTR4 transit routing engine (static & real-time).
 *
 * Features:
 *  - Zero-dependency binary MinHeap priority queue (O(log V) Dijkstra)
 *  - Multi-waypoint static Dijkstra (fastest / fewest-transfers / shortest distance)
 *  - Same-train through-service / service-type change (種別変更) handling with 0 transfers
 *  - Time-dependent real-time Dijkstra over live MTR4 departure schedules
 *  - Heuristic multi-route candidate planner (blends trade-offs & route exclusions)
 */

export const WALK_SPEED_MPS = 4.3;
export const TRANSFER_MIN_BUFFER_MS = 10_000;

/** Zero-dependency binary min-heap keyed by item[0] (numeric priority cost). */
export class MinHeap {
  constructor() {
    this._a = [];
  }

  get size() {
    return this._a.length;
  }

  push(item) {
    const a = this._a;
    let i = a.length;
    a.push(item);
    const cost = item[0];
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (a[p][0] <= cost) break;
      a[i] = a[p];
      i = p;
    }
    a[i] = item;
  }

  pop() {
    const a = this._a;
    const n = a.length;
    if (n === 0) return undefined;
    const top = a[0];
    const last = a.pop();
    if (n > 1) {
      let i = 0;
      const len = n - 1;
      const cost = last[0];
      while (true) {
        const l = (i << 1) + 1;
        if (l >= len) break;
        const r = l + 1;
        let sm = l;
        if (r < len && a[r][0] < a[l][0]) sm = r;
        if (cost <= a[sm][0]) break;
        a[i] = a[sm];
        i = sm;
      }
      a[i] = last;
    }
    return top;
  }
}

/** Build throughOutByRouteIdx Map: fromRIdx -> [{ toRIdx, stationId, dwellMs }]. */
export function buildThroughIndex(routes, throughLinks) {
  const byId = new Map();
  for (let i = 0; i < (routes || []).length; i++) {
    if (routes[i]?.id) byId.set(routes[i].id, i);
  }
  const out = new Map();
  for (const lk of (throughLinks || [])) {
    const fromRIdx = byId.get(lk.fromId);
    const toRIdx = byId.get(lk.toId);
    if (fromRIdx === undefined || toRIdx === undefined) continue;
    if (!out.has(fromRIdx)) out.set(fromRIdx, []);
    out.get(fromRIdx).push({
      fromRIdx,
      toRIdx,
      stationId: lk.stationId,
      dwellMs: Number(lk.dwellMs || 0),
    });
  }
  return out;
}

function arraysEqual(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

/**
 * Verify that live MTR4 schedule data (`rLive`, from either `snapshot.routes[rid]` or `snapshot.timings[rid]`)
 * is structurally compatible with static route `rt` (L-03 & L-08).
 *
 * Rejects:
 *   - non-finite or negative `durations` / `dwells`
 *   - `durations.length < expectedHops` (MTR4 may append extra inter-route depot transitions, so `>= expectedHops` is valid)
 *   - `stationIds` (`stationIds` / `s`) length or sequence mismatch against `rt._stationHexIds`
 *   - `platformNames` (`platformNames` / `p`) length mismatch OR non-empty platform name mismatch against `rt._platformNames`
 * Returns `{ ok, verified, reason, nHops }`.
 */
export function validateLiveRouteCompatibility(rt, rLive) {
  const stops = rt?.stops;
  if (!Array.isArray(stops) || stops.length < 2) {
    return { ok: false, verified: false, reason: 'no_static_stops', nHops: 0 };
  }
  const expectedHops = stops.length - 1;
  const durs = rLive?.durations || rLive?.d || null;
  if (!Array.isArray(durs) || durs.length < expectedHops) {
    return { ok: false, verified: false, reason: 'duration_count_mismatch', nHops: 0 };
  }
  for (let i = 0; i < expectedHops; i++) {
    const v = Number(durs[i]);
    if (!Number.isFinite(v) || v < 0) {
      return { ok: false, verified: false, reason: 'invalid_duration_value', nHops: 0 };
    }
  }
  const dwells = rLive?.dwells || rLive?.w || null;
  if (Array.isArray(dwells)) {
    const dwLimit = Math.min(dwells.length, stops.length);
    for (let i = 0; i < dwLimit; i++) {
      const v = Number(dwells[i]);
      if (!Number.isFinite(v) || v < 0) {
        return { ok: false, verified: false, reason: 'invalid_dwell_value', nHops: 0 };
      }
    }
  }

  const liveSids = Array.isArray(rLive?.stationIds)
    ? rLive.stationIds
    : (Array.isArray(rLive?.s) ? rLive.s : null);
  const staticSids = Array.isArray(rt?._stationHexIds) ? rt._stationHexIds : null;
  let verifiedStations = false;

  if (liveSids && staticSids && staticSids.length > 0) {
    if (liveSids.length !== staticSids.length) {
      return { ok: false, verified: false, reason: 'station_count_mismatch', nHops: 0 };
    }
    for (let i = 0; i < staticSids.length; i++) {
      if (liveSids[i] !== staticSids[i]) {
        return { ok: false, verified: false, reason: 'station_sequence_mismatch', nHops: 0 };
      }
    }
    verifiedStations = true;
  }

  const livePfs = Array.isArray(rLive?.platformNames)
    ? rLive.platformNames
    : (Array.isArray(rLive?.p) ? rLive.p : null);
  const staticPfs = Array.isArray(rt?._platformNames) ? rt._platformNames : null;
  if (livePfs && staticPfs && staticPfs.length > 0) {
    if (livePfs.length !== staticPfs.length) {
      return { ok: false, verified: false, reason: 'platform_count_mismatch', nHops: 0 };
    }
    for (let i = 0; i < staticPfs.length; i++) {
      if (livePfs[i] && staticPfs[i] && livePfs[i] !== staticPfs[i]) {
        return { ok: false, verified: false, reason: 'platform_mismatch', nHops: 0 };
      }
    }
  }

  return {
    ok: true,
    verified: verifiedStations,
    reason: verifiedStations ? 'ok' : 'legacy_unverified',
    nHops: expectedHops,
  };
}

/** Check whether `routes[rid]` and `timings[rid]` contradict each other for the same route (L-08). */
export function hasLiveTimingRouteConflict(rLive, tm, expectedHops) {
  if (!rLive || !tm) return false;
  const rDurs = rLive.durations;
  const tDurs = tm.d;
  if (Array.isArray(rDurs) && Array.isArray(tDurs)) {
    const n = Math.min(expectedHops, rDurs.length, tDurs.length);
    for (let i = 0; i < n; i++) {
      if (Number(rDurs[i]) !== Number(tDurs[i])) return true;
    }
  }
  if (Array.isArray(rLive.stationIds) && Array.isArray(tm.s) && !arraysEqual(rLive.stationIds, tm.s)) {
    return true;
  }
  if (Array.isArray(rLive.platformNames) && Array.isArray(tm.p) && !arraysEqual(rLive.platformNames, tm.p)) {
    return true;
  }
  return false;
}

/** Precompute cumulative stop offsets and sorted departure lists on a liveSnapshot. */
export function prepareLiveSchedules(snapshot, routeById) {
  if (!snapshot || !snapshot.routes) return;
  for (const [rid, rLive] of Object.entries(snapshot.routes)) {
    const rt = routeById.get(rid);
    if (!rt || !rt.stops) continue;
    const compat = validateLiveRouteCompatibility(rt, rLive);
    const tm = snapshot.timings?.[rid];
    const tmCompat = tm ? validateLiveRouteCompatibility(rt, tm) : null;
    const conflict = tm ? hasLiveTimingRouteConflict(rLive, tm, Math.max(0, rt.stops.length - 1)) : false;

    if (!compat.ok || (tmCompat && !tmCompat.ok) || conflict) {
      rLive._incompatible = true;
      rLive._incompatibleReason = !compat.ok
        ? compat.reason
        : (conflict ? 'timings_routes_conflict' : tmCompat.reason);
      rLive._verified = false;
      rLive._nHops = 0;
      rLive._totalDur = 0;
      rLive._depList = [];
      continue;
    }
    rLive._incompatible = false;
    rLive._incompatibleReason = '';
    rLive._verified = compat.verified;
    const durs = rLive.durations || [];
    const dwells = rLive.dwells || [];
    const nHops = compat.nHops;
    let totalDur = 0;
    const stopArrOff = new Float64Array(rt.stops.length);
    const stopDepOff = new Float64Array(rt.stops.length);
    const dwell0 = dwells[0] || 0;
    stopArrOff[0] = -dwell0;
    stopDepOff[0] = 0;
    let tCursor = 0;
    for (let k = 0; k < nHops; k++) {
      const hop = durs[k] || 0;
      const dwNext = dwells[k + 1] || 0;
      totalDur += hop + dwNext;
      tCursor += hop;
      stopArrOff[k + 1] = tCursor;
      tCursor += dwNext;
      stopDepOff[k + 1] = tCursor;
    }
    rLive._nHops = nHops;
    rLive._totalDur = totalDur;
    rLive._dwell0 = dwell0;
    rLive._stopArrOff = stopArrOff;
    rLive._stopDepOff = stopDepOff;

    const depList = [];
    for (const grp of (rLive.departures || [])) {
      const dev = Number(grp.dev || 0);
      for (const rel of (grp.rels || [])) {
        depList.push({ t0: Number(rel) + dev, dev });
      }
    }
    depList.sort((a, b) => a.t0 - b.t0);
    // Keep every departure: near-simultaneous entries are ambiguous, not safely mergeable.
    rLive._depList = depList;
  }
}

export function getRouteTiming(rt, liveSnapshot = null) {
  if (!rt) return null;
  if (rt.id && liveSnapshot?.ok) {
    const tm = liveSnapshot.timings?.[rt.id];
    const lr = liveSnapshot.routes?.[rt.id];
    const expectedHops = Math.max(0, (rt.stops?.length || 0) - 1);

    // Unified L-08 check: never bypass an incompatible `routes[id]` via `timings[id]`,
    // and reject when `routes[id]` and `timings[id]` contradict each other!
    const lrBad = lr && (lr._incompatible || !validateLiveRouteCompatibility(rt, lr).ok);
    const tmBad = tm && !validateLiveRouteCompatibility(rt, tm).ok;
    const conflict = hasLiveTimingRouteConflict(lr, tm, expectedHops);

    if (!lrBad && !tmBad && !conflict) {
      if (tm && Array.isArray(tm.d) && tm.d.length > 0) {
        return { d: tm.d, w: (Array.isArray(tm.w) && tm.w.length > 0) ? tm.w : (rt.dwells || []), source: 'live' };
      }
      if (lr && Array.isArray(lr.durations) && lr.durations.length > 0) {
        return { d: lr.durations, w: (Array.isArray(lr.dwells) && lr.dwells.length > 0) ? lr.dwells : (rt.dwells || []), source: 'live' };
      }
    }
  }
  if (Array.isArray(rt.estDurs) && rt.estDurs.length > 0) {
    return { d: rt.estDurs, w: rt.dwells || [], source: 'est' };
  }
  return null;
}

export function getThroughDwellMs(fromRt, link, liveSnapshot = null) {
  const tm = getRouteTiming(fromRt, liveSnapshot);
  if (tm?.source === 'live' && Array.isArray(tm.w) && tm.w.length > 0) {
    const lastW = Number(tm.w[tm.w.length - 1] || 0);
    if (lastW > 0 && lastW <= 600_000) return lastW;
  }
  const dw = Number(link?.dwellMs || 0);
  return dw > 0 ? dw : 20_000;
}

export function getRouteSpanTimeMs(rt, startIdx = 0, endIdx = null, liveSnapshot = null) {
  const tm = getRouteTiming(rt, liveSnapshot);
  if (!tm || !Array.isArray(tm.d) || tm.d.length === 0) return null;
  const last = endIdx !== null ? Math.min(endIdx, tm.d.length) : tm.d.length;
  if (last <= startIdx) return 0;
  let total = 0;
  for (let i = startIdx; i < last; i++) {
    total += Number(tm.d[i] || 0);
    if (i > startIdx && tm.w && tm.w[i]) {
      total += Number(tm.w[i] || 0);
    }
  }
  return total;
}

export function sliceRoutePts(rt, i0, i1) {
  const s0 = rt.stops[i0], s1 = rt.stops[i1];
  if (s0 && s1 && Number.isFinite(s0.pi) && Number.isFinite(s1.pi) && s1.pi > s0.pi && rt.pts && rt.pts.length > s1.pi) {
    return rt.pts.slice(s0.pi, s1.pi + 1);
  }
  return rt.stops.slice(i0, i1 + 1).map((s) => [s.x, s.z]);
}

/** Find up to maxCount distinct departure times at stop sIdx with depMs >= minRelMs. */
export function findNextLiveDeps(rLive, sIdx, minRelMs, dtSinceFetch, maxCount = 1) {
  const deps = rLive?._depList;
  if (!deps || deps.length === 0 || !rLive._stopDepOff) return [];
  const off = rLive._stopDepOff[sIdx];
  if (!Number.isFinite(off)) return [];
  const minT0 = minRelMs + dtSinceFetch - off;
  let lo = 0, hi = deps.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (deps[mid].t0 < minT0) lo = mid + 1;
    else hi = mid;
  }
  const out = [];
  for (let i = lo; i < deps.length && out.length < maxCount; i++) {
    const d = deps[i];
    // Equal adjusted times on this route give identical connections. Keep all
    // trips in _depList, but spend only one search slot per exact timestamp.
    if (i > lo && d.t0 === deps[i - 1].t0) continue;
    out.push({
      depMs: d.t0 + off - dtSinceFetch,
      t0: d.t0,
      dev: d.dev,
    });
  }
  return out;
}

/** Match the exact same-vehicle continuation departure on toLive (sIdx = 0) after 種別変更. */
export function matchThroughLiveDep(toLive, expectedDepMs, dtSinceFetch, tolMs = 25_000, minDepMs = -Infinity) {
  const deps = toLive?._depList;
  if (!deps || deps.length === 0) return null;
  const targetT0 = expectedDepMs + dtSinceFetch;
  const minT0 = Number.isFinite(minDepMs) ? minDepMs + dtSinceFetch : -Infinity;
  const lowerT0 = Math.max(targetT0 - tolMs, minT0);
  const upperT0 = targetT0 + tolMs;
  if (lowerT0 > upperT0) return null;
  let lo = 0, hi = deps.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (deps[mid].t0 < lowerT0) lo = mid + 1;
    else hi = mid;
  }
  let best = null;
  let bestDiff = tolMs + 1;
  for (let i = lo; i < deps.length && deps[i].t0 <= upperT0; i++) {
    const diff = Math.abs(deps[i].t0 - targetT0);
    if (diff < bestDiff) {
      bestDiff = diff;
      best = deps[i];
    }
  }
  if (!best) return null;
  return {
    depMs: best.t0 - dtSinceFetch,
    t0: best.t0,
    dev: best.dev,
  };
}

/** Find shortest ordered subsequence [s0, s1, ..., sm] on a single MTR route. */
export function matchRouteSubsequence(rt, routeIdx, stationIds) {
  const stops = rt.stops || [];
  if (stops.length < 2 || stationIds.length < 2) return null;
  let best = null;
  for (let i0 = 0; i0 < stops.length; i0++) {
    if (stops[i0].sid !== stationIds[0]) continue;
    let cur = i0;
    let ok = true;
    const hitIdxs = [i0];
    for (let k = 1; k < stationIds.length; k++) {
      let found = -1;
      for (let j = cur + 1; j < stops.length; j++) {
        if (stops[j].sid === stationIds[k]) { found = j; break; }
      }
      if (found < 0) { ok = false; break; }
      cur = found;
      hitIdxs.push(cur);
    }
    if (!ok) continue;
    const dist = Math.max(0, (stops[cur].cumDist || 0) - (stops[i0].cumDist || 0));
    if (!best || dist < best.dist) {
      best = {
        routeIdx,
        route: rt,
        startIdx: i0,
        endIdx: cur,
        hitIdxs,
        dist,
        pts: sliceRoutePts(rt, i0, cur),
        stops: stops.slice(i0, cur + 1),
      };
    }
  }
  return best;
}

/** Find all direct single-route and same-train through-service (種別変更) chains matching stationIds. */
export function findDirectRoutes(ctx, stationIds) {
  const out = [];
  const seenSig = new Set();
  const rts = ctx?.routes || [];
  const stations = ctx?.stations || [];
  const throughOutByRouteIdx = ctx?.throughOutByRouteIdx || new Map();
  const liveSnapshot = ctx?.liveSnapshot || null;
  if (rts.length === 0 || stationIds.length < 2) return out;
  const targetLen = stationIds.length;

  function pushCand(legs, throughList) {
    const sig = legs.map((l) => `${l.routeIdx}:${l.startIdx}-${l.endIdx}`).join('|');
    if (seenSig.has(sig)) return;
    seenSig.add(sig);
    let dist = 0;
    let timeMs = 0;
    let hasAllTimes = true;
    let allLive = true;
    for (const lg of legs) {
      dist += lg.dist;
      const tm = getRouteTiming(lg.route, liveSnapshot);
      if (!tm || tm.source !== 'live') allLive = false;
      const lt = getRouteSpanTimeMs(lg.route, lg.startIdx, lg.endIdx, liveSnapshot);
      if (lt !== null) timeMs += lt;
      else hasAllTimes = false;
    }
    for (const th of throughList) {
      timeMs += th.dwellMs || 0;
    }
    out.push({
      legs,
      throughList,
      routeIdx: legs[0].routeIdx,
      route: legs[0].route,
      dist,
      timeMs: hasAllTimes ? timeMs : null,
      timingSource: allLive ? 'live' : 'est',
      isThroughChange: legs.length > 1,
    });
  }

  function dfs(rIdx, startIdx, wpIdx, legsAcc, throughAcc, usedRoutes) {
    const rt = rts[rIdx];
    const stops = rt.stops || [];
    if (stops.length < 2 || startIdx >= stops.length - 1) return;

    let curWp = wpIdx;
    for (let j = startIdx + 1; j < stops.length; j++) {
      if (stops[j].sid === stationIds[curWp + 1]) {
        curWp++;
        if (curWp === targetLen - 1) {
          const dist = Math.max(0, (stops[j].cumDist || 0) - (stops[startIdx].cumDist || 0));
          const leg = {
            routeIdx: rIdx,
            route: rt,
            startIdx,
            endIdx: j,
            dist,
            pts: sliceRoutePts(rt, startIdx, j),
            stops: stops.slice(startIdx, j + 1),
          };
          pushCand([...legsAcc, leg], throughAcc);
          return;
        }
      }
    }

    if (legsAcc.length < 2) {
      const links = throughOutByRouteIdx.get(rIdx) || [];
      if (links.length > 0) {
        const lastIdx = stops.length - 1;
        const dist = Math.max(0, (stops[lastIdx].cumDist || 0) - (stops[startIdx].cumDist || 0));
        const leg = {
          routeIdx: rIdx,
          route: rt,
          startIdx,
          endIdx: lastIdx,
          dist,
          pts: sliceRoutePts(rt, startIdx, lastIdx),
          stops: stops.slice(startIdx, lastIdx + 1),
        };
        const lastStop = stops[lastIdx];
        for (const lk of links) {
          if (usedRoutes.has(lk.toRIdx)) continue;
          const nextRt = rts[lk.toRIdx];
          if (!nextRt?.stops?.length) continue;
          const dwellMs = getThroughDwellMs(rt, lk, liveSnapshot);
          const nextUsed = new Set(usedRoutes);
          nextUsed.add(lk.toRIdx);
          dfs(
            lk.toRIdx,
            0,
            curWp,
            [...legsAcc, leg],
            [...throughAcc, {
              kind: 'through',
              sid: lk.stationId,
              station: stations[lk.stationId],
              fromRoute: rt,
              toRoute: nextRt,
              pt: [lastStop.x, lastStop.z],
              dwellMs,
            }],
            nextUsed
          );
        }
      }
    }
  }

  for (let rIdx = 0; rIdx < rts.length; rIdx++) {
    const stops = rts[rIdx].stops || [];
    for (let i0 = 0; i0 < stops.length - 1; i0++) {
      if (stops[i0].sid !== stationIds[0]) continue;
      dfs(rIdx, i0, 0, [], [], new Set([rIdx]));
    }
  }

  out.sort((a, b) => {
    const ta = a.timeMs ?? Infinity;
    const tb = b.timeMs ?? Infinity;
    if (ta !== tb) return ta - tb;
    if (Math.abs(a.dist - b.dist) > 1) return a.dist - b.dist;
    return a.legs.length - b.legs.length;
  });
  return out;
}

/**
 * Route-aware multi-waypoint Dijkstra over MTR routes using a binary MinHeap.
 * Supports optimize = 'dist' | 'time' and treats same-train service-type changes (種別変更) as 0-transfer rides.
 */
export function findRouteTransferPath(ctx, stationIds, optsOrOptimize = 'dist') {
  const opts = typeof optsOrOptimize === 'string' ? { optimize: optsOrOptimize } : (optsOrOptimize || {});
  const {
    optimize = 'dist',
    transferPenaltyMs = 60_000,
    transferPenaltyDist = 120,
    routePenaltyMap = null,
    bannedRoutes = null,
  } = opts;
  const rts = ctx?.routes || [];
  const stations = ctx?.stations || [];
  const throughOutByRouteIdx = ctx?.throughOutByRouteIdx || new Map();
  const liveSnapshot = ctx?.liveSnapshot || null;
  if (rts.length === 0 || stationIds.length < 2) return null;
  const m = stationIds.length - 1;
  const isTime = optimize === 'time';

  const stOcc = new Map();
  const routeTimings = new Array(rts.length);
  for (let rIdx = 0; rIdx < rts.length; rIdx++) {
    routeTimings[rIdx] = getRouteTiming(rts[rIdx], liveSnapshot);
    if (bannedRoutes && bannedRoutes.has(rIdx)) continue;
    const stops = rts[rIdx].stops || [];
    for (let sIdx = 0; sIdx < stops.length; sIdx++) {
      const sid = stops[sIdx].sid;
      if (sid === null || sid === undefined) continue;
      if (!stOcc.has(sid)) stOcc.set(sid, []);
      stOcc.get(sid).push({ rIdx, sIdx });
    }
  }

  const distCost = new Map();
  const prev = new Map();
  const visited = new Set();
  const pq = new MinHeap();
  const stateKey = (wp, r, s, ob) => `${wp}:${r}:${s}:${ob}`;

  for (const occ of (stOcc.get(stationIds[0]) || [])) {
    if (occ.sIdx >= (rts[occ.rIdx].stops?.length || 0) - 1) continue;
    const k = stateKey(0, occ.rIdx, occ.sIdx, 0);
    distCost.set(k, 0);
    pq.push([0, 0, 0, 0, 0, 0, 0, occ.rIdx, occ.sIdx, 0]);
  }

  let goalItem = null;
  while (pq.size > 0) {
    const item = pq.pop();
    const [cost, railDist, timeMs, transfers, throughCount, walkDist, wpIdx, rIdx, sIdx, onBoard] = item;
    const k = stateKey(wpIdx, rIdx, sIdx, onBoard);
    if (visited.has(k)) continue;
    visited.add(k);

    if (wpIdx === m && onBoard === 1) {
      goalItem = item;
      break;
    }

    const rt = rts[rIdx];
    const curStop = rt.stops[sIdx];
    const tm = routeTimings[rIdx];
    const rMul = routePenaltyMap?.get(rIdx) || 1.0;

    // 1. Advance along the same route
    if (sIdx + 1 < rt.stops.length) {
      const nextStop = rt.stops[sIdx + 1];
      const hopD = nextStop.trackDist || 0;
      const hopMs = (tm && Array.isArray(tm.d) && tm.d[sIdx] > 0)
        ? Number(tm.d[sIdx])
        : Math.round((hopD / 18.0) * 1000);
      const dwellMs = (onBoard === 1 && tm && Array.isArray(tm.w))
        ? Number(tm.w[sIdx] || 0)
        : 0;
      const stepMs = hopMs + dwellMs;
      const nextWp = (wpIdx < m && nextStop.sid === stationIds[wpIdx + 1]) ? wpIdx + 1 : wpIdx;
      const nk = stateKey(nextWp, rIdx, sIdx + 1, 1);
      const nCost = cost + (isTime ? stepMs * rMul : (hopD * rMul + stepMs * 1e-5));
      if (nCost < (distCost.get(nk) ?? Infinity)) {
        distCost.set(nk, nCost);
        prev.set(nk, { prevKey: k, type: 'ride', rIdx, fromStop: sIdx, toStop: sIdx + 1, hopD, hopMs, dwellMs });
        pq.push([nCost, railDist + hopD, timeMs + stepMs, transfers, throughCount, walkDist, nextWp, rIdx, sIdx + 1, 1]);
      }
    }

    // 2. Same-train through-service (種別変更) at terminus platform -> 0 transfers, 0 walk
    const throughTargetSet = new Set();
    if (onBoard === 1 && sIdx === rt.stops.length - 1) {
      for (const lk of (throughOutByRouteIdx.get(rIdx) || [])) {
        if (bannedRoutes && bannedRoutes.has(lk.toRIdx)) continue;
        throughTargetSet.add(lk.toRIdx);
        const dwellMs = getThroughDwellMs(rt, lk, liveSnapshot);
        const nk = stateKey(wpIdx, lk.toRIdx, 0, 0);
        const nCost = cost + (isTime ? dwellMs : (0.01 + dwellMs * 1e-5));
        if (nCost < (distCost.get(nk) ?? Infinity)) {
          distCost.set(nk, nCost);
          prev.set(nk, {
            prevKey: k,
            type: 'through',
            sid: lk.stationId,
            fromRIdx: rIdx,
            toRIdx: lk.toRIdx,
            pt: [curStop.x, curStop.z],
            dwellMs,
          });
          pq.push([nCost, railDist, timeMs + dwellMs, transfers, throughCount + 1, walkDist, wpIdx, lk.toRIdx, 0, 0]);
        }
      }
    }

    // 3. Transfer to another route serving the same station
    if (onBoard === 1 && curStop.sid !== null && curStop.sid !== undefined) {
      for (const occ of (stOcc.get(curStop.sid) || [])) {
        if (occ.rIdx === rIdx) continue;
        if (occ.sIdx >= (rts[occ.rIdx].stops?.length || 0) - 1) continue;
        if (occ.sIdx === 0 && throughTargetSet.has(occ.rIdx)) continue;
        const targetStop = rts[occ.rIdx].stops[occ.sIdx];
        const walk = Math.hypot(targetStop.x - curStop.x, targetStop.z - curStop.z);
        const walkTimeMs = Math.round((walk / WALK_SPEED_MPS) * 1000);
        const nk = stateKey(wpIdx, occ.rIdx, occ.sIdx, 0);
        const nCost = cost + (isTime ? (walkTimeMs + transferPenaltyMs) : (walk + transferPenaltyDist));
        if (nCost < (distCost.get(nk) ?? Infinity)) {
          distCost.set(nk, nCost);
          prev.set(nk, {
            prevKey: k,
            type: 'transfer',
            sid: curStop.sid,
            fromRIdx: rIdx,
            toRIdx: occ.rIdx,
            fromPt: [curStop.x, curStop.z],
            toPt: [targetStop.x, targetStop.z],
            walk,
            walkTimeMs,
          });
          pq.push([nCost, railDist, timeMs, transfers + 1, throughCount, walkDist + walk, wpIdx, occ.rIdx, occ.sIdx, 0]);
        }
      }
    }
  }

  if (!goalItem) return null;
  const [, totalRailDist, totalRideTimeMs, transfers, throughCount, totalWalkDist, gWp, gR, gS, gOb] = goalItem;

  const steps = [];
  let curK = stateKey(gWp, gR, gS, gOb);
  while (prev.has(curK)) {
    const p = prev.get(curK);
    steps.push(p);
    curK = p.prevKey;
  }
  steps.reverse();

  const legs = [];
  const connectors = [];
  let allLive = true;
  for (const st of steps) {
    if (st.type === 'ride') {
      const last = legs[legs.length - 1];
      if (last && last.routeIdx === st.rIdx && last.endIdx === st.fromStop) {
        last.endIdx = st.toStop;
        last.dist += st.hopD;
      } else {
        const tm = routeTimings[st.rIdx];
        if (!tm || tm.source !== 'live') allLive = false;
        legs.push({
          routeIdx: st.rIdx,
          route: rts[st.rIdx],
          startIdx: st.fromStop,
          endIdx: st.toStop,
          dist: st.hopD,
        });
      }
    } else if (st.type === 'through') {
      connectors.push({
        kind: 'through',
        sid: st.sid,
        station: stations[st.sid],
        fromRoute: rts[st.fromRIdx],
        toRoute: rts[st.toRIdx],
        pt: st.pt,
        dwellMs: st.dwellMs,
      });
    } else if (st.type === 'transfer') {
      connectors.push({
        kind: 'transfer',
        sid: st.sid,
        station: stations[st.sid],
        fromRoute: rts[st.fromRIdx],
        toRoute: rts[st.toRIdx],
        fromPt: st.fromPt,
        toPt: st.toPt,
        walk: st.walk,
        walkTimeMs: st.walkTimeMs,
      });
    }
  }

  const seenR = new Set();
  for (const leg of legs) {
    if (seenR.has(leg.routeIdx)) return null;
    seenR.add(leg.routeIdx);
    leg.pts = sliceRoutePts(leg.route, leg.startIdx, leg.endIdx);
    leg.stops = leg.route.stops.slice(leg.startIdx, leg.endIdx + 1);
  }
  const routeSig = legs.map((l) => `${l.routeIdx}:${l.startIdx}-${l.endIdx}`).join('|');
  const stopSeqSig = legs.map((l) => l.stops.map((s) => s.sid).join(',')).join('|');
  const walkTotalMs = Math.round((totalWalkDist / WALK_SPEED_MPS) * 1000);
  const estTotalMs = totalRideTimeMs + walkTotalMs + transfers * 60_000;
  return {
    totalRailDist,
    totalRideTimeMs,
    estTotalMs,
    timingSource: allLive ? 'live' : 'est',
    transfers,
    throughCount,
    totalWalkDist,
    legs,
    connectors,
    routeSig,
    stopSeqSig,
  };
}

/**
 * Heuristic multi-route candidate planner (not an exhaustive k-shortest enumerator):
 * Generates diverse, non-dominated alternatives (fastest, fewest transfers / through-service, shortest, alt lines).
 */
export function findMultiRouteCandidates(ctx, stationIds, sortMode = 'fastest', maxCands = 5) {
  const byKey = new Map();
  function add(res) {
    if (!res || !res.legs || res.legs.length === 0) return;
    const key = `${res.transfers}|${res.throughCount}|${res.stopSeqSig}`;
    const ex = byKey.get(key);
    if (!ex || res.estTotalMs < ex.estTotalMs || (res.estTotalMs === ex.estTotalMs && res.totalRailDist < ex.totalRailDist)) {
      byKey.set(key, res);
    }
  }

  add(findRouteTransferPath(ctx, stationIds, { optimize: 'time', transferPenaltyMs: 60_000 }));
  add(findRouteTransferPath(ctx, stationIds, { optimize: 'time', transferPenaltyMs: 240_000 }));
  add(findRouteTransferPath(ctx, stationIds, { optimize: 'time', transferPenaltyMs: 900_000 }));
  add(findRouteTransferPath(ctx, stationIds, { optimize: 'dist', transferPenaltyDist: 120 }));
  add(findRouteTransferPath(ctx, stationIds, { optimize: 'dist', transferPenaltyDist: 1200 }));

  const seeds = [...byKey.values()];
  for (const seed of seeds) {
    for (const lg of seed.legs) {
      const ban = new Set([lg.routeIdx]);
      add(findRouteTransferPath(ctx, stationIds, { optimize: 'time', transferPenaltyMs: 60_000, bannedRoutes: ban }));
      add(findRouteTransferPath(ctx, stationIds, { optimize: 'time', transferPenaltyMs: 900_000, bannedRoutes: ban }));
    }
  }

  const pen = new Map();
  for (let round = 0; round < 3; round++) {
    for (const c of byKey.values()) {
      for (const lg of c.legs) pen.set(lg.routeIdx, (pen.get(lg.routeIdx) || 1.0) * 1.45);
    }
    add(findRouteTransferPath(ctx, stationIds, { optimize: 'time', transferPenaltyMs: 60_000, routePenaltyMap: pen }));
  }

  let list = [...byKey.values()];
  if (list.length === 0) return [];

  const minEst = Math.min(...list.map((c) => c.estTotalMs));
  const minDist = Math.min(...list.map((c) => c.totalRailDist));
  const minTr = Math.min(...list.map((c) => c.transfers));

  list = list.filter((c) => {
    if (c.transfers > minTr && c.estTotalMs > minEst * 1.85 && c.totalRailDist > minDist + 100) return false;
    for (const o of list) {
      if (o === c) continue;
      if (o.transfers < c.transfers && o.estTotalMs <= c.estTotalMs && o.totalRailDist <= c.totalRailDist + 120) {
        return false;
      }
    }
    return true;
  });

  const cmpFast = (a, b) => a.estTotalMs - b.estTotalMs || a.transfers - b.transfers || a.totalRailDist - b.totalRailDist;
  const cmpEasy = (a, b) => a.transfers - b.transfers || a.estTotalMs - b.estTotalMs || a.totalRailDist - b.totalRailDist;
  const cmpShort = (a, b) => a.totalRailDist - b.totalRailDist || a.estTotalMs - b.estTotalMs || a.transfers - b.transfers;

  const byFast = [...list].sort(cmpFast);
  const byEasy = [...list].sort(cmpEasy);
  const byShort = [...list].sort(cmpShort);

  const picked = [];
  const pickedSet = new Set();
  const pickOne = (cand) => {
    if (cand && !pickedSet.has(cand)) {
      pickedSet.add(cand);
      picked.push(cand);
    }
  };
  pickOne(byFast[0]);
  pickOne(byEasy[0]);
  if (byShort[0] && byShort[0].totalRailDist + 120 < byFast[0].totalRailDist) pickOne(byShort[0]);

  const primaryList = sortMode === 'fewest' ? byEasy : (sortMode === 'auto' ? byShort : byFast);
  for (const c of primaryList) {
    if (picked.length >= maxCands) break;
    pickOne(c);
  }

  const finalCmp = sortMode === 'fewest' ? cmpEasy : (sortMode === 'auto' ? cmpShort : cmpFast);
  picked.sort(finalCmp);

  const pMinEst = Math.min(...picked.map((c) => c.estTotalMs));
  const pMinTr = Math.min(...picked.map((c) => c.transfers));
  const pMinDist = Math.min(...picked.map((c) => c.totalRailDist));
  const pMaxDist = Math.max(...picked.map((c) => c.totalRailDist));
  const hasDistSpread = (pMaxDist - pMinDist) >= 100;
  const easiestBestEst = Math.min(...picked.filter((c) => c.transfers === pMinTr).map((c) => c.estTotalMs));

  for (const c of picked) {
    c.badges = [];
    if (c.estTotalMs <= pMinEst + 5000) c.badges.push({ cls: 'm-pill-fast', label: '早' });
    if (c.transfers === pMinTr && (pMinTr === 0 || c.estTotalMs <= easiestBestEst + 15000)) {
      c.badges.push({ cls: 'm-pill-easy', label: '楽' });
    }
    if (hasDistSpread && c.totalRailDist <= pMinDist + 40) {
      c.badges.push({ cls: 'm-pill-short', label: '短' });
    }
    if (c.transfers === 0 && c.throughCount > 0) {
      c.badges.push({ cls: 'm-pill-through', label: '種別変更' });
    }
  }
  return picked;
}

/**
 * Evaluate a static/direct candidate against real-time MTR4 departure schedules,
 * matching same-vehicle service-type change (種別変更) blocks accurately.
 */
export function evaluateCandidateRealtime(ctx, cand, nowEpochMs, dtSinceFetch, minStartRelMs = 0) {
  const liveSnapshot = ctx?.liveSnapshot;
  if (!cand?.legs?.length || !liveSnapshot?.routes) return null;
  const legs = cand.legs;
  const conns = cand.connectors || cand.throughList || [];

  const blocks = [];
  let curBlock = { legIdxs: [0], throughConns: [] };
  for (let i = 0; i < conns.length; i++) {
    if (conns[i].kind === 'through') {
      curBlock.legIdxs.push(i + 1);
      curBlock.throughConns.push(conns[i]);
    } else {
      blocks.push({ ...curBlock, exitTransfer: conns[i] });
      curBlock = { legIdxs: [i + 1], throughConns: [] };
    }
  }
  blocks.push({ ...curBlock, exitTransfer: null });

  const liveLegs = new Array(legs.length);
  const liveConns = new Array(conns.length);
  let tReady = minStartRelMs;
  let totalWaitMs = 0;
  let totalRideMs = 0;
  let totalThroughDwellMs = 0;
  let firstDepMs = null;
  let lastArrMs = null;

  for (let bi = 0; bi < blocks.length; bi++) {
    const blk = blocks[bi];
    const firstLegIdx = blk.legIdxs[0];
    const firstLeg = legs[firstLegIdx];
    const firstRLive = liveSnapshot.routes[firstLeg.route.id];
    if (!firstRLive?._depList?.length || !firstRLive._stopArrOff) return null;

    const maxTry = blk.legIdxs.length > 1 ? 8 : 1;
    const depCands = findNextLiveDeps(firstRLive, firstLeg.startIdx, tReady, dtSinceFetch, maxTry);
    if (depCands.length === 0) return null;

    let matchedBlock = null;
    for (const d0 of depCands) {
      const blkLegRes = [];
      const blkThRes = [];
      let curDep = d0;
      let ok = true;

      for (let k = 0; k < blk.legIdxs.length; k++) {
        const li = blk.legIdxs[k];
        const lg = legs[li];
        const rLive = liveSnapshot.routes[lg.route.id];
        if (!rLive?._stopArrOff || !rLive._stopDepOff) { ok = false; break; }
        const depOff = rLive._stopDepOff[lg.startIdx];
        const arrOff = rLive._stopArrOff[lg.endIdx];
        if (!Number.isFinite(depOff) || !Number.isFinite(arrOff)) { ok = false; break; }
        const depMs = curDep.depMs;
        const arrMs = depMs + (arrOff - depOff);
        const stopClocksMs = [];
        for (let s = lg.startIdx; s <= lg.endIdx; s++) {
          const off = (s === lg.startIdx) ? rLive._stopDepOff[s] : rLive._stopArrOff[s];
          stopClocksMs.push(nowEpochMs + depMs + (off - depOff));
        }
        blkLegRes.push({
          li,
          depMs,
          arrMs,
          depEpoch: nowEpochMs + depMs,
          arrEpoch: nowEpochMs + arrMs,
          devSec: Math.round((curDep.dev || 0) / 1000),
          stopClocksMs,
          t0: curDep.t0,
        });

        if (k < blk.throughConns.length) {
          const nextLg = legs[blk.legIdxs[k + 1]];
          const nextRLive = liveSnapshot.routes[nextLg.route.id];
          if (!nextRLive?._depList?.length) { ok = false; break; }
          const endIdx = lg.route.stops.length - 1;
          const arrAtEndMs = depMs + (rLive._stopArrOff[endIdx] - depOff);
          const expectedNextDepMs = depMs + (rLive._stopDepOff[endIdx] - depOff);
          const nextDep = matchThroughLiveDep(nextRLive, expectedNextDepMs, dtSinceFetch, 25_000, arrAtEndMs);
          if (!nextDep) { ok = false; break; }
          blkThRes.push({
            connIdx: li,
            arrMs: arrAtEndMs,
            depMs: nextDep.depMs,
            dwellMs: Math.max(0, nextDep.depMs - arrAtEndMs),
            arrEpoch: nowEpochMs + arrAtEndMs,
            depEpoch: nowEpochMs + nextDep.depMs,
          });
          curDep = nextDep;
        }
      }

      if (ok) {
        matchedBlock = { blkLegRes, blkThRes };
        break;
      }
    }

    if (!matchedBlock) return null;

    if (bi === 0) {
      firstDepMs = matchedBlock.blkLegRes[0].depMs;
    } else {
      const prevBlk = blocks[bi - 1];
      const tr = prevBlk.exitTransfer;
      const trIdx = prevBlk.legIdxs[prevBlk.legIdxs.length - 1];
      const prevArr = liveLegs[trIdx].live.arrMs;
      const walkMs = Math.round(((tr.walk || 0) / WALK_SPEED_MPS) * 1000);
      const nextDep = matchedBlock.blkLegRes[0].depMs;
      const waitMs = Math.max(0, nextDep - prevArr - walkMs);
      totalWaitMs += waitMs;
      liveConns[trIdx] = {
        ...tr,
        live: {
          arrMs: prevArr,
          depMs: nextDep,
          walkMs,
          waitMs,
          arrEpoch: nowEpochMs + prevArr,
          depEpoch: nowEpochMs + nextDep,
        },
      };
    }

    for (const lr of matchedBlock.blkLegRes) {
      totalRideMs += Math.max(0, lr.arrMs - lr.depMs);
      liveLegs[lr.li] = { ...legs[lr.li], live: lr };
      lastArrMs = lr.arrMs;
    }
    for (const th of matchedBlock.blkThRes) {
      totalThroughDwellMs += th.dwellMs;
      liveConns[th.connIdx] = { ...conns[th.connIdx], dwellMs: th.dwellMs, live: th };
    }

    if (blk.exitTransfer) {
      const walkMs = Math.round(((blk.exitTransfer.walk || 0) / WALK_SPEED_MPS) * 1000);
      tReady = lastArrMs + walkMs + TRANSFER_MIN_BUFFER_MS;
    }
  }

  const initialWaitMs = Math.max(0, firstDepMs || 0);
  const doorToDoorMs = Math.max(0, (lastArrMs || 0) - (firstDepMs || 0));
  const totalFromNowMs = Math.max(0, lastArrMs || 0);
  const depSig = liveLegs.map((l) => `${l.routeIdx}:${Math.round((l.live.depMs || 0) / 15000)}`).join('|');

  return {
    ...cand,
    legs: liveLegs,
    connectors: liveConns,
    throughList: liveConns,
    totalRideTimeMs: totalRideMs + totalThroughDwellMs,
    estTotalMs: totalFromNowMs,
    timingSource: 'live',
    live: {
      nowEpochMs,
      firstDepMs,
      lastArrMs,
      firstDepEpoch: nowEpochMs + firstDepMs,
      lastArrEpoch: nowEpochMs + lastArrMs,
      initialWaitMs,
      transferWaitMs: totalWaitMs,
      doorToDoorMs,
      totalFromNowMs,
      depSig,
    },
  };
}

/**
 * Time-dependent real-time Dijkstra over actual MTR4 departures using a binary MinHeap.
 * Finds earliest-arriving routes right now, including same-vehicle through-service matching (種別変更).
 */
export function findRealtimeTransferPath(ctx, stationIds, opts = {}) {
  const rts = ctx?.routes || [];
  const stations = ctx?.stations || [];
  const throughOutByRouteIdx = ctx?.throughOutByRouteIdx || new Map();
  const liveSnapshot = ctx?.liveSnapshot;
  if (rts.length === 0 || stationIds.length < 2 || !liveSnapshot?.routes) return null;
  const {
    nowEpochMs = Date.now(),
    dtSinceFetch = 0,
    transferSoftPenaltyMs = 0,
    bannedRoutes = null,
    minStartRelMs = 0,
  } = opts;

  const m = stationIds.length - 1;

  const stOcc = new Map();
  for (let rIdx = 0; rIdx < rts.length; rIdx++) {
    if (bannedRoutes && bannedRoutes.has(rIdx)) continue;
    const rt = rts[rIdx];
    const rLive = liveSnapshot.routes[rt.id];
    if (!rLive?._depList?.length || !rLive._stopArrOff) continue;
    const stops = rt.stops || [];
    for (let sIdx = 0; sIdx < stops.length - 1; sIdx++) {
      const sid = stops[sIdx].sid;
      if (sid === null || sid === undefined) continue;
      if (!stOcc.has(sid)) stOcc.set(sid, []);
      stOcc.get(sid).push({ rIdx, sIdx });
    }
  }

  const bestCost = new Map();
  const prev = new Map();
  const visited = new Set();
  const stateKey = (wp, sid) => `${wp}:${sid}`;
  const pq = new MinHeap();
  const startSt = stations[stationIds[0]];
  const startK = stateKey(0, stationIds[0]);
  bestCost.set(startK, minStartRelMs);
  pq.push([minStartRelMs, minStartRelMs, 0, 0, 0, 0, 0, stationIds[0], startSt ? [startSt.cx, startSt.cz] : null]);

  let goalItem = null;
  while (pq.size > 0) {
    const item = pq.pop();
    const [, curTimeMs, transfers, throughCount, railDist, walkDist, wpIdx, sid, lastPt] = item;
    const k = stateKey(wpIdx, sid);
    if (visited.has(k)) continue;
    visited.add(k);

    if (wpIdx === m) {
      goalItem = item;
      break;
    }

    const isStart = (k === startK);
    const occs = stOcc.get(sid) || [];
    for (const occ of occs) {
      const rt = rts[occ.rIdx];
      const rLive = liveSnapshot.routes[rt.id];
      const boardStop = rt.stops[occ.sIdx];
      const walk = (!isStart && lastPt) ? Math.hypot(boardStop.x - lastPt[0], boardStop.z - lastPt[1]) : 0;
      const walkMs = isStart ? 0 : Math.round((walk / WALK_SPEED_MPS) * 1000);
      const tReady = isStart ? curTimeMs : (curTimeMs + walkMs + TRANSFER_MIN_BUFFER_MS);
      const newTr = isStart ? 0 : (transfers + 1);

      // 1. Single-route ride edge
      const nextDeps = findNextLiveDeps(rLive, occ.sIdx, tReady, dtSinceFetch, 1);
      if (nextDeps.length === 0) continue;
      const dep = nextDeps[0];
      const depOff = rLive._stopDepOff[occ.sIdx];
      let runWp = wpIdx;
      for (let s1 = occ.sIdx + 1; s1 < rt.stops.length; s1++) {
        const dst = rt.stops[s1];
        if (runWp < m && dst.sid === stationIds[runWp + 1]) runWp++;
        if (dst.sid === null || dst.sid === undefined) continue;
        const arrOff = rLive._stopArrOff[s1];
        if (!Number.isFinite(arrOff)) continue;
        const arrMs = dep.depMs + (arrOff - depOff);
        const legDist = Math.max(0, (dst.cumDist || 0) - (boardStop.cumDist || 0));
        const nk = stateKey(runWp, dst.sid);
        const nCost = arrMs + newTr * transferSoftPenaltyMs + (isStart ? 0 : 1);
        if (nCost < (bestCost.get(nk) ?? Infinity)) {
          bestCost.set(nk, nCost);
          prev.set(nk, {
            prevKey: k,
            isStart,
            walk,
            walkMs,
            fromPt: lastPt,
            toPt: [boardStop.x, boardStop.z],
            boardSid: sid,
            legsSpec: [{ routeIdx: occ.rIdx, startIdx: occ.sIdx, endIdx: s1, dist: legDist }],
            throughSpecs: [],
          });
          pq.push([nCost, arrMs, newTr, throughCount, railDist + legDist, walkDist + walk, runWp, dst.sid, [dst.x, dst.z]]);
        }
      }

      // 2. Same-train through-service edge (種別変更)
      const thLinks = throughOutByRouteIdx.get(occ.rIdx) || [];
      if (thLinks.length > 0) {
        const lastIdx = rt.stops.length - 1;
        const leg1Dist = Math.max(0, (rt.stops[lastIdx].cumDist || 0) - (boardStop.cumDist || 0));
        const endDepOff = rLive._stopDepOff[lastIdx];
        const candDeps = findNextLiveDeps(rLive, occ.sIdx, tReady, dtSinceFetch, 6);
        let wpAfterLeg1 = wpIdx;
        for (let s = occ.sIdx + 1; s <= lastIdx; s++) {
          if (wpAfterLeg1 < m && rt.stops[s].sid === stationIds[wpAfterLeg1 + 1]) wpAfterLeg1++;
        }
        for (const lk of thLinks) {
          if (bannedRoutes && bannedRoutes.has(lk.toRIdx)) continue;
          const nextRt = rts[lk.toRIdx];
          const nextLive = liveSnapshot.routes[nextRt.id];
          if (!nextLive?._depList?.length || !nextLive._stopArrOff) continue;
          let matched = null;
          for (const cd of candDeps) {
            const expectedNextDep = cd.depMs + (endDepOff - depOff);
            const arrAtLast = cd.depMs + (rLive._stopArrOff[lastIdx] - depOff);
            const nd = matchThroughLiveDep(nextLive, expectedNextDep, dtSinceFetch, 25_000, arrAtLast);
            if (nd) { matched = { cd, nd }; break; }
          }
          if (!matched) continue;
          let runWp2 = wpAfterLeg1;
          for (let s2 = 1; s2 < nextRt.stops.length; s2++) {
            const dst2 = nextRt.stops[s2];
            if (runWp2 < m && dst2.sid === stationIds[runWp2 + 1]) runWp2++;
            if (dst2.sid === null || dst2.sid === undefined) continue;
            const arrOff2 = nextLive._stopArrOff[s2];
            if (!Number.isFinite(arrOff2)) continue;
            const arrMs2 = matched.nd.depMs + (arrOff2 - nextLive._stopDepOff[0]);
            const leg2Dist = Math.max(0, (dst2.cumDist || 0) - (nextRt.stops[0].cumDist || 0));
            const nk = stateKey(runWp2, dst2.sid);
            const nCost = arrMs2 + newTr * transferSoftPenaltyMs + (isStart ? 0 : 1);
            if (nCost < (bestCost.get(nk) ?? Infinity)) {
              bestCost.set(nk, nCost);
              const lastStop = rt.stops[lastIdx];
              prev.set(nk, {
                prevKey: k,
                isStart,
                walk,
                walkMs,
                fromPt: lastPt,
                toPt: [boardStop.x, boardStop.z],
                boardSid: sid,
                legsSpec: [
                  { routeIdx: occ.rIdx, startIdx: occ.sIdx, endIdx: lastIdx, dist: leg1Dist },
                  { routeIdx: lk.toRIdx, startIdx: 0, endIdx: s2, dist: leg2Dist },
                ],
                throughSpecs: [{
                  kind: 'through',
                  sid: lk.stationId,
                  station: stations[lk.stationId],
                  fromRoute: rt,
                  toRoute: nextRt,
                  pt: [lastStop.x, lastStop.z],
                  dwellMs: Math.max(0, matched.nd.depMs - (matched.cd.depMs + (rLive._stopArrOff[lastIdx] - depOff))),
                }],
              });
              pq.push([nCost, arrMs2, newTr, throughCount + 1, railDist + leg1Dist + leg2Dist, walkDist + walk, runWp2, dst2.sid, [dst2.x, dst2.z]]);
            }
          }
        }
      }
    }
  }

  if (!goalItem) return null;
  const [, , transfers, throughCount, totalRailDist, totalWalkDist, gWp, gSid] = goalItem;

  const hopBlocks = [];
  let ck = stateKey(gWp, gSid);
  while (prev.has(ck)) {
    const p = prev.get(ck);
    hopBlocks.push(p);
    ck = p.prevKey;
  }
  hopBlocks.reverse();

  const legs = [];
  const connectors = [];
  const seenRoute = new Set();
  for (let bi = 0; bi < hopBlocks.length; bi++) {
    const hb = hopBlocks[bi];
    if (bi > 0) {
      const prevLeg = legs[legs.length - 1];
      const nextRt = rts[hb.legsSpec[0].routeIdx];
      connectors.push({
        kind: 'transfer',
        sid: hb.boardSid,
        station: stations[hb.boardSid],
        fromRoute: prevLeg.route,
        toRoute: nextRt,
        fromPt: hb.fromPt,
        toPt: hb.toPt,
        walk: hb.walk,
        walkTimeMs: hb.walkMs,
      });
    }
    for (let li = 0; li < hb.legsSpec.length; li++) {
      const ls = hb.legsSpec[li];
      if (seenRoute.has(ls.routeIdx)) return null;
      seenRoute.add(ls.routeIdx);
      const rt = rts[ls.routeIdx];
      legs.push({
        routeIdx: ls.routeIdx,
        route: rt,
        startIdx: ls.startIdx,
        endIdx: ls.endIdx,
        dist: ls.dist,
        pts: sliceRoutePts(rt, ls.startIdx, ls.endIdx),
        stops: rt.stops.slice(ls.startIdx, ls.endIdx + 1),
      });
      if (li < hb.throughSpecs.length) {
        connectors.push(hb.throughSpecs[li]);
      }
    }
  }

  const baseCand = {
    totalRailDist,
    transfers,
    throughCount,
    totalWalkDist,
    legs,
    connectors,
    routeSig: legs.map((l) => `${l.routeIdx}:${l.startIdx}-${l.endIdx}`).join('|'),
    stopSeqSig: legs.map((l) => l.stops.map((s) => s.sid).join(',')).join('|'),
  };
  return evaluateCandidateRealtime(ctx, baseCand, nowEpochMs, dtSinceFetch, minStartRelMs);
}

/**
 * Combined heuristic real-time multi-route candidate planner:
 * Blends live time-dependent Dijkstra with real-schedule evaluation of diverse static corridors.
 */
export function findMultiRealtimeCandidates(ctx, stationIds, opts = {}) {
  const {
    sortMode = 'fastest',
    maxCands = 5,
    nowEpochMs = Date.now(),
    dtSinceFetch = 0,
  } = opts;
  if (!ctx?.liveSnapshot?.routes) return [];

  const byKey = new Map();
  function add(rtCand) {
    if (!rtCand?.live || !rtCand.legs?.length) return;
    const key = `${rtCand.transfers}|${rtCand.throughCount}|${rtCand.stopSeqSig}|${Math.round(rtCand.live.firstDepMs / 20000)}`;
    const ex = byKey.get(key);
    if (!ex || rtCand.live.totalFromNowMs < ex.live.totalFromNowMs) {
      byKey.set(key, rtCand);
    }
  }

  const rtFast = findRealtimeTransferPath(ctx, stationIds, { nowEpochMs, dtSinceFetch, transferSoftPenaltyMs: 0 });
  add(rtFast);
  add(findRealtimeTransferPath(ctx, stationIds, { nowEpochMs, dtSinceFetch, transferSoftPenaltyMs: 120_000 }));
  add(findRealtimeTransferPath(ctx, stationIds, { nowEpochMs, dtSinceFetch, transferSoftPenaltyMs: 1_800_000 }));

  const rtSeeds = [...byKey.values()];
  for (const seed of rtSeeds) {
    for (const lg of seed.legs) {
      const ban = new Set([lg.routeIdx]);
      add(findRealtimeTransferPath(ctx, stationIds, { nowEpochMs, dtSinceFetch, transferSoftPenaltyMs: 0, bannedRoutes: ban }));
      add(findRealtimeTransferPath(ctx, stationIds, { nowEpochMs, dtSinceFetch, transferSoftPenaltyMs: 1_800_000, bannedRoutes: ban }));
    }
  }

  const staticCands = findMultiRouteCandidates(ctx, stationIds, sortMode, 8);
  for (const sc of staticCands) {
    add(evaluateCandidateRealtime(ctx, sc, nowEpochMs, dtSinceFetch, 0));
  }
  const directCands = findDirectRoutes(ctx, stationIds).slice(0, 4);
  for (const dc of directCands) {
    const wrapped = {
      totalRailDist: dc.dist,
      transfers: 0,
      throughCount: dc.throughList.length,
      totalWalkDist: 0,
      legs: dc.legs,
      connectors: dc.throughList,
      routeSig: dc.legs.map((l) => `${l.routeIdx}:${l.startIdx}-${l.endIdx}`).join('|'),
      stopSeqSig: dc.legs.map((l) => l.stops.map((s) => s.sid).join(',')).join('|'),
    };
    add(evaluateCandidateRealtime(ctx, wrapped, nowEpochMs, dtSinceFetch, 0));
  }

  const byStopSeq = new Map();
  for (const c of byKey.values()) {
    const sk = `${c.transfers}|${c.throughCount}|${c.stopSeqSig}`;
    const ex = byStopSeq.get(sk);
    if (!ex || c.live.totalFromNowMs < ex.live.totalFromNowMs) {
      byStopSeq.set(sk, c);
    }
  }

  let list = [...byStopSeq.values()];
  if (list.length === 0) return [];

  const minArr = Math.min(...list.map((c) => c.live.totalFromNowMs));
  const minDist = Math.min(...list.map((c) => c.totalRailDist));
  const minTr = Math.min(...list.map((c) => c.transfers));

  list = list.filter((c) => {
    if (c.transfers > minTr && c.live.totalFromNowMs > minArr + 1_200_000 && c.totalRailDist > minDist + 120) return false;
    for (const o of list) {
      if (o === c) continue;
      if (o.transfers < c.transfers && o.live.totalFromNowMs <= c.live.totalFromNowMs && o.live.doorToDoorMs <= c.live.doorToDoorMs + 30_000 && o.totalRailDist <= c.totalRailDist + 120) {
        return false;
      }
    }
    return true;
  });

  const cmpFast = (a, b) => a.live.totalFromNowMs - b.live.totalFromNowMs || a.transfers - b.transfers || a.live.doorToDoorMs - b.live.doorToDoorMs;
  const cmpEasy = (a, b) => a.transfers - b.transfers || a.live.totalFromNowMs - b.live.totalFromNowMs || a.totalRailDist - b.totalRailDist;
  const cmpShort = (a, b) => a.totalRailDist - b.totalRailDist || a.live.totalFromNowMs - b.live.totalFromNowMs || a.transfers - b.transfers;

  const byFast = [...list].sort(cmpFast);
  const byEasy = [...list].sort(cmpEasy);
  const byShort = [...list].sort(cmpShort);

  const picked = [];
  const pickedSet = new Set();
  const pickOne = (cand) => {
    if (cand && !pickedSet.has(cand)) {
      pickedSet.add(cand);
      picked.push(cand);
    }
  };
  pickOne(byFast[0]);
  pickOne(byEasy[0]);
  if (byShort[0] && byShort[0].totalRailDist + 120 < byFast[0].totalRailDist) pickOne(byShort[0]);

  const primary = sortMode === 'fewest' ? byEasy : (sortMode === 'auto' ? byShort : byFast);
  for (const c of primary) {
    if (picked.length >= maxCands) break;
    pickOne(c);
  }

  const finalCmp = sortMode === 'fewest' ? cmpEasy : (sortMode === 'auto' ? cmpShort : cmpFast);
  picked.sort(finalCmp);

  const pMinArr = Math.min(...picked.map((c) => c.live.totalFromNowMs));
  const pMinTr = Math.min(...picked.map((c) => c.transfers));
  const pMinDist = Math.min(...picked.map((c) => c.totalRailDist));
  const pMaxDist = Math.max(...picked.map((c) => c.totalRailDist));
  const hasDistSpread = (pMaxDist - pMinDist) >= 100;
  const easyBestArr = Math.min(...picked.filter((c) => c.transfers === pMinTr).map((c) => c.live.totalFromNowMs));

  for (const c of picked) {
    c.badges = [];
    if (c.live.totalFromNowMs <= pMinArr + 5000) c.badges.push({ cls: 'm-pill-fast', label: '早着' });
    if (c.transfers === pMinTr && (pMinTr === 0 || c.live.totalFromNowMs <= easyBestArr + 20_000)) {
      c.badges.push({ cls: 'm-pill-easy', label: '楽' });
    }
    if (hasDistSpread && c.totalRailDist <= pMinDist + 40) {
      c.badges.push({ cls: 'm-pill-short', label: '短' });
    }
    if (c.transfers === 0 && c.throughCount > 0) {
      c.badges.push({ cls: 'm-pill-through', label: '種別変更' });
    }
  }
  return picked;
}
