import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import workerHandler from '../worker/src/index.ts';
import { signSession } from '../worker/src/auth.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const SESSION_SECRET = 'vehicle-test-session-secret-at-least-32-bytes';
const T0 = 1797346800250;

function fixture(name) {
  return JSON.parse(fs.readFileSync(path.join(ROOT, 'test', 'fixtures', 'vehicles', name), 'utf8'));
}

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
    LIVE_VEHICLES_UPSTREAM_URL: 'https://tunnel.example.test/api/vehicles',
    LIVE_UPSTREAM_SECRET: 'shared-tunnel-secret',
    ASSETS: { fetch: async () => new Response('Not Found', { status: 404 }) },
    MAP_BUCKET: {},
    ...overrides,
  };
}

function withMockFetch(t, impl) {
  const original = globalThis.fetch;
  const mock = t.mock.method(globalThis, 'fetch', impl);
  t.after(() => {
    if (globalThis.fetch === mock) globalThis.fetch = original;
  });
  return mock;
}

test('Worker /api/vehicles: auth boundary, method and disabled behavior never call upstream', async (t) => {
  const fetchMock = withMockFetch(t, async () => { throw new Error('upstream must not be called'); });
  const env = makeEnv();

  const unauth = await workerHandler.fetch(new Request('https://map.example.test/api/vehicles'), env);
  assert.equal(unauth.status, 401);
  assert.equal(unauth.headers.get('Cache-Control'), 'no-store');

  const headers = await authHeader();
  const post = await workerHandler.fetch(new Request('https://map.example.test/api/vehicles', { method: 'POST', headers }), env);
  assert.equal(post.status, 405);
  assert.equal(post.headers.get('Allow'), 'GET');

  const disabled = await workerHandler.fetch(
    new Request('https://map.example.test/api/vehicles', { headers }),
    makeEnv({ LIVE_VEHICLES_UPSTREAM_URL: '' })
  );
  assert.equal(disabled.status, 404);
  assert.equal(disabled.headers.get('Cache-Control'), 'private, no-store');
  assert.deepEqual(await disabled.json(), { ok: false, error: 'VEHICLES_DISABLED' });
  assert.equal(fetchMock.mock.callCount(), 0);
});

test('Worker /api/vehicles: streams JSON, adds relay age, caches nothing, forwards only configured URL + tunnel secret', async (t) => {
  const payload = fixture('valid-complete.json');
  let observedUrl = null;
  let observedInit = null;
  const fetchMock = withMockFetch(t, async (url, init) => {
    observedUrl = String(url);
    observedInit = init;
    await new Promise((r) => setTimeout(r, 15));
    const stream = new ReadableStream({
      start(controller) {
        const enc = new TextEncoder();
        const text = JSON.stringify(payload);
        controller.enqueue(enc.encode(text.slice(0, 50)));
        controller.enqueue(enc.encode(text.slice(50)));
        controller.close();
      },
    });
    return new Response(stream, {
      status: 200,
      headers: {
        'Content-Type': 'application/json',
        'X-Vehicle-Age-Ms': '140',
        'X-Secret-Leak': 'must-not-forward',
        'Set-Cookie': 'upstream=secret',
      },
    });
  });
  const headers = await authHeader();
  const res = await workerHandler.fetch(
    new Request('https://map.example.test/api/vehicles?dimension=minecraft:the_nether&foo=bar', {
      headers: { ...headers, 'X-Live-Secret': 'client-secret-should-not-forward', 'X-Custom': '1' },
    }),
    makeEnv()
  );
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('Cache-Control'), 'private, no-store');
  assert.equal(res.headers.get('Content-Type'), 'application/json; charset=utf-8');
  assert.equal(res.headers.get('X-Secret-Leak'), null);
  assert.equal(res.headers.get('Set-Cookie'), null);
  const age = Number(res.headers.get('X-Vehicle-Age-Ms'));
  assert.ok(Number.isFinite(age) && age >= 140 && age < 1000, `relay age must include elapsed time (${age})`);
  assert.deepEqual(await res.json(), payload, 'body/timestamps must pass through untouched');
  assert.equal(observedUrl, 'https://tunnel.example.test/api/vehicles');
  assert.equal(observedInit.method, 'GET');
  assert.equal(observedInit.redirect, 'manual');
  assert.equal(observedInit.headers['X-Live-Secret'], 'shared-tunnel-secret');
  assert.equal(observedInit.headers.Accept, 'application/json');
  assert.equal(Object.keys(observedInit.headers).some((k) => /custom|cookie/i.test(k)), false);
  assert.equal(fetchMock.mock.callCount(), 1);
});

