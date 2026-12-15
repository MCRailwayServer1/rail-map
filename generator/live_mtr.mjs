/**
 * Compact live MTR4 train & player snapshot fetcher.
 * Fetches from either:
 *   1. Direct HTTP (`MTR_API_URL`, e.g. http://127.0.0.1:8888)
 *   2. Podman container fallback (`MTR_CONTAINER`, default "minecraft-rail")
 *
 * Filters departures down to only currently-running trains + departures in the next 20 min,
 * shrinking the payload from ~300 KB down to ~6-12 KB while preserving millisecond accuracy!
 */
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const DAY_MS = 86_400_000;
const HALF_DAY_MS = 43_200_000;

let cachedRoutesMeta = null;
let cachedRoutesMetaAt = 0;
let cachedSnapshot = null;
let cachedSnapshotAt = 0;
let nextFetchAllowedAt = 0;
let inflightPromise = null;

async function fetchMtrJson(endpointPath) {
  const apiUrl = process.env.MTR_API_URL;
  if (apiUrl) {
    const base = apiUrl.replace(/\/+$/, '');
    const res = await fetch(`${base}${endpointPath}`, { signal: AbortSignal.timeout(4000) });
    if (!res.ok) throw new Error(`HTTP ${res.status} from ${endpointPath}`);
    return res.json();
  }
  const container = process.env.MTR_CONTAINER || 'minecraft-rail';
  const port = process.env.MTR_PORT || '8888';
  const { stdout } = await execFileAsync(
    'podman',
    ['exec', container, 'curl', '-sS', '--max-time', '4', `http://127.0.0.1:${port}${endpointPath}`],
    { maxBuffer: 8 * 1024 * 1024 }
  );
  return JSON.parse(stdout);
}

async function getRoutesMeta() {
  const now = Date.now();
  if (cachedRoutesMeta && now - cachedRoutesMetaAt < 60_000) {
    return cachedRoutesMeta;
  }
  const sr = await fetchMtrJson('/mtr/api/map/stations-and-routes');
  const map = new Map();
  for (const r of sr?.data?.routes || []) {
    if (r.hidden) continue;
    const durations = Array.isArray(r.durations) ? r.durations : [];
    const stations = Array.isArray(r.stations) ? r.stations : [];
    const dwells = stations.map((s) => Number(s.dwellTime || 0));
    const stationIds = stations.map((s) => String(s.id || ''));
    const platformNames = stations.map((s) => String(s.name || ''));
    let totalDur = 0;
    for (const d of durations) totalDur += d;
    for (let i = 1; i < dwells.length; i++) totalDur += dwells[i];
    map.set(r.id, { durations, dwells, stationIds, platformNames, totalDur });
  }
  cachedRoutesMeta = map;
  cachedRoutesMetaAt = now;
  return map;
}

export async function buildLiveMtrSnapshot() {
  const [routesMeta, depRes, cliRes] = await Promise.all([
    getRoutesMeta(),
    fetchMtrJson('/mtr/api/map/departures'),
    fetchMtrJson('/mtr/api/map/clients').catch(() => ({ data: { clients: [] } })),
  ]);

  const serverTime = Number(depRes?.data?.cachedResponseTime || depRes?.currentTime || Date.now());
  const routesOut = {};
  let activeTrainHint = 0;

  for (const rDep of depRes?.data?.departures || []) {
    const meta = routesMeta.get(rDep.id);
    if (!meta || meta.durations.length === 0) continue;

    // Keep trains currently running (-totalDur - dwell0 - 60s buffer) plus upcoming 60 min (+3600s)
    // so long-distance real-time transfer routing (e.g. 20-40 min trips) can match real connecting trains!
    const minRel = -(meta.totalDur + (meta.dwells[0] || 0) + 60_000);
    const maxRel = 3_600_000;
    const groups = [];

    for (const g of rDep.departures || []) {
      const dev = Number(g.deviation || 0);
      const rels = [];
      for (const raw of g.departures || []) {
        const rel = raw > HALF_DAY_MS ? raw - DAY_MS : raw;
        const adj = rel + dev;
        if (adj >= minRel && adj <= maxRel) {
          rels.push(rel);
          if (adj <= (meta.dwells[0] || 0) && -adj <= meta.totalDur) {
            activeTrainHint++;
          }
        }
      }
      if (rels.length > 0) {
        groups.push({ dev, rels });
      }
    }

    if (groups.length > 0) {
      routesOut[rDep.id] = {
        durations: meta.durations,
        dwells: meta.dwells,
        stationIds: meta.stationIds,
        platformNames: meta.platformNames,
        departures: groups,
      };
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
