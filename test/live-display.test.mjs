import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { getStationDepartures, summarizeRoutes } from '../worker/public/sdk/live.js';
import {
  buildThroughIndex,
  evaluateCandidateRealtime,
  findNextLiveDeps,
  findRealtimeTransferPath,
  prepareLiveSchedules,
} from '../worker/public/routing/transit.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

function makeSdkOverlay() {
  return {
    stations: [
      { id: 0, hexId: 'ST_A', name: 'A' },
      { id: 1, hexId: 'ST_B', name: 'B' },
      { id: 2, hexId: 'ST_C', name: 'C' },
    ],
    routes: [
      {
        id: 'r1',
        name: '本線|快速',
        color: '#ff6600',
        stops: [
          { sid: 0, name: 'A', pf: '1' },
          { sid: 1, name: 'B', pf: '2' },
          { sid: 2, name: 'C', pf: '3' },
        ],
      },
    ],
  };
}

function makeSdkLive(routeLive) {
  return {
    status: 'ok',
    dtSinceFetch: 0,
    fetchedAt: 0,
    data: { ok: true, routes: { r1: routeLive } },
  };
}

test('SDK station departures align origin arrival=-dwell0/departure=0, exclude terminal, sort by departure, and show stopped state', () => {
  const overlay = makeSdkOverlay();
  const live = makeSdkLive({
    durations: [60_000, 60_000],
    dwells: [10_000, 15_000, 10_000],
    stationIds: ['ST_A', 'ST_B', 'ST_C'],
    platformNames: ['1', '2', '3'],
    departures: [{ dev: 0, rels: [5_000, 120_000] }],
  });

  const origin = getStationDepartures(overlay, live, 'A');
  assert.equal(origin.length, 2);
  assert.equal(origin[0].depSec, 5);
  assert.equal(origin[0].arrSec, -5, 'origin arrival is dwell0 before departure');
  assert.equal(origin[0].countdown, '停車中');
  assert.equal(origin[1].depSec, 120);
  assert.equal(origin[1].arrSec, 110);
  assert.equal(origin[1].arrSec, origin[1].depSec - 10, 'origin arrival = departure - dwell0');
  assert.equal(origin[1].countdown, 'あと2分');
  assert.ok(origin[0].depSec <= origin[1].depSec, 'sorted by departure');

  const middle = getStationDepartures(overlay, live, 'B');
  assert.equal(middle.length, 2);
  assert.equal(middle[0].arrSec, 65);
  assert.equal(middle[0].depSec, 80);
  assert.equal(middle[1].arrSec, 180);
  assert.equal(middle[1].depSec, 195);

  assert.deepEqual(getStationDepartures(overlay, live, 'C'), [], 'terminal station has no departure');
});

