/**
 * rail-map Live & Overlay Client SDK (`/sdk/live.js`)
 *
 * Zero-dependency ES module served on the same origin and auth boundary as `/sites/<company>/`.
 * Company static sites can import this directly:
 *   import { startLivePolling, summarizeLines, getStationDepartures, buildMapUrl } from '/sdk/live.js';
 */

export const SDK_VERSION = '1.2.1';
export const SDK_MAJOR = 1;
const LIVE_STALE_MS = 95_000;
const MAX_FUTURE_SKEW_MS = 10_000;
const DEFAULT_FETCH_TIMEOUT_MS = 8_000;

let cachedOverlay = null;
let inflightOverlay = null;
let cachedNetwork = null;
let inflightNetwork = null;

function createTimeoutController(timeoutMs, parentSignal) {
  const ctrl = new AbortController();
  let timer = null;
  const onParentAbort = () => ctrl.abort(parentSignal?.reason);
  if (parentSignal) {
    if (parentSignal.aborted) {
      ctrl.abort(parentSignal.reason);
    } else {
      parentSignal.addEventListener('abort', onParentAbort, { once: true });
    }
  }
  if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
    timer = setTimeout(() => ctrl.abort(new Error('timeout')), timeoutMs);
  }
  const cleanup = () => {
    if (timer !== null) clearTimeout(timer);
    if (parentSignal) parentSignal.removeEventListener('abort', onParentAbort);
  };
  return { signal: ctrl.signal, cleanup };
}

/** Format a platform name into Japanese track label (e.g. "3" -> "3番線", "引上げ線" -> "引上げ線"). */
export function fmtPlatform(pf) {
  const s = String(pf || '').trim();
  if (!s) return '';
  if (/(番線|線|ホーム|本)$/.test(s)) return s;
  return `${s}番線`;
}

/** Format epoch ms as HH:MM or HH:MM:SS. */
export function fmtClock(epochMs, withSec = false) {
  if (!Number.isFinite(epochMs)) return '';
  const d = new Date(epochMs);
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  if (!withSec) return `${hh}:${mm}`;
  const ss = String(d.getSeconds()).padStart(2, '0');
  return `${hh}:${mm}:${ss}`;
}

/** Format delay seconds in Japanese (e.g. 90 -> "約1分30秒"). */
export function fmtDelay(sec) {
  const s = Math.max(0, Math.round(Number(sec) || 0));
  if (s < 60) return `約${s}秒`;
  const m = Math.floor(s / 60);
  const rem = s % 60;
  return rem >= 15 ? `約${m}分${rem}秒` : `約${m}分`;
}

/** Format countdown to departure in Japanese. */
export function fmtCountdown(arrSec, depSec = arrSec) {
  if (arrSec <= 2) return '停車中';
  if (depSec < 60) return `あと${Math.max(1, Math.round(depSec))}秒`;
  const m = Math.floor(depSec / 60);
  const s = Math.round(depSec % 60);
  return s > 0 ? `あと${m}分${s}秒` : `あと${m}分`;
}

/** Clean pipe-delimited MTR route names ("東三角線|上り快速|M210" -> "東三角線 上り快速 M210"). */
export function cleanRouteName(rawName) {
  return String(rawName || '')
    .split('|')
    .map((s) => s.trim())
    .filter(Boolean)
    .join(' ');
}

/** Infer a concise Japanese service label from a route name. */
export function inferServiceLabel(rawName) {
  const s = String(rawName || '');
  if (s.includes('新幹線')) return '新幹線';
  if (s.includes('特別快速') || s.includes('特快')) return '特快';
  if (s.includes('特急')) return '特急';
  if (s.includes('区快') || s.includes('区間快速')) return '区間快速';
  if (s.includes('通勤快速')) return '通勤快速';
  if (s.includes('準急')) return '準急';
  if (s.includes('快速')) return '快速';
  if (s.includes('急行')) return '急行';
  if (s.includes('内回り')) return '内回り';
  if (s.includes('外回り')) return '外回り';
  if (s.includes('普通') || s.includes('各停')) return '普通';
  return '列車';
}

/**
 * Fetch `/data/overlay.json` (stations, routes, platform numbers, throughLinks).
 * Cached in-memory per page load unless `{ force: true }` is passed.
 */
export async function fetchOverlay(opts = {}) {
  const { force = false, url = '/data/overlay.json', timeoutMs = 10_000, signal = null } = opts;
  if (cachedOverlay && !force) return cachedOverlay;
  if (!inflightOverlay || force) {
    const tc = createTimeoutController(timeoutMs, signal);
    const req = fetch(url, { cache: force ? 'no-cache' : 'default', signal: tc.signal })
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => {
        if (data && Array.isArray(data.routes) && Array.isArray(data.stations)) {
          cachedOverlay = data;
          return data;
        }
        return null;
      })
      .catch(() => null)
      .finally(() => {
        tc.cleanup();
        if (inflightOverlay === req) inflightOverlay = null;
      });
    inflightOverlay = req;
  }
  return inflightOverlay;
}

