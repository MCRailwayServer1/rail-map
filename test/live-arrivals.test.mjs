import assert from 'node:assert/strict';
import test from 'node:test';

import { correctLiveArrivals } from '../generator/live_arrivals.mjs';

const SERVER = 1_700_000_000_000;
const ROUTE_HEX = '0000000000000001';

function routeHexFromSigned(value) {
  return BigInt.asUintN(64, BigInt(value)).toString(16).toUpperCase().padStart(16, '0');
}

function stationHex(n) {
  return n.toString(16).toUpperCase().padStart(16, '0');
}

function makeRoute(overrides = {}) {
  // Stops: A(1), B(2), C(1); dwell 10s; hops 60s.
  // Offsets relative to origin scheduled departure:
  // stop0 arrival -10s / departure 0s
  // stop1 arrival 60s / departure 70s
  // stop2 arrival 130s / departure 140s
  return {
    durations: [60_000, 60_000],
    dwells: [10_000, 10_000, 10_000],
    stationIds: [stationHex(0xa1), stationHex(0xb2), stationHex(0xc3)],
    platformNames: ['1', '2', '1'],
    departures: [{ dev: 0, rels: [-20_000, 300_000] }],
    ...overrides,
  };
}

function arrival({
  routeId = '1',
  platformId = '12345678901234567890',
  platformName = '2',
  arrival: arrivalMs,
  departure,
  deviation = 0,
  realtime = true,
} = {}) {
  return {
    destination: 'C',
    arrival: arrivalMs,
    departure,
    deviation,
    realtime,
    departureIndex: 0,
    isTerminating: false,
    routeId,
    routeName: 'Test',
    routeNumber: '1',
    routeColor: 0,
    circularState: 'NONE',
    platformId,
    platformName,
  };
}

test('corrects a running trip deviation with signed-long route id conversion and splits only that group', async () => {
  const routeKey = routeHexFromSigned(-2); // FFFFFFFFFFFFFFFE
  const route = makeRoute({
    departures: [{ dev: 0, rels: [-20_000, 300_000] }],
  });
  const routes = { [routeKey]: route };
  const calls = [];

  const fetchArrivals = async (body) => {
    calls.push(body);
    // rel -20s: progress 20s -> target stop 1 (B, platform "2", station ...B2)
    // scheduled arrival = SERVER - 20s + 60s = SERVER + 40s
    // scheduled departure = SERVER - 20s + 70s = SERVER + 50s
    const scheduledArrival = SERVER + 40_000;
    const scheduledDeparture = SERVER + 50_000;
    const deviation = 15_000;
    return {
      data: {
        currentTime: SERVER + 20_000,
        arrivals: [
          arrival({
            routeId: '-2',
            platformName: '2',
            arrival: scheduledArrival + deviation,
            departure: scheduledDeparture + deviation,
            deviation,
          }),
        ],
      },
    };
  };

  const departuresRef = route.departures;
  await correctLiveArrivals(routes, SERVER, fetchArrivals);

  assert.equal(calls.length, 1, 'must make exactly one /map/arrivals request');
  assert.deepEqual(calls[0].stationIdsHex, [stationHex(0xb2)]);
  assert.ok(Number.isInteger(calls[0].maxCountPerPlatform) && calls[0].maxCountPerPlatform >= 1);
  assert.ok(Number.isInteger(calls[0].maxCountTotal) && calls[0].maxCountTotal > 0);

  assert.equal(routes[routeKey], route, 'route object must be updated in place');
  assert.equal(route.departures, departuresRef, 'departures array must be updated in place');
  assert.deepEqual(route.departures, [
    { dev: 15_000, rels: [-20_000] },
    { dev: 0, rels: [300_000] },
  ]);
  assert.deepEqual(
    route.departures.flatMap((g) => g.rels).sort((a, b) => a - b),
    [-20_000, 300_000],
    'no trips may be added or removed'
  );
});