test('SDK validates static station order/platforms, accepts legacy routes, and sums only N-1 hops', () => {
  const overlay = makeSdkOverlay();
  const durations = [60_000, 60_000, 999_000];
  const dwells = [10_000, 10_000, 10_000, 10_000];

  const good = makeSdkLive({
    durations,
    dwells,
    stationIds: ['ST_A', 'ST_B', 'ST_C'],
    platformNames: ['1', '2', '3'],
    departures: [{ dev: 0, rels: [-150_000, -100_000, 100_000] }],
  });
  const [summary] = summarizeRoutes(overlay, good);
  assert.equal(summary.activeCount, 1, 'extra trailing dwell/duration must not extend active window');
  assert.equal(summary.upcomingCount, 1);
  assert.equal(summary.nextDepSec, 100);

  const badStations = makeSdkLive({
    durations,
    dwells,
    stationIds: ['ST_A', 'ST_X', 'ST_C'],
    platformNames: ['1', '2', '3'],
    departures: [{ dev: 0, rels: [-100_000] }],
  });
  assert.equal(summarizeRoutes(overlay, badStations)[0].activeCount, 0);
  assert.deepEqual(getStationDepartures(overlay, badStations, 'B'), []);

  const emptyStation = makeSdkLive({
    durations, dwells, stationIds: ['ST_A', '', 'ST_C'],
    departures: [{ dev: 0, rels: [-100_000] }],
  });
  assert.equal(summarizeRoutes(overlay, emptyStation)[0].activeCount, 0);

  const badStationCount = makeSdkLive({
    durations,
    dwells,
    stationIds: ['ST_A', 'ST_B'],
    platformNames: ['1', '2', '3'],
    departures: [{ dev: 0, rels: [-100_000] }],
  });
  assert.equal(summarizeRoutes(overlay, badStationCount)[0].activeCount, 0);

  const badPlatforms = makeSdkLive({
    durations,
    dwells,
    stationIds: ['ST_A', 'ST_B', 'ST_C'],
    platformNames: ['1', '2', '9'],
    departures: [{ dev: 0, rels: [-100_000] }],
  });
  assert.equal(summarizeRoutes(overlay, badPlatforms)[0].activeCount, 0);
  assert.deepEqual(getStationDepartures(overlay, badPlatforms, 'B'), []);

  const legacy = makeSdkLive({
    durations,
    dwells,
    departures: [{ dev: 0, rels: [-150_000, -100_000, 120_000] }],
  });
  const [legacySummary] = summarizeRoutes(overlay, legacy);
  assert.equal(legacySummary.activeCount, 1, 'legacy snapshot without station/platform metadata stays accepted');
  assert.equal(legacySummary.upcomingCount, 1);
  const legacyA = getStationDepartures(overlay, legacy, 'A');
  assert.equal(legacyA.length, 1);
  assert.equal(legacyA[0].arrSec, 110);
  assert.equal(legacyA[0].depSec, 120);
});

function makeThroughFixture(locRels, semiRels = [30_000]) {
  const mkStop = (sid, name, x, cumDist, pf = '1') => ({ sid, name, x, z: 0, trackDist: 500, cumDist, pf });
  const stations = [
    { id: 0, name: 'A', cx: 0, cz: 0 },
    { id: 1, name: 'X', cx: 250, cz: 0 },
    { id: 2, name: 'Toda', cx: 500, cz: 0 },
    { id: 3, name: 'Y', cx: 750, cz: 0 },
    { id: 4, name: 'D', cx: 1000, cz: 0 },
  ];
  const semi = {
    id: 'semi',
    name: '準急',
    estDurs: [100_000],
    dwells: [10_000, 0],
    stops: [mkStop(0, 'A', 0, 0), mkStop(2, 'Toda', 500, 500)],
  };
  const loc = {
    id: 'loc',
    name: '各停',
    estDurs: [40_000],
    dwells: [10_000, 10_000],
    stops: [mkStop(2, 'Toda', 500, 0), mkStop(4, 'D', 1000, 500)],
  };
  const routes = [semi, loc];
  const throughLinks = [{ fromId: 'semi', toId: 'loc', stationId: 2, dwellMs: 0 }];
  const throughOutByRouteIdx = buildThroughIndex(routes, throughLinks);
  const liveSnapshot = {
    ok: true,
    routes: {
      semi: {
        durations: [100_000],
        dwells: [10_000, 0],
        departures: [{ dev: 0, rels: semiRels }],
      },
      loc: {
        durations: [40_000],
        dwells: [10_000, 10_000],
        departures: [{ dev: 0, rels: locRels }],
      },
    },
  };
  prepareLiveSchedules(liveSnapshot, new Map(routes.map((r) => [r.id, r])));
  return {
    routes,
    stations,
    throughOutByRouteIdx,
    liveSnapshot,
    semi,
    loc,
    cand: {
      totalRailDist: 1000,
      transfers: 0,
      throughCount: 1,
      totalWalkDist: 0,
      legs: [
        { routeIdx: 0, route: semi, startIdx: 0, endIdx: 1, dist: 500, stops: semi.stops },
        { routeIdx: 1, route: loc, startIdx: 0, endIdx: 1, dist: 500, stops: loc.stops },
      ],
      connectors: [{ kind: 'through', sid: 2, dwellMs: 0 }],
    },
  };
}

