/**
 * Safe, best-effort correction of departures-derived trip deviations using the
 * MTR4 network operation `arrivals` (`/map/arrivals`).
 *
 * Reference upstream: Transport-Simulation-Core commit
 * 576a5a0b (operation/ArrivalsRequest, operation/ArrivalResponse).
 *
 * Contract:
 * - `routes` is the `routesOut` shape from generator/live_mtr.mjs and is
 *   updated in place. Each route has durations/dwells/stationIds/platformNames
 *   and departures: [{ dev, rels }]. `rel` is the scheduled departure time at
 *   the first stop relative to `serverTime` in milliseconds.
 * - `serverTime` is the snapshot reference epoch in milliseconds.
 * - `fetchArrivals(body)` performs exactly one POST for `body` and resolves to
 *   `{ data: { currentTime, arrivals } }`. Long identifiers `routeId` and
 *   `platformId` are kept as decimal strings by the caller.
 *
 * Safety rules:
 * - Only realtime arrivals are used.
 * - Arrival/departure are deviation-applied epoch milliseconds. Subtracting
 *   `deviation` gives scheduled epoch milliseconds, matched exactly against
 *   `serverTime + rel + stop offset`, route id (signed long -> 16 uppercase hex)
 *   and platform name. Ambiguous or missing matches are left untouched.
 * - Only currently running or dwelling trips are targeted. At most a small
 *   number of next/current stop stations are combined into one request.
 * - Fetch/parse failures, malformed data, or ambiguous matches never mutate
 *   routes. Trips are neither added nor removed, and separate groups are not
 *   merged; a group is split only when its trips receive different deviations.
 */

const MAX_TARGET_TRIPS = 16;
const MAX_REQUEST_STATIONS = 8;
const MAX_COUNT_PER_PLATFORM = 6;
const MAX_COUNT_TOTAL = 32;

/**
 * Convert a decimal signed 64-bit integer string (or safe integer) to the
 * canonical 16-character uppercase two's-complement hex id used by MTR4.
 */
function routeIdToHex16(value) {
  let raw;
  if (typeof value === 'string') {
    raw = value.trim();
    if (!/^-?\d+$/.test(raw)) return null;
  } else if (typeof value === 'number' && Number.isSafeInteger(value)) {
    raw = String(value);
  } else {
    return null;
  }
  try {
    return BigInt.asUintN(64, BigInt(raw)).toString(16).toUpperCase().padStart(16, '0');
  } catch {
    return null;
  }
}

/** Normalize an existing route key (already hex) to 16 uppercase hex chars. */
function normalizeRouteKey(key) {
  if (typeof key !== 'string') return null;
  const raw = key.trim();
  if (!/^[0-9a-fA-F]{1,16}$/.test(raw)) return null;
  try {
    return BigInt('0x' + raw).toString(16).toUpperCase().padStart(16, '0');
  } catch {
    return null;
  }
}

/** Validate a station hex id and keep the upstream wire representation. */
function normalizeStationHex(value) {
  if (typeof value !== 'string') return null;
  const raw = value.trim();
  if (!/^[0-9a-fA-F]{1,16}$/.test(raw)) return null;
  return raw;
}

/**
 * Validate a route timing payload and compute stop arrival/departure offsets
 * relative to the scheduled departure at stop 0.
 * Mirrors prepareLiveSchedules(): stopArrOff[0] = -dwell0, stopDepOff[0] = 0,
 * and for each hop k: arr[k+1] = dep[k] + duration[k],
 * dep[k+1] = arr[k+1] + dwell[k+1].
 */