test('matches a dwelling train at the origin stop with negative dwell offset and ignores non-realtime arrivals', async () => {
  const route = makeRoute({
    departures: [{ dev: 0, rels: [0, 300_000] }],
  });
  const routes = { [ROUTE_HEX]: route };

  // rel 0 -> progress 0 -> target stop 0 (A, platform "1").
  // scheduled arrival = SERVER - 10s; scheduled departure = SERVER.
  const calls = [];
  const fetchArrivals = async (body) => {
    calls.push(body);
    if (calls.length === 1) {
      // Non-realtime entry must be ignored even though the times match.
      const dev = 5_000;
      return {
        data: {
          currentTime: SERVER,
          arrivals: [
            arrival({
              routeId: '1',
              platformName: '1',
              arrival: SERVER - 10_000 + dev,
              departure: SERVER + dev,
              deviation: dev,
              realtime: false,
            }),
          ],
        },
      };
    }
    const dev = -4_000;
    return {
      data: {
        currentTime: SERVER,
        arrivals: [
          arrival({
            routeId: '1',
            platformName: '1',
            arrival: SERVER - 10_000 + dev,
            departure: SERVER + dev,
            deviation: dev,
            realtime: true,
          }),
        ],
      },
    };
  };

  await correctLiveArrivals(routes, SERVER, fetchArrivals);
  assert.equal(calls.length, 1);
  assert.deepEqual(route.departures, [{ dev: 0, rels: [0, 300_000] }]);

  await correctLiveArrivals(routes, SERVER, fetchArrivals);
  assert.equal(calls.length, 2);
  assert.deepEqual(route.departures, [
    { dev: -4_000, rels: [0] },
    { dev: 0, rels: [300_000] },
  ]);
});

test('matches a dwelling train at an intermediate stop', async () => {
  // rel -65s -> progress 65s -> dwelling at stop 1 (arr 60s, dep 70s).
  const route = makeRoute({
    departures: [{ dev: 0, rels: [-65_000] }],
  });
  const routes = { [ROUTE_HEX]: route };
  const calls = [];

  const fetchArrivals = async (body) => {
    calls.push(body);
    const dev = 12_000;
    const scheduledArrival = SERVER - 65_000 + 60_000;
    const scheduledDeparture = SERVER - 65_000 + 70_000;
    return {
      data: {
        currentTime: SERVER,
        arrivals: [
          arrival({
            routeId: '1',
            platformName: '2',
            arrival: scheduledArrival + dev,
            departure: scheduledDeparture + dev,
            deviation: dev,
          }),
        ],
      },
    };
  };

  await correctLiveArrivals(routes, SERVER, fetchArrivals);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].stationIdsHex, [stationHex(0xb2)]);
  assert.deepEqual(route.departures, [{ dev: 12_000, rels: [-65_000] }]);
});

test('leaves routes untouched on ambiguous, missing, mismatched, failed, or malformed responses', async () => {
  const baseRoute = () => makeRoute({
    departures: [{ dev: 0, rels: [-20_000, 300_000] }],
  });
  const scheduledArrival = SERVER - 20_000 + 60_000;
  const scheduledDeparture = SERVER - 20_000 + 70_000;

  const cases = [
    {
      name: 'ambiguous duplicate matches',
      fetchArrivals: async () => ({
        data: {
          currentTime: SERVER,
          arrivals: [
            arrival({
              routeId: '1',
              platformName: '2',
              arrival: scheduledArrival + 5_000,
              departure: scheduledDeparture + 5_000,
              deviation: 5_000,
            }),
            arrival({
              routeId: '1',
              platformName: '2',
              arrival: scheduledArrival + 9_000,
              departure: scheduledDeparture + 9_000,
              deviation: 9_000,
            }),
          ],
        },
      }),
    },
    {
      name: 'missing arrival',
      fetchArrivals: async () => ({ data: { currentTime: SERVER, arrivals: [] } }),
    },
    {
      name: 'platform mismatch',
      fetchArrivals: async () => {
        const dev = 5_000;
        return {
          data: {
            currentTime: SERVER,
            arrivals: [
              arrival({
                routeId: '1',
                platformName: '9',
                arrival: scheduledArrival + dev,
                departure: scheduledDeparture + dev,
                deviation: dev,
              }),
            ],
          },
        };
      },
    },
    {
      name: 'route mismatch',
      fetchArrivals: async () => {
        const dev = 5_000;
        return {
          data: {
            currentTime: SERVER,
            arrivals: [
              arrival({
                routeId: '2',
                platformName: '2',
                arrival: scheduledArrival + dev,
                departure: scheduledDeparture + dev,
                deviation: dev,
              }),
            ],
          },
        };
      },
    },
    {
      name: 'departure scheduled time off by 1ms',
      fetchArrivals: async () => {
        const dev = 5_000;
        return {
          data: {
            currentTime: SERVER,
            arrivals: [
              arrival({
                routeId: '1',
                platformName: '2',
                arrival: scheduledArrival + dev,
                departure: scheduledDeparture + dev + 1,
                deviation: dev,
              }),
            ],
          },
        };
      },
    },
    {
      name: 'fetch rejects',
      fetchArrivals: async () => {
        throw new Error('network down');
      },
    },
    {
      name: 'malformed response',
      fetchArrivals: async () => ({ data: { currentTime: SERVER } }),
    },
  ];

  for (const testCase of cases) {
    const route = baseRoute();
    const routes = { [ROUTE_HEX]: route };
    let calls = 0;
    await correctLiveArrivals(routes, SERVER, (body) => {
      calls++;
      return testCase.fetchArrivals(body);
    });
    assert.equal(calls, 1, `${testCase.name}: one request attempt expected`);
    assert.deepEqual(
      route.departures,
      [{ dev: 0, rels: [-20_000, 300_000] }],
      `${testCase.name}: routes must remain unchanged`
    );
  }
});

