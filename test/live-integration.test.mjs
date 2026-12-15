import test from 'node:test';
import assert from 'node:assert/strict';
import { buildLiveMtrSnapshot } from '../generator/live_mtr.mjs';
import { prepareLiveSchedules, findNextLiveDeps } from '../worker/public/routing/transit.js';
import { getStationDepartures, summarizeRoutes } from '../worker/public/sdk/live.js';

// Adjacent IDs cannot both be represented by a JS Number.
const id = '7FFFFFFFFFFFFFFF';
const serverTime = 1_800_000_000_000;
const stations = ['A', 'B', 'C'].map((name, i) => ({
  id: String(i + 1).padStart(16, '0'), name: '1', dwellTime: 10_000,
}));
const route = { id, name: '快速', stops: ['A', 'B', 'C'].map(name => ({ name, pf: '1' })) };

test('Map API → active train, station board and route search share the same corrected clock', async t => {
  const prev = process.env.MTR_API_URL;
  process.env.MTR_API_URL = 'http://mock.invalid';
  t.after(() => {
    if (prev === undefined) delete process.env.MTR_API_URL;
    else process.env.MTR_API_URL = prev;
  });
  let available = true;
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    switch (new URL(url).pathname) {
      case '/mtr/api/map/stations-and-routes':
        return Response.json({ data: { routes: [{ id, stations, durations: [60_000, 60_000] }] } });
      case '/mtr/api/map/clients': return Response.json({ data: { clients: [] } });
      case '/mtr/api/map/departures':
        // Terminal departure in 95s => scheduled origin departure 45s ago.
        return Response.json({ data: { cachedResponseTime: serverTime, departures: [
          { id, departures: [{ deviation: 2000, departures: [95_000, 86_355_000] }] },
        ] } });
      case '/mtr/api/map/arrivals': {
        requests.push(options);
        if (!available) return new Response('', { status: 503 });
        // B: scheduled +15s/+25s, actual +20s/+30s. Keep the signed long on the wire.
        const data = { currentTime: serverTime, arrivals: [{
          routeId: 'LONG', platformId: 123, platformName: '1', realtime: true, departureIndex: 0,
          arrival: serverTime + 20_000, departure: serverTime + 30_000, deviation: 5000,
        }] };
        return new Response(JSON.stringify({ data }).replace('"LONG"', '9223372036854775807'));
      }
      default: throw new Error(`Unexpected URL ${url}`);
    }
  });
  for (const expectedDelay of [5000, 2000]) {
    const snap = await buildLiveMtrSnapshot();
    assert.equal(snap.activeTrainHint, 1);
    assert.deepEqual(snap.routes[id].departures, [{ dev: expectedDelay, rels: [-45_000] }]);
    const live = { status: 'ok', data: snap, dtSinceFetch: 5000 };
    const overlay = { routes: [route] };
    assert.equal(summarizeRoutes(overlay, live)[0].activeCount, 1);
    const [board] = getStationDepartures(overlay, live, 'B');
    prepareLiveSchedules(snap, new Map([[id, route]]));
    const [search] = findNextLiveDeps(snap.routes[id], 1, 0, live.dtSinceFetch);
    assert.equal(search.depMs, 20_000 + expectedDelay);
    assert.equal(board.depSec * 1000, search.depMs);
    available = false;
  }
  assert.equal(requests.length, 2);
  assert.equal(requests[0].method, 'POST');
  assert.ok(JSON.parse(requests[0].body).stationIdsHex.includes(stations[1].id));
});
