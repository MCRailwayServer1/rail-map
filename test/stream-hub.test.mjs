import assert from 'node:assert/strict';
import test from 'node:test';
import { SharedStreamHub } from '../generator/stream_hub.mjs';
import { SseEventParser } from '../worker/public/routing/hybrid-transport.js';

const T0 = 1_800_000_000_000;
const flush = async () => { for (let i = 0; i < 8; i++) await new Promise(r => setImmediate(r)); };
class FakeScheduler {
  constructor() { this.now = 0; this.seq = 1; this.timers = []; }
  nowPerf = () => this.now;
  setTimer = (fn, ms) => {
    const id = this.seq++;
    this.timers.push({ id, at: this.now + Math.max(0, Number(ms) || 0), fn, cancelled: false });
    return id;
  };
  clearTimer = (id) => { const t = this.timers.find(x => x.id === id); if (t) t.cancelled = true; };
  async advance(ms) {
    const target = this.now + ms;
    for (;;) {
      const due = this.timers.filter(t => !t.cancelled && t.at <= target).sort((a, b) => a.at - b.at || a.id - b.id)[0];
      if (!due) break;
      this.now = due.at;
      due.cancelled = true;
      due.fn();
      await flush();
    }
    this.now = target;
    await flush();
  }
}
function fakeClient(opts = {}) {
  const parser = new SseEventParser({ maxEventBytes: 512 * 1024 });
  const events = [];
  let closed = false;
  let closeReason = null;
  let writes = 0;
  return {
    parser,
    events,
    get closed() { return closed; },
    get closeReason() { return closeReason; },
    get writes() { return writes; },
    client: {
      write(chunk) {
        writes++;
        if (closed) return false;
        if (opts.neverDrain) return false;
        for (const ev of parser.feed(chunk)) events.push(ev);
        return true;
      },
      close(reason) { closed = true; closeReason = reason; },
    },
  };
}
function makeHub(overrides = {}) {
  const sched = overrides.sched || new FakeScheduler();
  const counters = { live: 0, vehicles: 0, status: 0 };
  let vehicleSeq = 0;
  const hub = new SharedStreamHub({
    nowMs: () => T0 + sched.now,
    nowMonoMs: sched.nowPerf,
    setTimer: sched.setTimer,
    clearTimer: sched.clearTimer,
    fetchLive: async () => {
      counters.live++;
      if (overrides.fetchLive) return overrides.fetchLive(counters.live);
      return { ok: true, serverTime: T0 + sched.now, fetchedAt: T0 + sched.now, routes: {}, players: [] };
    },
    fetchVehicles: async () => {
      counters.vehicles++;
      if (overrides.fetchVehicles) return overrides.fetchVehicles(counters.vehicles);
      vehicleSeq++;
      return {
        ok: true, ageMs: 10,
        snapshot: { schemaVersion: 1, sessionId: 's', sequence: vehicleSeq, capturedAt: T0 + sched.now, dimension: 'minecraft:overworld', partial: false, vehicles: [] },
      };
    },
    statusProbe: overrides.statusProbe,
    intervalMs: overrides.intervalMs ?? 15000,
    heartbeatMs: overrides.heartbeatMs ?? 10000,
    maxQueueBytes: overrides.maxQueueBytes ?? 256 * 1024,
    maxEventBytes: overrides.maxEventBytes ?? 256 * 1024,
    statusProbeStoppedMs: overrides.statusProbeStoppedMs ?? 60000,
    statusProbeStartingMs: overrides.statusProbeStartingMs ?? 15000,
    statusProbeRunningMs: overrides.statusProbeRunningMs ?? 60000,
  });
  return { hub, sched, counters };
}

