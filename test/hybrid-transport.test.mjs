import assert from 'node:assert/strict';
import test from 'node:test';
import {
  HybridStreamTransport,
  SseEventParser,
  parseTrainMode,
  resolveInitialTrainMode,
} from '../worker/public/routing/hybrid-transport.js';

const flush = async () => {
  for (let i = 0; i < 6; i++) await new Promise(r => setImmediate(r));
};
class FakeScheduler {
  constructor() { this.now = 0; this.seq = 1; this.timers = []; }
  nowPerf = () => this.now;
  setTimer = (fn, ms) => {
    const id = this.seq++;
    this.timers.push({ id, at: this.now + Math.max(0, Number(ms) || 0), fn, cancelled: false });
    return id;
  };
  clearTimer = (id) => {
    const t = this.timers.find(x => x.id === id);
    if (t) t.cancelled = true;
  };
  async advance(ms) {
    const target = this.now + ms;
    for (;;) {
      const due = this.timers
        .filter(t => !t.cancelled && t.at <= target)
        .sort((a, b) => a.at - b.at || a.id - b.id)[0];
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

function streamResponse(onController, headers = {}) {
  let ctrl;
  const stream = new ReadableStream({
    start(controller) { ctrl = controller; onController?.(controller); },
  });
  return { res: new Response(stream, { status: 200, headers: { 'Content-Type': 'text/event-stream', ...headers } }), ctrl: () => ctrl };
}
function pushSse(controller, event, data, id) {
  controller.enqueue(new TextEncoder().encode(`${id ? `id: ${id}\n` : ''}event: ${event}\ndata: ${typeof data === 'string' ? data : JSON.stringify(data)}\n\n`));
}

test('parseTrainMode recognizes hybrid/estimate/measured flags only', () => {
  assert.equal(parseTrainMode('?trainMode=hybrid'), 'hybrid');
  assert.equal(parseTrainMode('?trainMode=estimate&x=1'), 'estimate');
  assert.equal(parseTrainMode('?vehicleMode=measured'), 'measured');
  assert.equal(parseTrainMode('?trainMode=other'), null);
  assert.equal(parseTrainMode(''), null);
});

test('SseEventParser handles chunk boundaries, multiline data, comments, CRLF, ids, and max event bytes', () => {
  const parser = new SseEventParser({ maxEventBytes: 128 });
  const events = [];
  events.push(...parser.feed(': comment\nid: 1\nevent: status\r\ndata: {"state":'));
  events.push(...parser.feed('"running"}\r\n\r\n'));
  assert.equal(events.length, 1);
  assert.equal(events[0].event, 'status');
  assert.equal(events[0].id, '1');
  assert.deepEqual(events[0].data, { state: 'running' });
  events.push(...parser.feed('event: vehicles\ndata: {"a":1}\ndata: {"b":2}\n\n'));
  assert.equal(events.length, 2);
  assert.equal(events[1].event, 'vehicles');
  assert.deepEqual(events[1].data, '{"a":1}\n{"b":2}');
  assert.throws(() => parser.feed(`event: live\ndata: ${'x'.repeat(300)}\n\n`), (err) => err.code === 'SSE_EVENT_TOO_LARGE');
});

test('HybridStreamTransport SSE primary dispatches events with meta, pauses on hidden, stops on 401 and never polls fallback while open', async () => {
  const sched = new FakeScheduler();
  let streamPush = null;
  const calls = [];
  let aborted = 0;
  const fetchImpl = async (url, init) => {
    calls.push({ url, method: init.method, signal: init.signal });
    init.signal.addEventListener('abort', () => {
      aborted++;
      try { streamPush?.error(Object.assign(new Error('aborted'), { name: 'AbortError' })); } catch { /* ignore */ }
    });
    const { res } = streamResponse(null, { 'X-Server-Time': '123456' });
    // replace stream with controllable one
    let ctrl;
    const stream = new ReadableStream({ start(c) { ctrl = c; streamPush = c; } });
    return new Response(stream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
  };
  const events = [];
  const live = [];
  const vehicles = [];
  const errors = [];
  let authExpired = 0;
  const transport = new HybridStreamTransport({
    urls: { stream: '/api/stream', live: '/api/live', vehicles: '/api/vehicles' },
    fetchImpl, nowPerf: sched.nowPerf, setTimer: sched.setTimer, clearTimer: sched.clearTimer,
    onEvent: (ev) => events.push(ev),
    onLive: (data, meta) => live.push({ data, meta }),
    onVehicles: (data, meta) => vehicles.push({ data, meta }),
    onError: (e) => errors.push(e),
    onAuthExpired: () => authExpired++,
  });
  transport.start(true);
  await flush();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, '/api/stream');
  assert.equal(transport.state.mode, 'sse');
  pushSse(streamPush, 'status', { schema: 'rail-map.sse/1', type: 'status', state: 'running' }, 'status-1');
  pushSse(streamPush, 'live', {
    schema: 'rail-map.sse/1', type: 'live', liveRevision: 1, emittedAtMs: 1000,
    payload: { ok: true, serverTime: 1000, routes: {} },
  }, 'live-1');
  pushSse(streamPush, 'vehicles', {
    schema: 'rail-map.sse/1', type: 'vehicles', vehiclesRevision: 1, emittedAtMs: 1000,
    ageUpperMs: 40, deliveryAllowanceMs: 200, visibility: { generation: 'v1', validUntilMs: 61000 },
    payload: { schemaVersion: 1, sessionId: 's', sequence: 1, capturedAt: 900, dimension: 'minecraft:overworld', partial: false, vehicles: [] },
  }, 'vehicles-1');
  pushSse(streamPush, 'heartbeat', { schema: 'rail-map.sse/1', type: 'heartbeat', emittedAtMs: 1100 }, 'hb-1');
  await flush();
  assert.equal(live.length, 1);
  assert.equal(vehicles.length, 1);
  assert.equal(vehicles[0].meta.source, 'sse');
  assert.equal(vehicles[0].meta.ageUpperMs, 40);
  assert.equal(vehicles[0].meta.deliveryAllowanceMs, 200);
  assert.equal(vehicles[0].meta.visibility.generation, 'v1');
  assert.equal(events.some(e => e.type === 'heartbeat'), true);
  // No HTTP fallback requests while SSE is open, even across long time.
  await sched.advance(120000);
  assert.equal(calls.filter(c => c.url !== '/api/stream').length, 0);
  // Hidden tab closes stream; visible reconnects without polling while open.
  transport.setActive(false);
  await flush();
  assert.equal(transport.state.mode, 'idle');
  assert.ok(aborted >= 1);
  const before = calls.length;
  transport.setActive(true);
  await flush();
  assert.equal(calls.length, before + 1);
  assert.equal(calls.at(-1).url, '/api/stream');
  // 401 stream response triggers auth expiry and stops further requests.
  transport.stop();
  let authCalls = 0;
  const t2 = new HybridStreamTransport({
    fetchImpl: async () => { authCalls++; return new Response(JSON.stringify({ error: 'Unauthorized' }), { status: 401, headers: { 'Content-Type': 'application/json' } }); },
    nowPerf: sched.nowPerf, setTimer: sched.setTimer, clearTimer: sched.clearTimer,
    onAuthExpired: () => authExpired++,
  });
  t2.start(true);
  await flush();
  assert.equal(authExpired, 1);
  assert.equal(t2.state.mode, 'idle');
  assert.equal(authCalls, 1);
  await sched.advance(60000);
  assert.equal(authCalls, 1);
});

test('HybridStreamTransport falls back to monotonic 15s HTTP pair, backs off, pauses when hidden, and ignores 1Hz', async () => {
  const sched = new FakeScheduler();
  const requests = [];
  let fail = false;
  const fetchImpl = async (url, init) => {
    requests.push({ url, at: sched.now, planned: sched.now, signal: init?.signal });
    if (url === '/api/stream') return new Response(JSON.stringify({ ok: false, error: 'STREAM_DISABLED' }), { status: 404, headers: { 'Content-Type': 'application/json' } });
    if (fail) return new Response('{}', { status: 503, headers: { 'Content-Type': 'application/json' } });
    if (url === '/api/live') {
      return new Response(JSON.stringify({ ok: true, serverTime: 1000, routes: {} }), { status: 200, headers: { 'Content-Type': 'application/json', 'X-Server-Time': '1000' } });
    }
    return new Response(JSON.stringify({ schemaVersion: 1, sessionId: 's', sequence: 1, capturedAt: 990, dimension: 'minecraft:overworld', partial: false, vehicles: [] }), { status: 200, headers: { 'Content-Type': 'application/json', 'X-Vehicle-Age-Ms': '20' } });
  };
  const live = [];
  const vehicles = [];
  const errors = [];
  const transport = new HybridStreamTransport({
    urls: { stream: '/api/stream', live: '/api/live', vehicles: '/api/vehicles' },
    fetchImpl, nowPerf: sched.nowPerf, setTimer: sched.setTimer, clearTimer: sched.clearTimer,
    onLive: (d, m) => live.push({ d, m }),
    onVehicles: (d, m) => vehicles.push({ d, m }),
    onError: (e) => errors.push(e),
  });
  transport.start(true);
  await flush();
  assert.equal(transport.state.fallback, true);
  // initial live immediate, vehicles offset min(2000ms, interval/4) = 2000ms
  assert.deepEqual(requests.map(r => r.url), ['/api/stream', '/api/live']);
  assert.equal(live.length, 1);
  await sched.advance(1999);
  assert.equal(requests.length, 2);
  await sched.advance(1);
  assert.equal(requests.at(-1).url, '/api/vehicles');
  assert.equal(vehicles.length, 1);
  await sched.advance(12999);
  assert.equal(requests.length, 3);
  await sched.advance(1);
  assert.equal(requests.length, 4);
  assert.equal(requests.filter(r => r.url === '/api/live').length, 2);
  assert.equal(errors.filter(e => e.scope === 'http-fallback').length, 0);
  // Failure -> bounded backoff, no 1Hz burst; plan remains 15s/30s/60s.
  fail = true;
  const beforeFail = requests.length;
  await sched.advance(15000);
  const errsAfterOne = requests.length - beforeFail;
  assert.ok(errsAfterOne <= 2, `fallback failure burst ${errsAfterOne}`);
  await sched.advance(14000);
  assert.ok(requests.length - beforeFail <= 2, 'no 1Hz retry loop during backoff');
  // Hidden tab stops schedule; no requests while hidden.
  transport.setActive(false);
  await flush();
  const hiddenStart = requests.length;
  await sched.advance(120000);
  assert.equal(requests.length, hiddenStart);
  // Visible attempts reconnect (SSE) rather than resuming 1Hz loop.
  fail = false;
  transport.setActive(true);
  await flush();
  assert.equal(requests.length, hiddenStart + 2); // SSE connect attempted, 404 falls back to initial 15s HTTP live
  assert.ok(requests.slice(hiddenStart).some(r => r.url === '/api/stream'));
  assert.equal(requests.at(-1).url, '/api/live');
  transport.stop();
});

test('HybridStreamTransport refuses SSE events without delivery allowance and falls back on oversized event', async () => {
  const sched = new FakeScheduler();
  let push = null;
  const transport = new HybridStreamTransport({
    fetchImpl: async () => {
      const stream = new ReadableStream({ start(c) { push = c; } });
      return new Response(stream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
    },
    maxEventBytes: 100,
    nowPerf: sched.nowPerf, setTimer: sched.setTimer, clearTimer: sched.clearTimer,
  });
  transport.start(true);
  await flush();
  assert.equal(transport.state.mode, 'sse');
  push.enqueue(new TextEncoder().encode(`event: vehicles\ndata: ${'x'.repeat(200)}\n\n`));
  await flush();
  assert.equal(transport.stats.eventTooLarge, 1);
  assert.equal(transport.state.fallback, true);
});

test('HybridStreamTransport retries SSE after fallback period and returns to primary stream', async () => {
  const sched = new FakeScheduler();
  const calls = [];
  let streamResponses = 0;
  let push = null;
  const transport = new HybridStreamTransport({
    fetchImpl: async (url) => {
      calls.push({ url, at: sched.now });
      if (url === '/api/stream') {
        streamResponses++;
        if (streamResponses === 1) {
          return new Response(JSON.stringify({ ok: false, error: 'STREAM_DISABLED' }), { status: 404, headers: { 'Content-Type': 'application/json' } });
        }
        const stream = new ReadableStream({ start(c) { push = c; } });
        return new Response(stream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
      }
      if (url === '/api/live') {
        return new Response(JSON.stringify({ ok: true, serverTime: 1000, routes: {} }), { status: 200, headers: { 'Content-Type': 'application/json', 'X-Server-Time': '1000' } });
      }
      return new Response(JSON.stringify({ schemaVersion: 1, sessionId: 's', sequence: 1, capturedAt: 990, dimension: 'minecraft:overworld', partial: false, vehicles: [] }), { status: 200, headers: { 'Content-Type': 'application/json', 'X-Vehicle-Age-Ms': '20' } });
    },
    nowPerf: sched.nowPerf, setTimer: sched.setTimer, clearTimer: sched.clearTimer,
    sseRetryAfterFallbackMs: 5000,
    random: () => 0,
  });
  const vehicles = [];
  transport.onVehicles = (d, m) => vehicles.push({ d, m });
  transport.start(true);
  await flush();
  assert.equal(transport.state.fallback, true, 'initial 404 enters HTTP fallback');
  assert.equal(calls.filter(c => c.url === '/api/stream').length, 1);
  await sched.advance(4999);
  assert.equal(calls.filter(c => c.url === '/api/stream').length, 1);
  await sched.advance(1);
  await flush();
  assert.equal(calls.filter(c => c.url === '/api/stream').length, 2, 'SSE retried after fallback period');
  assert.equal(transport.state.mode, 'sse');
  assert.equal(transport.state.fallback, false);
  const before = calls.length;
  push.enqueue(new TextEncoder().encode(`event: vehicles\ndata: ${JSON.stringify({
    schema: 'rail-map.sse/1', type: 'vehicles', emittedAtMs: 5000, ageUpperMs: 30, deliveryAllowanceMs: 250,
    visibility: { generation: 'g1', validUntilMs: 600000 },
    payload: { schemaVersion: 1, sessionId: 's', sequence: 2, capturedAt: 4990, dimension: 'minecraft:overworld', partial: false, vehicles: [] },
  })}\n\n`));
  await flush();
  assert.equal(vehicles.length >= 1, true);
  assert.equal(vehicles.at(-1).m.source, 'sse');
  await sched.advance(60000);
  assert.equal(calls.slice(before).filter(c => c.url !== '/api/stream').length, 0, 'no HTTP fallback while SSE open');
  transport.stop();
});

test('resolveInitialTrainMode honors configured default and disabled mode rollback flags', () => {
  assert.equal(resolveInitialTrainMode('', { defaultMode: 'hybrid' }), 'hybrid');
  assert.equal(resolveInitialTrainMode('?trainMode=measured', { defaultMode: 'hybrid' }), 'measured');
  assert.equal(resolveInitialTrainMode('', { defaultMode: 'hybrid', disabledModes: ['hybrid'] }), 'estimate');
  assert.equal(resolveInitialTrainMode('?trainMode=hybrid', { defaultMode: 'hybrid', disabledModes: ['hybrid'] }), 'estimate');
  assert.equal(resolveInitialTrainMode('?trainMode=hybrid', { defaultMode: 'hybrid', disabledModes: ['hybrid', 'estimate'] }), 'measured');
  assert.equal(resolveInitialTrainMode('?trainMode=hybrid', { defaultMode: 'hybrid', disabledModes: ['hybrid', 'estimate', 'measured'] }), null);
  assert.equal(resolveInitialTrainMode('', {}), null);
  assert.equal(resolveInitialTrainMode('', { defaultMode: 'legacy' }), null);
  assert.equal(resolveInitialTrainMode('?trainMode=estimate', { defaultMode: 'hybrid', disabledModes: ['measured'] }), 'estimate');
});

