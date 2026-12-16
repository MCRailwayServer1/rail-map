import assert from 'node:assert/strict';
import test from 'node:test';
import workerHandler from '../worker/src/index.ts';
import { signSession } from '../worker/src/auth.ts';

const SESSION_SECRET = 'stream-worker-test-session-secret-at-least-32-bytes';
async function authHeader() {
  const token = await signSession(
    { sub: 'u1', name: 'tester', exp: Math.floor(Date.now() / 1000) + 3600 },
    SESSION_SECRET
  );
  return { Cookie: `rail_map_session=${token}` };
}
function makeEnv(overrides = {}) {
  return {
    AUTH_MODE: 'password',
    SESSION_SECRET,
    MAP_PASSWORD: 'pw',
    LIVE_STREAM_UPSTREAM_URL: 'https://stream-origin.example.test/api/stream',
    LIVE_UPSTREAM_SECRET: 'shared-tunnel-secret',
    ASSETS: { fetch: async () => new Response('Not Found', { status: 404 }) },
    MAP_BUCKET: {},
    ...overrides,
  };
}
function withMockFetch(t, impl) {
  const original = globalThis.fetch;
  const mock = t.mock.method(globalThis, 'fetch', impl);
  t.after(() => { if (globalThis.fetch === mock) globalThis.fetch = original; });
  return mock;
}

test('Worker /api/stream auth boundary, method, disabled and secret forwarding', async (t) => {
  const fetchMock = withMockFetch(t, async () => { throw new Error('should not call upstream'); });
  const unauth = await workerHandler.fetch(new Request('https://map.example.test/api/stream'), makeEnv());
  assert.equal(unauth.status, 401);
  assert.equal(unauth.headers.get('Cache-Control'), 'no-store');
  assert.deepEqual(await unauth.json(), { error: 'Unauthorized' });
  const headers = await authHeader();
  const post = await workerHandler.fetch(new Request('https://map.example.test/api/stream', { method: 'POST', headers }), makeEnv());
  assert.equal(post.status, 405);
  assert.equal(post.headers.get('Allow'), 'GET');
  const disabled = await workerHandler.fetch(new Request('https://map.example.test/api/stream', { headers }), makeEnv({ LIVE_STREAM_UPSTREAM_URL: '' }));
  assert.equal(disabled.status, 404);
  assert.deepEqual(await disabled.json(), { ok: false, error: 'STREAM_DISABLED' });
  assert.equal(fetchMock.mock.callCount(), 0);
});

test('Worker /api/stream relays ReadableStream without buffering, only configured URL + secret, safe headers', async (t) => {
  let observedUrl = null;
  let observedInit = null;
  const fetchMock = withMockFetch(t, async (url, init) => {
    observedUrl = String(url);
    observedInit = init;
    const chunks = [
      new TextEncoder().encode('event: status\ndata: {"state":"running"}\n\n'),
      new TextEncoder().encode('event: heartbeat\ndata: {"type":"heartbeat"}\n\n'),
    ];
    let i = 0;
    const stream = new ReadableStream({
      pull(controller) {
        if (i < chunks.length) controller.enqueue(chunks[i++]);
        else controller.close();
      },
    });
    return new Response(stream, {
      status: 200,
      headers: {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'X-Secret-Leak': 'must-not-forward',
        'Set-Cookie': 'upstream=secret',
      },
    });
  });
  const headers = await authHeader();
  const res = await workerHandler.fetch(
    new Request('https://map.example.test/api/stream?ignored=1', { headers: { ...headers, 'X-Client-Extra': 'no' } }),
    makeEnv()
  );
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('Content-Type'), 'text/event-stream; charset=utf-8');
  assert.equal(res.headers.get('Cache-Control'), 'private, no-store, no-cache, no-transform');
  assert.equal(res.headers.get('X-Accel-Buffering'), 'no');
  assert.equal(res.headers.get('X-Secret-Leak'), null);
  assert.equal(res.headers.get('Set-Cookie'), null);
  assert.equal(observedUrl, 'https://stream-origin.example.test/api/stream');
  assert.equal(observedInit.method, 'GET');
  assert.equal(observedInit.redirect, 'manual');
  assert.equal(observedInit.headers['X-Live-Secret'], 'shared-tunnel-secret');
  assert.equal(observedInit.headers['X-Client-Extra'], undefined);
  const reader = res.body.getReader();
  const chunks = [];
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(Buffer.from(value).toString('utf8'));
  }
  assert.equal(chunks.join('').includes('event: heartbeat'), true);
  assert.equal(fetchMock.mock.callCount(), 1);
});

test('Worker /api/stream rejects redirects and non-SSE/error upstream with fixed codes and no body leak', async (t) => {
  const headers = await authHeader();
  withMockFetch(t, async () => new Response('redirect body', { status: 302, headers: { Location: 'https://evil.example/' } }));
  let res = await workerHandler.fetch(new Request('https://map.example.test/api/stream', { headers }), makeEnv());
  assert.equal(res.status, 502);
  assert.deepEqual(await res.json(), { ok: false, error: 'STREAM_UPSTREAM_REDIRECT' });
  assert.equal(res.headers.get('Location'), null);

  withMockFetch(t, async () => new Response('SECRET upstream error body', { status: 503, headers: { 'Content-Type': 'text/event-stream' } }));
  res = await workerHandler.fetch(new Request('https://map.example.test/api/stream', { headers }), makeEnv());
  assert.equal(res.status, 502);
  assert.deepEqual(await res.json(), { ok: false, error: 'STREAM_UPSTREAM_ERROR' });

  withMockFetch(t, async () => new Response('{"ok":true}', { status: 200, headers: { 'Content-Type': 'application/json' } }));
  res = await workerHandler.fetch(new Request('https://map.example.test/api/stream', { headers }), makeEnv());
  assert.equal(res.status, 502);
  assert.deepEqual(await res.json(), { ok: false, error: 'STREAM_INVALID_CONTENT_TYPE' });
});

