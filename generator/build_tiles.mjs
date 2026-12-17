#!/usr/bin/env node
/**
 * Incremental zoom-pyramid tile builder supporting:
 *   - "jxl"  (default, smallest + sharpest 1px edges)
 *   - "webp" (compatibility priority, ultra-fast encode)
 *   - "both" (outputs both .jxl and .webp for Accept negotiation)
 *
 * Uses native `cjxl` when present on PATH; otherwise runs a multi-threaded
 * @jsquash/jxl WASM worker pool across CPU cores.
 */
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { Worker } from 'node:worker_threads';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';
import { stableStringify } from './data_versions.mjs';

const execFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

function parseArgs(argv) {
  const out = {};
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const k = a.slice(2);
      const next = argv[i + 1];
      if (next && !next.startsWith('--')) {
        out[k] = next;
        i++;
      } else {
        out[k] = true;
      }
    }
  }
  return out;
}

async function hasNativeCjxl() {
  try {
    await execFileAsync('cjxl', ['--version']);
    return true;
  } catch {
    return false;
  }
}

class JxlPool {
  constructor(size, wasmPath) {
    this.workers = [];
    this.queue = [];
    this.pending = new Map();
    this.nextId = 1;
    for (let i = 0; i < size; i++) {
      const w = new Worker(path.join(__dirname, 'jxl_worker.mjs'), { workerData: { wasmPath } });
      const slot = { w, busy: false };
      w.on('message', (msg) => {
        const p = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        slot.busy = false;
        if (p) {
          if (msg.ok) p.resolve(Buffer.from(msg.buf));
          else p.reject(new Error(msg.error));
        }
        this._drain();
      });
      this.workers.push(slot);
    }
  }
  encode(raw, width, height, options) {
    return new Promise((resolve, reject) => {
      const id = this.nextId++;
      this.pending.set(id, { resolve, reject });
      this.queue.push({ id, raw, width, height, options });
      this._drain();
    });
  }
  _drain() {
    for (const slot of this.workers) {
      if (!slot.busy && this.queue.length > 0) {
        const job = this.queue.shift();
        slot.busy = true;
        // Note: sharp().raw().toBuffer() returns an externally backed ArrayBuffer
        // which cannot be transferred via postMessage transferList (DataCloneError).
        slot.w.postMessage(job);
      }
    }
  }
  async close() {
    await Promise.all(this.workers.map((s) => s.w.terminate()));
  }
}

async function encodeWithCjxl(pngPath, outPath, quality, lossless, effort) {
  const args = [pngPath, outPath, '-e', String(effort)];
  if (lossless) {
    args.push('-d', '0');
  } else {
    args.push('-q', String(quality));
  }
  await execFileAsync('cjxl', args);
}

function tilePath(outDir, z, tx, ty, ext) {
  return path.join(outDir, 'tiles', String(z), String(tx), `${ty}.${ext}`);
}

function ensureDir(p) {
  fs.mkdirSync(path.dirname(p), { recursive: true });
}

function writeAtomic(filePath, buf) {
  ensureDir(filePath);
  const tmp = filePath + '.tmp';
  fs.writeFileSync(tmp, buf);
  fs.renameSync(tmp, filePath);
}

async function runPool(items, concurrency, fn) {
  let idx = 0;
  const workers = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (idx < items.length) {
      const cur = items[idx++];
      await fn(cur);
    }
  });
  await Promise.all(workers);
}

