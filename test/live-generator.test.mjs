import assert from 'node:assert/strict';
import test, { after, before } from 'node:test';

import { buildLiveMtrSnapshot } from '../generator/live_mtr.mjs';

const API_BASE = 'http://mock-mtr.invalid';
const CACHED_RESPONSE_TIME = 1_800_000_000_000;
const HALF_DAY_MS = 43_200_000;

const MAIN_DWELLS = [10_000, 15_000, 20_000];
const MAIN_DURATIONS = [60_000, 90_000, 777_000]; // extra depot transition must be ignored
const MAIN_TOTAL_DUR = 60_000 + 90_000 + 15_000 + 20_000; // 185_000

const LONG_DWELLS = [1_000, 2_000];
const LONG_DURATIONS = [43_500_000];
const LONG_TOTAL_DUR = 43_500_000 + 2_000;

const ROUTES_RESPONSE = {
  data: {
    routes: [
      {
        id: 'route_main',
        hidden: false,
        stations: [
          { id: 'st_a', name: 'A', dwellTime: MAIN_DWELLS[0] },
          { id: 'st_b', name: 'B', dwellTime: MAIN_DWELLS[1] },
          { id: 'st_c', name: 'C', dwellTime: MAIN_DWELLS[2] },
        ],
        durations: MAIN_DURATIONS,
      },
      {
        id: 'route_long',
        hidden: false,
        stations: [
          { id: 'st_l1', name: 'L1', dwellTime: LONG_DWELLS[0] },
          { id: 'st_l2', name: 'L2', dwellTime: LONG_DWELLS[1] },
        ],
        durations: LONG_DURATIONS,
      },
    ],
  },
};

let depPayload = { data: { cachedResponseTime: CACHED_RESPONSE_TIME, departures: [] } };
let originalFetch;
let originalApiUrl;

function jsonResponse(body) {
  return { ok: true, status: 200, json: async () => body };
}

function setDepartures(departures, cachedResponseTime = CACHED_RESPONSE_TIME) {
  depPayload = { data: { cachedResponseTime, departures } };
}

before(() => {
  originalFetch = globalThis.fetch;
  originalApiUrl = process.env.MTR_API_URL;
  process.env.MTR_API_URL = API_BASE;
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u === `${API_BASE}/mtr/api/map/stations-and-routes`) {
      return jsonResponse(ROUTES_RESPONSE);
    }
    if (u === `${API_BASE}/mtr/api/map/departures`) {
      return jsonResponse(depPayload);
    }
    if (u === `${API_BASE}/mtr/api/map/clients`) {
      return jsonResponse({ data: { clients: [] } });
    }
    throw new Error(`Unexpected mock fetch URL: ${u}`);
  };
});

after(() => {
  globalThis.fetch = originalFetch;
  if (originalApiUrl === undefined) {
    delete process.env.MTR_API_URL;
  } else {
    process.env.MTR_API_URL = originalApiUrl;
  }
});

test('live generator converts upstream end-station departures to origin scheduled departures', async () => {
  setDepartures([
    {
      id: 'route_main',
      departures: [
        {
          deviation: 0,
          departures: [
            MAIN_TOTAL_DUR + 300_000,
            60_000,
          ],
        },
        {
          deviation: 12_000,
          departures: [
            MAIN_TOTAL_DUR + 300_000,
            MAIN_TOTAL_DUR - 190_000,
            MAIN_TOTAL_DUR + 3_590_000,
          ],
        },
      ],
    },
  ]);

  const snap = await buildLiveMtrSnapshot();

  assert.equal(snap.ok, true);
  assert.equal(snap.serverTime, CACHED_RESPONSE_TIME);
  assert.equal(snap.activeTrainHint, 2);

  const route = snap.routes.route_main;
  assert.deepEqual(route.durations, MAIN_DURATIONS);
  assert.deepEqual(route.dwells, MAIN_DWELLS);
  assert.deepEqual(route.stationIds, ['st_a', 'st_b', 'st_c']);
  assert.deepEqual(route.departures, [
    { dev: 0, rels: [300_000, -125_000] },
    { dev: 12_000, rels: [300_000, -190_000] },
  ]);
});