/**
 * Fetch `/data/network.json` (MTR 4 physical rail graph, platforms, sidings, depots, routes).
 * Cached in-memory per page load unless `{ force: true }` is passed.
 */
export async function fetchNetwork(opts = {}) {
  const { force = false, url = '/data/network.json', timeoutMs = 15_000, signal = null } = opts;
  if (cachedNetwork && !force) return cachedNetwork;
  if (!inflightNetwork || force) {
    const tc = createTimeoutController(timeoutMs, signal);
    const req = fetch(url, { cache: force ? 'no-cache' : 'default', signal: tc.signal })
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => {
        if (
          data &&
          data.schemaVersion === 1 &&
          Array.isArray(data.nodes) &&
          Array.isArray(data.edges) &&
          Array.isArray(data.routes)
        ) {
          cachedNetwork = data;
          return data;
        }
        return null;
      })
      .catch(() => null)
      .finally(() => {
        tc.cleanup();
        if (inflightNetwork === req) inflightNetwork = null;
      });
    inflightNetwork = req;
  }
  return inflightNetwork;
}

/**
 * Extract a company-scoped usage view from `/data/network.json`.
 *
 * Strictly distinguishes **usage** (derived from precomputed/estimated routes & siding paths)
 * from **ownership** (which MTR 4 does not store natively):
 * - Considers ALL usage relations: `usedByRouteIds`, `usedBySidingPullOutIds`, `usedBySidingPullInIds`,
 *   and `edge.sidingId`.
 * - Shared depots (depots referencing non-matched routes) and unattributed sidings (`depotId == null`)
 *   are NEVER treated as company-exclusive facilities.
 * - `exclusiveUsedEdgeIds`: edges used ONLY by matched company routes and/or exclusive company sidings
 *   (strictly usage, NOT legal ownership).
 * - `sharedEdgeIds` / `sharedEdges`: edges also used by other routes, other sidings, or shared/unattributed sidings.
 * - Unused or unrelated tracks are NEVER guessed or attributed.
 *
 * @param {object|null} network - `/data/network.json` payload
 * @param {string|RegExp|string[]|Function|{routeMatch?: any, depotMatch?: any, includeHidden?: boolean, includeSidingPaths?: boolean}} filter
 */