test('Worker /api/vehicles: manual redirect responses are rejected without following', async (t) => {
  const headers = await authHeader();
  withMockFetch(t, async () => new Response('redirect body', { status: 302, headers: { Location: 'https://evil.example/' } }));
  const res = await workerHandler.fetch(new Request('https://map.example.test/api/vehicles', { headers }), makeEnv());
  assert.equal(res.status, 502);
  assert.equal(res.headers.get('Cache-Control'), 'private, no-store');
  assert.deepEqual(await res.json(), { ok: false, error: 'VEHICLES_UPSTREAM_REDIRECT' });
  assert.equal(res.headers.get('Location'), null);
});

test('Worker /api/vehicles: upstream failures are fixed non-cached codes with no secret/body leak', async (t) => {
  const headers = await authHeader();
  const env = makeEnv();

  withMockFetch(t, async () => Response.json({ ok: false, error: 'VEHICLES_STALE', detail: 'internal token=abc' }, { status: 503 }));
  const stale = await workerHandler.fetch(new Request('https://map.example.test/api/vehicles', { headers }), env);
  assert.equal(stale.status, 503);
  assert.equal(stale.headers.get('Cache-Control'), 'private, no-store');
  const staleText = await stale.text();
  assert.deepEqual(JSON.parse(staleText), { ok: false, error: 'VEHICLES_STALE' });
  assert.equal(staleText.includes('token'), false);

  withMockFetch(t, async () => new Response(null, { status: 302, headers: { Location: 'https://evil.example/' } }));
  const redirect = await workerHandler.fetch(new Request('https://map.example.test/api/vehicles', { headers }), env);
  assert.equal(redirect.status, 502);
  assert.deepEqual(await redirect.json(), { ok: false, error: 'VEHICLES_UPSTREAM_REDIRECT' });

  withMockFetch(t, async () => {
    const err = new Error('timeout');
    err.name = 'TimeoutError';
    throw err;
  });
  const timeout = await workerHandler.fetch(new Request('https://map.example.test/api/vehicles', { headers }), env);
  assert.equal(timeout.status, 504);
  assert.equal(timeout.headers.get('Cache-Control'), 'private, no-store');
  assert.deepEqual(await timeout.json(), { ok: false, error: 'VEHICLES_TIMEOUT' });

  withMockFetch(t, async () => new Response('<html>secret</html>', { status: 500 }));
  const bad = await workerHandler.fetch(new Request('https://map.example.test/api/vehicles', { headers }), env);
  assert.equal(bad.status, 502);
  assert.deepEqual(await bad.json(), { ok: false, error: 'VEHICLES_UPSTREAM_ERROR' });
});

function trackedStream(chunks, { neverEnd = false } = {}) {
  const state = { pulls: 0, canceled: false, enqueued: 0 };
  const stream = new ReadableStream({
    pull(controller) {
      state.pulls++;
      if (neverEnd) return new Promise(() => {});
      if (state.pulls > 1000) { controller.close(); return; }
      const chunk = chunks[Math.min(chunks.length - 1, state.pulls - 1)];
      if (state.pulls <= chunks.length) {
        controller.enqueue(new TextEncoder().encode(chunk));
        state.enqueued++;
      }
    },
    cancel() { state.canceled = true; },
  });
  return { stream, state };
}