function buildRouteTiming(route) {
  if (!route || typeof route !== 'object') return null;
  const { durations, dwells, stationIds, platformNames } = route;
  if (!Array.isArray(durations) || !Array.isArray(dwells)) return null;
  if (!Array.isArray(stationIds) || !Array.isArray(platformNames)) return null;
  const nStops = stationIds.length;
  if (nStops < 1 || platformNames.length !== nStops) return null;
  const nHops = nStops - 1;
  if (durations.length < nHops || dwells.length < nStops) return null;

  const stations = [];
  const platforms = [];
  const dwellValues = [];
  for (let i = 0; i < nStops; i++) {
    const sid = normalizeStationHex(stationIds[i]);
    if (!sid) return null;
    if (typeof platformNames[i] !== 'string') return null;
    const dw = Number(dwells[i]);
    if (!Number.isFinite(dw) || dw < 0) return null;
    stations.push(sid);
    platforms.push(platformNames[i]);
    dwellValues.push(dw);
  }
  const hopDurations = [];
  for (let k = 0; k < nHops; k++) {
    const dur = Number(durations[k]);
    if (!Number.isFinite(dur) || dur < 0) return null;
    hopDurations.push(dur);
  }

  const arrOff = new Array(nStops);
  const depOff = new Array(nStops);
  arrOff[0] = -dwellValues[0];
  depOff[0] = 0;
  let cursor = 0;
  for (let k = 0; k < nHops; k++) {
    cursor += hopDurations[k];
    arrOff[k + 1] = cursor;
    cursor += dwellValues[k + 1];
    depOff[k + 1] = cursor;
  }

  return {
    nStops,
    stations,
    platforms,
    dwell0: dwellValues[0],
    arrOff,
    depOff,
    totalDur: depOff[nStops - 1],
  };
}

/** Select the current/next stop for a trip at progress `p` ms after origin departure. */
function findTargetStop(timing, p) {
  for (let i = 0; i < timing.nStops; i++) {
    if (p < timing.arrOff[i]) return i;
    if (p <= timing.depOff[i]) return i;
  }
  return -1;
}

/**
 * @param {Record<string, any>} routes routesOut map updated in place
 * @param {number} serverTime snapshot epoch ms
 * @param {(body: object) => Promise<{data:{currentTime:number,arrivals:any[]}}>} fetchArrivals
 */