test('rejects duplicate candidate trips matching the same arrival record one-to-one', async () => {
  const route = makeRoute({
    departures: [
      { dev: 0, rels: [-20_000] },
      { dev: 0, rels: [-20_000] },
    ],
  });
  const routes = { [ROUTE_HEX]: route };
  const fetchArrivals = async () => {
    const dev = 5_000;
    return {
      data: {
        currentTime: SERVER,
        arrivals: [
          arrival({
            routeId: '1',
            platformName: '2',
            arrival: SERVER + 40_000 + dev,
            departure: SERVER + 50_000 + dev,
            deviation: dev,
          }),
        ],
      },
    };
  };

  await correctLiveArrivals(routes, SERVER, fetchArrivals);
  assert.deepEqual(route.departures, [
    { dev: 0, rels: [-20_000] },
    { dev: 0, rels: [-20_000] },
  ]);
});

test('a future trip at another batched station must not correct the running trip', async () => {
  const route = makeRoute({
    platformNames: ['1', '1', '1'],
    departures: [{ dev: 0, rels: [-20_000, 50_000] }],
  });
  const atOrigin = makeRoute({ departures: [{ dev: 0, rels: [5000] }] });
  const routes = { [ROUTE_HEX]: route, [routeHexFromSigned(2)]: atOrigin };
  const before = structuredClone(routes);
  let request;
  await correctLiveArrivals(routes, SERVER, async body => {
    request = body;
    // B of the running trip and A of the future trip both schedule +40s/+50s.
    return { data: { currentTime: SERVER, arrivals: [arrival({
      platformName: '1', arrival: SERVER + 45_000, departure: SERVER + 55_000, deviation: 5000,
    })] } };
  });
  assert.deepEqual(request.stationIdsHex.sort(), [stationHex(0xa1), stationHex(0xb2)]);
  assert.deepEqual(routes, before);
});

test('a terminal correction requires consistent terminating status when present', async () => {
  const route = makeRoute({ departures: [{ dev: 0, rels: [-100_000] }] });
  for (const isTerminating of [false, true]) {
    await correctLiveArrivals({ [ROUTE_HEX]: route }, SERVER, async () => ({
      data: { currentTime: SERVER, arrivals: [{
        ...arrival({ platformName: '1', arrival: SERVER + 32_000, departure: SERVER + 42_000, deviation: 2000 }),
        isTerminating,
      }] },
    }));
    assert.equal(route.departures[0].dev, isTerminating ? 2000 : 0);
  }
});

test('does not query future or already finished trips', async () => {
  const route = makeRoute({
    departures: [
      { dev: 0, rels: [300_000] }, // before origin dwell -> inactive
      { dev: 0, rels: [-200_000] }, // progress 200s > 140s -> finished
    ],
  });
  const routes = { [ROUTE_HEX]: route };
  let calls = 0;

  await correctLiveArrivals(routes, SERVER, async () => {
    calls++;
    return { data: { currentTime: SERVER, arrivals: [] } };
  });

  assert.equal(calls, 0);
  assert.deepEqual(route.departures, [
    { dev: 0, rels: [300_000] },
    { dev: 0, rels: [-200_000] },
  ]);
});

