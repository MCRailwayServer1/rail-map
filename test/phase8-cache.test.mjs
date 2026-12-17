import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  DeleteObjectsCommand,
  GetObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
} from '@aws-sdk/client-s3';

import {
  collectLayerFiles,
  computeLayerData,
  finalizeManifestFile,
} from '../generator/data_versions.mjs';
import {
  buildPublishPlan,
  extractVersionFromKey,
  nextRetentionMeta,
  rollbackManifestInR2,
  syncMapDataToR2,
} from '../generator/sync_r2.mjs';
import { signSession } from '../worker/src/auth.ts';
import workerHandler from '../worker/src/index.ts';
import { createDataUrls, resolveDataVersions } from '../worker/public/routing/data-urls.js';
import {
  createManifestUpdateChecker,
  isManifestNewer,
  parseVersionedDataUrl,
} from '../worker/public/routing/data-update.js';
import { RailMap3D } from '../worker/public/view3d.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const SESSION_SECRET = 'phase8-test-secret-0123456789abcdef0123456789';

function writeFile(root, rel, content) {
  const full = path.join(root, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content);
}

function makeDist(root) {
  const manifest = {
    version: 1,
    generatedAt: '2026-12-17T00:00:00.000Z',
    dimension: 'minecraft:overworld',
    tileSize: 512,
    format: 'both',
    primaryExt: 'jxl',
    availableExts: ['jxl', 'webp'],
    quality: 85,
    lossless: false,
    zoomMin: 0,
    zoomMax: 1,
    bounds: { minX: 0, maxX: 1024, minZ: 0, maxZ: 1024 },
    stats: { regions: 2, formatCounts: { jxl: 4, webp: 4 }, formatBytes: { jxl: 16, webp: 16 } },
    tileIndex: { '0': [0, 0, 1, 0], '1': [0, 0] },
  };
  writeFile(root, 'manifest.json', JSON.stringify(manifest));
  writeFile(root, 'tiles/0/0/0.jxl', 'tile-jxl-00-0');
  writeFile(root, 'tiles/0/0/0.webp', 'tile-webp-00-0');
  writeFile(root, 'tiles/0/1/0.jxl', 'tile-jxl-10-0');
  writeFile(root, 'tiles/0/1/0.webp', 'tile-webp-10-0');
  writeFile(root, 'tiles/1/0/0.jxl', 'tile-jxl-z1');
  writeFile(root, 'tiles/1/0/0.webp', 'tile-webp-z1');
  writeFile(root, 'hm/0/0.bin', Buffer.alloc(8192, 1));
  writeFile(root, 'hm/1/0.bin', Buffer.alloc(8192, 2));
  writeFile(root, 'data/overlay.json', JSON.stringify({
    generatedAt: '2026-12-17T00:00:00Z',
    stations: [], createStations: [], mtrRails: [], routes: [],
  }));
  writeFile(root, 'data/network.json', JSON.stringify({
    schemaVersion: 1,
    generatedAt: '2026-12-17T00:00:00Z',
    nodes: [], edges: [], stations: [], platforms: [], sidings: [], depots: [], routes: [],
  }));
  writeFile(root, 'bldg/index.json', JSON.stringify({
    version: 1,
    generatedAt: '2026-12-17T00:00:00Z',
    regions: [0, 0, 1, 0],
    stats: { regions: 2, quads: 2, bytes: 32, chunks: 2 },
    hasGround: true,
  }));
  writeFile(root, 'bldg/0/0.bin', Buffer.alloc(32, 1));
  writeFile(root, 'bldg/1/0.bin', Buffer.alloc(32, 2));
  writeFile(root, 'ground/0/0.webp', 'ground-00');
  writeFile(root, 'ground/1/0.webp', 'ground-10');
  return manifest;
}