export function extractCompanyNetwork(network, filter, opts = {}) {
  const empty = {
    routes: [],
    serviceRoutes: [],
    hiddenRoutes: [],
    depots: [],
    sharedDepotIds: [],
    sidings: [],
    platforms: [],
    stations: [],
    nodes: [],
    usedEdgeIds: [],
    exclusiveUsedEdgeIds: [],
    sharedEdgeIds: [],
    serviceRouteEdgeIds: [],
    hiddenRouteEdgeIds: [],
    sidingPathEdgeIds: [],
    usedEdges: [],
    sharedEdges: [],
    edgeUsage: {},
  };
  if (!network || !Array.isArray(network.routes) || !Array.isArray(network.edges)) return empty;

  const isObjFilter =
    filter && typeof filter === 'object' && !(filter instanceof RegExp) && !Array.isArray(filter);
  const routeFilter = isObjFilter ? filter.routeMatch : filter;
  const depotFilter = isObjFilter ? filter.depotMatch : null;
  const includeHidden = isObjFilter && typeof filter.includeHidden === 'boolean'
    ? filter.includeHidden
    : (opts.includeHidden ?? true);
  const includeSidingPaths = isObjFilter && typeof filter.includeSidingPaths === 'boolean'
    ? filter.includeSidingPaths
    : (opts.includeSidingPaths ?? true);

  const matchRoute = makeRouteMatcher(routeFilter);
  const matchDepot = depotFilter ? makeRouteMatcher(depotFilter) : null;

  const routes = [];
  const serviceRoutes = [];
  const hiddenRoutes = [];
  const matchedRouteIds = new Set();
  const matchedServiceRouteIds = new Set();
  const matchedHiddenRouteIds = new Set();
  const matchedDepotIds = new Set();
  const matchedPlatformIds = new Set();
  const routeUsedEdgeIds = new Set();
  const serviceRouteEdgeSet = new Set();
  const hiddenRouteEdgeSet = new Set();

  for (const rt of network.routes) {
    if (!includeHidden && rt.hidden) continue;
    if (!matchRoute(rt)) continue;
    routes.push(rt);
    matchedRouteIds.add(rt.id);
    if (rt.hidden) {
      hiddenRoutes.push(rt);
      matchedHiddenRouteIds.add(rt.id);
    } else {
      serviceRoutes.push(rt);
      matchedServiceRouteIds.add(rt.id);
    }
    for (const did of (rt.depotIds || [])) matchedDepotIds.add(did);
    for (const pf of (rt.platforms || [])) {
      if (pf?.platformId && !pf.missing) matchedPlatformIds.add(pf.platformId);
    }
    for (const eid of (rt.usedEdgeIds || [])) {
      routeUsedEdgeIds.add(eid);
      if (rt.hidden) hiddenRouteEdgeSet.add(eid);
      else serviceRouteEdgeSet.add(eid);
    }
  }

  const depots = [];
  const sharedDepotIdSet = new Set();
  const exclusiveDepotIdSet = new Set();
  for (const dep of (network.depots || [])) {
    const isMatched = matchedDepotIds.has(dep.id) || Boolean(matchDepot && matchDepot(dep));
    if (!isMatched) continue;
    depots.push(dep);
    matchedDepotIds.add(dep.id);
    const depRoutes = Array.isArray(dep.routeIds) ? dep.routeIds : [];
    const hasOtherRoute = depRoutes.some((rid) => !matchedRouteIds.has(rid));
    const hasMatchedRoute = depRoutes.some((rid) => matchedRouteIds.has(rid));
    // A depot is shared/non-exclusive if it also serves non-matched routes, OR if it has no matched routes
    // and was not explicitly matched by `depotMatch`
    if (hasOtherRoute || (!hasMatchedRoute && !(matchDepot && matchDepot(dep)))) {
      sharedDepotIdSet.add(dep.id);
    } else {
      exclusiveDepotIdSet.add(dep.id);
    }
  }

  const sidings = [];
  const matchedSidingIdSet = new Set();
  const exclusiveSidingIdSet = new Set();
  const sidingPathEdgeSet = new Set();
  for (const sd of (network.sidings || [])) {
    if (sd.depotId && matchedDepotIds.has(sd.depotId)) {
      sidings.push(sd);
      matchedSidingIdSet.add(sd.id);
      if (exclusiveDepotIdSet.has(sd.depotId)) {
        exclusiveSidingIdSet.add(sd.id);
      }
      if (includeSidingPaths) {
        if (sd.edgeId) sidingPathEdgeSet.add(sd.edgeId);
        for (const stp of (sd.pullOut?.steps || [])) {
          if (stp?.edgeId) sidingPathEdgeSet.add(stp.edgeId);
        }
        for (const stp of (sd.pullIn?.steps || [])) {
          if (stp?.edgeId) sidingPathEdgeSet.add(stp.edgeId);
        }
      }
    }
  }

  const allUsedEdgeSet = new Set(routeUsedEdgeIds);
  for (const eid of sidingPathEdgeSet) allUsedEdgeSet.add(eid);

  const usedEdges = [];
  const usedEdgeIds = [];
  const exclusiveUsedEdgeIds = [];
  const sharedEdgeIds = [];
  const sharedEdges = [];
  const edgeUsage = {};
  const usedNodeIds = new Set();

  for (const edge of network.edges) {
    if (!allUsedEdgeSet.has(edge.id)) continue;
    usedEdges.push(edge);
    usedEdgeIds.push(edge.id);
    if (edge.u) usedNodeIds.add(edge.u);
    if (edge.v) usedNodeIds.add(edge.v);

    const routeUsers = Array.isArray(edge.usedByRouteIds) ? edge.usedByRouteIds : [];
    const pullOutUsers = Array.isArray(edge.usedBySidingPullOutIds) ? edge.usedBySidingPullOutIds : [];
    const pullInUsers = Array.isArray(edge.usedBySidingPullInIds) ? edge.usedBySidingPullInIds : [];

    const companyRouteIds = routeUsers.filter((rid) => matchedRouteIds.has(rid));
    const companyServiceRouteIds = routeUsers.filter((rid) => matchedServiceRouteIds.has(rid));
    const companyHiddenRouteIds = routeUsers.filter((rid) => matchedHiddenRouteIds.has(rid));
    const otherRouteIds = routeUsers.filter((rid) => !matchedRouteIds.has(rid));

    // Only sidings from non-shared matched depots count as exclusively company sidings;
    // sidings from shared depots, other depots, or with depotId=null count as shared/other!
    const companySidingPullOutIds = pullOutUsers.filter((sid) => matchedSidingIdSet.has(sid));
    const otherSidingPullOutIds = pullOutUsers.filter((sid) => !exclusiveSidingIdSet.has(sid));
    const companySidingPullInIds = pullInUsers.filter((sid) => matchedSidingIdSet.has(sid));
    const otherSidingPullInIds = pullInUsers.filter((sid) => !exclusiveSidingIdSet.has(sid));

    const nonExclusiveSidingRail = Boolean(edge.sidingId && !exclusiveSidingIdSet.has(edge.sidingId));
    const sharedByRoutes = otherRouteIds.length > 0;
    const sharedBySidings = otherSidingPullOutIds.length > 0 || otherSidingPullInIds.length > 0 || nonExclusiveSidingRail;
    const isShared = sharedByRoutes || sharedBySidings;

    edgeUsage[edge.id] = {
      serviceRouteIds: companyServiceRouteIds,
      hiddenRouteIds: companyHiddenRouteIds,
      sidingPullOutIds: companySidingPullOutIds,
      sidingPullInIds: companySidingPullInIds,
      otherRouteIds,
      otherSidingPullOutIds,
      otherSidingPullInIds,
      isShared,
    };

    if (isShared) {
      sharedEdgeIds.push(edge.id);
      sharedEdges.push({
        edge,
        companyRouteIds,
        otherRouteIds,
        companyServiceRouteIds,
        companyHiddenRouteIds,
        companySidingPullOutIds,
        companySidingPullInIds,
        otherSidingPullOutIds,
        otherSidingPullInIds,
        sharedByRoutes,
        sharedBySidings,
      });
    } else {
      exclusiveUsedEdgeIds.push(edge.id);
    }
  }

  const platforms = [];
  const matchedStationIds = new Set();
  for (const pf of (network.platforms || [])) {
    if (!matchedPlatformIds.has(pf.id)) continue;
    platforms.push(pf);
    if (pf.stationId) matchedStationIds.add(pf.stationId);
    if (pf.u) usedNodeIds.add(pf.u);
    if (pf.v) usedNodeIds.add(pf.v);
  }

  const stations = (network.stations || []).filter((st) => matchedStationIds.has(st.id));
  const nodes = (network.nodes || []).filter((nd) => usedNodeIds.has(nd.id));

  return {
    routes,
    serviceRoutes,
    hiddenRoutes,
    depots,
    sharedDepotIds: Array.from(sharedDepotIdSet),
    sidings,
    platforms,
    stations,
    nodes,
    usedEdgeIds,
    exclusiveUsedEdgeIds,
    sharedEdgeIds,
    serviceRouteEdgeIds: Array.from(serviceRouteEdgeSet),
    hiddenRouteEdgeIds: Array.from(hiddenRouteEdgeSet),
    sidingPathEdgeIds: Array.from(sidingPathEdgeSet),
    usedEdges,
    sharedEdges,
    edgeUsage,
  };
}

