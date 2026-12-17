import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { handleAuthRoute } from '../worker/src/auth.ts';
import workerHandler from '../worker/src/index.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const PUBLIC = path.join(ROOT, 'worker', 'public');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

function pngDimensions(buf) {
  assert.equal(buf.subarray(0, 8).toString('hex'), '89504e470d0a1a0a', 'valid PNG signature');
  assert.equal(buf.subarray(12, 16).toString('ascii'), 'IHDR', 'PNG starts with IHDR');
  return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
}

test('favicon assets exist and generated ICO/apple-touch-icon have valid dimensions', () => {
  const svg = read('worker/public/favicon.svg');
  assert.match(svg, /<svg\s+xmlns="http:\/\/www\.w3\.org\/2000\/svg"\s+viewBox="0 0 64 64">/);
  assert.ok(svg.includes('stroke="#65C9BE"') && svg.includes('stroke="#E8AF58"'));

  const ico = fs.readFileSync(path.join(PUBLIC, 'favicon.ico'));
  assert.equal(ico.readUInt16LE(0), 0, 'ICO reserved = 0');
  assert.equal(ico.readUInt16LE(2), 1, 'ICO type = icon');
  const count = ico.readUInt16LE(4);
  assert.equal(count, 3, 'ICO contains 16/32/48 images');
  const sizes = [];
  for (let i = 0; i < count; i++) {
    const b = 6 + i * 16;
    const width = ico.readUInt8(b) || 256;
    const height = ico.readUInt8(b + 1) || 256;
    const bytes = ico.readUInt32LE(b + 8);
    const offset = ico.readUInt32LE(b + 12);
    assert.equal(width, height);
    assert.ok(bytes > 0 && offset + bytes <= ico.length, 'ICO entry within file bounds');
    const png = ico.subarray(offset, offset + bytes);
    assert.deepEqual(pngDimensions(png), { width, height });
    sizes.push(width);
  }
  assert.deepEqual(sizes, [16, 32, 48]);

  const apple = fs.readFileSync(path.join(PUBLIC, 'apple-touch-icon.png'));
  assert.deepEqual(pngDimensions(apple), { width: 180, height: 180 });

  // Verify the PNG encoder actually rendered visible, non-empty icon content.
  for (const file of ['favicon.ico', 'apple-touch-icon.png']) {
    const raw = fs.readFileSync(path.join(PUBLIC, file));
    assert.ok(raw.length > 500, `${file} should not be empty`);
  }
});

test('map and login pages reference SVG, ICO, and apple-touch-icon favicons', async () => {
  const index = read('worker/public/index.html');
  for (const snippet of [
    '<link rel="icon" type="image/svg+xml" href="/favicon.svg">',
    '<link rel="icon" type="image/x-icon" href="/favicon.ico" sizes="any">',
    '<link rel="apple-touch-icon" href="/apple-touch-icon.png" sizes="180x180">',
  ]) {
    assert.ok(index.includes(snippet), `index.html missing ${snippet}`);
  }

  const secret = 'test-secret-key-at-least-32-bytes-long-0123456789';
  const passwordLogin = await handleAuthRoute(
    new Request('https://map.example.test/auth/login'),
    { AUTH_MODE: 'password', SESSION_SECRET: secret, MAP_PASSWORD: 'pw' }
  );
  assert.equal(passwordLogin.status, 200);
  const passwordHtml = await passwordLogin.text();
  for (const snippet of ['/favicon.svg', '/favicon.ico', '/apple-touch-icon.png']) {
    assert.ok(passwordHtml.includes(snippet), `password login page missing ${snippet}`);
  }

  const discordLogin = await handleAuthRoute(
    new Request('https://map.example.test/auth/login'),
    {
      AUTH_MODE: 'discord',
      SESSION_SECRET: secret,
      DISCORD_CLIENT_ID: 'cid',
      DISCORD_CLIENT_SECRET: 'csec',
      DISCORD_GUILD_ID: 'guild',
    }
  );
  assert.equal(discordLogin.status, 200);
  const discordHtml = await discordLogin.text();
  for (const snippet of ['/favicon.svg', '/favicon.ico', '/apple-touch-icon.png']) {
    assert.ok(discordHtml.includes(snippet), `discord login page missing ${snippet}`);
  }
});