test('Worker /api/stream cancels upstream when client cancels and enforces bounded connection lifetime', async (t) => {
  let upstreamCancelled = false;
  withMockFetch(t, async () => {
    const stream = new ReadableStream({
      start(controller) { controller.enqueue(new TextEncoder().encode('event: heartbeat\ndata: {}\n\n')); },
      cancel() { upstreamCancelled = true; },
    });
    return new Response(stream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
  });
  const headers = await authHeader();
  let res = await workerHandler.fetch(new Request('https://map.example.test/api/stream', { headers }), makeEnv({ STREAM_MAX_LIFETIME_SECONDS: '3600' }));
  const reader = res.body.getReader();
  await reader.read();
  await reader.cancel('client_unsubscribe');
  assert.equal(upstreamCancelled, true);

  // Minimum lifetime 1s: stream closes on its own and reconnection will re-authenticate.
  upstreamCancelled = false;
  withMockFetch(t, async () => {
    const stream = new ReadableStream({
      start() { /* no chunks; stay open until upstream cancel */ },
      cancel() { upstreamCancelled = true; },
    });
    return new Response(stream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
  });
  res = await workerHandler.fetch(new Request('https://map.example.test/api/stream', { headers }), makeEnv({ STREAM_MAX_LIFETIME_SECONDS: '0.01' }));
  const r2 = res.body.getReader();
  const done = await Promise.race([
    r2.read().then((x) => x.done),
    new Promise((resolve) => setTimeout(() => resolve('timeout'), 3000)),
  ]);
  assert.equal(done, true, 'stream should close after bounded lifetime (~1s minimum)');
  assert.equal(upstreamCancelled, true);
});

test('Worker default train mode: staging config injects mode into index HTML only when configured and authenticated', async () => {
  const assets = {
    fetch: async () => new Response('<!doctype html><html><head><title>Rail Map</title></head><body></body></html>', {
      status: 200,
      headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'public, max-age=0' },
    }),
  };
  const headers = await authHeader();
  const unauth = await workerHandler.fetch(new Request('https://map.example.test/', {}), makeEnv({ ASSETS: assets, DEFAULT_TRAIN_MODE: 'hybrid' }));
  assert.equal(unauth.status, 302);
  assert.ok(String(unauth.headers.get('Location')).endsWith('/auth/login'));
  const injected = await workerHandler.fetch(new Request('https://map.example.test/', { headers }), makeEnv({ ASSETS: assets, DEFAULT_TRAIN_MODE: 'hybrid' }));
  assert.equal(injected.status, 200);
  assert.equal(injected.headers.get('Content-Type'), 'text/html; charset=utf-8');
  assert.equal(injected.headers.get('Cache-Control'), 'private, no-cache');
  const html = await injected.text();
  assert.ok(html.includes('window.__RAIL_MAP_DEFAULT_TRAIN_MODE="hybrid";'));
  assert.ok(html.indexOf('__RAIL_MAP_DEFAULT_TRAIN_MODE') < html.indexOf('</head>'));
  const indexHtml = await workerHandler.fetch(new Request('https://map.example.test/index.html', { headers }), makeEnv({ ASSETS: assets, DEFAULT_TRAIN_MODE: 'estimate' }));
  assert.ok((await indexHtml.text()).includes('window.__RAIL_MAP_DEFAULT_TRAIN_MODE="estimate";'));
  const legacy = await workerHandler.fetch(new Request('https://map.example.test/', { headers }), makeEnv({ ASSETS: assets }));
  assert.equal((await legacy.text()).includes('__RAIL_MAP_DEFAULT_TRAIN_MODE'), false);
  const invalid = await workerHandler.fetch(new Request('https://map.example.test/', { headers }), makeEnv({ ASSETS: assets, DEFAULT_TRAIN_MODE: 'legacy' }));
  assert.equal((await invalid.text()).includes('__RAIL_MAP_DEFAULT_TRAIN_MODE'), false);
  const disabled = await workerHandler.fetch(new Request('https://map.example.test/', { headers }), makeEnv({ ASSETS: assets, DEFAULT_TRAIN_MODE: 'hybrid', DISABLED_TRAIN_MODES: 'hybrid, unknown' }));
  const disabledHtml = await disabled.text();
  assert.ok(disabledHtml.includes('window.__RAIL_MAP_DEFAULT_TRAIN_MODE="hybrid";'));
  assert.ok(disabledHtml.includes('window.__RAIL_MAP_DISABLED_TRAIN_MODES=["hybrid"];'));
  const disabledOnly = await workerHandler.fetch(new Request('https://map.example.test/', { headers }), makeEnv({ ASSETS: assets, DISABLED_TRAIN_MODES: 'hybrid' }));
  const disabledOnlyHtml = await disabledOnly.text();
  assert.equal(disabledOnlyHtml.includes('__RAIL_MAP_DEFAULT_TRAIN_MODE'), false);
  assert.ok(disabledOnlyHtml.includes('window.__RAIL_MAP_DISABLED_TRAIN_MODES=["hybrid"];'));
});