/**
 * Fetch `/api/live` snapshot with NTP-aligned freshness, timeout, & offline classification.
 * Matches `worker/public/routing/live-sync.js` freshness rules so map & SDK never disagree:
 * - Rejects missing/invalid timestamps, timestamps > 10s in the future, and snapshots older than `staleMs`.
 * - Uses `X-Server-Time` when present so client PC clock skew does not affect freshness.
 * Returns `{ status: 'ok' | 'offline' | 'unavailable', data, dtSinceFetch, fetchedAt, serverTime }`.
 */
export async function fetchLive(opts = {}) {
  const {
    url = '/api/live',
    staleMs = LIVE_STALE_MS,
    maxFutureSkewMs = MAX_FUTURE_SKEW_MS,
    timeoutMs = DEFAULT_FETCH_TIMEOUT_MS,
    signal = null,
  } = opts;
  const reqStartMs = Date.now();
  const tc = createTimeoutController(timeoutMs, signal);
  try {
    const res = await fetch(url, { cache: 'no-store', signal: tc.signal });
    const nowMs = Date.now();
    if (res.status === 404 || res.status === 401) {
      return { status: 'unavailable', data: null, dtSinceFetch: 0, fetchedAt: nowMs, serverTime: 0 };
    }
    if (!res.ok) {
      return { status: 'offline', data: null, dtSinceFetch: 0, fetchedAt: nowMs, serverTime: 0 };
    }
    const serverHdr = Number(res.headers?.get?.('X-Server-Time') || 0);
    const data = await res.json();
    const refTime = (Number.isFinite(data?.serverTime) && Number(data.serverTime) > 0)
      ? Number(data.serverTime)
      : ((Number.isFinite(data?.fetchedAt) && Number(data.fetchedAt) > 0) ? Number(data.fetchedAt) : 0);
    const rttHalf = Math.min(2000, Math.max(0, (nowMs - reqStartMs) * 0.5));
    const clockNow = (Number.isFinite(serverHdr) && serverHdr > 0) ? (serverHdr + rttHalf) : nowMs;
    if (!data?.ok || !(refTime > 0) || !Number.isFinite(clockNow)) {
      return { status: 'offline', data, dtSinceFetch: Infinity, fetchedAt: nowMs, serverTime: refTime };
    }
    const signedAge = clockNow - refTime;
    if (!Number.isFinite(signedAge) || signedAge < -maxFutureSkewMs || signedAge > staleMs) {
      return { status: 'offline', data, dtSinceFetch: Math.max(0, signedAge), fetchedAt: nowMs, serverTime: refTime };
    }
    const dtSinceFetch = signedAge < 0 ? 0 : signedAge;
    return { status: 'ok', data, dtSinceFetch, fetchedAt: nowMs, serverTime: refTime };
  } catch {
    return { status: 'unavailable', data: null, dtSinceFetch: 0, fetchedAt: Date.now(), serverTime: 0 };
  } finally {
    tc.cleanup();
  }
}