test('Phase 8 layer versions: independent content hashes, stable unchanged manifest, and CLI finalizer', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rail-map-phase8-ver-'));
  try {
    const dist = path.join(tmp, 'dist');
    const cache = path.join(tmp, 'cache');
    const original = makeDist(dist);

    const r1 = finalizeManifestFile(dist, { cacheDir: cache });
    assert.equal(r1.manifest.manifestSchema, 2);
    assert.equal(r1.changed, true);
    for (const layer of ['tiles', 'terrainTextures', 'elevation', 'buildings', 'overlay', 'network']) {
      assert.match(r1.manifest.versions[layer], /^[0-9a-f]{32}$/, `${layer} has a content version`);
    }
    assert.notEqual(r1.manifest.versions.overlay, r1.manifest.versions.network);
    assert.notEqual(r1.manifest.versions.tiles, r1.manifest.versions.elevation);
    const v1 = { ...r1.manifest.versions };
    const raw1 = fs.readFileSync(path.join(dist, 'manifest.json'), 'utf8');
    assert.ok(r1.manifest.generatedAt);

    // Unchanged regeneration: byte-identical manifest, same manifestVersion/generatedAt.
    const r2 = finalizeManifestFile(dist, { cacheDir: cache });
    assert.equal(r2.changed, false);
    assert.equal(r2.manifest.manifestVersion, r1.manifest.manifestVersion);
    assert.equal(r2.manifest.generatedAt, r1.manifest.generatedAt);
    assert.equal(fs.readFileSync(path.join(dist, 'manifest.json'), 'utf8'), raw1);

    // Overlay only -> only overlay version (and manifest metadata) changes.
    writeFile(dist, 'data/overlay.json', JSON.stringify({
      generatedAt: '2026-12-18T00:00:00Z',
      stations: [], createStations: [], mtrRails: [], routes: [], extra: 1,
    }));
    const r3 = finalizeManifestFile(dist, { cacheDir: cache });
    assert.equal(r3.changed, true);
    assert.notEqual(r3.manifest.versions.overlay, v1.overlay);
    for (const layer of ['tiles', 'terrainTextures', 'elevation', 'buildings', 'network']) {
      assert.equal(r3.manifest.versions[layer], v1[layer], `${layer} unchanged for overlay-only update`);
    }
    assert.notEqual(r3.manifest.generatedAt, r1.manifest.generatedAt);

    // Ground texture only -> only terrainTextures changes (buildings/index stays same).
    const beforeGround = { ...r3.manifest.versions };
    writeFile(dist, 'ground/0/0.webp', 'ground-00-v2');
    const r4 = finalizeManifestFile(dist, { cacheDir: cache });
    assert.notEqual(r4.manifest.versions.terrainTextures, beforeGround.terrainTextures);
    for (const layer of ['tiles', 'elevation', 'buildings', 'overlay', 'network']) {
      assert.equal(r4.manifest.versions[layer], beforeGround[layer], `${layer} unchanged for ground-only update`);
    }

    // Building mesh only -> only buildings changes; ground textures stay cached.
    const beforeBldg = { ...r4.manifest.versions };
    writeFile(dist, 'bldg/0/0.bin', Buffer.alloc(32, 9));
    const r5 = finalizeManifestFile(dist, { cacheDir: cache });
    assert.notEqual(r5.manifest.versions.buildings, beforeBldg.buildings);
    for (const layer of ['tiles', 'terrainTextures', 'elevation', 'overlay', 'network']) {
      assert.equal(r5.manifest.versions[layer], beforeBldg[layer], `${layer} unchanged for buildings-only update`);
    }

    // Tile only -> only tiles changes.
    const beforeTile = { ...r5.manifest.versions };
    writeFile(dist, 'tiles/0/0/0.webp', 'tile-webp-00-0-v2');
    const r6 = finalizeManifestFile(dist, { cacheDir: cache });
    assert.notEqual(r6.manifest.versions.tiles, beforeTile.tiles);
    for (const layer of ['terrainTextures', 'elevation', 'buildings', 'overlay', 'network']) {
      assert.equal(r6.manifest.versions[layer], beforeTile[layer], `${layer} unchanged for tile-only update`);
    }

    // Layer file collection covers exactly what is published.
    const layers = collectLayerFiles(dist, r6.manifest);
    assert.ok(layers.tiles.includes('tiles/0/0/0.jxl'));
    assert.ok(layers.elevation.includes('hm/0/0.bin'));
    assert.ok(layers.buildings.includes('bldg/index.json'));
    assert.ok(layers.terrainTextures.includes('ground/0/0.webp'));
    assert.deepEqual(layers.network, ['data/network.json']);

    // CLI finalizer works on a fresh v1 manifest too.
    const dist2 = path.join(tmp, 'dist2');
    const cache2 = path.join(tmp, 'cache2');
    fs.cpSync(dist, dist2, { recursive: true });
    // Copy original v1 manifest by regenerating fixture in a clean folder
    fs.rmSync(dist2, { recursive: true, force: true });
    makeDist(dist2);
    const cli = spawnSync(process.execPath, [
      path.join(ROOT, 'generator/finalize_manifest.mjs'),
      '--output', dist2, '--cache', cache2,
    ], { encoding: 'utf8' });
    assert.equal(cli.status, 0, cli.stderr || cli.stdout);
    const cliManifest = JSON.parse(fs.readFileSync(path.join(dist2, 'manifest.json'), 'utf8'));
    assert.equal(cliManifest.manifestSchema, 2);
    assert.match(cliManifest.manifestVersion, /^[0-9a-f]{32}$/);
    assert.equal(Object.keys(cliManifest.versions).length, 6);
    // generatedAt is unrelated to layer versions / stable manifestVersion.
    const cliData = computeLayerData(dist2, cliManifest);
    assert.deepEqual(cliData.versions, cliManifest.versions);
    assert.notEqual(cliManifest.generatedAt, original.generatedAt);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Phase 8 sync plan: versioned keys, legacy compatibility keys, immutable mapping, and retention policy', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rail-map-phase8-plan-'));
  try {
    const dist = path.join(tmp, 'dist');
    const cache = path.join(tmp, 'cache');
    makeDist(dist);
    const { manifest, data } = finalizeManifestFile(dist, { cacheDir: cache });

    const plan = buildPublishPlan(dist, manifest, { prefix: 'maps', layerData: data });
    const versionedByKey = new Map(plan.versionedItems.map((i) => [i.key, i]));
    for (const [layer, version] of Object.entries(manifest.versions)) {
      assert.match(version, /^[0-9a-f]{32}$/);
      assert.equal(manifest.manifestSchema, 2);
      assert.equal(layer === 'network' ? version : version, manifest.versions[layer]);
      const expectedPrefix = `maps/v/${version}/`;
      const matching = plan.versionedItems.filter((i) => i.layer === layer);
      assert.ok(matching.length > 0, `${layer} has versioned items`);
      for (const item of matching) {
        assert.ok(item.key.startsWith(expectedPrefix), `${item.key} embeds ${layer} version`);
        assert.equal(item.cacheControl, 'private, max-age=31536000, immutable');
        assert.ok(fs.existsSync(item.full));
        assert.equal(extractVersionFromKey(item.key, 'maps'), version);
        assert.ok(!item.key.includes('?'), 'version is in the path, not a query parameter');
      }
    }
    assert.ok(versionedByKey.has(`maps/v/${manifest.versions.tiles}/tiles/0/0/0.webp`));
    assert.ok(versionedByKey.has(`maps/v/${manifest.versions.overlay}/data/overlay.json`));
    assert.ok(versionedByKey.has(`maps/v/${manifest.versions.network}/data/network.json`));
    assert.ok(versionedByKey.has(`maps/v/${manifest.versions.buildings}/bldg/index.json`));
    assert.ok(versionedByKey.has(`maps/v/${manifest.versions.terrainTextures}/ground/0/0.webp`));
    assert.ok(versionedByKey.has(`maps/v/${manifest.versions.elevation}/hm/0/0.bin`));

    // Legacy unversioned keys stay available for old clients / short-cache endpoints.
    const legacyKeys = new Set(plan.legacyItems.map((i) => i.key));
    assert.ok(legacyKeys.has('maps/tiles/0/0/0.webp'));
    assert.ok(legacyKeys.has('maps/data/overlay.json'));
    assert.ok(legacyKeys.has('maps/data/network.json'));
    assert.ok(legacyKeys.has('maps/bldg/index.json'));
    assert.ok(legacyKeys.has('maps/ground/0/0.webp'));
    assert.ok(legacyKeys.has('maps/hm/0/0.bin'));
    assert.equal(plan.archiveItem.key, `maps/_manifests/${manifest.manifestVersion}.json`);
    assert.equal(plan.manifestItem.key, 'maps/manifest.json');
    for (const item of plan.legacyItems) {
      assert.ok(!item.versioned);
      assert.ok(!item.key.startsWith(`maps/v/`));
    }

    // Versioned URL contains the actual content version; changing a tile changes only
    // the versioned tile path and does not serve new bytes from an old version URL.
    writeFile(dist, 'tiles/0/0/0.webp', 'tile-webp-00-0-changed');
    const changed = finalizeManifestFile(dist, { cacheDir: cache });
    assert.notEqual(changed.manifest.versions.tiles, manifest.versions.tiles);
    const plan2 = buildPublishPlan(dist, changed.manifest, { prefix: 'maps', layerData: changed.data });
    assert.ok(plan2.versionedItems.some((i) => i.key === 'maps/v/' + changed.manifest.versions.tiles + '/tiles/0/0/0.webp'));
    assert.ok(!plan2.versionedItems.some((i) => i.key === 'maps/v/' + manifest.versions.tiles + '/tiles/0/0/0.webp'));
    assert.ok(plan2.versionedItems.some((i) => i.key === 'maps/v/' + manifest.versions.elevation + '/hm/0/0.bin'));

    // Tampered manifest versions are rejected instead of publishing mismatched data/URLs.
    const tampered = structuredClone(changed.manifest);
    tampered.versions.tiles = '0'.repeat(32);
    assert.throws(
      () => buildPublishPlan(dist, tampered, { prefix: 'maps', layerData: changed.data }),
      /does not match current layer content hashes/
    );
    const tampered2 = structuredClone(changed.manifest);
    tampered2.manifestVersion = 'f'.repeat(32);
    assert.throws(
      () => buildPublishPlan(dist, tampered2, { prefix: 'maps', layerData: changed.data }),
      /manifestVersion does not match/
    );

    // Retention policy: keep current + previous generation by default; prune older.
    const m1 = { manifestVersion: '1'.repeat(32), versions: { tiles: 'a'.repeat(32), overlay: 'b'.repeat(32) } };
    const r1 = nextRetentionMeta({}, m1, 1);
    assert.deepEqual(Array.from(r1.retainedVersions).sort(), ['a'.repeat(32), 'b'.repeat(32)].sort());
    const m2 = { manifestVersion: '2'.repeat(32), versions: { tiles: 'c'.repeat(32), overlay: 'b'.repeat(32) } };
    const r2 = nextRetentionMeta(r1.meta, m2, 1);
    assert.ok(r2.retainedVersions.has('c'.repeat(32)), 'current tiles retained');
    assert.ok(r2.retainedVersions.has('a'.repeat(32)), 'previous tiles retained for rollback');
    assert.ok(r2.retainedVersions.has('b'.repeat(32)), 'unchanged overlay retained');
    assert.ok(r2.retainedManifests.has('1'.repeat(32)), 'previous manifest archived');
    const m3 = { manifestVersion: '3'.repeat(32), versions: { tiles: 'd'.repeat(32), overlay: 'b'.repeat(32) } };
    const r3 = nextRetentionMeta(r2.meta, m3, 1);
    assert.ok(r3.retainedVersions.has('d'.repeat(32)));
    assert.ok(r3.retainedVersions.has('c'.repeat(32)));
    assert.ok(!r3.retainedVersions.has('a'.repeat(32)), 'generation older than previous is pruned');
    // Unchanged manifest generation keeps the existing rollback history.
    const r4 = nextRetentionMeta(r3.meta, m3, 1);
    assert.deepEqual(r4.meta.versionHistory, r3.meta.versionHistory);
    assert.deepEqual(r4.meta.manifestHistory, r3.meta.manifestHistory);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

function makeMockR2() {
  const objects = new Map();
  const stats = { gets: 0, heads: 0, bodyReads: 0, lastGetOptions: null, requestedKeys: [] };
  return {
    objects,
    stats,
    put(key, { body, etag, contentType = 'application/octet-stream' }) {
      objects.set(key, { body, etag, contentType });
    },
    async head(key) {
      stats.heads++;
      stats.requestedKeys.push(key);
      const it = objects.get(key);
      if (!it) return null;
      return { httpEtag: it.etag, etag: it.etag.replace(/^"|"$/g, ''), httpMetadata: { contentType: it.contentType } };
    },
    async get(key, options) {
      stats.gets++;
      stats.lastGetOptions = options || null;
      stats.requestedKeys.push(key);
      const it = objects.get(key);
      if (!it) return null;
      if (options?.onlyIf?.etagDoesNotMatch !== undefined) {
        const expect = String(options.onlyIf.etagDoesNotMatch).replace(/^"|"$/g, '');
        const actual = String(it.etag).replace(/^"|"$/g, '');
        if (expect === actual) {
          // Simulate R2 conditional GET returning metadata without a body.
          return {
            httpEtag: it.etag,
            etag: actual,
            httpMetadata: { contentType: it.contentType },
          };
        }
      }
      stats.bodyReads++;
      return {
        body: it.body,
        httpEtag: it.etag,
        etag: it.etag.replace(/^"|"$/g, ''),
        httpMetadata: { contentType: it.contentType },
      };
    },
  };
}

test('Phase 8 Worker cache contract: manifest no-cache, immutable versioned data, legacy short cache, no-store 404/live, auth headers', async () => {
  const bucket = makeMockR2();
  const tileVer = 'a'.repeat(32);
  const overlayVer = 'b'.repeat(32);
  const networkVer = 'c'.repeat(32);
  const bldgVer = 'd'.repeat(32);
  const groundVer = 'e'.repeat(32);
  const elevVer = 'f'.repeat(32);
  bucket.put('manifest.json', { body: '{"manifestSchema":2}', etag: '"m1"', contentType: 'application/json; charset=utf-8' });
  bucket.put(`v/${tileVer}/tiles/0/1/2.webp`, { body: Buffer.from('webp'), etag: '"t1"', contentType: 'image/webp' });
  bucket.put(`v/${overlayVer}/data/overlay.json`, { body: '{"stations":[]}', etag: '"o1"', contentType: 'application/json; charset=utf-8' });
  bucket.put(`v/${networkVer}/data/network.json`, { body: '{"schemaVersion":1}', etag: '"n1"', contentType: 'application/json; charset=utf-8' });
  bucket.put(`v/${bldgVer}/bldg/index.json`, { body: '{"regions":[]}', etag: '"bi1"', contentType: 'application/json; charset=utf-8' });
  bucket.put(`v/${bldgVer}/bldg/0/0.bin`, { body: Buffer.from('bldg'), etag: '"b1"', contentType: 'application/octet-stream' });
  bucket.put(`v/${groundVer}/ground/0/0.webp`, { body: Buffer.from('grd'), etag: '"g1"', contentType: 'image/webp' });
  bucket.put(`v/${elevVer}/hm/0/0.bin`, { body: Buffer.alloc(8192), etag: '"h1"', contentType: 'application/octet-stream' });
  bucket.put('tiles/0/1/2.webp', { body: Buffer.from('legacy'), etag: '"lt1"', contentType: 'image/webp' });
  bucket.put('data/overlay.json', { body: '{"stations":[]}', etag: '"lo1"', contentType: 'application/json; charset=utf-8' });
  bucket.put('bldg/index.json', { body: '{"regions":[]}', etag: '"lbi1"', contentType: 'application/json; charset=utf-8' });

  const env = {
    AUTH_MODE: 'password',
    SESSION_SECRET,
    MAP_PASSWORD: 'pw',
    TILE_CACHE_SECONDS: '3600',
    MAP_BUCKET: bucket,
    ASSETS: { fetch: async () => new Response('Not Found', { status: 404 }) },
  };
  const token = await signSession({ sub: 'u1', name: 'Tester', exp: Math.floor(Date.now() / 1000) + 600 }, SESSION_SECRET);
  const auth = { Cookie: `rail_map_session=${token}` };
  const request = (pathname, options = {}) => workerHandler.fetch(
    new Request(`https://map.example.test${pathname}`, { ...options, headers: { ...auth, ...(options.headers || {}) } }),
    env
  );

  // manifest private, no-cache with ETag + 304 conditional request doesn't read body.
  const manifestRes = await request('/manifest.json');
  assert.equal(manifestRes.status, 200);
  assert.equal(manifestRes.headers.get('Cache-Control'), 'private, no-cache');
  assert.equal(manifestRes.headers.get('ETag'), '"m1"');
  bucket.stats.bodyReads = 0;
  const manifest304 = await request('/manifest.json', { headers: { 'If-None-Match': '"m1"' } });
  assert.equal(manifest304.status, 304);
  assert.equal(manifest304.headers.get('Cache-Control'), 'private, no-cache');
  assert.equal(manifest304.headers.get('ETag'), '"m1"');
  assert.equal((await manifest304.arrayBuffer()).byteLength, 0);
  assert.deepEqual(bucket.stats.lastGetOptions, { onlyIf: { etagDoesNotMatch: 'm1' } });
  assert.equal(bucket.stats.bodyReads, 0, '304 manifest response must not read the R2 object body');

  // Versioned routes map 1:1 to v/<version>/... keys and are private immutable.
  const versionedChecks = [
    [`/v/${tileVer}/tiles/0/1/2.webp`, `v/${tileVer}/tiles/0/1/2.webp`, 'image/webp'],
    [`/v/${overlayVer}/data/overlay.json`, `v/${overlayVer}/data/overlay.json`, 'application/json; charset=utf-8'],
    [`/v/${networkVer}/data/network.json`, `v/${networkVer}/data/network.json`, 'application/json; charset=utf-8'],
    [`/v/${bldgVer}/bldg/index.json`, `v/${bldgVer}/bldg/index.json`, 'application/json; charset=utf-8'],
    [`/v/${bldgVer}/bldg/0/0.bin`, `v/${bldgVer}/bldg/0/0.bin`, 'application/octet-stream'],
    [`/v/${groundVer}/ground/0/0.webp`, `v/${groundVer}/ground/0/0.webp`, 'image/webp'],
    [`/v/${elevVer}/hm/0/0.bin`, `v/${elevVer}/hm/0/0.bin`, 'application/octet-stream'],
  ];
  for (const [pathname, key, type] of versionedChecks) {
    const res = await request(pathname);
    assert.equal(res.status, 200, pathname);
    assert.equal(res.headers.get('Cache-Control'), 'private, max-age=31536000, immutable', pathname);
    assert.equal(res.headers.get('Content-Type'), type, pathname);
    assert.ok(!String(res.headers.get('Cache-Control')).includes('public'));
    assert.equal(bucket.stats.requestedKeys.at(-1), key, `${pathname} maps directly to its immutable R2 key`);
    await res.arrayBuffer();
  }

  // Version mismatch is a 404 (never falls back to another version/legacy object) and not cached.
  const wrongVersion = await request(`/v/${'9'.repeat(32)}/tiles/0/1/2.webp`);
  assert.equal(wrongVersion.status, 404);
  assert.equal(wrongVersion.headers.get('Cache-Control'), 'private, no-store');
  const invalidVersion = await request('/v/not-a-version/tiles/0/1/2.webp');
  assert.equal(invalidVersion.status, 404);
  assert.equal(invalidVersion.headers.get('Cache-Control'), 'private, no-store');

  // Legacy unversioned routes keep short private cache.
  const legacyTile = await request('/tiles/0/1/2.webp');
  assert.equal(legacyTile.status, 200);
  assert.equal(legacyTile.headers.get('Cache-Control'), 'private, max-age=3600');
  await legacyTile.arrayBuffer();
  const legacyOverlay = await request('/data/overlay.json');
  assert.equal(legacyOverlay.status, 200);
  assert.equal(legacyOverlay.headers.get('Cache-Control'), 'private, max-age=60');
  await legacyOverlay.arrayBuffer();
  const legacyBldgIdx = await request('/bldg/index.json');
  assert.equal(legacyBldgIdx.status, 200);
  assert.equal(legacyBldgIdx.headers.get('Cache-Control'), 'private, max-age=60');
  await legacyBldgIdx.arrayBuffer();

  // HEAD avoids reading the R2 object body.
  const beforeHeads = bucket.stats.heads;
  const headRes = await request(`/v/${tileVer}/tiles/0/1/2.webp`, { method: 'HEAD' });
  assert.equal(headRes.status, 200);
  assert.equal(headRes.headers.get('Cache-Control'), 'private, max-age=31536000, immutable');
  assert.equal(bucket.stats.heads, beforeHeads + 1);
  assert.equal((await headRes.arrayBuffer()).byteLength, 0);

  // Realtime live stays private, no-store.
  const live = await request('/api/live');
  assert.equal(live.status, 200);
  assert.equal(live.headers.get('Cache-Control'), 'private, no-store');

  // Auth boundary on new versioned/bldg/ground paths returns JSON 401 + clears cache.
  for (const pathname of [`/v/${tileVer}/tiles/0/1/2.webp`, '/bldg/index.json', '/ground/0/0.webp']) {
    const unauth = await workerHandler.fetch(new Request(`https://map.example.test${pathname}`), env);
    assert.equal(unauth.status, 401, pathname);
    assert.equal(unauth.headers.get('Cache-Control'), 'no-store');
    assert.equal(unauth.headers.get('Clear-Site-Data'), '"cache"');
  }
  const logout = await workerHandler.fetch(new Request('https://map.example.test/auth/logout', { headers: auth }), env);
  assert.equal(logout.status, 302);
  assert.equal(logout.headers.get('Clear-Site-Data'), '"cache"');
});

test('Phase 8 frontend URL builders: manifest versions in path, legacy manifest fallback, and client optimizations wired', () => {
  const manifestV2 = {
    manifestSchema: 2,
    generatedAt: '2026-12-17T00:00:00.000Z',
    versions: {
      tiles: 'a'.repeat(32),
      terrainTextures: 'b'.repeat(32),
      elevation: 'c'.repeat(32),
      buildings: 'd'.repeat(32),
      overlay: 'e'.repeat(32),
      network: 'f'.repeat(32),
    },
  };
  const versions = resolveDataVersions(manifestV2);
  assert.deepEqual(versions, manifestV2.versions);
  const urls = createDataUrls(manifestV2);
  assert.equal(urls.tile(2, -1, 3, 'jxl'), `/v/${'a'.repeat(32)}/tiles/2/-1/3.jxl`);
  assert.equal(urls.elevation(-1, 3), `/v/${'c'.repeat(32)}/hm/-1/3.bin`);
  assert.equal(urls.terrainTexture(-1, 3), `/v/${'b'.repeat(32)}/ground/-1/3.webp`);
  assert.equal(urls.buildingsIndex(), `/v/${'d'.repeat(32)}/bldg/index.json`);
  assert.equal(urls.building(-1, 3), `/v/${'d'.repeat(32)}/bldg/-1/3.bin`);
  assert.equal(urls.overlay(), `/v/${'e'.repeat(32)}/data/overlay.json`);
  assert.equal(urls.network(), `/v/${'f'.repeat(32)}/data/network.json`);
  for (const value of Object.values(urls)) {
    if (typeof value === 'string') assert.ok(!value.includes('?'), 'versioned URLs have no query cache-buster');
  }

  // Old manifest without versions falls back to the legacy unversioned paths.
  const legacy = createDataUrls({ generatedAt: '2026-12-17T00:00:00.000Z' });
  const legacyVer = String(Date.parse('2026-12-17T00:00:00.000Z'));
  assert.equal(legacy.overlay(), '/data/overlay.json');
  assert.equal(legacy.network(), '/data/network.json');
  assert.equal(legacy.tile(0, 1, 2, 'webp'), `/tiles/0/1/2.webp?v=${legacyVer}`);
  assert.equal(legacy.elevation(1, 2), `/hm/1/2.bin?v=${legacyVer}`);
  assert.equal(legacy.buildingsIndex(), `/bldg/index.json?v=${legacyVer}`);
  assert.equal(legacy.building(1, 2), `/bldg/1/2.bin?v=${legacyVer}`);
  assert.equal(legacy.terrainTexture(1, 2), `/ground/1/2.webp?v=${legacyVer}`);
  assert.equal(legacy.hasVersioning, false);

  // Invalid version strings are ignored (fallback, never injected into URL paths).
  const invalid = createDataUrls({ versions: { tiles: '../evil', overlay: 'short' } });
  assert.equal(invalid.overlay(), '/data/overlay.json');
  assert.ok(!invalid.tile(0, 0, 0, 'jxl').startsWith('/v/'));

  const app = fs.readFileSync(path.join(ROOT, 'worker/public/app.js'), 'utf8');
  const view3d = fs.readFileSync(path.join(ROOT, 'worker/public/view3d.js'), 'utf8');
  assert.ok(app.includes("createDataUrls"), 'app uses manifest-driven data URLs');
  assert.ok(app.includes("fetch('/manifest.json', { cache: 'no-cache' })"));
  assert.ok(app.includes('noteViewportInteraction'), '2D viewport fetch debounce wired');
  assert.ok(app.includes('pointers.size > 0'), '2D pointer-capture suppression wired for slow devices');
  assert.ok(app.includes("entry.state = 'missing'"), '2D negative cache for 404 tiles');
  assert.ok(app.includes('dataUrls.network()'), 'network.json uses versioned URL');
  assert.ok(view3d.includes('createDataUrls'), '3D uses manifest-driven data URLs');
  assert.ok(view3d.includes('_noteCameraInput'), '3D camera interaction debounce wired');
  assert.ok(view3d.includes('_cameraPointerActive'), '3D pointer-capture suppression wired for slow devices');
  assert.ok(view3d.includes("entry.state = 'missing'"), '3D negative cache for 404 data');

  // New helper must also pass a real Node syntax check.
  const syntax = spawnSync(process.execPath, ['--check', path.join(ROOT, 'worker/public/routing/data-urls.js')], { encoding: 'utf8' });
  assert.equal(syntax.status, 0, syntax.stderr);
});


function makeFakeS3() {
  const store = new Map();
  const putOrder = [];
  let failPredicate = null;
  return {
    store,
    putOrder,
    setFailure(fn) { failPredicate = fn; },
    async send(cmd) {
      if (cmd instanceof PutObjectCommand) {
        const { Key, Body, CacheControl, ContentType } = cmd.input;
        if (failPredicate && failPredicate(Key)) throw new Error(`injected upload failure: ${Key}`);
        const body = Buffer.isBuffer(Body) ? Body : Buffer.from(Body);
        store.set(Key, { body, cacheControl: CacheControl, contentType: ContentType });
        putOrder.push(Key);
        return {};
      }
      if (cmd instanceof DeleteObjectsCommand) {
        for (const obj of cmd.input.Delete.Objects) store.delete(obj.Key);
        return {};
      }
      if (cmd instanceof GetObjectCommand) {
        const it = store.get(cmd.input.Key);
        if (!it) throw new Error('NoSuchKey');
        return {
          Body: {
            transformToString: async () => it.body.toString('utf8'),
            transformToByteArray: async () => new Uint8Array(it.body),
          },
        };
      }
      if (cmd instanceof ListObjectsV2Command) {
        const prefix = cmd.input.Prefix || '';
        const max = cmd.input.MaxKeys || 1000;
        const keys = [...store.keys()].filter((k) => k.startsWith(prefix)).slice(0, max);
        return { Contents: keys.map((Key) => ({ Key })), IsTruncated: false };
      }
      throw new Error(`unexpected S3 command: ${cmd?.constructor?.name}`);
    },
  };
}

test('Phase 8 sync integration: manifest cutover last, partial upload failure keeps old manifest, pruning, and rollback', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rail-map-phase8-sync-'));
  try {
    const dist = path.join(tmp, 'dist');
    const cache = path.join(tmp, 'cache');
    makeDist(dist);
    const s3 = makeFakeS3();
    const base = {
      s3,
      bucket: 'test-bucket',
      prefix: 'maps',
      targetScope: 'acct/test-bucket/maps',
      outDir: dist,
      cacheDir: cache,
      concurrency: 4,
      retentionGenerations: 1,
    };
    const statePath = path.join(cache, 'r2_sync_state.json');
    const readState = () => JSON.parse(fs.readFileSync(statePath, 'utf8'));

    // 1. Initial publish: all versioned/legacy objects uploaded; manifest is strictly last.
    const r1 = await syncMapDataToR2(base);
    const mv1 = r1.manifestVersion;
    assert.equal(r1.uploadedManifest, true);
    assert.equal(r1.uploadedArchive, true);
    assert.equal(s3.putOrder.at(-1), 'maps/manifest.json', 'manifest.json cut over last');
    assert.equal(s3.putOrder.at(-2), `maps/_manifests/${mv1}.json`, 'manifest archive precedes cutover');
    for (const [layer, version] of Object.entries(r1.manifest.versions)) {
      assert.ok([...s3.store.keys()].some((k) => k.startsWith(`maps/v/${version}/`)), `${layer} versioned objects uploaded`);
    }
    const manifest1 = s3.store.get('maps/manifest.json').body.toString('utf8');
    assert.equal(readState().meta[base.targetScope].manifestVersion, mv1);
    assert.equal(s3.store.get('maps/manifest.json').cacheControl, 'private, no-cache');
    assert.equal(
      s3.store.get(`maps/v/${r1.manifest.versions.tiles}/tiles/0/0/0.webp`).cacheControl,
      'private, max-age=31536000, immutable'
    );

    // 2. Unchanged rerun uploads/deletes nothing.
    const putsBefore = s3.putOrder.length;
    const r1b = await syncMapDataToR2(base);
    assert.equal(r1b.uploadedVersioned, 0);
    assert.equal(r1b.uploadedLegacy, 0);
    assert.equal(r1b.uploadedManifest, false);
    assert.equal(r1b.uploadedArchive, false);
    assert.equal(r1b.pruned, 0);
    assert.equal(s3.putOrder.length, putsBefore, 'no R2 Put calls for unchanged data');

    // 3. Overlay-only update: only overlay versioned/legacy + archive+manifest uploaded;
    //    previous tiles/elevation/etc versioned objects are reused, old overlay retained.
    writeFile(dist, 'data/overlay.json', JSON.stringify({
      generatedAt: '2026-12-18T00:00:00Z',
      stations: [], createStations: [], mtrRails: [], routes: [], revision: 2,
    }));
    const r2 = await syncMapDataToR2(base);
    const mv2 = r2.manifestVersion;
    assert.notEqual(mv2, mv1);
    assert.equal(r2.uploadedVersioned, 1, 'only the single overlay object is uploaded in the new version');
    assert.equal(r2.uploadedLegacy, 1, 'only the legacy overlay copy is updated');
    assert.equal(s3.putOrder.at(-1), 'maps/manifest.json');
    assert.notEqual(r2.manifest.versions.overlay, r1.manifest.versions.overlay);
    assert.equal(r2.manifest.versions.tiles, r1.manifest.versions.tiles);
    assert.ok(s3.store.has(`maps/v/${r1.manifest.versions.overlay}/data/overlay.json`), 'previous overlay version retained');
    assert.ok(s3.store.has(`maps/v/${r2.manifest.versions.overlay}/data/overlay.json`), 'new overlay version uploaded');
    assert.ok(s3.store.has(`maps/_manifests/${mv1}.json`), 'previous manifest archived for rollback');
    const manifest2 = s3.store.get('maps/manifest.json').body.toString('utf8');
    assert.notEqual(manifest2, manifest1);

    // 4. Partial upload failure: old manifest stays live, meta not advanced; retry completes.
    writeFile(dist, 'tiles/0/0/0.webp', 'tile-webp-00-0-v2');
    s3.setFailure((key) => key.startsWith('maps/v/') && key.endsWith('/tiles/0/0/0.webp'));
    await assert.rejects(() => syncMapDataToR2(base), /injected upload failure/);
    assert.equal(s3.store.get('maps/manifest.json').body.toString('utf8'), manifest2, 'manifest unchanged on partial failure');
    assert.equal(readState().meta[base.targetScope].manifestVersion, mv2, 'state meta stays at old manifest');
    s3.setFailure(null);
    const r3 = await syncMapDataToR2(base);
    const mv3 = r3.manifestVersion;
    assert.equal(r3.uploadedManifest, true);
    assert.notEqual(mv3, mv2);
    assert.equal(s3.putOrder.at(-1), 'maps/manifest.json');
    assert.equal(readState().meta[base.targetScope].manifestVersion, mv3);
    // Generation mv1's overlay version is now older than the retained previous (mv2) and pruned.
    assert.equal(s3.store.has(`maps/v/${r1.manifest.versions.overlay}/data/overlay.json`), false, 'older version pruned');
    assert.equal(s3.store.has(`maps/v/${r2.manifest.versions.overlay}/data/overlay.json`), true, 'previous generation retained');
    assert.equal(s3.store.has(`maps/v/${r3.manifest.versions.overlay}/data/overlay.json`), true, 'current generation retained');

    // 5. Rollback to the retained previous manifest restores manifest.json without deleting versioned data.
    const archive2 = s3.store.get(`maps/_manifests/${mv2}.json`).body.toString('utf8');
    const rb = await rollbackManifestInR2({
      s3,
      bucket: base.bucket,
      prefix: base.prefix,
      targetScope: base.targetScope,
      cacheDir: cache,
      rollbackTo: mv2,
      retentionGenerations: 1,
    });
    assert.equal(rb.manifestVersion, mv2);
    assert.equal(s3.store.get('maps/manifest.json').body.toString('utf8'), archive2, 'manifest rolled back to archived bytes');
    assert.equal(readState().meta[base.targetScope].manifestVersion, mv2);
    assert.ok(s3.store.has(`maps/v/${r2.manifest.versions.overlay}/data/overlay.json`), 'rollback target data still present');
    // Rolling back to an unretained/pruned manifest fails without touching manifest.json.
    const beforeBadRollback = s3.store.get('maps/manifest.json').body.toString('utf8');
    await assert.rejects(() => rollbackManifestInR2({
      s3,
      bucket: base.bucket,
      prefix: base.prefix,
      targetScope: base.targetScope,
      cacheDir: cache,
      rollbackTo: mv1,
      retentionGenerations: 1,
    }), /NoSuchKey|not retained/);
    assert.equal(s3.store.get('maps/manifest.json').body.toString('utf8'), beforeBadRollback);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});


test('Phase 8 3D negative cache: 404 terrain data is remembered instead of retried on a timer', async () => {
  const mockView = Object.create(RailMap3D.prototype);
  mockView.active = true;
  mockView.gl = {};
  mockView.z0TileSet = new Set(['0,0']);
  mockView.terrainCache = new Map();
  mockView._inflightSet = new Set();
  mockView.maxTerrainRegions = 10;
  mockView.showBuildings = false;
  mockView.bldgSet = new Set();
  mockView._retryTimer = 0;
  mockView._retryAt = Infinity;
  mockView._lastCameraInputAt = -Infinity;
  mockView._dataUrls = null;
  mockView.tileExt = 'webp';
  mockView.tileVer = '1';
  mockView.bldgVer = '1';
  mockView.scheduleRender = () => {};
  const originalFetch = globalThis.fetch;
  let calls = 0;
  const urls = [];
  globalThis.fetch = async (url) => {
    calls++;
    urls.push(String(url));
    return new Response('Not Found', { status: 404 });
  };
  try {
    const entry = mockView._ensureTerrainRegion(0, 0);
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(calls, 2, 'heightmap + terrain texture each requested once');
    assert.ok(urls.includes('/hm/0/0.bin?v=1'));
    assert.equal(entry.state, 'missing');
    assert.equal(entry.retryAt, Infinity);
    assert.equal(mockView._retryTimer, 0, 'permanent 404 must not arm a retry timer');
    // Still-visible missing region returns the negative entry without a new fetch.
    mockView._ensureTerrainRegion(0, 0);
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(calls, 2, 'repeated render does not re-request missing data');
  } finally {
    globalThis.fetch = originalFetch;
  }
});


test('Phase 8 rollback consistency: legacy compatibility keys restored, partial old-version data rejected safely, and pruned versions can be republished', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rail-map-phase8-rollback-'));
  try {
    const dist = path.join(tmp, 'dist');
    const cache = path.join(tmp, 'cache');
    makeDist(dist);
    const s3 = makeFakeS3();
    const base = {
      s3,
      bucket: 'test-bucket',
      prefix: 'maps',
      targetScope: 'acct/test-bucket/maps',
      outDir: dist,
      cacheDir: cache,
      concurrency: 4,
      retentionGenerations: 1,
    };

    // m1: overlay revision 1
    const overlay1 = JSON.stringify({
      generatedAt: '2026-12-17T00:00:00Z',
      stations: [], createStations: [], mtrRails: [], routes: [], rev: 1,
    });
    writeFile(dist, 'data/overlay.json', overlay1);
    const r1 = await syncMapDataToR2(base);
    const mv1 = r1.manifestVersion;
    assert.equal(s3.store.get(`maps/v/${r1.manifest.versions.overlay}/data/overlay.json`).body.toString('utf8'), overlay1);
    assert.equal(s3.store.get('maps/data/overlay.json').body.toString('utf8'), overlay1);

    // m2: overlay revision 2 (legacy overlay now differs from m1)
    const overlay2 = JSON.stringify({
      generatedAt: '2026-12-18T00:00:00Z',
      stations: [], createStations: [], mtrRails: [], routes: [], rev: 2,
    });
    writeFile(dist, 'data/overlay.json', overlay2);
    const r2 = await syncMapDataToR2(base);
    const mv2 = r2.manifestVersion;
    assert.equal(s3.store.get('maps/data/overlay.json').body.toString('utf8'), overlay2);

    // Rollback m2 -> m1 must restore legacy unversioned overlay to m1 content too.
    const rb = await rollbackManifestInR2({
      s3, bucket: base.bucket, prefix: base.prefix, targetScope: base.targetScope,
      cacheDir: cache, rollbackTo: mv1, retentionGenerations: 1, concurrency: 4,
    });
    assert.equal(rb.manifestVersion, mv1);
    assert.equal(rb.restoredLegacyKeys, 1, 'only changed overlay legacy key is restored');
    assert.ok(rb.skippedLegacyKeys > 0, 'unchanged legacy keys are skipped by hash');
    assert.equal(s3.store.get('maps/data/overlay.json').body.toString('utf8'), overlay1, 'legacy overlay rolled back consistently');
    assert.equal(s3.store.get('maps/v/' + r1.manifest.versions.overlay + '/data/overlay.json').body.toString('utf8'), overlay1);
    assert.equal(s3.store.get('maps/v/' + r2.manifest.versions.overlay + '/data/overlay.json').body.toString('utf8'), overlay2);
    assert.equal(s3.store.get('maps/manifest.json').body.toString('utf8'), s3.store.get(`maps/_manifests/${mv1}.json`).body.toString('utf8'));
    assert.equal(s3.store.get('maps/tiles/0/0/0.webp').body.toString('utf8'), 'tile-webp-00-0');

    // Publish m2 again (recovery from rollback), then m3 (overlay revision 3) so m1 leaves retention.
    await syncMapDataToR2(base);
    const overlay3 = JSON.stringify({
      generatedAt: '2026-12-19T00:00:00Z',
      stations: [], createStations: [], mtrRails: [], routes: [], rev: 3,
    });
    writeFile(dist, 'data/overlay.json', overlay3);
    const r3 = await syncMapDataToR2(base);
    const mv3 = r3.manifestVersion;
    assert.equal(s3.store.has(`maps/v/${r1.manifest.versions.overlay}/data/overlay.json`), false, 'old versioned overlay pruned');
    assert.equal(s3.store.has(`maps/_manifests/${mv1}.json`), false, 'old manifest archive pruned');

    // Rollback to a pruned manifest fails without changing current manifest.json.
    const beforePrunedRollback = s3.store.get('maps/manifest.json').body.toString('utf8');
    await assert.rejects(() => rollbackManifestInR2({
      s3, bucket: base.bucket, prefix: base.prefix, targetScope: base.targetScope,
      cacheDir: cache, rollbackTo: mv1, retentionGenerations: 1,
    }), /Cannot roll back: archived manifest .* is missing/);
    assert.equal(s3.store.get('maps/manifest.json').body.toString('utf8'), beforePrunedRollback);

    // Recovery: recreate old data locally (overlay1) and sync again re-uploads pruned versioned keys.
    writeFile(dist, 'data/overlay.json', overlay1);
    const recovered = await syncMapDataToR2(base);
    assert.equal(recovered.manifestVersion, mv1, 'same content content-address resumes the same manifestVersion');
    assert.equal(s3.store.has(`maps/v/${r1.manifest.versions.overlay}/data/overlay.json`), true, 'pruned versioned object re-uploaded');
    assert.equal(s3.store.get('maps/data/overlay.json').body.toString('utf8'), overlay1);

    // Partial old-version corruption: deleting one versioned tile must block rollback.
    const targetManifest = JSON.parse(s3.store.get(`maps/_manifests/${mv2}.json`)?.body?.toString('utf8') || 'null');
    assert.equal(targetManifest, null, 'mv2 archive is not retained after later generations');
    // Create a fresh retained previous generation with a known manifest archive.
    writeFile(dist, 'data/overlay.json', overlay2);
    const r4 = await syncMapDataToR2(base);
    const mv4 = r4.manifestVersion; // overlay2 again -> different manifest version/archive? versions same as mv2, generatedAt differs excluded -> same mv2 if deterministic
    // Ensure previous archive exists (mv1 or mv4 depending content hash); pick an archived target that exists.
    const archived = [...s3.store.keys()].filter((k) => k.startsWith('maps/_manifests/') && k.endsWith('.json'));
    assert.ok(archived.length > 0);
    // Use the current manifest as target source by re-publishing overlay1 to have previous archive.
    writeFile(dist, 'data/overlay.json', overlay1);
    await syncMapDataToR2(base);
    const targetArchiveKey = [...s3.store.keys()].find((k) => k.startsWith('maps/_manifests/') && k.endsWith('.json')
      && k !== `maps/_manifests/${mv3}.json` && k !== `maps/_manifests/${recovered.manifestVersion}.json`);
    assert.ok(targetArchiveKey, 'retained archive exists for corruption test');
    const targetMv = targetArchiveKey.match(/_manifests\/([0-9a-f]+)\.json$/)[1];
    const archiveObj = JSON.parse(s3.store.get(targetArchiveKey).body.toString('utf8'));
    const tileKey = `maps/v/${archiveObj.versions.tiles}/tiles/0/0/0.webp`;
    assert.ok(s3.store.has(tileKey), 'target tile object exists before simulated corruption');
    const savedTile = s3.store.get(tileKey);
    s3.store.delete(tileKey);
    const beforeCorruptRollback = s3.store.get('maps/manifest.json').body.toString('utf8');
    await assert.rejects(() => rollbackManifestInR2({
      s3, bucket: base.bucket, prefix: base.prefix, targetScope: base.targetScope,
      cacheDir: cache, rollbackTo: targetMv, retentionGenerations: 1, concurrency: 4,
    }), /incomplete/);
    assert.equal(s3.store.get('maps/manifest.json').body.toString('utf8'), beforeCorruptRollback, 'corrupt rollback leaves manifest unchanged');
    // Restoring the missing object allows rollback recovery.
    s3.store.set(tileKey, savedTile);
    const rb2 = await rollbackManifestInR2({
      s3, bucket: base.bucket, prefix: base.prefix, targetScope: base.targetScope,
      cacheDir: cache, rollbackTo: targetMv, retentionGenerations: 1, concurrency: 4,
    });
    assert.equal(rb2.manifestVersion, targetMv);
    assert.equal(s3.store.get('maps/manifest.json').body.toString('utf8'), s3.store.get(targetArchiveKey).body.toString('utf8'));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});


test('Phase 8 versioned 404 recovery: distinguish old generation pruning, single-flight manifest check, cooldown, update prompt without auto reload', async () => {
  assert.deepEqual(parseVersionedDataUrl('/v/' + 'a'.repeat(32) + '/tiles/0/1/2.jxl'), {
    version: 'a'.repeat(32),
    rel: 'tiles/0/1/2.jxl',
    layer: 'tiles',
    pathname: '/v/' + 'a'.repeat(32) + '/tiles/0/1/2.jxl',
  });
  assert.equal(parseVersionedDataUrl('/tiles/0/1/2.jxl?v=1'), null);
  assert.equal(parseVersionedDataUrl('/v/not-a-version/tiles/0/1/2.jxl'), null);

  const current = {
    manifestSchema: 2,
    manifestVersion: '1'.repeat(32),
    versions: { tiles: 'a'.repeat(32), overlay: 'b'.repeat(32), network: 'c'.repeat(32) },
  };
  const newer = {
    manifestSchema: 2,
    manifestVersion: '2'.repeat(32),
    versions: { tiles: 'd'.repeat(32), overlay: 'b'.repeat(32), network: 'c'.repeat(32) },
  };
  assert.equal(isManifestNewer(newer, current), true);
  assert.equal(isManifestNewer(current, current), false);
  assert.equal(isManifestNewer({ versions: { tiles: 'e'.repeat(32) } }, current), true);
  assert.equal(isManifestNewer({ manifestSchema: 1 }, current), false);

  // Old generation deleted: concurrent 404s trigger one manifest fetch and one prompt; no reload.
  let fetches = 0;
  let prompts = 0;
  const checker = createManifestUpdateChecker({
    getCurrentManifest: () => current,
    fetchManifest: async () => { fetches++; await new Promise((r) => setTimeout(r, 10)); return newer; },
    onUpdateAvailable: () => { prompts++; },
    cooldownMs: 10_000,
  });
  const url = `/v/${'a'.repeat(32)}/tiles/0/0/0.jxl`;
  const results = await Promise.all([
    checker.reportVersionedNotFound(url),
    checker.reportVersionedNotFound(`/v/${'a'.repeat(32)}/hm/0/0.bin`),
    checker.reportVersionedNotFound(url),
  ]);
  assert.deepEqual(results, ['stale', 'stale', 'stale']);
  assert.equal(fetches, 1, 'manifest re-check is deduplicated per concurrent 404 burst');
  assert.equal(prompts, 1, 'update prompt is shown only once');
  assert.equal(checker.isUpdateAvailable(), true);
  assert.equal(await checker.reportVersionedNotFound(url), 'stale');
  assert.equal(fetches, 1, 'later 404s reuse known updateAvailable without refetching');
  assert.equal(prompts, 1, 'no repeated prompt / reload loop');

  // Normal missing object with unchanged manifest: no prompt, cooldown suppresses duplicate fetch.
  let now = 1000;
  let sameFetches = 0;
  let samePrompts = 0;
  const sameChecker = createManifestUpdateChecker({
    getCurrentManifest: () => current,
    fetchManifest: async () => { sameFetches++; return structuredClone(current); },
    onUpdateAvailable: () => { samePrompts++; },
    now: () => now,
    cooldownMs: 10_000,
  });
  const sameResults = [];
  sameResults.push(await sameChecker.reportVersionedNotFound(url));
  sameResults.push(await sameChecker.reportVersionedNotFound(url));
  sameResults.push(await sameChecker.reportVersionedNotFound(url));
  assert.deepEqual(sameResults, ['current_missing', 'current_missing', 'current_missing']);
  assert.equal(sameFetches, 1, 'manifest is not repeatedly fetched for normal missing objects');
  assert.equal(samePrompts, 0, 'normal missing object does not show the old-generation update prompt');
  now += 10_001;
  assert.equal(await sameChecker.reportVersionedNotFound(url), 'current_missing');
  assert.equal(sameFetches, 2, 'a check is allowed again after cooldown');
  // Legacy unversioned URL never triggers manifest re-check.
  const beforeLegacy = sameFetches;
  assert.equal(await sameChecker.reportVersionedNotFound('/tiles/0/0/0.jxl?v=1'), 'legacy_missing');
  assert.equal(sameFetches, beforeLegacy);

  // UI wiring: persistent banner with manual reload button, no automatic reload in 404 handler.
  const index = fs.readFileSync(path.join(ROOT, 'worker/public/index.html'), 'utf8');
  const app = fs.readFileSync(path.join(ROOT, 'worker/public/app.js'), 'utf8');
  const view3d = fs.readFileSync(path.join(ROOT, 'worker/public/view3d.js'), 'utf8');
  const css = fs.readFileSync(path.join(ROOT, 'worker/public/style.css'), 'utf8');
  assert.ok(index.includes('id="update-banner"'));
  assert.ok(index.includes('id="btn-update-reload"'));
  assert.ok(index.includes('src="/app.js?v=49"'));
  assert.ok(css.includes('.update-banner'));
  assert.ok(app.includes('createManifestUpdateChecker'));
  assert.ok(app.includes('reportVersionedDataNotFound(url)'));
  assert.ok(app.includes('entry.state = \'stale\''));
  assert.ok(app.includes("btnUpdateReload.addEventListener('click'"));
  assert.ok(view3d.includes('onVersionedDataNotFound'));
  assert.ok(view3d.includes('_notifyVersionedDataNotFound'));
  const handlerStart = app.indexOf('function reportVersionedDataNotFound');
  const handlerEnd = app.indexOf('if (btnUpdateReload)', handlerStart);
  const handlerBody = app.slice(handlerStart, handlerEnd);
  assert.ok(!handlerBody.includes('location.reload'), '404 handling must not auto-reload the page');
});