export async function correctLiveArrivals(routes, serverTime, fetchArrivals) {
  if (!routes || typeof routes !== 'object' || Array.isArray(routes)) return;
  if (!Number.isFinite(serverTime)) return;
  if (typeof fetchArrivals !== 'function') return;

  const routeEntries = [];
  const candidates = [];

  for (const [rid, route] of Object.entries(routes)) {
    const routeHex = normalizeRouteKey(rid);
    if (!routeHex || !route || typeof route !== 'object') continue;
    const timing = buildRouteTiming(route);
    if (!timing) continue;
    const departures = Array.isArray(route.departures) ? route.departures : [];
    routeEntries.push({ routeHex, timing, departures });
    if (departures.length === 0) continue;

    for (let gi = 0; gi < departures.length; gi++) {
      const grp = departures[gi];
      if (!grp || typeof grp !== 'object' || !Array.isArray(grp.rels)) continue;
      const origDev = Number(grp.dev || 0);
      if (!Number.isFinite(origDev)) continue;

      for (let ri = 0; ri < grp.rels.length; ri++) {
        const rel = Number(grp.rels[ri]);
        if (!Number.isFinite(rel)) continue;
        // Progress relative to the deviation-adjusted origin departure.
        const p = -(rel + origDev);
        if (p < -timing.dwell0 || p > timing.totalDur) continue;
        const target = findTargetStop(timing, p);
        if (target < 0) continue;

        const expectedArrival = serverTime + rel + timing.arrOff[target];
        const expectedDeparture = serverTime + rel + timing.depOff[target];
        if (!Number.isSafeInteger(expectedArrival) || !Number.isSafeInteger(expectedDeparture)) continue;

        candidates.push({
          routeHex,
          rid,
          gi,
          ri,
          rel,
          origDev,
          stationHex: timing.stations[target],
          platformName: timing.platforms[target],
          expectedArrival,
          expectedDeparture,
          targetStop: target,
        });
      }
    }
  }

  if (candidates.length === 0) return;

  // Target currently running/stopped trips, soonest first, bounded to a small
  // number of stations and trips in a single request.
  candidates.sort((a, b) =>
    a.expectedArrival - b.expectedArrival ||
    a.routeHex.localeCompare(b.routeHex) ||
    a.gi - b.gi ||
    a.ri - b.ri
  );

  const selected = [];
  const stationIdsHex = [];
  const stationSet = new Set();
  for (const candidate of candidates) {
    if (selected.length >= MAX_TARGET_TRIPS) break;
    if (!stationSet.has(candidate.stationHex)) {
      if (stationIdsHex.length >= MAX_REQUEST_STATIONS) continue;
      stationSet.add(candidate.stationHex);
      stationIdsHex.push(candidate.stationHex);
    }
    selected.push(candidate);
  }
  if (selected.length === 0 || stationIdsHex.length === 0) return;

  const body = {
    stationIdsHex,
    maxCountPerPlatform: MAX_COUNT_PER_PLATFORM,
    maxCountTotal: MAX_COUNT_TOTAL,
  };

  let response;
  try {
    response = await fetchArrivals(body);
  } catch {
    return;
  }
  const arrivals = response?.data?.arrivals;
  if (!Array.isArray(arrivals)) return;

  // An arrival carries no station ID. The same platform name and scheduled
  // times may also belong to another trip at another stop in this batch.
  const keyOf = (route, platform, arr, dep) => JSON.stringify([route, platform, arr, dep]);
  const counts = new Map();
  for (const candidate of selected) {
    candidate.key = keyOf(candidate.routeHex, candidate.platformName, candidate.expectedArrival, candidate.expectedDeparture);
    counts.set(candidate.key, 0);
  }
  for (const { routeHex, timing, departures } of routeEntries) {
    for (let i = 0; i < timing.nStops; i++) {
      if (!stationSet.has(timing.stations[i])) continue;
      for (const group of departures) {
        if (!Array.isArray(group?.rels)) continue;
        for (const rel of group.rels) {
          const base = serverTime + Number(rel);
          const key = keyOf(routeHex, timing.platforms[i], base + timing.arrOff[i], base + timing.depOff[i]);
          if (counts.has(key)) counts.set(key, counts.get(key) + 1);
        }
      }
    }
  }

  const uniqueArrivals = new Map();
  for (const item of arrivals) {
    if (item?.realtime !== true || typeof item.platformName !== 'string') continue;
    const routeHex = routeIdToHex16(item.routeId);
    if (!routeHex || ![item.arrival, item.departure, item.deviation].every(Number.isSafeInteger)) continue;
    const key = keyOf(routeHex, item.platformName, item.arrival - item.deviation, item.departure - item.deviation);
    if (counts.get(key) !== 1) continue;
    uniqueArrivals.set(key, uniqueArrivals.has(key) ? null : item);
  }

  const correctionsByRoute = new Map();
  for (const candidate of selected) {
    const match = uniqueArrivals.get(candidate.key);
    if (!match || match.deviation === candidate.origDev) continue;
    const route = routes[candidate.rid];
    const terminal = candidate.targetStop === route.stationIds.length - 1;
    if (match.isTerminating !== undefined && match.isTerminating !== terminal) continue;
    if (!correctionsByRoute.has(route)) correctionsByRoute.set(route, new Map());
    correctionsByRoute.get(route).set(`${candidate.gi}\u0000${candidate.ri}`, match.deviation);
  }

  // Apply only after every check: update dev per trip and split groups if
  // needed, preserving every rel exactly once without merging separate groups.
  for (const [route, byTrip] of correctionsByRoute) {
    const departures = route.departures;
    if (!Array.isArray(departures)) continue;
    let routeChanged = false;
    const nextGroups = [];

    for (let gi = 0; gi < departures.length; gi++) {
      const grp = departures[gi];
      if (!grp || typeof grp !== 'object' || !Array.isArray(grp.rels)) {
        nextGroups.push(grp);
        continue;
      }
      const origDev = Number(grp.dev || 0);
      if (!Number.isFinite(origDev)) {
        nextGroups.push(grp);
        continue;
      }

      const buckets = new Map();
      for (let ri = 0; ri < grp.rels.length; ri++) {
        const rel = grp.rels[ri];
        const corrected = byTrip.get(`${gi}\u0000${ri}`);
        const effDev = corrected !== undefined && corrected !== origDev ? corrected : origDev;
        if (effDev !== origDev) routeChanged = true;
        let bucket = buckets.get(effDev);
        if (!bucket) {
          bucket = [];
          buckets.set(effDev, bucket);
        }
        bucket.push(rel);
      }

      if (buckets.size === 0) {
        nextGroups.push(grp);
        continue;
      }
      if (buckets.size === 1) {
        const [[effDev, rels]] = buckets.entries();
        if (effDev === origDev) {
          nextGroups.push(grp);
        } else {
          grp.dev = effDev;
          grp.rels = rels;
          nextGroups.push(grp);
        }
        continue;
      }

      let reused = false;
      for (const [effDev, rels] of buckets.entries()) {
        if (!reused) {
          grp.dev = effDev;
          grp.rels = rels;
          nextGroups.push(grp);
          reused = true;
        } else {
          nextGroups.push({ ...grp, dev: effDev, rels });
        }
      }
    }

    if (!routeChanged) continue;
    departures.length = 0;
    for (const group of nextGroups) departures.push(group);
  }
}