function makeRouteMatcher(filter) {
  if (!filter) return () => true;
  if (typeof filter === 'function') return filter;
  if (filter instanceof RegExp) return (rt) => filter.test(rt.name || '');
  if (typeof filter === 'string') return (rt) => String(rt.name || '').includes(filter);
  if (Array.isArray(filter)) {
    const set = new Set(filter);
    return (rt) => set.has(rt.id) || filter.some((f) => typeof f === 'string' && String(rt.name || '').includes(f));
  }
  return () => true;
}

/**
 * Check live route data against static overlay route without importing routing/transit.js
 * (this SDK is served standalone). Legacy snapshots without stationIds/platformNames stay accepted,
 * while clear station-order or platform mismatches are excluded.
 */
function isLiveRouteCompatible(overlay, rt, rLive) {
  const stops = rt?.stops;
  if (!Array.isArray(stops) || stops.length < 2) return false;
  const expectedHops = stops.length - 1;
  const durs = rLive?.durations ?? rLive?.d;
  if (!Array.isArray(durs) || durs.length < expectedHops) return false;
  for (let i = 0; i < expectedHops; i++) {
    const v = Number(durs[i]);
    if (!Number.isFinite(v) || v < 0) return false;
  }
  const dwells = rLive?.dwells ?? rLive?.w;
  if (Array.isArray(dwells)) {
    const limit = Math.min(dwells.length, stops.length);
    for (let i = 0; i < limit; i++) {
      const v = Number(dwells[i]);
      if (!Number.isFinite(v) || v < 0) return false;
    }
  }

  const liveSids = Array.isArray(rLive?.stationIds)
    ? rLive.stationIds
    : (Array.isArray(rLive?.s) ? rLive.s : null);
  if (liveSids) {
    if (liveSids.length !== stops.length) return false;
    // Overlay stop.sid is the index into overlay.stations.
    for (let i = 0; i < stops.length; i++) {
      const hex = overlay.stations?.[stops[i].sid]?.hexId;
      if (hex && hex !== liveSids[i]) return false;
    }
  }

  const livePfs = Array.isArray(rLive?.platformNames)
    ? rLive.platformNames
    : (Array.isArray(rLive?.p) ? rLive.p : null);
  if (livePfs) {
    if (livePfs.length !== stops.length) return false;
    for (let i = 0; i < stops.length; i++) {
      const staticPf = String(stops[i]?.pf ?? '').trim();
      const livePf = String(livePfs[i] ?? '').trim();
      if (staticPf && livePf && staticPf !== livePf) return false;
    }
  }
  return true;
}

/**
 * Summarize per-route active train counts, upcoming departures, and max delay
 * for routes matching `filter` (string substring, RegExp, routeId array, or predicate).
 */
export function summarizeRoutes(overlay, liveRes, filter = null, opts = {}) {
  const { upcomingHorizonMs = 900_000 } = opts;
  if (!overlay?.routes) return [];
  const match = makeRouteMatcher(filter);
  const isLive = liveRes?.status === 'ok' && Boolean(liveRes?.data?.ok);
  const routesLive = isLive ? (liveRes.data.routes || {}) : {};
  const dtSinceFetch = isLive ? Number(liveRes.dtSinceFetch || 0) : 0;

  const out = [];
  for (const rt of overlay.routes) {
    if (!match(rt)) continue;
    const rLive = routesLive[rt.id];
    let activeCount = 0;
    let upcomingCount = 0;
    let maxDevSec = 0;
    let nextDepSec = null;

    if (
      rLive &&
      Array.isArray(rLive.durations) &&
      rLive.durations.length > 0 &&
      isLiveRouteCompatible(overlay, rt, rLive)
    ) {
      const durs = rLive.durations;
      const dwells = Array.isArray(rLive.dwells) ? rLive.dwells : [];
      const dwell0 = Number(dwells[0] || 0);
      const nHops = Math.max(0, (rt.stops || []).length - 1);
      let totalDur = 0;
      for (let i = 0; i < nHops; i++) {
        totalDur += Number(durs[i] || 0) + Number(dwells[i + 1] || 0);
      }

      for (const grp of (rLive.departures || [])) {
        const dev = Number(grp.dev || 0);
        const devSec = Math.round(dev / 1000);
        for (const rel of (grp.rels || [])) {
          const depInMs = Number(rel) + dev - dtSinceFetch;
          const elapsed = -depInMs;
          if (elapsed >= -dwell0 && elapsed <= totalDur) {
            activeCount++;
            if (devSec > maxDevSec) maxDevSec = devSec;
          } else if (depInMs > dwell0 && depInMs <= upcomingHorizonMs) {
            upcomingCount++;
            const sec = Math.round(depInMs / 1000);
            if (nextDepSec === null || sec < nextDepSec) nextDepSec = sec;
            if (devSec > maxDevSec) maxDevSec = devSec;
          }
        }
      }
    }

    out.push({
      id: rt.id,
      name: rt.name,
      displayName: cleanRouteName(rt.name),
      serviceLabel: inferServiceLabel(rt.name),
      color: rt.color || '#38bdf8',
      stopCount: (rt.stops || []).length,
      activeCount,
      upcomingCount,
      maxDevSec,
      nextDepSec,
    });
  }
  return out;
}

