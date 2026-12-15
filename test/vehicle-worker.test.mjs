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
  assert.equal(observedInit.redirect, 'error');
  assert.equal(observedInit.headers['X-Live-Secret'], 'shared-tunnel-secret');
  assert.equal(observedInit.headers.Accept, 'application/json');
  assert.equal(Object.keys(observedInit.headers).some((k) => /custom|cookie/i.test(k)), false);
  assert.equal(fetchMock.mock.callCount(), 1);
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
  assert.equal(bad.status, 500);
  assert.deepEqual(await bad.json(), { ok: false, error: 'VEHICLES_UPSTREAM_ERROR' });
});