test('SSE hub shares 15s live/vehicles fetch across clients, multiplexes events, heartbeat does not refetch', async () => {
  const { hub, sched, counters } = makeHub();
  const c1 = fakeClient();
  const c2 = fakeClient();
  const id1 = hub.addClient(c1.client);
  hub.addClient(c2.client);
  assert.equal(typeof id1, 'number');
  await flush();
  assert.equal(counters.live, 1, 'initial live shared by both clients');
  assert.equal(counters.vehicles, 0, 'vehicles offset initial phase');
  // status event is present for each; schema envelope
  for (const c of [c1, c2]) {
    const st = c.events.find(e => e.event === 'status');
    assert.equal(st.data.schema, 'rail-map.sse/1');
  }
  const liveEvents1 = c1.events.filter(e => e.event === 'live');
  assert.equal(liveEvents1.length, 1);
  assert.equal(liveEvents1[0].data.payload.ok, true);
  assert.equal(liveEvents1[0].data.schema, 'rail-map.sse/1');
  await sched.advance(2000);
  assert.equal(counters.vehicles, 1, 'initial vehicles fetch shared');
  const veh = c2.events.find(e => e.event === 'vehicles');
  assert.ok(veh);
  assert.equal(veh.data.ageUpperMs, 10);
  assert.equal(veh.data.deliveryAllowanceMs, 250);
  assert.ok(Number.isFinite(veh.data.visibility.validUntilMs));
  assert.equal(veh.data.payload.partial, false);
  // Next scheduled live at t=15000 (not 15s after completion).
  await sched.advance(12999);
  assert.equal(counters.live, 1);
  assert.equal(counters.vehicles, 1);
  await sched.advance(1);
  assert.equal(counters.live, 2);
  assert.equal(counters.vehicles, 1);
  // Heartbeat at 10s intervals did not add fetches and keeps separate event type.
  const hb1 = c1.events.filter(e => e.event === 'heartbeat');
  assert.ok(hb1.length >= 1);
  assert.equal(hb1[0].data.type, 'heartbeat');
  assert.ok(/does not refresh/.test(hb1[0].data.note));
  const beforeFetch = { ...counters };
  await sched.advance(9000); // heartbeat around 20s / 30s? ensure pass a heartbeat boundary without live due at 30? live due at 30s! choose 9000 from t=15000 -> 24000 no live
  const afterHb = c1.events.filter(e => e.event === 'heartbeat').length;
  assert.ok(afterHb > hb1.length);
  assert.ok(counters.live - beforeFetch.live <= 0);
  // Reconnecting client gets cached fresh live and cached fresh vehicles within freshness window.
  const c3 = fakeClient();
  hub.addClient(c3.client);
  await flush();
  assert.ok(c3.events.some(e => e.event === 'live' && e.data.cached === true));
  assert.ok(c3.events.some(e => e.event === 'status'));
  await sched.advance(15000);
  assert.equal(c1.events.filter(e => e.event === 'live').length, c2.events.filter(e => e.event === 'live').length);
});

