/**
 * Compact live MTR4 train & player snapshot fetcher.
 * Fetches from either:
 *   1. Direct HTTP (`MTR_API_URL`, e.g. http://127.0.0.1:8888)
 *   2. Podman container fallback (`MTR_CONTAINER`, default "minecraft-rail")
 *
 * Keeps current services and departures in the next hour.
 */
import { fetchMtrJson } from './live_transport.mjs';
import { correctLiveArrivals } from './live_arrivals.mjs';

const MTR_ROUTE_HEX_RE = /^[0-9a-fA-F]{16}$/;

/**
 * V-R04 pure public-route allowlist parser for MTR standard Map API metadata.
 * Fail-closed: routes with non-boolean `hidden`, malformed IDs, or duplicate/conflicting IDs
 * are excluded. Existing getRoutesMeta() behavior for /api/live is intentionally not changed.
 */
export function parsePublicRouteAllowlist(payload) {
  const routes = payload?.data?.routes;
  if (!Array.isArray(routes)) {
    return { ok: false, reason: 'invalid_routes_response', allowlist: null };
  }
  const seen = new Set();
  const conflicted = new Set();
  const allow = new Set();
  for (const route of routes) {
    if (!route || typeof route !== 'object' || Array.isArray(route)) continue;
    if (typeof route.id !== 'string' || !MTR_ROUTE_HEX_RE.test(route.id)) continue;
    const id = route.id.toUpperCase();
    if (seen.has(id)) {
      conflicted.add(id);
      allow.delete(id);
      continue;
    }
    seen.add(id);
    if (typeof route.hidden !== 'boolean') continue;
    if (route.hidden === false) allow.add(id);
  }
  for (const id of conflicted) allow.delete(id);
  return { ok: true, allowlist: allow };
}

let cachedRoutesMeta = null;
let cachedRoutesMetaAt = 0;
let cachedSnapshot = null;
let cachedSnapshotAt = 0;
let nextFetchAllowedAt = 0;
let inflightPromise = null;

async function getRoutesMeta() {
  const now = Date.now();
  if (cachedRoutesMeta && now - cachedRoutesMetaAt < 60_000) {
    return cachedRoutesMeta;
  }
  const sr = await fetchMtrJson('/mtr/api/map/stations-and-routes');
  if (!Array.isArray(sr?.data?.routes)) throw new Error('Invalid /map/stations-and-routes response');
  const map = new Map();
  for (const r of sr.data.routes) {
    if (r.hidden) continue;
    const durations = Array.isArray(r.durations) ? r.durations : [];
    const stations = Array.isArray(r.stations) ? r.stations : [];
    const dwells = stations.map((s) => Number(s.dwellTime || 0));
    const stationIds = stations.map((s) => String(s.id || ''));
    const platformNames = stations.map((s) => String(s.name || ''));
    // Upstream durations may include an extra depot/inter-route transition after the
    // last operating stop. Origin departure -> end departure only uses the N-1
    // operating hops plus dwells at every stop except the origin.
    const operatingHops = stations.length - 1;
    if (operatingHops < 1 || durations.length < operatingHops) continue;
    const hops = durations.slice(0, operatingHops);
    if ([...hops, ...dwells].some(t => !Number.isFinite(t) || t < 0)) continue;
    const totalDur = hops.reduce((sum, duration, i) => sum + duration + dwells[i + 1], 0);
    map.set(String(r.id), { durations, dwells, stationIds, platformNames, totalDur });
  }
  cachedRoutesMeta = map;
  cachedRoutesMetaAt = now;
  return map;
}

function parseDeparturesResponse(depRes) {
  const depData = depRes?.data;
  if (!depData || typeof depData !== 'object' || Array.isArray(depData)) {
    throw new Error('Invalid /map/departures response: missing data');
  }
  const serverTime = Number(depData.cachedResponseTime);
  if (!Number.isFinite(serverTime) || serverTime <= 0) {
    throw new Error('Invalid /map/departures response: invalid cachedResponseTime');
  }
  if (!Array.isArray(depData.departures)) {
    throw new Error('Invalid /map/departures response: departures is not an array');
  }
  for (const rDep of depData.departures) {
    if (!rDep || typeof rDep !== 'object' || Array.isArray(rDep)) {
      throw new Error('Invalid /map/departures response: invalid route entry');
    }
    if (rDep.id === undefined || rDep.id === null || rDep.id === '') {
      throw new Error('Invalid /map/departures response: missing route id');
    }
    if (!Array.isArray(rDep.departures)) {
      throw new Error('Invalid /map/departures response: route departures is not an array');
    }
    for (const g of rDep.departures) {
      if (!g || typeof g !== 'object' || Array.isArray(g)) {
        throw new Error('Invalid /map/departures response: invalid deviation group');
      }
      if (!Number.isFinite(g.deviation)) {
        throw new Error('Invalid /map/departures response: invalid deviation');
      }
      if (!Array.isArray(g.departures)) {
        throw new Error('Invalid /map/departures response: deviation departures is not an array');
      }
      for (const raw of g.departures) {
        if (!Number.isFinite(raw)) {
          throw new Error('Invalid /map/departures response: invalid departure time');
        }
      }
    }
  }
  return { serverTime, depRoutes: depData.departures };
}