test('V-R03 Worker: missing/invalid X-Vehicle-Age-Ms is 502 fail-closed, 0 valid, and >2000 after relay elapsed is 503', async (t) => {
  const headers = await authHeader();
  const env = makeEnv();
  const payload = fixture('valid-complete.json');

  const invalidHeaders = [null, '', '1.0', '1e3', '+1', '-0', '-1', '01', 'NaN', 'Infinity', '9007199254740992', '0x10'];
  for (const bad of invalidHeaders) {
    let canceled = false;
    withMockFetch(t, async () => {
      const stream = new ReadableStream({
        start(c) { c.enqueue(new TextEncoder().encode(JSON.stringify(payload))); c.close(); },
        cancel() { canceled = true; },
      });
      const hdrs = bad === null ? {} : { 'X-Vehicle-Age-Ms': bad };
      return new Response(stream, { status: 200, headers: hdrs });
    });
    const res = await workerHandler.fetch(new Request('https://map.example.test/api/vehicles', { headers }), env);
    assert.equal(res.status, 502, `bad header ${JSON.stringify(bad)}`);
    assert.equal(res.headers.get('Cache-Control'), 'private, no-store');
    assert.deepEqual(await res.json(), { ok: false, error: 'VEHICLES_INVALID_AGE_HEADER' });
    assert.equal(canceled, true, 'invalid age header cancels upstream stream');
  }

  // Fake header values with whitespace/empty are rejected too (Headers normalizes whitespace on real Response).
  for (const badHeader of [' 0', '0 ', ' ', '\t0']) {
    withMockFetch(t, async () => ({
      status: 200,
      ok: true,
      redirected: false,
      headers: { get: (name) => (name.toLowerCase() === 'x-vehicle-age-ms' ? badHeader : null) },
      body: new Response(JSON.stringify(payload)).body,
    }));
    const res = await workerHandler.fetch(new Request('https://map.example.test/api/vehicles', { headers }), env);
    assert.equal(res.status, 502, `fake header ${JSON.stringify(badHeader)}`);
    assert.deepEqual(await res.json(), { ok: false, error: 'VEHICLES_INVALID_AGE_HEADER' });
  }

  // Zero is valid and relay elapsed is added with ceil.
  withMockFetch(t, async () => new Response(JSON.stringify(payload), { status: 200, headers: { 'X-Vehicle-Age-Ms': '0' } }));
  const zero = await workerHandler.fetch(new Request('https://map.example.test/api/vehicles', { headers }), env);
  assert.equal(zero.status, 200);
  const zeroAge = Number(zero.headers.get('X-Vehicle-Age-Ms'));
  assert.ok(Number.isSafeInteger(zeroAge) && zeroAge >= 0 && zeroAge <= 20);
  await zero.text();

  // Origin age 1995 plus a >= 10 ms relay delay crosses the 2000 ms ceiling -> 503 and body canceled.
  let canceledStale = false;
  withMockFetch(t, async () => {
    await new Promise((r) => setTimeout(r, 20));
    const stream = new ReadableStream({
      start(c) { c.enqueue(new TextEncoder().encode(JSON.stringify(payload))); c.close(); },
      cancel() { canceledStale = true; },
    });
    return new Response(stream, { status: 200, headers: { 'X-Vehicle-Age-Ms': '1995' } });
  });
  const stale = await workerHandler.fetch(new Request('https://map.example.test/api/vehicles', { headers }), env);
  assert.equal(stale.status, 503);
  assert.equal(stale.headers.get('Cache-Control'), 'private, no-store');
  assert.deepEqual(await stale.json(), { ok: false, error: 'VEHICLES_STALE' });
  assert.equal(canceledStale, true);
});

test('V-R05 Worker: upstream error bodies are read bounded by bytes, canceled on overflow, and codes require allowlist', async (t) => {
  const headers = await authHeader();
  const env = makeEnv();

  // 4096-byte boundary valid JSON that fits; 4097+ overflow cancels and falls back to default 502.
  const exact = JSON.stringify({ error: 'VEHICLES_STALE', pad: '' });
  const padTo = (n) => JSON.stringify({ error: 'VEHICLES_STALE', pad: 'x'.repeat(Math.max(0, n - exact.length)) });
  const exact4096 = padTo(4096);
  assert.equal(exact4096.length, 4096);
  withMockFetch(t, async () => new Response(exact4096, { status: 503, headers: { 'Content-Length': '4096' } }));
  const okBoundary = await workerHandler.fetch(new Request('https://map.example.test/api/vehicles', { headers }), env);
  assert.equal(okBoundary.status, 503);
  assert.deepEqual(await okBoundary.json(), { ok: false, error: 'VEHICLES_STALE' });

  let overflowState;
  const overflow = trackedStream([padTo(4097)]);
  overflowState = overflow.state;
  withMockFetch(t, async () => new Response(overflow.stream, { status: 503 }));
  const tooBig = await workerHandler.fetch(new Request('https://map.example.test/api/vehicles', { headers }), env);
  assert.equal(tooBig.status, 502);
  assert.deepEqual(await tooBig.json(), { ok: false, error: 'VEHICLES_UPSTREAM_ERROR' });
  assert.equal(overflowState.canceled, true);

  // Multiple chunks where total crosses 4096 bytes; stream is canceled and not drained further.
  const chunks = ['{"error":"VEHICLES_STALE","pad":"', 'a'.repeat(2000), 'b'.repeat(2000), ...Array(40).fill('c'.repeat(1000))];
  const multi = trackedStream(chunks, { neverEnd: false });
  withMockFetch(t, async () => new Response(multi.stream, { status: 503 }));
  const multiRes = await workerHandler.fetch(new Request('https://map.example.test/api/vehicles', { headers }), env);
  assert.equal(multiRes.status, 502);
  assert.deepEqual(await multiRes.json(), { ok: false, error: 'VEHICLES_UPSTREAM_ERROR' });
  assert.equal(multi.state.canceled, true);
  assert.ok(multi.state.pulls < 10, `should stop pulling after overflow, pulls=${multi.state.pulls}`);

  // Huge single chunk with missing/lying Content-Length is still bounded by actual bytes.
  const single = trackedStream(['x'.repeat(20000)]);
  withMockFetch(t, async () => new Response(single.stream, { status: 500, headers: { 'Content-Length': '10' } }));
  const singleRes = await workerHandler.fetch(new Request('https://map.example.test/api/vehicles', { headers }), env);
  assert.equal(singleRes.status, 502);
  assert.equal(single.state.canceled, true);

  // Large Content-Length early rejection cancels without obeying the stream.
  const largeCl = trackedStream(['small']);
  withMockFetch(t, async () => new Response(largeCl.stream, { status: 503, headers: { 'Content-Length': '999999' } }));
  const largeRes = await workerHandler.fetch(new Request('https://map.example.test/api/vehicles', { headers }), env);
  assert.equal(largeRes.status, 502);
  assert.equal(largeCl.state.canceled, true);

  // Non-ASCII / unknown / non-allowlisted codes fall back to default; secret text never forwarded.
  for (const body of [
    JSON.stringify({ error: 'VEHICLES_UNKNOWN_CODE', secret: 'token=abc' }),
    JSON.stringify({ error: 'VEHICLES_不正', secret: 'token=abc' }),
    JSON.stringify({ error: 'Forbidden', secret: 'token=abc' }),
    'not json token=abc',
  ]) {
    withMockFetch(t, async () => new Response(body, { status: 503 }));
    const res = await workerHandler.fetch(new Request('https://map.example.test/api/vehicles', { headers }), env);
    assert.equal(res.status, 502);
    assert.equal(res.headers.get('Cache-Control'), 'private, no-store');
    const text = await res.text();
    assert.deepEqual(JSON.parse(text), { ok: false, error: 'VEHICLES_UPSTREAM_ERROR' });
    assert.equal(text.includes('token'), false);
  }

  // Allowlisted new visibility error forwarded with its 503 status.
  withMockFetch(t, async () => Response.json({ ok: false, error: 'VEHICLES_VISIBILITY_UNAVAILABLE' }, { status: 503 }));
  const visErr = await workerHandler.fetch(new Request('https://map.example.test/api/vehicles', { headers }), env);
  assert.equal(visErr.status, 503);
  assert.deepEqual(await visErr.json(), { ok: false, error: 'VEHICLES_VISIBILITY_UNAVAILABLE' });
});