test('Worker serves favicon assets publicly with cache headers while keeping auth boundary', async () => {
  const secret = 'test-secret-key-at-least-32-bytes-long-0123456789';
  const files = new Map([
    ['/favicon.svg', { body: '<svg xmlns="http://www.w3.org/2000/svg"></svg>', type: 'image/svg+xml', etag: '"svg-e1"' }],
    ['/favicon.ico', { body: Buffer.from([0, 0, 1, 0]), type: 'image/x-icon', etag: '"ico-e1"' }],
    ['/apple-touch-icon.png', { body: Buffer.from([0x89, 0x50, 0x4e, 0x47]), type: 'image/png', etag: '"apple-e1"' }],
  ]);
  let assetFetches = 0;
  const env = {
    AUTH_MODE: 'discord',
    SESSION_SECRET: secret,
    ASSETS: {
      async fetch(request) {
        assetFetches++;
        const url = new URL(request.url);
        const file = files.get(url.pathname);
        if (!file) return new Response('Not Found', { status: 404 });
        if (request.headers.get('If-None-Match') === file.etag) {
          return new Response(null, { status: 304, headers: { ETag: file.etag } });
        }
        return new Response(request.method === 'HEAD' ? null : file.body, {
          status: 200,
          headers: { 'Content-Type': file.type, ETag: file.etag },
        });
      },
    },
  };

  const expected = [
    ['/favicon.svg', 'image/svg+xml'],
    ['/favicon.ico', 'image/x-icon'],
    ['/apple-touch-icon.png', 'image/png'],
  ];
  for (const [pathname, type] of expected) {
    const res = await workerHandler.fetch(new Request(`https://map.example.test${pathname}`), env);
    assert.equal(res.status, 200, `${pathname} should be publicly available`);
    assert.equal(res.headers.get('Content-Type'), type);
    assert.equal(res.headers.get('Cache-Control'), 'public, max-age=86400');
    assert.equal(res.headers.get('X-Content-Type-Options'), 'nosniff');
    assert.ok(res.headers.get('ETag'), 'asset ETag preserved');

    const revalidate = await workerHandler.fetch(
      new Request(`https://map.example.test${pathname}`, { headers: { 'If-None-Match': res.headers.get('ETag') } }),
      env
    );
    assert.equal(revalidate.status, 304, `${pathname} supports conditional cache revalidation`);
    assert.equal(revalidate.headers.get('Cache-Control'), 'public, max-age=86400');
    assert.equal((await revalidate.arrayBuffer()).byteLength, 0);

    const head = await workerHandler.fetch(
      new Request(`https://map.example.test${pathname}`, { method: 'HEAD' }),
      env
    );
    assert.equal(head.status, 200);
    assert.equal((await head.arrayBuffer()).byteLength, 0);
  }

  const beforePost = assetFetches;
  const post = await workerHandler.fetch(
    new Request('https://map.example.test/favicon.svg', { method: 'POST' }),
    env
  );
  assert.equal(post.status, 405);
  assert.equal(post.headers.get('Allow'), 'GET, HEAD');
  assert.equal(assetFetches, beforePost, 'POST must not reach ASSETS');

  const home = await workerHandler.fetch(new Request('https://map.example.test/'), env);
  assert.equal(home.status, 302);
  assert.ok(String(home.headers.get('Location')).endsWith('/auth/login'));
  const api = await workerHandler.fetch(new Request('https://map.example.test/api/live'), env);
  assert.equal(api.status, 401);
  const extra = await workerHandler.fetch(new Request('https://map.example.test/favicon.svg/extra'), env);
  assert.equal(extra.status, 302, 'only exact favicon paths bypass auth');
});