test('SSE hub independent schedules, no overlap/burst, slow client bounded close, no clients stops timers', async () => {
  const { hub, sched, counters } = makeHub({ intervalMs: 1000, heartbeatMs: 500, maxQueueBytes: 300 });
  // Make live fetch slow to test overlap skipping.
  let resolveLive = null;
  let slowFetch = true;
  const sched2 = new FakeScheduler();
  const h2 = new SharedStreamHub({
    nowMs: () => T0 + sched2.now, nowMonoMs: sched2.nowPerf, setTimer: sched2.setTimer, clearTimer: sched2.clearTimer,
    intervalMs: 1000, heartbeatMs: 500, maxEventBytes: 1024 * 1024,
    fetchLive: () => { counters.live++; if (slowFetch) return new Promise(r => { resolveLive = r; }); return Promise.resolve({ ok: true, serverTime: T0 + sched2.now, routes: {} }); },
    fetchVehicles: async () => ({ ok: true, ageMs: 10, snapshot: { schemaVersion: 1, sessionId: 's', sequence: 1, capturedAt: T0 + sched2.now, dimension: 'minecraft:overworld', partial: false, vehicles: [] } }),
  });
  const c = fakeClient();
  h2.addClient(c.client);
  await flush();
  assert.equal(counters.live, 1);
  // Advance 5 seconds while first live fetch is still in-flight: no overlapping fetch, cycles skipped, no burst.
  await sched2.advance(5000);
  assert.equal(counters.live, 1, 'overlapping cycles skipped without catch-up burst');
  // Resolve first fetch; next scheduled fetch should not immediately burst through missed cycles.
  resolveLive({ ok: true, serverTime: T0 + sched2.now, routes: {} });
  await flush();
  assert.equal(counters.live, 1);
  await sched2.advance(1);
  assert.ok(counters.live <= 2);
  // Slow client queue bounded: write=false forever; trigger several large vehicle events.
  h2.removeClient(c.client ? 1 : 1); // use recorded id? redo below with id
  h2.closeAll();
  const cSlow = fakeClient({ neverDrain: true });
  const sched3 = new FakeScheduler();
  const bigSnap = { schemaVersion: 1, sessionId: 's', sequence: 1, capturedAt: T0, dimension: 'minecraft:overworld', partial: false, vehicles: [], pad: 'x'.repeat(800) };
  const h3 = new SharedStreamHub({
    nowMs: () => T0 + sched3.now, nowMonoMs: sched3.nowPerf, setTimer: sched3.setTimer, clearTimer: sched3.clearTimer,
    intervalMs: 500, heartbeatMs: 1000, maxQueueBytes: 300,
    fetchLive: async () => ({ ok: true, serverTime: T0 + sched3.now, routes: {} }),
    fetchVehicles: async () => ({ ok: true, ageMs: 10, snapshot: bigSnap }),
  });
  const idSlow = h3.addClient(cSlow.client);
  const cFast = fakeClient();
  h3.addClient(cFast.client);
  await flush();
  await sched3.advance(1000);
  assert.equal(cSlow.closed, true, 'slow client closed when bounded queue exceeded');
  assert.equal(h3.getInfo().stats.slowClientsDropped >= 1, true);
  assert.equal(cFast.closed, false, 'fast client continues');
  assert.ok(cFast.events.some(e => e.event === 'vehicles'));
  // No clients => timers cleared and no upstream fetch.
  h3.removeClient(idSlow);
  for (const entry of h3._clients.keys()) h3.removeClient(entry);
  await flush();
  const info = h3.getInfo();
  assert.equal(info.clientCount, 0);
  assert.equal(info.timerActive, false);
  assert.equal(info.heartbeatActive, false);
  assert.equal(info.limits.maxQueueBytes, 300);
  assert.equal(info.limits.intervalMs, 500);
  assert.ok(info.stats.maxQueuedBytesObserved <= info.limits.maxQueueBytes);
  assert.ok(info.stats.maxQueueLengthObserved >= 0);
  const before = info.stats.fetchLive + info.stats.fetchVehicles;
  await sched3.advance(60000);
  const after = h3.getInfo().stats.fetchLive + h3.getInfo().stats.fetchVehicles;
  assert.equal(after, before, 'no upstream fetch when no clients');
  assert.equal(counters.live >= 1, true);
  void hub; void sched; void counters;
});

test('SSE hub statusProbe: stopped only probes at 60s/no normal fetch; starting vs normal zero remain distinct', async () => {
  const sched = new FakeScheduler();
  const calls = [];
  const probeStates = ['stopped', 'stopped', 'starting', 'running', 'running', 'running'];
  let probeIdx = 0;
  const counters = { live: 0, vehicles: 0, status: 0 };
  const hub = new SharedStreamHub({
    nowMs: () => T0 + sched.now, nowMonoMs: sched.nowPerf, setTimer: sched.setTimer, clearTimer: sched.clearTimer,
    intervalMs: 15000, heartbeatMs: 100000, statusProbeStoppedMs: 60000, statusProbeStartingMs: 15000, statusProbeRunningMs: 60000,
    statusProbe: async () => {
      counters.status++;
      const state = probeStates[Math.min(probeIdx++, probeStates.length - 1)];
      return { state, reason: `probe_${state}` };
    },
    fetchLive: async () => { counters.live++; return { ok: true, serverTime: T0 + sched.now, routes: {} }; },
    fetchVehicles: async () => {
      counters.vehicles++;
      return { ok: true, ageMs: 10, snapshot: { schemaVersion: 1, sessionId: 's', sequence: 1, capturedAt: T0 + sched.now, dimension: 'minecraft:overworld', partial: false, vehicles: [] } };
    },
  });
  const c = fakeClient();
  hub.addClient(c.client);
  await flush();
  assert.equal(counters.status, 1);
  assert.equal(counters.live, 0);
  assert.equal(counters.vehicles, 0);
  const st1 = c.events.filter(e => e.event === 'status').map(e => e.data.state);
  assert.ok(st1.includes('stopped'));
  await sched.advance(59999);
  assert.equal(counters.status, 1);
  assert.equal(counters.live, 0);
  await sched.advance(1);
  await flush();
  assert.equal(counters.status, 2);
  assert.equal(counters.live, 0, 'stopped state must not poll live upstream');
  // next status probe happens at 60s from previous? Actually stopped again schedules 60s; test jump 60000 => starting
  await sched.advance(60000);
  await flush();
  assert.equal(counters.status, 3);
  assert.equal(counters.live, 0, 'starting state must not fetch normal observations');
  // starting interval 15s -> running -> triggers immediate live/vehicles fetch
  await sched.advance(15000);
  await flush();
  assert.equal(counters.status, 4);
  await flush();
  assert.ok(counters.live >= 1);
  // normal zero snapshot is not stopped: state stays running, normalZero true
  await sched.advance(2000);
  await flush();
  assert.ok(counters.vehicles >= 1);
  assert.equal(hub.getInfo().state.state, 'running');
  assert.equal(hub.getInfo().state.normalZero, true);
  const events = c.events.map(e => e.event);
  assert.ok(events.includes('status'));
  assert.ok(events.includes('error') === false);
});