/**
 * Aggregate operation status across multiple company lines.
 *
 * @param {object|null} overlay - `/data/overlay.json`
 * @param {object} liveRes - result from `fetchLive()`
 * @param {Array<{id: string, name: string, match: string|RegExp|Function|string[]}>} lineDefs
 * @param {object} [opts] - `{ delayThresholdSec?: 60, majorDelayThresholdSec?: 180, companyLabel?: '全線' }`
 */
export function summarizeLines(overlay, liveRes, lineDefs, opts = {}) {
  const {
    delayThresholdSec = 60,
    majorDelayThresholdSec = 180,
    companyLabel = '全線',
  } = opts;
  const fetchedAt = liveRes?.fetchedAt || Date.now();

  if (!overlay || liveRes?.status === 'unavailable') {
    const lines = {};
    for (const def of lineDefs) {
      lines[def.id] = {
        id: def.id,
        name: def.name,
        level: 'unavailable',
        badgeText: '平常運転',
        detailText: '標準ダイヤを表示しています。',
        activeCount: 0,
        upcomingCount: 0,
        maxDevSec: 0,
        routes: [],
      };
    }
    return {
      state: 'unavailable',
      fetchedAt,
      overallLevel: 'unavailable',
      overallBadge: '平常運転',
      overallHeading: `現在、${companyLabel}で平常どおり運転しています。`,
      overallSub: 'リアルタイム接続外の環境です。',
      totalActiveTrains: 0,
      lines,
    };
  }

  if (liveRes.status !== 'ok' || !liveRes.data?.ok) {
    const lines = {};
    for (const def of lineDefs) {
      lines[def.id] = {
        id: def.id,
        name: def.name,
        level: 'offline',
        badgeText: '運転休止中',
        detailText: '現在マイクラサーバ停止中のため列車は運行していません。',
        activeCount: 0,
        upcomingCount: 0,
        maxDevSec: 0,
        routes: [],
      };
    }
    return {
      state: 'offline',
      fetchedAt,
      overallLevel: 'offline',
      overallBadge: '運転休止中',
      overallHeading: `現在、サーバ停止中のため${companyLabel}で運転を休止しています。`,
      overallSub: 'マイクラサーバが再起動するとリアルタイム運行情報が自動で再開します。',
      totalActiveTrains: 0,
      lines,
    };
  }

  const lines = {};
  let totalActiveTrains = 0;

  for (const def of lineDefs) {
    const routes = summarizeRoutes(overlay, liveRes, def.match);
    const activeCount = routes.reduce((s, r) => s + r.activeCount, 0);
    const upcomingCount = routes.reduce((s, r) => s + r.upcomingCount, 0);
    const maxDevSec = routes.reduce((m, r) => Math.max(m, r.maxDevSec), 0);
    const activeRoutes = routes.filter((r) => r.activeCount > 0 || r.upcomingCount > 0).length;
    totalActiveTrains += activeCount;

    let level = 'normal';
    let badgeText = '平常運転';
    let detailText = `現在 ${activeCount}本が運行中（${activeRoutes}/${routes.length}系統稼働・おおむね定刻）`;

    if (activeCount === 0 && upcomingCount === 0) {
      level = 'suspend';
      badgeText = '運行なし';
      detailText = '現在走行中および15分以内の発車予定列車はありません。';
    } else if (maxDevSec >= majorDelayThresholdSec) {
      level = 'major';
      badgeText = '大幅な遅れ';
      detailText = `最大 ${fmtDelay(maxDevSec)}の遅れが発生しています（現在 ${activeCount}本運行中）。`;
    } else if (maxDevSec >= delayThresholdSec) {
      level = 'delay';
      badgeText = '一部遅れ';
      detailText = `一部列車に最大 ${fmtDelay(maxDevSec)}の遅れがあります（現在 ${activeCount}本運行中）。`;
    }

    lines[def.id] = {
      id: def.id,
      name: def.name,
      level,
      badgeText,
      detailText,
      activeCount,
      upcomingCount,
      maxDevSec,
      routes: routes.sort((a, b) => b.activeCount - a.activeCount || a.displayName.localeCompare(b.displayName)),
    };
  }

  const majorLines = lineDefs.filter((d) => lines[d.id].level === 'major' || lines[d.id].level === 'suspend');
  const delayLines = lineDefs.filter((d) => lines[d.id].level === 'delay');

  let overallLevel = 'normal';
  let overallBadge = '平常運転';
  let overallHeading = `現在、${companyLabel}で平常どおり運転しています（運行中 ${totalActiveTrains}本）。`;
  let overallSub = '大幅な遅れや運転見合わせは発生していません（rail-map LIVE と自動同期中）。';

  if (majorLines.length > 0) {
    const names = majorLines.map((d) => d.name).join('・');
    const allSuspended = totalActiveTrains === 0;
    overallLevel = allSuspended ? 'suspend' : 'major';
    overallBadge = allSuspended ? '運行なし' : '大幅な遅れ';
    overallHeading = `${names}で遅れ・運行変更が発生しています（運行中 ${totalActiveTrains}本）。`;
    overallSub = '最新の列車位置・発車時刻はライブ路線図および路線別状況をご確認ください。';
  } else if (delayLines.length > 0) {
    const names = delayLines.map((d) => d.name).join('・');
    overallLevel = 'delay';
    overallBadge = '一部遅れ';
    overallHeading = `${names}の一部列車に遅れが発生しています（運行中 ${totalActiveTrains}本）。`;
    overallSub = 'その他の路線は平常どおり運転しています（rail-map LIVE と自動同期中）。';
  }

  return {
    state: 'live',
    fetchedAt,
    overallLevel,
    overallBadge,
    overallHeading,
    overallSub,
    totalActiveTrains,
    lines,
  };
}