export async function buildLiveMtrSnapshot() {
  const [routesMeta, depRes, cliRes] = await Promise.all([
    getRoutesMeta(),
    fetchMtrJson('/mtr/api/map/departures'),
    fetchMtrJson('/mtr/api/map/clients').catch(() => ({ data: { clients: [] } })),
  ]);

  const { serverTime, depRoutes } = parseDeparturesResponse(depRes);
  const routesOut = {};

  for (const rDep of depRoutes) {
    const meta = routesMeta.get(String(rDep.id));
    if (!meta || meta.durations.length === 0) continue;

    // Keep trains currently running (-totalDur - dwell0 - 60s buffer) plus upcoming 60 min (+3600s)
    // so long-distance real-time transfer routing (e.g. 20-40 min trips) can match real connecting trains!
    const minRel = -(meta.totalDur + (meta.dwells[0] || 0) + 60_000);
    const maxRel = 3_600_000;
    const groups = [];

    for (const g of rDep.departures) {
      const dev = Number(g.deviation);
      const rels = [];
      for (const raw of g.departures) {
        // Upstream values are end-station scheduled departures (including the end
        // dwell) relative to cachedResponseTime. Convert to origin scheduled departure.
        const rel = Number(raw) - meta.totalDur;
        const adj = rel + dev;
        if (adj >= minRel && adj <= maxRel) {
          rels.push(rel);
        }
      }
      if (rels.length > 0) {
        groups.push({ dev, rels });
      }
    }

    if (groups.length > 0) {
      routesOut[String(rDep.id)] = {
        durations: meta.durations,
        dwells: meta.dwells,
        stationIds: meta.stationIds,
        platformNames: meta.platformNames,
        departures: groups,
      };
    }
  }

  await correctLiveArrivals(routesOut, serverTime, body => fetchMtrJson('/mtr/api/map/arrivals', body));

  // A correction can move a departure across either end of the active window.
  let activeTrainHint = 0;
  for (const [rid, route] of Object.entries(routesOut)) {
    const { totalDur, dwells } = routesMeta.get(rid);
    for (const { dev, rels } of route.departures) {
      for (const rel of rels) {
        const adjusted = rel + dev;
        if (adjusted <= dwells[0] && adjusted >= -totalDur) activeTrainHint++;
      }
    }
  }

  const players = (cliRes?.data?.clients || []).map((c) => ({
    name: c.name,
    x: Math.round(Number(c.x || 0)),
    z: Math.round(Number(c.z || 0)),
    stationId: c.stationId || '',
    routeId: c.routeId || '',
  }));

  const timings = {};
  for (const [rid, meta] of routesMeta.entries()) {
    if (meta.durations.length > 0) {
      timings[rid] = { d: meta.durations, w: meta.dwells, s: meta.stationIds, p: meta.platformNames };
    }
  }

  return {
    ok: true,
    source: 'mtr4',
    serverTime,
    fetchedAt: Date.now(),
    activeTrainHint,
    timings,
    routes: routesOut,
    players,
  };
}

export async function getLiveMtrSnapshot(ttlMs = 8000) {
  const now = Date.now();
  if (cachedSnapshot && now < nextFetchAllowedAt) {
    return cachedSnapshot;
  }
  if (!inflightPromise) {
    inflightPromise = buildLiveMtrSnapshot()
      .then((snap) => {
        const okNow = Date.now();
        cachedSnapshot = snap;
        cachedSnapshotAt = okNow;
        nextFetchAllowedAt = okNow + ttlMs;
        return snap;
      })
      .catch((err) => {
        const failNow = Date.now();
        nextFetchAllowedAt = failNow + ttlMs;
        if (cachedSnapshot && cachedSnapshot.ok && failNow - cachedSnapshotAt < 60_000) {
          return { ...cachedSnapshot, stale: true };
        }
        // Negative-cache offline result for ttlMs to avoid hammering a stopped Minecraft server
        const errSnap = { ok: false, error: err.message, serverTime: failNow, routes: {}, players: [] };
        cachedSnapshot = errSnap;
        cachedSnapshotAt = failNow;
        return errSnap;
      })
      .finally(() => {
        inflightPromise = null;
      });
  }
  return inflightPromise;
}