test('SSE hub error events carry fixed codes only and upstream error text is not leaked', async () => {
  const sched = new FakeScheduler();
  const hub = new SharedStreamHub({
    nowMs: () => T0 + sched.now, nowMonoMs: sched.nowPerf, setTimer: sched.setTimer, clearTimer: sched.clearTimer,
    intervalMs: 15000, heartbeatMs: 100000,
    fetchLive: async () => ({ ok: false, error: 'SECRET_DETAIL should not leak' }),
    fetchVehicles: async () => ({ ok: false, status: 503, error: 'TOKEN_LEAK bad upstream body' }),
  });
  const c = fakeClient();
  hub.addClient(c.client);
  await flush();
  await sched.advance(2000);
  await flush();
  const errors = c.events.filter(e => e.event === 'error');
  assert.equal(errors.length >= 2, true);
  for (const e of errors) {
    assert.equal(/SECRET|TOKEN|body/i.test(JSON.stringify(e.data)), false);
    assert.ok(/^[A-Z0-9_]+$/.test(e.data.code));
  }
  // Transition to degraded status broadcast but normal zero remains false.
  assert.ok(c.events.some(e => e.event === 'status' && e.data.state === 'degraded'));
});

test('SSE hub statusProbe: 0→1 reconnect probes immediately, does not reuse stale state, and waits before normal fetches', async () => {
  let probeStatus = 'stopped';
  let deferNext = false;
  let resolveDeferred = null;
  const { hub, sched, counters } = makeHub({
    heartbeatMs: 100000,
    statusProbe: () => {
      if (deferNext) {
        deferNext = false;
        return new Promise((resolve) => { resolveDeferred = resolve; });
      }
      return Promise.resolve({ state: probeStatus, reason: `probe_${probeStatus}` });
    },
  });
  const c1 = fakeClient();
  const id1 = hub.addClient(c1.client);
  await flush();
  assert.equal(hub.getInfo().stats.statusProbes, 1);
  assert.equal(hub.getInfo().state.state, 'stopped');
  assert.equal(counters.live, 0);
  assert.equal(counters.vehicles, 0);

  hub.removeClient(id1);
  assert.equal(hub.getInfo().clientCount, 0);
  assert.equal(hub.getInfo().timerActive, false);
  assert.equal(hub.getInfo().state.state, 'unknown', 'zero-client state is not retained as verified');
  assert.deepEqual(hub.getInfo().nextDue, { live: null, vehicles: null, status: null });

  // The real state changed while no viewer was connected (stopped -> running).
  probeStatus = 'running';
  deferNext = true;
  const c2 = fakeClient();
  const beforeLive = counters.live;
  const beforeVehicles = counters.vehicles;
  const id2 = hub.addClient(c2.client);
  assert.equal(hub.getInfo().stats.statusProbes, 2, '0→1 starts an immediate fresh status probe');
  assert.equal(hub.getInfo().state.state, 'unknown');
  await flush();
  assert.equal(resolveDeferred !== null, true);
  assert.equal(hub.getInfo().state.state, 'unknown');
  assert.equal(counters.live, beforeLive, 'no live fetch while waiting for the fresh status probe');
  assert.equal(counters.vehicles, beforeVehicles, 'no vehicle fetch while waiting for the fresh status probe');
  assert.deepEqual(
    c2.events.filter(e => e.event === 'status').map(e => e.data.state),
    ['unknown'],
    'new client must not receive the stale stopped status'
  );

  resolveDeferred({ state: 'running', reason: 'minecraft_running' });
  await flush();
  assert.equal(hub.getInfo().state.state, 'running');
  assert.ok(c2.events.some(e => e.event === 'status' && e.data.state === 'running'));
  assert.ok(counters.live >= 1, 'normal live polling starts after running is confirmed');
  assert.equal(sched.timers.some(t => !t.cancelled && t.at > sched.now), true);
  hub.removeClient(id2);
});