async function main() {
  const args = parseArgs(process.argv);
  const configPath = path.resolve(ROOT, args.config || 'config.json');
  const cfg = JSON.parse(fs.readFileSync(configPath, 'utf8'));

  const cacheDir = path.resolve(ROOT, args.cache || cfg.cacheDir || './.cache');
  const outDir = path.resolve(ROOT, args.output || cfg.outputDir || './dist');
  const format = (args.format || cfg.tileFormat || 'jxl').toLowerCase();
  if (!['jxl', 'webp', 'both'].includes(format)) {
    throw new Error(`Invalid tileFormat "${format}". Must be "jxl", "webp", or "both".`);
  }
  const quality = Number(args.quality || cfg.tileQuality || 85);
  const lossless = args.lossless !== undefined ? args.lossless === 'true' || args.lossless === true : Boolean(cfg.tileLossless);
  const jxlEffort = Number(cfg.jxlEffort || 5);
  const webpEffort = Number(cfg.webpEffort || 4);
  const zoomMax = Number(args.zoomMax || cfg.zoomMax || 4);
  const force = Boolean(args.force);
  const nWorkers = Number(args.workers) > 0
    ? Number(args.workers)
    : (Number(cfg.workers) > 0 ? Number(cfg.workers) : Math.max(1, os.cpus().length));
  sharp.concurrency(nWorkers);

  const summaryPath = path.join(cacheDir, 'render_summary.json');
  if (!fs.existsSync(summaryPath)) {
    throw new Error(`Missing ${summaryPath}. Run render_regions.py first.`);
  }
  const summary = JSON.parse(fs.readFileSync(summaryPath, 'utf8'));
  const allRegions = summary.allRegions || []; // [[rx, rz], ...]
  const changedRegions = summary.changedRegions || []; // [[rx, rz], ...]
  const removedRegions = summary.removedRegions || []; // [[rx, rz], ...]
  const isPartial = Boolean(summary.partial);

  const rawPngDir = path.join(cacheDir, 'raw_png');
  const pyrPngDir = path.join(cacheDir, 'pyr_png');
  fs.mkdirSync(pyrPngDir, { recursive: true });

  // Persistent per-tile encode state (crash-safe: detects stale tiles even if previous run aborted mid-build!)
  const encSig = JSON.stringify({ format, quality, lossless, jxlEffort, webpEffort, zoomMax });
  const encStatePath = path.join(cacheDir, 'tile_encode_state.json');
  let prevState = { encSig: '', outDir: '', z0: {}, hm: {}, pyr: {} };
  if (fs.existsSync(encStatePath)) {
    const rawState = fs.readFileSync(encStatePath, 'utf8');
    try {
      const parsed = JSON.parse(rawState);
      if (parsed && typeof parsed === 'object' && typeof parsed.encSig === 'string') {
        prevState = {
          encSig: parsed.encSig,
          outDir: parsed.outDir || '',
          z0: parsed.z0 || {},
          hm: parsed.hm || {},
          pyr: parsed.pyr || {},
        };
      } else {
        prevState.encSig = rawState;
      }
    } catch {
      prevState.encSig = rawState;
    }
  }
  const rebuildAll = force || prevState.encSig !== encSig || (prevState.outDir && prevState.outDir !== outDir);
  const fileSig = (p) => {
    try {
      const st = fs.statSync(p);
      return `${Math.trunc(st.mtimeMs)}:${st.size}`;
    } catch {
      return '';
    }
  };
  const nextTileState = {
    encSig,
    outDir,
    z0: rebuildAll ? {} : { ...prevState.z0 },
    hm: rebuildAll ? {} : { ...prevState.hm },
    pyr: rebuildAll ? {} : { ...prevState.pyr },
  };

  const exts = format === 'both' ? ['jxl', 'webp'] : [format];
  const needJxl = exts.includes('jxl');
  const needWebp = exts.includes('webp');
  const nativeCjxl = needJxl ? await hasNativeCjxl() : false;

  let jxlPool = null;
  if (needJxl && !nativeCjxl) {
    const wasmPath = path.resolve(ROOT, 'node_modules/@jsquash/jxl/codec/enc/jxl_enc.wasm');
    jxlPool = new JxlPool(nWorkers, wasmPath);
  }

  async function encodeTile(srcPngPath, z, tx, ty) {
    let rawCache = null;
    async function getRaw() {
      if (!rawCache) {
        rawCache = await sharp(srcPngPath).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
      }
      return rawCache;
    }

    if (needWebp) {
      const dst = tilePath(outDir, z, tx, ty, 'webp');
      const opts = lossless
        ? { lossless: true, effort: webpEffort }
        : { quality, alphaQuality: 100, effort: webpEffort };
      const buf = await sharp(srcPngPath).webp(opts).toBuffer();
      writeAtomic(dst, buf);
    }

    if (needJxl) {
      const dst = tilePath(outDir, z, tx, ty, 'jxl');
      ensureDir(dst);
      if (nativeCjxl) {
        const tmp = dst + '.tmp.jxl';
        await encodeWithCjxl(srcPngPath, tmp, quality, lossless, jxlEffort);
        fs.renameSync(tmp, dst);
      } else {
        const { data, info } = await getRaw();
        const opts = lossless ? { lossless: true, effort: jxlEffort } : { quality, effort: jxlEffort };
        const buf = await jxlPool.encode(data, info.width, info.height, opts);
        writeAtomic(dst, buf);
      }
    }
  }

  const t0 = performance.now();
  // Level 0 tiles (each region = 1 tile of 512x512 = 1 block/px)
  const levelTiles = new Map(); // z -> Set("tx,ty")
  const z0Set = new Set(allRegions.map(([rx, rz]) => `${rx},${rz}`));
  levelTiles.set(0, z0Set);

  const z0Dirty = new Set();
  const z0ParentDirty = new Set();
  const changedSet = new Set(changedRegions.map(([rx, rz]) => `${rx},${rz}`));
  for (const [rx, rz] of allRegions) {
    const k = `${rx},${rz}`;
    const srcPng = path.join(rawPngDir, `r.${rx}.${rz}.png`);
    const curSig = fileSig(srcPng);
    const missing = exts.some((ext) => !fs.existsSync(tilePath(outDir, 0, rx, rz, ext)));
    const sigChanged = prevState.z0[k] !== curSig;
    if (rebuildAll || missing || sigChanged || changedSet.has(k)) {
      z0Dirty.add(k);
    } else if (curSig) {
      nextTileState.z0[k] = curSig;
    }
  }

  // Remove stale z0 tiles & heightmaps for deleted regions and dirty their parent pyramid tiles
  const removedKeys = new Set(removedRegions.map(([rx, rz]) => `${rx},${rz}`));
  if (!isPartial) {
    for (const k of Object.keys(nextTileState.z0)) {
      if (!z0Set.has(k)) removedKeys.add(k);
    }
  }
  for (const k of removedKeys) {
    const [rx, rz] = k.split(',').map(Number);
    for (const ext of ['jxl', 'webp']) {
      const p = tilePath(outDir, 0, rx, rz, ext);
      if (fs.existsSync(p)) { try { fs.unlinkSync(p); } catch {} }
    }
    const hmP = path.join(outDir, 'hm', String(rx), `${rz}.bin`);
    if (fs.existsSync(hmP)) { try { fs.unlinkSync(hmP); } catch {} }
    delete nextTileState.z0[k];
    delete nextTileState.hm[k];
    z0ParentDirty.add(k);
  }

  console.log(
    `[build_tiles] Format=${format} (q=${quality}, lossless=${lossless}, jxl=${nativeCjxl ? 'native cjxl' : 'wasm pool'}), ` +
      `z0 dirty=${z0Dirty.size}/${z0Set.size}, removed=${removedKeys.size} on ${nWorkers} workers...`
  );

  const z0Jobs = Array.from(z0Dirty).map((k) => k.split(',').map(Number));
  let z0Done = 0;
  await runPool(z0Jobs, nWorkers, async ([rx, rz]) => {
    const src = path.join(rawPngDir, `r.${rx}.${rz}.png`);
    if (fs.existsSync(src)) {
      await encodeTile(src, 0, rx, rz);
      nextTileState.z0[`${rx},${rz}`] = fileSig(src);
    }
    z0Done++;
    if (z0Jobs.length >= 200 && (z0Done % 200 === 0 || z0Done === z0Jobs.length)) {
      console.log(`[build_tiles]   z0 progress: ${z0Done}/${z0Jobs.length} (${((performance.now() - t0) / 1000).toFixed(1)}s)`);
    }
  });

  // Sync compact 64x64 int16 surface heightmaps (8 KB/region) into dist/hm/{rx}/{rz}.bin for 3D terrain mesh
  const hmCacheDir = path.join(cacheDir, 'hm');
  let hmCopied = 0;
  for (const [rx, rz] of allRegions) {
    const k = `${rx},${rz}`;
    const srcHm = path.join(hmCacheDir, `r.${rx}.${rz}.bin`);
    const dstHm = path.join(outDir, 'hm', String(rx), `${rz}.bin`);
    if (fs.existsSync(srcHm)) {
      const hmSig = fileSig(srcHm);
      const needCopy = rebuildAll || changedSet.has(k) || nextTileState.hm[k] !== hmSig || !fs.existsSync(dstHm);
      if (needCopy) {
        writeAtomic(dstHm, fs.readFileSync(srcHm));
        hmCopied++;
      }
      nextTileState.hm[k] = hmSig;
    }
  }
  if (hmCopied > 0) console.log(`[build_tiles]   hm: ${hmCopied}/${allRegions.length} heightmaps exported`);

  // Build zoom pyramid z=1..zoomMax (each tile merges 2x2 tiles from z-1)
  let prevDirty = new Set([...z0Dirty, ...z0ParentDirty]);
  for (let z = 1; z <= zoomMax; z++) {
    const childSet = levelTiles.get(z - 1);
    const curSet = new Set();
    for (const ck of childSet) {
      const [cx, cz] = ck.split(',').map(Number);
      curSet.add(`${Math.floor(cx / 2)},${Math.floor(cz / 2)}`);
    }
    levelTiles.set(z, curSet);

    const zPyrDir = path.join(pyrPngDir, `z${z}`);
    fs.mkdirSync(zPyrDir, { recursive: true });

    const curDirty = new Set();
    const curRemoved = new Set();
    for (const ck of prevDirty) {
      const [cx, cz] = ck.split(',').map(Number);
      const pk = `${Math.floor(cx / 2)},${Math.floor(cz / 2)}`;
      if (curSet.has(pk)) curDirty.add(pk);
      else curRemoved.add(pk);
    }
    if (!isPartial) {
      for (const fullKey of Object.keys(nextTileState.pyr)) {
        if (fullKey.startsWith(`${z}/`)) {
          const pk = fullKey.slice(`${z}/`.length);
          if (!curSet.has(pk)) curRemoved.add(pk);
        }
      }
    }
    for (const pk of curRemoved) {
      const [px, pz] = pk.split(',').map(Number);
      const stalePng = path.join(zPyrDir, `${px}_${pz}.png`);
      if (fs.existsSync(stalePng)) { try { fs.unlinkSync(stalePng); } catch {} }
      for (const ext of ['jxl', 'webp']) {
        const p = tilePath(outDir, z, px, pz, ext);
        if (fs.existsSync(p)) { try { fs.unlinkSync(p); } catch {} }
      }
      delete nextTileState.pyr[`${z}/${pk}`];
    }

    for (const pk of curSet) {
      const [px, pz] = pk.split(',').map(Number);
      const missing = exts.some((ext) => !fs.existsSync(tilePath(outDir, z, px, pz, ext)));
      const pyrKey = `${z}/${pk}`;
      const mergedPng = path.join(zPyrDir, `${px}_${pz}.png`);
      const pngMissing = !fs.existsSync(mergedPng);
      const sigChanged = prevState.pyr[pyrKey] !== fileSig(mergedPng);
      if (rebuildAll || missing || pngMissing || sigChanged) {
        curDirty.add(pk);
      } else {
        nextTileState.pyr[pyrKey] = fileSig(mergedPng);
      }
    }

    const jobs = Array.from(curDirty).map((k) => k.split(',').map(Number));

    await runPool(jobs, nWorkers, async ([px, pz]) => {
      const comps = [];
      for (let dx = 0; dx < 2; dx++) {
        for (let dy = 0; dy < 2; dy++) {
          const cx = px * 2 + dx;
          const cy = pz * 2 + dy;
          if (!childSet.has(`${cx},${cy}`)) continue;
          const cPng =
            z === 1
              ? path.join(rawPngDir, `r.${cx}.${cy}.png`)
              : path.join(pyrPngDir, `z${z - 1}`, `${cx}_${cy}.png`);
          if (fs.existsSync(cPng)) {
            const resized = await sharp(cPng)
              .resize(256, 256, { kernel: sharp.kernel.lanczos3 })
              .toBuffer();
            comps.push({ input: resized, left: dx * 256, top: dy * 256 });
          }
        }
      }
      if (comps.length === 0) return;
      const mergedPng = path.join(zPyrDir, `${px}_${pz}.png`);
      await sharp({
        create: { width: 512, height: 512, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } },
      })
        .composite(comps)
        .png({ compressionLevel: 3 })
        .toFile(mergedPng + '.tmp');
      fs.renameSync(mergedPng + '.tmp', mergedPng);
      await encodeTile(mergedPng, z, px, pz);
      nextTileState.pyr[`${z}/${px},${pz}`] = fileSig(mergedPng);
    });

    console.log(`[build_tiles]   z=${z}: ${jobs.length}/${curSet.size} tiles built${curRemoved.size ? ` (${curRemoved.size} removed)` : ''}`);
    prevDirty = new Set([...curDirty, ...curRemoved]);
  }

  if (jxlPool) await jxlPool.close();

  // Compute bounds and total output sizes + compact tile availability index (avoids 404s!)
  let minRx = Infinity, maxRx = -Infinity, minRz = Infinity, maxRz = -Infinity;
  for (const [rx, rz] of allRegions) {
    if (rx < minRx) minRx = rx;
    if (rx > maxRx) maxRx = rx;
    if (rz < minRz) minRz = rz;
    if (rz > maxRz) maxRz = rz;
  }

  const tileIndex = {};
  const formatBytes = {};
  const formatCounts = {};
  for (const ext of exts) {
    formatBytes[ext] = 0;
    formatCounts[ext] = 0;
  }
  for (let z = 0; z <= zoomMax; z++) {
    const arr = [];
    for (const k of levelTiles.get(z)) {
      const [tx, ty] = k.split(',').map(Number);
      arr.push(tx, ty);
      for (const ext of exts) {
        const p = tilePath(outDir, z, tx, ty, ext);
        if (fs.existsSync(p)) {
          formatBytes[ext] += fs.statSync(p).size;
          formatCounts[ext]++;
        }
      }
    }
    tileIndex[String(z)] = arr;
  }

  const manifestBase = {
    version: 1,
    dimension: cfg.dimension || 'minecraft:overworld',
    tileSize: 512,
    format,
    primaryExt: format === 'webp' ? 'webp' : 'jxl',
    availableExts: exts,
    quality,
    lossless,
    zoomMin: 0,
    zoomMax,
    bounds: {
      minX: minRx * 512,
      maxX: (maxRx + 1) * 512,
      minZ: minRz * 512,
      maxZ: (maxRz + 1) * 512,
    },
    stats: {
      regions: allRegions.length,
      formatCounts,
      formatBytes,
    },
    tileIndex,
  };
  const prevManifestPath = path.join(outDir, 'manifest.json');
  let generatedAt = new Date().toISOString();
  if (fs.existsSync(prevManifestPath)) {
    try {
      const prev = JSON.parse(fs.readFileSync(prevManifestPath, 'utf8'));
      const prevCore = { ...prev };
      const curCore = { ...manifestBase };
      for (const key of ['generatedAt', 'manifestSchema', 'manifestVersion', 'versions']) {
        delete prevCore[key];
      }
      if (stableStringify(prevCore) === stableStringify(curCore) && typeof prev.generatedAt === 'string') {
        generatedAt = prev.generatedAt;
      }
    } catch {
      // ignore malformed previous manifest
    }
  }
  const manifest = {
    version: manifestBase.version,
    generatedAt,
    ...manifestBase,
  };

  fs.mkdirSync(outDir, { recursive: true });
  writeAtomic(path.join(outDir, 'manifest.json'), Buffer.from(JSON.stringify(manifest)));
  writeAtomic(encStatePath, Buffer.from(JSON.stringify(nextTileState)));

  const dt = ((performance.now() - t0) / 1000).toFixed(2);
  console.log(`[build_tiles] Finished in ${dt}s! Output bytes:`, formatBytes);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