test('V-R05 Worker: origin 401/403/404 and unknown codes are not confused with worker auth or explicit disabled', async (t) => {
  const headers = await authHeader();
  const env = makeEnv();

  for (const status of [401, 403]) {
    withMockFetch(t, async () => new Response(JSON.stringify({ ok: false, error: 'VEHICLES_UPSTREAM_UNAUTHORIZED' }), { status }));
    const res = await workerHandler.fetch(new Request('https://map.example.test/api/vehicles', { headers }), env);
    assert.notEqual(res.status, 401, 'origin auth failure must not become viewer login expiry');
    assert.equal(res.status, 502);
    assert.equal(res.headers.get('WWW-Authenticate'), null);
    assert.deepEqual(await res.json(), { ok: false, error: 'VEHICLES_UPSTREAM_ERROR' });
  }

  // Explicit origin 404 VEHICLES_DISABLED is the only 404 mapped to persistent disabled.
  withMockFetch(t, async () => Response.json({ ok: false, error: 'VEHICLES_DISABLED' }, { status: 404 }));
  const disabled = await workerHandler.fetch(new Request('https://map.example.test/api/vehicles', { headers }), env);
  assert.equal(disabled.status, 404);
  assert.deepEqual(await disabled.json(), { ok: false, error: 'VEHICLES_DISABLED' });

  for (const body of [JSON.stringify({ error: 'VEHICLES_UPSTREAM_NOT_FOUND' }), JSON.stringify({ error: 'SOMETHING_ELSE' }), '', 'not found']) {
    withMockFetch(t, async () => new Response(body, { status: 404 }));
    const res = await workerHandler.fetch(new Request('https://map.example.test/api/vehicles', { headers }), env);
    assert.equal(res.status, 502, `404 body ${body}`);
    assert.deepEqual(await res.json(), { ok: false, error: 'VEHICLES_UPSTREAM_ERROR' });
  }

  // 500 maps to default 502; 504 allowlisted passes through.
  withMockFetch(t, async () => new Response(JSON.stringify({ error: 'VEHICLES_SCHEMA_MISMATCH' }), { status: 500 }));
  const s500 = await workerHandler.fetch(new Request('https://map.example.test/api/vehicles', { headers }), env);
  assert.equal(s500.status, 502);
  assert.deepEqual(await s500.json(), { ok: false, error: 'VEHICLES_UPSTREAM_ERROR' });

  withMockFetch(t, async () => new Response(JSON.stringify({ error: 'VEHICLES_TIMEOUT' }), { status: 504 }));
  const s504 = await workerHandler.fetch(new Request('https://map.example.test/api/vehicles', { headers }), env);
  assert.equal(s504.status, 504);
  assert.deepEqual(await s504.json(), { ok: false, error: 'VEHICLES_TIMEOUT' });
});