test('live generator applies deviation once and enforces range and active train window', async () => {
  const minRel = -(MAIN_TOTAL_DUR + MAIN_DWELLS[0] + 60_000); // -255_000
  const maxRel = 3_600_000;
  setDepartures([
    {
      id: 'route_main',
      departures: [
        {
          deviation: 0,
          departures: [
            minRel + MAIN_TOTAL_DUR,
            (minRel - 1) + MAIN_TOTAL_DUR,
            0,
            -1,
            MAIN_DWELLS[0] + MAIN_TOTAL_DUR,
            (MAIN_DWELLS[0] + 1) + MAIN_TOTAL_DUR,
            maxRel + MAIN_TOTAL_DUR,
            (maxRel + 1) + MAIN_TOTAL_DUR,
          ],
        },
        {
          deviation: 12_000,
          departures: [
            (maxRel - 10_000) + MAIN_TOTAL_DUR, // adj = maxRel + 2_000 -> excluded
            (maxRel - 12_000) + MAIN_TOTAL_DUR, // adj = maxRel -> included
          ],
        },
      ],
    },
  ]);

  const snap = await buildLiveMtrSnapshot();

  assert.equal(snap.activeTrainHint, 2);
  assert.deepEqual(snap.routes.route_main.departures, [
    {
      dev: 0,
      rels: [minRel, -MAIN_TOTAL_DUR, -MAIN_TOTAL_DUR - 1, MAIN_DWELLS[0], MAIN_DWELLS[0] + 1, maxRel],
    },
    { dev: 12_000, rels: [maxRel - 12_000] },
  ]);
});

test('live generator does not wrap upstream departures at 12 hours', async () => {
  const raw = HALF_DAY_MS + 100_000;
  setDepartures([
    {
      id: 'route_long',
      departures: [{ deviation: 0, departures: [raw] }],
    },
  ]);

  const snap = await buildLiveMtrSnapshot();

  assert.equal(snap.activeTrainHint, 1);
  assert.deepEqual(snap.routes.route_long.departures, [
    { dev: 0, rels: [raw - LONG_TOTAL_DUR] },
  ]);
});

test('live generator accepts a valid empty departures array as a normal snapshot', async () => {
  setDepartures([]);

  const snap = await buildLiveMtrSnapshot();

  assert.equal(snap.ok, true);
  assert.equal(snap.source, 'mtr4');
  assert.equal(snap.serverTime, CACHED_RESPONSE_TIME);
  assert.equal(snap.activeTrainHint, 0);
  assert.deepEqual(snap.routes, {});
  assert.deepEqual(snap.players, []);
  assert.ok(snap.timings.route_main);
});

test('live generator rejects malformed departures responses instead of treating them as empty', async () => {
  const invalidPayloads = [
    {},
    { data: null },
    { data: { departures: [] } },
    { data: { cachedResponseTime: 'not-a-time', departures: [] } },
    { data: { cachedResponseTime: CACHED_RESPONSE_TIME } },
    { data: { cachedResponseTime: CACHED_RESPONSE_TIME, departures: {} } },
    {
      data: {
        cachedResponseTime: CACHED_RESPONSE_TIME,
        departures: [{ id: 'route_main' }],
      },
    },
    {
      data: {
        cachedResponseTime: CACHED_RESPONSE_TIME,
        departures: [{ id: 'route_main', departures: [{ deviation: 0 }] }],
      },
    },
    {
      data: {
        cachedResponseTime: CACHED_RESPONSE_TIME,
        departures: [{ id: 'route_main', departures: [{ deviation: 0, departures: ['bad'] }] }],
      },
    },
  ];

  for (const payload of invalidPayloads) {
    depPayload = payload;
    await assert.rejects(
      buildLiveMtrSnapshot(),
      /Invalid \/map\/departures response/,
      `expected rejection for ${JSON.stringify(payload)}`
    );
  }
});