test('limits targets to one small request containing only active next stations', async () => {
  const routes = {};
  const activeStations = new Set();
  const futureOnlyStations = new Set();

  for (let i = 0; i < 12; i++) {
    const a = stationHex(0x1000 + i);
    const b = stationHex(0x2000 + i);
    const c = stationHex(0x3000 + i);
    activeStations.add(b);
    futureOnlyStations.add(c);
    const key = routeHexFromSigned(i + 1);
    routes[key] = makeRoute({
      stationIds: [a, b, c],
      departures: [
        { dev: 0, rels: [-20_000] }, // active, target stop 1 -> b
        { dev: 0, rels: [300_000] }, // future, must not be requested
      ],
    });
  }

  const calls = [];
  await correctLiveArrivals(routes, SERVER, async (body) => {
    calls.push(body);
    return { data: { currentTime: SERVER, arrivals: [] } };
  });

  assert.equal(calls.length, 1);
  const body = calls[0];
  assert.ok(body.stationIdsHex.length > 0 && body.stationIdsHex.length <= 8);
  assert.ok(body.stationIdsHex.length <= activeStations.size);
  for (const sid of body.stationIdsHex) {
    assert.ok(activeStations.has(sid), `unexpected non-active target station ${sid}`);
    assert.ok(!futureOnlyStations.has(sid), 'future trip station must not be requested');
  }
  assert.ok(body.maxCountTotal > 0 && body.maxCountTotal <= 32);
  assert.ok(body.maxCountPerPlatform >= 1 && body.maxCountPerPlatform <= 6);
});

test('updates trips inside one group with distinct deviations without adding or losing rels', async () => {
  const route = makeRoute({
    departures: [{ dev: 0, rels: [-20_000, 0] }],
  });
  const routes = { [ROUTE_HEX]: route };
  // Both trips are active:
  // rel -20s -> target stop 1 (B, platform "2"): scheduled arr SERVER+40s / dep SERVER+50s
  // rel 0    -> target stop 0 (A, platform "1"): scheduled arr SERVER-10s / dep SERVER
  const fetchArrivals = async (body) => {
    assert.deepEqual(body.stationIdsHex, [stationHex(0xa1), stationHex(0xb2)]);
    const devStop0 = 9_000;
    const devStop1 = 5_000;
    return {
      data: {
        currentTime: SERVER,
        arrivals: [
          arrival({
            routeId: '1',
            platformName: '1',
            arrival: SERVER - 10_000 + devStop0,
            departure: SERVER + devStop0,
            deviation: devStop0,
          }),
          arrival({
            routeId: '1',
            platformName: '2',
            arrival: SERVER + 40_000 + devStop1,
            departure: SERVER + 50_000 + devStop1,
            deviation: devStop1,
          }),
        ],
      },
    };
  };

  await correctLiveArrivals(routes, SERVER, fetchArrivals);
  assert.deepEqual(route.departures, [
    { dev: 5_000, rels: [-20_000] },
    { dev: 9_000, rels: [0] },
  ]);
});

test('does not merge separate departure groups that end up with the same corrected deviation', async () => {
  const route = makeRoute({
    departures: [
      { dev: 0, rels: [-20_000] },
      { dev: 0, rels: [0] },
    ],
  });
  const routes = { [ROUTE_HEX]: route };
  const dev = 7_000;

  const fetchArrivals = async () => ({
    data: {
      currentTime: SERVER,
      arrivals: [
        arrival({
          routeId: '1',
          platformName: '1',
          arrival: SERVER - 10_000 + dev,
          departure: SERVER + dev,
          deviation: dev,
        }),
        arrival({
          routeId: '1',
          platformName: '2',
          arrival: SERVER + 40_000 + dev,
          departure: SERVER + 50_000 + dev,
          deviation: dev,
        }),
      ],
    },
  });

  await correctLiveArrivals(routes, SERVER, fetchArrivals);
  assert.deepEqual(route.departures, [
    { dev: 7_000, rels: [-20_000] },
    { dev: 7_000, rels: [0] },
  ]);
});

test('skips malformed routes quietly and never calls fetch when no valid candidates exist', async () => {
  const routes = {
    [ROUTE_HEX]: makeRoute({
      platformNames: ['1', '2'], // mismatch -> invalid
      departures: [{ dev: 0, rels: [-20_000] }],
    }),
    BAD_KEY: makeRoute(),
  };
  let calls = 0;
  await correctLiveArrivals(routes, SERVER, async () => {
    calls++;
    return { data: { currentTime: SERVER, arrivals: [] } };
  });
  assert.equal(calls, 0);
  assert.deepEqual(routes[ROUTE_HEX].departures, [{ dev: 0, rels: [-20_000] }]);
});