test('SSE hub statusProbe: additional viewers do not postpone stopped or running probe deadlines', async () => {
  let probeStatus = 'stopped';
  const { hub, sched } = makeHub({
    heartbeatMs: 100000,
    statusProbe: async () => ({ state: probeStatus, reason: `probe_${probeStatus}` }),
  });
  const c1 = fakeClient();
  const id1 = hub.addClient(c1.client);
  await flush();
  assert.equal(hub.getInfo().stats.statusProbes, 1);
  assert.equal(hub.getInfo().state.state, 'stopped');

  // Second viewer joins 30s into the 60s stopped probe interval.
  await sched.advance(30000);
  const c2 = fakeClient();
  const id2 = hub.addClient(c2.client);
  await flush();
  assert.equal(hub.getInfo().stats.statusProbes, 1);
  assert.equal(hub.getInfo().nextDue.status, 60000, 'second viewer must not push the deadline out');
  assert.ok(c2.events.some(e => e.event === 'status' && e.data.state === 'stopped'));

  // At t=60s the probe must run on the original schedule and observe recovery.
  probeStatus = 'running';
  await sched.advance(29999);
  assert.equal(hub.getInfo().stats.statusProbes, 1);
  await sched.advance(1);
  assert.equal(hub.getInfo().stats.statusProbes, 2);
  assert.equal(hub.getInfo().state.state, 'running');
  assert.equal(hub.getInfo().nextDue.status, 120000);

  // Third viewer joins 30s into the 60s running probe interval.
  await sched.advance(30000);
  const c3 = fakeClient();
  const id3 = hub.addClient(c3.client);
  await flush();
  assert.equal(hub.getInfo().stats.statusProbes, 2);
  assert.equal(hub.getInfo().nextDue.status, 120000, 'third viewer must not push the running deadline out');
  await sched.advance(29999);
  assert.equal(hub.getInfo().stats.statusProbes, 2);
  await sched.advance(1);
  assert.equal(hub.getInfo().stats.statusProbes, 3);
  assert.equal(hub.getInfo().state.state, 'running');

  hub.removeClient(id1);
  hub.removeClient(id2);
  hub.removeClient(id3);
});

test('SSE hub statusProbe: frequent reconnect cycles probe immediately and follow stopped/running/starting transitions', async () => {
  const states = ['stopped', 'running', 'starting', 'stopped', 'running'];
  let idx = 0;
  const { hub } = makeHub({
    heartbeatMs: 100000,
    statusProbe: async () => {
      const state = states[Math.min(idx++, states.length - 1)];
      return { state, reason: `probe_${state}` };
    },
  });
  for (let i = 0; i < states.length; i++) {
    const expected = states[i];
    const before = hub.getInfo().stats.statusProbes;
    const client = fakeClient();
    const id = hub.addClient(client.client);
    assert.equal(hub.getInfo().stats.statusProbes, before + 1, `cycle ${i}: reconnect probes immediately`);
    await flush();
    assert.equal(hub.getInfo().state.state, expected);
    assert.deepEqual(
      client.events.filter(e => e.event === 'status').map(e => e.data.state),
      ['unknown', expected],
      `cycle ${i}: client sees only the fresh transition`
    );
    hub.removeClient(id);
    assert.equal(hub.getInfo().clientCount, 0);
    assert.equal(hub.getInfo().timerActive, false);
    assert.equal(hub.getInfo().state.state, 'unknown');
  }
});