/**
 * Compute upcoming real-time departures at one or more station names (aliases supported!).
 *
 * @param {object|null} overlay
 * @param {object} liveRes
 * @param {string|string[]} stationNames - e.g. "富田" or ["ミレニアム・ヴェリタス空港", "フリージア国際空港"]
 * @param {object} [opts] - `{ filter?: routeFilter, limit?: 8, horizonMs?: 1_800_000 }`
 */
export function getStationDepartures(overlay, liveRes, stationNames, opts = {}) {
  const { filter = null, limit = 8, horizonMs = 1_800_000 } = opts;
  if (!overlay?.routes || liveRes?.status !== 'ok' || !liveRes?.data?.routes) return [];

  const targetNames = new Set(Array.isArray(stationNames) ? stationNames : [stationNames]);
  const match = makeRouteMatcher(filter);
  const nowMs = Date.now();
  const dtSinceFetch = Number(liveRes.dtSinceFetch || 0);
  const routesLive = liveRes.data.routes;
  const hits = [];

  for (const rt of overlay.routes) {
    if (!match(rt)) continue;
    const rLive = routesLive[rt.id];
    if (!rLive || !Array.isArray(rLive.durations) || rLive.durations.length === 0) continue;
    if (!isLiveRouteCompatible(overlay, rt, rLive)) continue;

    const stops = rt.stops || [];
    const durs = rLive.durations;
    const dwells = Array.isArray(rLive.dwells) ? rLive.dwells : [];
    const dwell0 = Number(dwells[0] || 0);

    for (let si = 0; si < stops.length - 1; si++) {
      const sName = String(stops[si].name || '').split('|')[0];
      if (!targetNames.has(sName)) continue;

      let arrOff = 0;
      if (si === 0) {
        arrOff = -dwell0;
      } else {
        for (let k = 0; k < si && k < durs.length; k++) {
          arrOff += Number(durs[k] || 0) + (k > 0 ? Number(dwells[k] || 0) : 0);
        }
      }
      const depOff = arrOff + Number(dwells[si] || 0);
      const dest = String(stops[stops.length - 1]?.name || '').split('|')[0];
      const pf = stops[si].pf || '';

      for (const grp of (rLive.departures || [])) {
        const dev = Number(grp.dev || 0);
        for (const rel of (grp.rels || [])) {
          const baseMs = Number(rel) + dev - dtSinceFetch;
          const arrInMs = baseMs + arrOff;
          const depInMs = baseMs + depOff;
          if (depInMs >= -2000 && depInMs <= horizonMs) {
            const arrSec = Math.round(arrInMs / 1000);
            const depSec = Math.round(depInMs / 1000);
            hits.push({
              routeId: rt.id,
              routeName: cleanRouteName(rt.name),
              serviceLabel: inferServiceLabel(rt.name),
              color: rt.color || '#38bdf8',
              stationName: sName,
              dest,
              pf,
              pfLabel: fmtPlatform(pf),
              arrSec,
              depSec,
              devSec: Math.round(dev / 1000),
              depEpochMs: nowMs + depInMs,
              countdown: fmtCountdown(arrSec, depSec),
            });
          }
        }
      }
    }
  }

  hits.sort((a, b) => a.depSec - b.depSec || a.arrSec - b.arrSec);
  return hits.slice(0, limit);
}

/** Return same-train through-service / service-type change links (種別変更) from overlay.json. */
export function getThroughLinks(overlay, routeId = null) {
  const links = overlay?.throughLinks || [];
  if (!routeId) return links;
  return links.filter((l) => l.fromId === routeId || l.toId === routeId);
}