test('Transit through-service matching rejects next departures before arrival in both realtime paths', () => {
  const nowEpoch = 1_800_000_000_000;
  const fixture = makeThroughFixture([128_000, 150_000]);
  // semi arrives Toda at +130s; loc at +128s is before arrival and must not be connected.
  const ev = evaluateCandidateRealtime(fixture, fixture.cand, nowEpoch, 0, 0);
  assert.ok(ev, 'valid later departure within tolerance must be selected');
  assert.equal(ev.legs[1].live.depMs, 150_000);
  assert.equal(ev.connectors[0].live.arrMs, 130_000);
  assert.equal(ev.connectors[0].live.dwellMs, 20_000);
  assert.equal(ev.live.lastArrMs, 190_000);

  const path = findRealtimeTransferPath(fixture, [0, 4], { nowEpochMs: nowEpoch, dtSinceFetch: 0 });
  assert.ok(path);
  assert.equal(path.legs[1].live.depMs, 150_000);
  assert.equal(path.connectors[0].live.depMs, 150_000);
  assert.equal(path.live.lastArrMs, 190_000);

  const invalidOnly = makeThroughFixture([128_000]);
  assert.equal(
    evaluateCandidateRealtime(invalidOnly, invalidOnly.cand, nowEpoch, 0, 0),
    null,
    'departure before previous arrival must not connect'
  );
  assert.equal(
    findRealtimeTransferPath(invalidOnly, [0, 4], { nowEpochMs: nowEpoch, dtSinceFetch: 0 }),
    null,
    'realtime transfer path must not use a departure before previous arrival'
  );
});

test('duplicate departures do not exhaust either through-service search budget', () => {
  const now = 1_800_000_000_000;
  // +30s arrives at +130s, outside the 25s window. Only +60s connects at +160s.
  const fixture = makeThroughFixture([160_000], [...Array(8).fill(30_000), 60_000]);
  const semi = fixture.liveSnapshot.routes.semi;
  const evaluated = evaluateCandidateRealtime(fixture, fixture.cand, now, 0, 0);
  const path = findRealtimeTransferPath(fixture, [0, 4], { nowEpochMs: now, dtSinceFetch: 0 });
  assert.deepEqual([evaluated, path].map(result => result?.legs[0].live.depMs), [60_000, 60_000]);
  assert.equal(semi._depList.length, 9, 'search must preserve all schedule entries');
});

test('Transit schedule preparation keeps ambiguous near-simultaneous departures separate', () => {
  const fixture = makeThroughFixture([10_000, 10_500]);
  const live = fixture.liveSnapshot.routes.loc;
  assert.equal(live._depList.length, 2);
  assert.deepEqual(live._depList.map((d) => d.t0), [10_000, 10_500]);
  const deps = findNextLiveDeps(live, 0, 0, 0, 2);
  assert.deepEqual(deps.map((d) => d.depMs), [10_000, 10_500]);
});

test('App station departure board excludes terminal stops and renders departure order/time with stopped state', () => {
  const appSrc = fs.readFileSync(path.join(ROOT, 'worker/public/app.js'), 'utf8');
  const start = appSrc.indexOf('function getStationLiveArrivals');
  assert.ok(start >= 0);
  const end = appSrc.indexOf('async function pollLiveMtr', start);
  const fnSrc = appSrc.slice(start, end > start ? end : start + 4000);
  const rt = { id: 'R', stops: [{ sid: 0, name: 'A' }, { sid: 1, name: 'B' }] };
  const routes = { R: { durations: [60000], dwells: [20000, 10000], departures: [{ dev: 0, rels: [30000, 10000] }] } };
  const routeById = new Map([['R', rt]]);
  prepareLiveSchedules({ routes }, routeById);
  const board = new Function('liveSnapshot', 'routeById', 'overlay', 'performance',
    'const isLiveFresh = () => true, liveBaseOffsetMs = 0, liveFetchedPerf = 0;\n' + fnSrc + '\nreturn getStationLiveArrivals;'
  )({ routes }, routeById, { routes: [rt] }, { now: () => 0 });
  assert.deepEqual(board(0).map(row => [row.arrSec, row.depSec]), [[-10, 10], [10, 30]]);
  assert.deepEqual(board(1), []);
  assert.ok(appSrc.includes('const depClock = fmtClock(a.depEpochMs)'), 'station panel must show departure time');
  assert.ok(appSrc.includes('a.depSec >= 60'), 'countdown must use departure seconds');
});