test('SSE hub statusProbe: reconnect during an in-flight probe reuses the result and next reconnect probes fresh', async () => {
  const resolvers = [];
  let calls = 0;
  const { hub } = makeHub({
    heartbeatMs: 100000,
    statusProbe: () => {
      calls++;
      return new Promise((resolve) => { resolvers.push(resolve); });
    },
  });
  const c1 = fakeClient();
  const id1 = hub.addClient(c1.client);
  await flush();
  assert.equal(calls, 1);
  assert.equal(hub.getInfo().stats.statusProbes, 1);

  // Disconnect while the first probe is still pending, then reconnect.
  hub.removeClient(id1);
  const c2 = fakeClient();
  const id2 = hub.addClient(c2.client);
  await flush();
  assert.equal(calls, 1, 'do not overlap a second statusProbe while one is in-flight');
  assert.equal(hub.getInfo().state.state, 'unknown');

  resolvers[0]({ state: 'running', reason: 'minecraft_running' });
  await flush();
  assert.equal(hub.getInfo().state.state, 'running');
  assert.ok(c2.events.some(e => e.event === 'status' && e.data.state === 'running'));

  // After a full zero-client gap the next connection must issue a new immediate probe.
  hub.removeClient(id2);
  const c3 = fakeClient();
  const id3 = hub.addClient(c3.client);
  await flush();
  assert.equal(calls, 2);
  assert.equal(hub.getInfo().stats.statusProbes, 2);
  resolvers[1]({ state: 'stopped', reason: 'runtime_stopped' });
  await flush();
  assert.equal(hub.getInfo().state.state, 'stopped');
  assert.ok(c3.events.some(e => e.event === 'status' && e.data.state === 'stopped'));
  hub.removeClient(id3);
});

function freshLiveSnapshot(nowMs, extra = {}) {
  return { ok: true, serverTime: T0 + nowMs, fetchedAt: T0 + nowMs, routes: {}, players: [], ...extra };
}
function freshVehicleEmission(nowMonoMs, extra = {}) {
  return {
    revision: 7,
    ageUpperMs: 25,
    visibility: { generation: 'g1', epoch: 1, validUntilMs: T0 + nowMonoMs + 60000, validForMs: 60000 },
    snapshot: { schemaVersion: 1, sessionId: 's', sequence: 7, capturedAt: T0 + nowMonoMs, dimension: 'minecraft:overworld', partial: false, vehicles: [] },
    emittedMono: nowMonoMs,
    ...extra,
  };
}