/**
 * Build a rail-map deep link URL pointing to a world coordinate (2D or 3D).
 * Matches rail-map's `applyHash()` format (`#x=...&z=...&s=...` or `#v=3d&x=...&z=...&y=...&d=...`).
 */
export function buildMapUrl(opts = {}) {
  const { x = 0, z = 0, y, scale = 0.8, mode = '2d', dist, yaw, pitch, pin = false } = opts;
  const p = new URLSearchParams();
  if (mode === '3d') {
    p.set('v', '3d');
    p.set('x', String(Math.round(x)));
    p.set('z', String(Math.round(z)));
    if (Number.isFinite(y)) p.set('y', String(Math.round(y)));
    if (Number.isFinite(dist)) p.set('d', String(Math.round(dist)));
    if (Number.isFinite(yaw)) p.set('yaw', String(yaw));
    if (Number.isFinite(pitch)) p.set('pitch', String(pitch));
  } else {
    p.set('x', String(Math.round(x)));
    p.set('z', String(Math.round(z)));
    p.set('s', String(scale));
  }
  if (pin) p.set('pins', `${Math.round(x)},${Math.round(z)}`);
  return `/#${p.toString()}`;
}

/**
 * Start visibility-aware polling of overlay + live snapshots.
 * Guarantees single in-flight request (no overlapping fetches on slow networks),
 * monotonic sequence ordering (stale responses never overwrite newer ones),
 * per-request timeout, and immediate cancellation on `stop()`.
 * Returns a `stop()` cleanup function.
 */
export function startLivePolling(onUpdate, opts = {}) {
  const {
    intervalMs = 15_000,
    immediate = true,
    timeoutMs = DEFAULT_FETCH_TIMEOUT_MS,
    staleMs = LIVE_STALE_MS,
    fetchOverlayFn = fetchOverlay,
    fetchLiveFn = fetchLive,
  } = opts;

  let stopped = false;
  let inFlight = false;
  let seq = 0;
  let latestAppliedSeq = 0;
  let activeController = null;
  let lastLiveAnchor = null; // { serverTime, baseOffsetMs, anchoredPerf }

  async function tick(force = false) {
    if (stopped || (typeof document !== 'undefined' && document.hidden)) return;
    if (inFlight && !force) return;

    if (force && activeController) {
      activeController.abort();
    }
    const ctrl = new AbortController();
    activeController = ctrl;
    inFlight = true;
    const mySeq = ++seq;

    try {
      const [overlay, liveRaw] = await Promise.all([
        fetchOverlayFn({ timeoutMs: Math.max(timeoutMs, 10_000), signal: ctrl.signal }),
        fetchLiveFn({ timeoutMs, staleMs, signal: ctrl.signal }),
      ]);
      if (stopped || ctrl.signal.aborted || mySeq <= latestAppliedSeq) return;

      let live = liveRaw;
      const nowPerf = (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now();
      const snapTime = Number(liveRaw?.serverTime || liveRaw?.data?.serverTime || liveRaw?.data?.fetchedAt || 0);

      if (liveRaw?.status === 'ok' && snapTime > 0) {
        if (lastLiveAnchor && snapTime < lastLiveAnchor.serverTime) {
          // Out-of-order older cached snapshot: ignore rather than rewinding state
          latestAppliedSeq = mySeq;
          return;
        }
        if (lastLiveAnchor && snapTime === lastLiveAnchor.serverTime) {
          // Same snapshot repeated: advance age from original anchor — never extend freshness!
          const ageMs = lastLiveAnchor.baseOffsetMs + Math.max(0, nowPerf - lastLiveAnchor.anchoredPerf);
          if (ageMs > staleMs) {
            live = { ...liveRaw, status: 'offline', dtSinceFetch: ageMs };
          } else {
            live = { ...liveRaw, dtSinceFetch: ageMs };
          }
        } else {
          lastLiveAnchor = {
            serverTime: snapTime,
            baseOffsetMs: Math.max(0, Number(liveRaw.dtSinceFetch || 0)),
            anchoredPerf: nowPerf,
          };
        }
      } else if (liveRaw?.status === 'offline') {
        lastLiveAnchor = null;
      }

      latestAppliedSeq = mySeq;
      onUpdate({ overlay, live });
    } catch {
      // Ignore aborted/failed tick; next interval will retry cleanly
    } finally {
      if (activeController === ctrl) {
        activeController = null;
        inFlight = false;
      }
    }
  }

  const timer = setInterval(() => { tick(false); }, intervalMs);
  const onVis = () => {
    if (!document.hidden) tick(false);
  };
  if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', onVis);
  }
  if (immediate) tick(false);

  return () => {
    stopped = true;
    clearInterval(timer);
    if (activeController) {
      activeController.abort();
      activeController = null;
    }
    inFlight = false;
    if (typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', onVis);
    }
  };
}
