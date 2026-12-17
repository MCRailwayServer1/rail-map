#!/usr/bin/env node
/**
 * Protocol-level before/after cache benchmark for Phase 8.
 *
 * Simulates browser HTTP cache semantics (Cache-Control max-age / no-cache /
 * immutable + If-None-Match revalidation) against the real dist/ data sizes and
 * the Worker's old vs new response headers. It is deterministic and dependency-free;
 * it does not replace a real browser DevTools / memory measurement.
 *
 * Usage: node generator/bench_cache.mjs [--json]
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { collectLayerFiles, computeLayerData, computeManifestVersion } from './data_versions.mjs';
import { createDataUrls } from '../worker/public/routing/data-urls.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const DIST = path.resolve(ROOT, 'dist');
const MANIFEST_PATH = path.join(DIST, 'manifest.json');
if (!fs.existsSync(MANIFEST_PATH)) {
  console.error('dist/manifest.json not found; run npm run generate first.');
  process.exit(1);
}

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}
function etagFor(buf) {
  return `"${crypto.createHash('md5').update(buf).digest('hex')}"`;
}

const rawManifest = JSON.parse(fs.readFileSync(MANIFEST_PATH, 'utf8'));
const layerData = computeLayerData(DIST, rawManifest);
const baseManifestWithoutRuntime = { ...rawManifest };
delete baseManifestWithoutRuntime.manifestVersion;
delete baseManifestWithoutRuntime.generatedAt;
const manifestV2 = {
  version: baseManifestWithoutRuntime.version,
  manifestSchema: 2,
  manifestVersion: '',
  generatedAt: rawManifest.generatedAt || '2026-12-17T00:00:00.000Z',
  ...baseManifestWithoutRuntime,
  versions: layerData.versions,
};
delete manifestV2.version;
manifestV2.version = rawManifest.version;
manifestV2.manifestVersion = computeManifestVersion(manifestV2);

const filesMeta = new Map();
function loadMeta(rel) {
  if (filesMeta.has(rel)) return filesMeta.get(rel);
  const buf = fs.readFileSync(path.join(DIST, rel));
  const meta = { buf, size: buf.length, etag: etagFor(buf), hash: sha256(buf) };
  filesMeta.set(rel, meta);
  return meta;
}
for (const rels of Object.values(layerData.layers)) {
  for (const rel of rels) loadMeta(rel);
}
const bldgIndex = JSON.parse(fs.readFileSync(path.join(DIST, 'bldg', 'index.json'), 'utf8'));
const bldgSet = new Set();
for (let i = 0; i + 1 < (bldgIndex.regions || []).length; i += 2) {
  bldgSet.add(`${bldgIndex.regions[i]},${bldgIndex.regions[i + 1]}`);
}
const tileSets = new Map();
for (const [z, arr] of Object.entries(manifestV2.tileIndex || {})) {
  const set = new Set();
  for (let i = 0; i + 1 < arr.length; i += 2) set.add(`${arr[i]},${arr[i + 1]}`);
  tileSets.set(Number(z), set);
}
const z0Set = tileSets.get(0) || new Set();

function layerForRel(rel) {
  if (rel.startsWith('tiles/')) return 'tiles';
  if (rel.startsWith('hm/')) return 'elevation';
  if (rel.startsWith('bldg/')) return 'buildings';
  if (rel.startsWith('ground/')) return 'terrainTextures';
  if (rel === 'data/overlay.json') return 'overlay';
  if (rel === 'data/network.json') return 'network';
  return null;
}

function makeV1Manifest(v2) {
  const m = { ...v2 };
  delete m.manifestSchema;
  delete m.manifestVersion;
  delete m.versions;
  return m;
}

function singleLayerVersion(layer, rel, buf) {
  const outer = crypto.createHash('sha256');
  outer.update(`rail-map-layer:${layer}:v1\n`);
  const h = sha256(buf);
  outer.update(`${rel}\0${h}\n`);
  return outer.digest('hex').slice(0, 32);
}

class ServerModel {
  constructor(mode) {
    this.mode = mode;
    this.manifest = structuredClone(manifestV2);
    this.v1Manifest = makeV1Manifest(this.manifest);
    this.updateManifestBytes();
  }
  updateManifestBytes() {
    if (this.mode === 'after') {
      const ordered = {
        version: this.manifest.version,
        manifestSchema: this.manifest.manifestSchema,
        manifestVersion: this.manifest.manifestVersion,
        generatedAt: this.manifest.generatedAt,
      };
      for (const [k, v] of Object.entries(this.manifest)) {
        if (!(k in ordered)) ordered[k] = v;
      }
      this.manifestBuf = Buffer.from(JSON.stringify(ordered));
    } else {
      this.manifestBuf = Buffer.from(JSON.stringify(makeV1Manifest(this.manifest)));
    }
    this.manifestEtag = etagFor(this.manifestBuf);
  }
  updateOverlayOnly(nowMs) {
    const rel = 'data/overlay.json';
    const orig = loadMeta(rel).buf;
    const updated = Buffer.concat([orig, Buffer.from('\n')]);
    const meta = { buf: updated, size: updated.length, etag: etagFor(updated), hash: sha256(updated) };
    filesMeta.set(rel, meta);
    const iso = new Date(nowMs).toISOString();
    this.manifest.generatedAt = iso;
    if (this.mode === 'after') {
      this.manifest.versions = {
        ...this.manifest.versions,
        overlay: singleLayerVersion('overlay', rel, updated),
      };
      this.manifest.manifestVersion = computeManifestVersion(this.manifest);
    }
    this.v1Manifest = makeV1Manifest(this.manifest);
    this.updateManifestBytes();
    return meta;
  }
  request(urlPath, ifNoneMatch) {
    const u = new URL(urlPath, 'https://map.example.test');
    const pathname = u.pathname;
    let meta = null;
    let cacheControl = null;
    if (pathname === '/manifest.json') {
      meta = { buf: this.manifestBuf, size: this.manifestBuf.length, etag: this.manifestEtag };
      cacheControl = this.mode === 'after' ? 'private, no-cache' : 'private, max-age=60';
    } else if (pathname.startsWith('/v/')) {
      if (this.mode !== 'after') return this.notFound();
      const m = pathname.match(/^\/v\/([0-9a-f]{16,64})\/(.+)$/);
      if (!m) return this.notFound();
      const [, version, rel] = m;
      const layer = layerForRel(rel);
      if (!layer || this.manifest.versions[layer] !== version || !filesMeta.has(rel)) return this.notFound();
      meta = filesMeta.get(rel);
      cacheControl = 'private, max-age=31536000, immutable';
    } else {
      const rel = pathname.replace(/^\/+/, '');
      if (!filesMeta.has(rel)) return this.notFound();
      meta = filesMeta.get(rel);
      if (rel === 'data/overlay.json' || rel === 'data/network.json' || rel === 'bldg/index.json') {
        cacheControl = 'private, max-age=60';
      } else {
        cacheControl = 'private, max-age=3600';
      }
    }
    if (ifNoneMatch && etagMatches(ifNoneMatch, meta.etag)) {
      return { status: 304, body: null, size: 0, etag: meta.etag, cacheControl, r2Ops: 1, r2BodyReads: 0 };
    }
    return { status: 200, body: meta.buf, size: meta.size, etag: meta.etag, cacheControl, r2Ops: 1, r2BodyReads: 1 };
  }
  notFound() {
    return { status: 404, body: Buffer.from('Not Found'), size: 9, etag: null, cacheControl: 'private, no-store', r2Ops: 1, r2BodyReads: 0 };
  }
}

function etagMatches(header, etag) {
  const norm = (v) => String(v || '').trim().replace(/^W\//i, '').replace(/^"|"$/g, '');
  const h = norm(header);
  return h === '*' || h === norm(etag);
}

function parseCacheControl(value) {
  const out = { maxAge: null, noCache: false, immutable: false, noStore: false };
  for (const part of String(value || '').split(',')) {
    const token = part.trim().toLowerCase();
    if (!token) continue;
    if (token === 'no-cache') out.noCache = true;
    else if (token === 'no-store') out.noStore = true;
    else if (token === 'immutable') out.immutable = true;
    else if (token.startsWith('max-age=')) out.maxAge = Number(token.slice(8)) || 0;
  }
  return out;
}

class BrowserClient {
  constructor(server) {
    this.server = server;
    this.disk = new Map(); // url -> entry
    this.memory = new Set();
    this.metrics = this.freshMetrics();
  }
  freshMetrics() {
    return {
      requests: 0,
      status200: 0,
      status304: 0,
      status404: 0,
      memoryHits: 0,
      diskHits: 0,
      transferBytes: 0,
      workerInvocations: 0,
      r2Reads: 0,
      r2BodyReads: 0,
    };
  }
  snapshot() { return { ...this.metrics }; }
  navigate({ restart = false } = {}) {
    this.memory.clear();
    if (restart) {
      // Disk HTTP cache persists across browser restart; only memory cache is cleared.
    }
  }
  async fetch(url, nowMs, storeBody = false) {
    const existing = this.disk.get(url);
    if (existing) {
      const cc = existing.cc;
      const fresh = !cc.noStore && !cc.noCache && (cc.immutable || (cc.maxAge !== null && nowMs < existing.expiresAt));
      if (fresh) {
        if (this.memory.has(url)) this.metrics.memoryHits++;
        else {
          this.metrics.diskHits++;
          this.memory.add(url);
        }
        return { status: existing.status, body: existing.body || null, path: url, fromCache: true };
      }
    }
    const ifNoneMatch = existing?.etag || null;
    const res = await Promise.resolve(this.server.request(url, ifNoneMatch));
    this.metrics.requests++;
    if (res.status === 200) this.metrics.status200++;
    else if (res.status === 304) this.metrics.status304++;
    else if (res.status === 404) this.metrics.status404++;
    this.metrics.transferBytes += res.size || 0;
    this.metrics.workerInvocations++;
    this.metrics.r2Reads += res.r2Ops || 0;
    this.metrics.r2BodyReads += res.r2BodyReads || 0;
    const cc = parseCacheControl(res.cacheControl);
    if (res.status === 304 && existing) {
      existing.cc = cc;
      existing.expiresAt = cc.maxAge !== null ? nowMs + cc.maxAge * 1000 : nowMs;
      existing.status = 200;
      this.memory.add(url);
      return { status: 200, from304: true, body: existing.body || null, path: url };
    }
    if (res.status === 200) {
      const entry = {
        status: 200,
        cc,
        expiresAt: cc.maxAge !== null ? nowMs + cc.maxAge * 1000 : nowMs,
        etag: res.etag,
        body: storeBody ? res.body : null,
      };
      if (!cc.noStore) this.disk.set(url, entry);
      this.memory.add(url);
      return { status: 200, body: res.body, path: url };
    }
    if (res.status === 404 && !cc.noStore) {
      this.disk.set(url, {
        status: 404,
        cc,
        expiresAt: nowMs,
        etag: null,
        body: null,
      });
    }
    return { status: res.status, body: res.body, path: url };
  }
}

function clampZoom(manifest, scale) {
  const ideal = Math.floor(Math.log2(Math.max(1e-6, 1 / scale)));
  return Math.max(manifest.zoomMin, Math.min(manifest.zoomMax, ideal));
}

function visibleTiles(manifest, view, zOverride = null) {
  const z = zOverride ?? clampZoom(manifest, view.scale);
  const tb = manifest.tileSize * (1 << z);
  const hw = 640 / view.scale;
  const hh = 360 / view.scale;
  const set = tileSets.get(z) || new Set();
  const out = [];
  for (let tx = Math.floor((view.cx - hw) / tb); tx <= Math.floor((view.cx + hw) / tb); tx++) {
    for (let ty = Math.floor((view.cz - hh) / tb); ty <= Math.floor((view.cz + hh) / tb); ty++) {
      if (set.has(`${tx},${ty}`)) out.push([z, tx, ty]);
    }
  }
  return out;
}

function makeLegacyUrls(manifest) {
  const tileVer = String(Date.parse(manifest.generatedAt || '') || 1);
  const bldgVer = String(Date.parse(bldgIndex.generatedAt || '') || tileVer);
  return {
    tile: (z, tx, ty, ext) => `/tiles/${z}/${tx}/${ty}.${ext}?v=${tileVer}`,
    elevation: (rx, rz) => `/hm/${rx}/${rz}.bin?v=${tileVer}`,
    terrainTexture: (rx, rz) => `/ground/${rx}/${rz}.webp?v=${bldgVer}`,
    buildingsIndex: () => `/bldg/index.json?v=${tileVer}`,
    building: (rx, rz) => `/bldg/${rx}/${rz}.bin?v=${bldgVer}`,
    overlay: () => '/data/overlay.json',
    network: () => '/data/network.json',
  };
}

async function loadPage(app, nowMs, { restart = false } = {}) {
  app.cache.navigate({ restart });
  const mRes = await app.cache.fetch('/manifest.json', nowMs, true);
  const manifest = JSON.parse(mRes.body.toString('utf8'));
  app.manifest = manifest;
  app.urls = app.mode === 'after' ? createDataUrls(manifest) : makeLegacyUrls(manifest);
  app.bldgIndexLoaded = false;
  await app.cache.fetch(app.urls.overlay(), nowMs);
  await app.cache.fetch(app.urls.network(), nowMs);
  return manifest;
}

async function render2D(app, view, nowMs, ext) {
  for (const [z, tx, ty] of visibleTiles(app.manifest, view)) {
    await app.cache.fetch(app.urls.tile(z, tx, ty, ext), nowMs);
  }
}

async function open3D(app, centerRx, centerRz, nowMs, ext) {
  if (!app.bldgIndexLoaded) {
    await app.cache.fetch(app.urls.buildingsIndex(), nowMs);
    app.bldgIndexLoaded = true;
  }
  // 3D terrain ring rad=2 (5x5) + buildings rad=1 (3x3)
  for (let rx = centerRx - 2; rx <= centerRx + 2; rx++) {
    for (let rz = centerRz - 2; rz <= centerRz + 2; rz++) {
      if (!z0Set.has(`${rx},${rz}`)) continue;
      const useGround = bldgSet.has(`${rx},${rz}`);
      await app.cache.fetch(app.urls.elevation(rx, rz), nowMs);
      if (useGround) {
        await app.cache.fetch(app.urls.terrainTexture(rx, rz), nowMs);
      } else {
        await app.cache.fetch(app.urls.tile(0, rx, rz, ext), nowMs);
      }
    }
  }
  for (let rx = centerRx - 1; rx <= centerRx + 1; rx++) {
    for (let rz = centerRz - 1; rz <= centerRz + 1; rz++) {
      if (bldgSet.has(`${rx},${rz}`)) await app.cache.fetch(app.urls.building(rx, rz), nowMs);
    }
  }
}

function diffMetrics(a, b) {
  const out = {};
  for (const key of Object.keys(a)) out[key] = b[key] - a[key];
  return out;
}

function pickFarRegion(view, manifest) {
  const vis = new Set(visibleTiles(manifest, view).map(([z, x, y]) => `${z}/${x}/${y}`));
  let best = null;
  for (const key of tileSets.get(3) || []) {
    const [tx, ty] = key.split(',').map(Number);
    if (vis.has(`3/${tx}/${ty}`)) continue;
    const cx = (tx + 0.5) * 512 * 8;
    const cy = (ty + 0.5) * 512 * 8;
    const d = Math.hypot(cx - view.cx, cy - view.cz);
    if (!best || d > best.d) best = { cx, cy, d };
  }
  return best;
}

function pickNonBuildingCenter() {
  const b = manifestV2.bounds;
  const cx = (b.minX + b.maxX) / 2;
  const cz = (b.minZ + b.maxZ) / 2;
  let best = null;
  for (const key of z0Set) {
    if (bldgSet.has(key)) continue;
    const [rx, rz] = key.split(',').map(Number);
    const x = (rx + 0.5) * 512;
    const z = (rz + 0.5) * 512;
    const d = Math.hypot(x - cx, z - cz);
    if (!best || d < best.d) best = { rx, rz, x, z, d };
  }
  return best;
}

async function runScenario(mode) {
  const server = new ServerModel(mode);
  const cache = new BrowserClient(server);
  const app = { mode, cache, manifest: null, urls: null, bldgIndexLoaded: false };
  const ext = 'jxl';
  const bounds = manifestV2.bounds;
  const initialView = { cx: (bounds.minX + bounds.maxX) / 2, cz: (bounds.minZ + bounds.maxZ) / 2, scale: 0.08 };
  const farRegion = pickFarRegion(initialView, manifestV2);
  const nonBldg = pickNonBuildingCenter();
  const view3d = { cx: nonBldg.x, cz: nonBldg.z, scale: 0.7 };
  let now = Date.parse('2026-12-17T09:00:00Z');
  const out = [];

  const run = async (name, fn) => {
    const before = cache.snapshot();
    await fn();
    const after = cache.snapshot();
    out.push({ scenario: name, ...diffMetrics(before, after) });
  };

  await run('1_initial_no_cache', async () => {
    await loadPage(app, now);
    await render2D(app, initialView, now, ext);
  });

  await run('2_new_region', async () => {
    const view = { cx: farRegion.cx, cz: farRegion.cy, scale: 0.08 };
    await render2D(app, view, now, ext);
  });

  await run('3_return_visited', async () => {
    await render2D(app, initialView, now, ext);
  });

  await run('4_zoom_in_out', async () => {
    await render2D(app, { ...initialView, scale: 0.35 }, now, ext);
    await render2D(app, { ...initialView, scale: 0.021 }, now, ext);
    await render2D(app, initialView, now, ext);
  });

  await run('5_2d_3d_toggle', async () => {
    await render2D(app, view3d, now, ext);
    await open3D(app, nonBldg.rx, nonBldg.rz, now, ext);
    // closing 3D clears GPU caches; reopening re-requests the same URLs (HTTP cache hits)
    await open3D(app, nonBldg.rx, nonBldg.rz, now, ext);
  });

  await run('6_normal_reload_10min', async () => {
    now += 10 * 60 * 1000;
    await loadPage(app, now);
    await render2D(app, initialView, now, ext);
  });

  await run('7_browser_restart_2h', async () => {
    now += 2 * 60 * 60 * 1000;
    await loadPage(app, now, { restart: true });
    await render2D(app, initialView, now, ext);
  });

  await run('8_partial_update_overlay_2h', async () => {
    now += 2 * 60 * 60 * 1000;
    server.updateOverlayOnly(now);
    await loadPage(app, now);
    await render2D(app, initialView, now, ext);
    await render2D(app, view3d, now, ext);
    await open3D(app, nonBldg.rx, nonBldg.rz, now, ext);
  });

  // Extra informational case: immediate reload (within old 60s manifest max-age).
  await run('extra_reload_immediate', async () => {
    now += 15 * 1000;
    await loadPage(app, now);
    await render2D(app, initialView, now, ext);
  });

  return { mode, scenarios: out };
}

const before = await runScenario('before');
const after = await runScenario('after');

if (process.argv.includes('--json')) {
  console.log(JSON.stringify({ before, after }, null, 2));
} else {
  const cols = ['scenario', 'requests', 'status200', 'status304', 'status404', 'memoryHits', 'diskHits', 'transferBytes', 'workerInvocations', 'r2Reads', 'r2BodyReads'];
  console.log('metric'.padEnd(34), 'BEFORE'.padStart(12), 'AFTER'.padStart(12), 'DELTA'.padStart(12));
  for (let i = 0; i < before.scenarios.length; i++) {
    const b = before.scenarios[i];
    const a = after.scenarios[i];
    console.log(`\n[${a.scenario}]`);
    for (const key of cols.slice(1)) {
      const delta = a[key] - b[key];
      console.log(key.padEnd(34), String(b[key]).padStart(12), String(a[key]).padStart(12), String(delta).padStart(12));
    }
  }
  const totals = (arr) => arr.reduce((acc, row) => {
    for (const key of cols.slice(1)) acc[key] = (acc[key] || 0) + row[key];
    return acc;
  }, {});
  const tb = totals(before.scenarios);
  const ta = totals(after.scenarios);
  console.log('\n[TOTAL]');
  for (const key of cols.slice(1)) {
    console.log(key.padEnd(34), String(tb[key]).padStart(12), String(ta[key]).padStart(12), String(ta[key] - tb[key]).padStart(12));
  }
}