test('SSE hub cached delivery: stopped/starting/unknown reconnects withhold cached live/vehicles and do not fetch until running is confirmed', async () => {
  const sched = new FakeScheduler();
  let probeState = 'stopped';
  let deferredProbe = null;
  const { hub, counters } = makeHub({
    sched,
    intervalMs: 100000,
    heartbeatMs: 100000,
    statusProbe: async () => {
      if (deferredProbe) {
        const result = await deferredProbe;
        deferredProbe = null;
        return result;
      }
      return { state: probeState, reason: `probe_${probeState}` };
    },
  });
  const c1 = fakeClient();
  const id1 = hub.addClient(c1.client);
  await flush();
  assert.equal(hub.getInfo().state.state, 'stopped');
  assert.equal(counters.live, 0);
  assert.equal(counters.vehicles, 0);

  // Even if previous cache objects exist, stopped state must not deliver them.
  hub._lastLive = freshLiveSnapshot(sched.now);
  hub._lastVehicleEmission = freshVehicleEmission(sched.now);
  const c2 = fakeClient();
  const id2 = hub.addClient(c2.client);
  await flush();
  assert.equal(hub.getInfo().state.state, 'stopped');
  assert.equal(counters.live, 0);
  assert.equal(counters.vehicles, 0);
  assert.equal(c2.events.some(e => e.event === 'live' || e.event === 'vehicles'), false);
  assert.ok(c2.events.some(e => e.event === 'status' && e.data.state === 'stopped'));

  // Starting state also withholds cache and normal fetches.
  probeState = 'starting';
  await sched.advance(60000);
  assert.equal(hub.getInfo().state.state, 'starting');
  hub._lastLive = freshLiveSnapshot(sched.now);
  hub._lastVehicleEmission = freshVehicleEmission(sched.now);
  const c3 = fakeClient();
  const id3 = hub.addClient(c3.client);
  await flush();
  assert.equal(counters.live, 0);
  assert.equal(counters.vehicles, 0);
  assert.equal(c3.events.some(e => e.event === 'live' || e.event === 'vehicles'), false);
  assert.deepEqual(c3.events.filter(e => e.event === 'status').map(e => e.data.state), ['starting']);

  // Unknown (0→1 with probe pending) also sends no cached data and starts no normal fetch.
  hub.removeClient(id1);
  hub.removeClient(id2);
  hub.removeClient(id3);
  assert.equal(hub.getInfo().state.state, 'unknown');
  assert.equal(hub._lastLive, null);
  assert.equal(hub._lastVehicleEmission, null);
  let resolveProbe;
  deferredProbe = new Promise((resolve) => { resolveProbe = resolve; });
  const c4 = fakeClient();
  const id4 = hub.addClient(c4.client);
  assert.equal(hub.getInfo().state.state, 'unknown');
  await flush();
  assert.equal(counters.live, 0);
  assert.equal(counters.vehicles, 0);
  assert.equal(c4.events.some(e => e.event === 'live' || e.event === 'vehicles'), false);
  assert.deepEqual(c4.events.filter(e => e.event === 'status').map(e => e.data.state), ['unknown']);
  resolveProbe({ state: 'running', reason: 'minecraft_running' });
  await flush();
  assert.equal(hub.getInfo().state.state, 'running');
  assert.ok(counters.live >= 1, 'normal live fetch starts only after running is confirmed');
  assert.equal(c4.events.some(e => e.event === 'live' && e.data.cached === true), false);
  assert.ok(c4.events.some(e => e.event === 'live' && e.data.payload?.ok === true));
  await sched.advance(2000);
  assert.ok(counters.vehicles >= 1, 'normal vehicle fetch follows running confirmation');
  hub.removeClient(id4);
});

test('SSE hub cached live: fresh cache is delivered with original timestamp, stale/stale-flagged cache is withheld', async () => {
  const sched = new FakeScheduler();
  const { hub, counters } = makeHub({ sched, intervalMs: 1000000, heartbeatMs: 1000000 });
  const c1 = fakeClient();
  const id1 = hub.addClient(c1.client);
  await flush();
  assert.equal(counters.live, 1);

  // Fresh cached live: delivered to an additional client while running, preserving data timestamp.
  await sched.advance(1000);
  const c2 = fakeClient();
  const id2 = hub.addClient(c2.client);
  await flush();
  const live2 = c2.events.find(e => e.event === 'live');
  assert.ok(live2 && live2.data.cached === true);
  assert.equal(live2.data.serverTime, T0);
  assert.equal(live2.data.payload.serverTime, T0, 'cached event must not rewrite an old snapshot timestamp to now');
  assert.equal(live2.data.emittedAtMs, T0 + 1000);
  assert.equal(hub.getInfo().state.state, 'running');

  // Move past the live stale boundary without allowing a scheduled refresh.
  await sched.advance(94001); // now 95001ms after snapshot
  const c3 = fakeClient();
  const id3 = hub.addClient(c3.client);
  await flush();
  assert.equal(counters.live, 1, 'no refresh happened yet on the long interval');
  assert.equal(c3.events.some(e => e.event === 'live'), false, 'stale cached live must not be delivered as fresh');

  // Even a recent timestamp is not cache-delivered if the snapshot is explicitly stale.
  hub._lastLive = freshLiveSnapshot(sched.now, { stale: true });
  const c4 = fakeClient();
  const id4 = hub.addClient(c4.client);
  await flush();
  assert.equal(c4.events.some(e => e.event === 'live'), false);

  // Missing/invalid timestamps are fail-closed too.
  hub._lastLive = freshLiveSnapshot(sched.now, { serverTime: null, fetchedAt: null });
  const c5 = fakeClient();
  const id5 = hub.addClient(c5.client);
  await flush();
  assert.equal(c5.events.some(e => e.event === 'live'), false);
  hub.removeClient(id1); hub.removeClient(id2); hub.removeClient(id3); hub.removeClient(id4); hub.removeClient(id5);
});

test('SSE hub cached vehicles: enforces 2s age and explicit visibility validity/generation (fail-closed)', async () => {
  const sched = new FakeScheduler();
  const { hub, counters } = makeHub({
    sched,
    intervalMs: 1000000,
    heartbeatMs: 1000000,
    fetchVehicles: async () => {
      const nowMs = T0 + sched.now;
      return {
        ok: true, ageMs: 25,
        visibilityGeneration: 3, visibilityEpoch: 9,
        visibilityValidUntilMs: nowMs + 500,
        visibilityValidForMs: 500,
        snapshot: { schemaVersion: 1, sessionId: 's', sequence: 1, capturedAt: nowMs, dimension: 'minecraft:overworld', partial: false, vehicles: [] },
      };
    },
  });
  const c1 = fakeClient();
  const id1 = hub.addClient(c1.client);
  await flush();
  await sched.advance(2000); // initial vehicle fetch + visibility valid until t=2500
  assert.equal(counters.vehicles, 1);
  const emitted = hub._lastVehicleEmission;
  assert.equal(emitted.visibility.generation, 'g3');
  assert.equal(emitted.visibility.epoch, 9);

  // At t=2000 the cache is fresh and visibility valid for 500ms.
  const c2 = fakeClient();
  const id2 = hub.addClient(c2.client);
  await flush();
  const veh2 = c2.events.find(e => e.event === 'vehicles');
  assert.ok(veh2 && veh2.data.cached === true);
  assert.equal(veh2.data.ageUpperMs, 25);
  assert.equal(veh2.data.visibility.generation, 'g3');
  assert.equal(veh2.data.visibility.epoch, 9);
  assert.equal(veh2.data.visibility.validUntilMs, T0 + 2500);
  assert.equal(veh2.data.visibility.validForMs, 500);

  // At t=2600 vehicle age is still <=2s, but visibility expired at t=2500: withhold.
  await sched.advance(600);
  const c3 = fakeClient();
  const id3 = hub.addClient(c3.client);
  await flush();
  assert.equal(c3.events.some(e => e.event === 'vehicles'), false, 'expired visibility must not be cached-delivered');

  // Missing visibility metadata must fail closed (not deliver).
  hub._lastVehicleEmission = {
    ...emitted,
    ageUpperMs: 0,
    emittedMono: sched.now,
    visibility: { generation: 'g3', epoch: 9 },
  };
  const c4 = fakeClient();
  const id4 = hub.addClient(c4.client);
  await flush();
  assert.equal(c4.events.some(e => e.event === 'vehicles'), false, 'missing visibility validity must fail closed');

  // Missing generation must fail closed as well.
  hub._lastVehicleEmission = {
    ...emitted,
    ageUpperMs: 0,
    emittedMono: sched.now,
    visibility: { epoch: 9, validUntilMs: T0 + sched.now + 500 },
  };
  const c5 = fakeClient();
  const id5 = hub.addClient(c5.client);
  await flush();
  assert.equal(c5.events.some(e => e.event === 'vehicles'), false, 'missing visibility generation must fail closed');

  // Expired by vehicle age (>2000ms) with still-valid visibility: withhold.
  hub._lastVehicleEmission = freshVehicleEmission(sched.now);
  await sched.advance(2001);
  const c6 = fakeClient();
  const id6 = hub.addClient(c6.client);
  await flush();
  assert.equal(c6.events.some(e => e.event === 'vehicles'), false, 'vehicle cache older than 2s must not be delivered');
  hub.removeClient(id1); hub.removeClient(id2); hub.removeClient(id3); hub.removeClient(id4); hub.removeClient(id5); hub.removeClient(id6);
});
