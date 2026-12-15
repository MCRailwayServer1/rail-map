#!/usr/bin/env node
/**
 * Incremental Cloudflare R2 uploader with two-phase cutover:
 *   Phase 1: Upload all tiles, heightmaps, and data/overlay.json in parallel.
 *   Phase 2: Upload manifest.json ONLY after Phase 1 completes 100%.
 *
 * Sync state is scoped per (accountId, bucket, prefix) and fast-skips
 * unchanged files by (mtimeMs, size) before hashing SHA-256.
 *
 * Required env vars:
 *   R2_ACCOUNT_ID, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY
 * Optional env vars:
 *   R2_BUCKET (overrides config.json r2.bucket)
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { S3Client, PutObjectCommand, DeleteObjectsCommand } from '@aws-sdk/client-s3';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

export function collectManifestFiles(outDir, manifest) {
  const rels = new Set(['manifest.json', 'data/overlay.json']);
  if (fs.existsSync(path.join(outDir, 'data', 'network.json'))) {
    rels.add('data/network.json');
  }
  const exts = Array.isArray(manifest?.availableExts) && manifest.availableExts.length > 0
    ? manifest.availableExts
    : [manifest?.primaryExt || 'jxl'];
  for (const [zStr, arr] of Object.entries(manifest?.tileIndex || {})) {
    if (!Array.isArray(arr)) continue;
    for (let i = 0; i < arr.length; i += 2) {
      const tx = arr[i], ty = arr[i + 1];
      for (const ext of exts) {
        rels.add(`tiles/${zStr}/${tx}/${ty}.${ext}`);
      }
      if (zStr === '0') {
        rels.add(`hm/${tx}/${ty}.bin`);
      }
    }
  }
  // Optional 3D building/viaduct greedy meshes (bldg/index.json + bldg/{rx}/{rz}.bin + ground/{rx}/{rz}.webp)
  const bldgIdxPath = path.join(outDir, 'bldg', 'index.json');
  if (fs.existsSync(bldgIdxPath)) {
    const bidx = JSON.parse(fs.readFileSync(bldgIdxPath, 'utf8'));
    rels.add('bldg/index.json');
    const regs = Array.isArray(bidx?.regions) ? bidx.regions : [];
    const hasGroundDir = fs.existsSync(path.join(outDir, 'ground'));
    for (let i = 0; i < regs.length; i += 2) {
      rels.add(`bldg/${regs[i]}/${regs[i + 1]}.bin`);
      if (hasGroundDir) {
        rels.add(`ground/${regs[i]}/${regs[i + 1]}.webp`);
      }
    }
  }
  return Array.from(rels).map((rel) => ({ full: path.join(outDir, rel), rel }));
}

function contentTypeFor(rel) {
  if (rel.endsWith('.jxl')) return 'image/jxl';
  if (rel.endsWith('.webp')) return 'image/webp';
  if (rel.endsWith('.png')) return 'image/png';
  if (rel.endsWith('.json')) return 'application/json; charset=utf-8';
  return 'application/octet-stream';
}

function cacheControlFor(rel) {
  if (rel.endsWith('.json')) return 'private, max-age=60, must-revalidate';
  return 'private, max-age=3600';
}

function writeAtomicJson(filePath, obj) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = filePath + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(obj));
  fs.renameSync(tmp, filePath);
}

async function uploadBatch(s3, bucket, items, concurrency, onDone) {
  if (items.length === 0) return;
  let idx = 0;
  let done = 0;
  const workers = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (idx < items.length) {
      const item = items[idx++];
      const body = fs.readFileSync(item.full);
      await s3.send(new PutObjectCommand({
        Bucket: bucket,
        Key: item.key,
        Body: body,
        ContentType: contentTypeFor(item.rel),
        CacheControl: cacheControlFor(item.rel),
      }));
      done++;
      onDone(item, done, items.length);
    }
  });
  await Promise.all(workers);
}

export function validateNetworkData(network) {
  if (!network || typeof network !== 'object') {
    throw new Error('Aborting R2 sync: data/network.json must be a JSON object');
  }
  if (network.schemaVersion !== 1) {
    throw new Error(`Aborting R2 sync: data/network.json has unsupported schemaVersion (${network.schemaVersion})`);
  }
  const requiredArrays = ['nodes', 'edges', 'stations', 'platforms', 'sidings', 'depots', 'routes'];
  for (const field of requiredArrays) {
    if (!Array.isArray(network[field])) {
      throw new Error(`Aborting R2 sync: data/network.json is missing required array "${field}"`);
    }
  }

  const collectUniqueIds = (arr, label) => {
    const ids = new Set();
    for (let i = 0; i < arr.length; i++) {
      const id = arr[i]?.id;
      if (typeof id !== 'string' || !id) {
        throw new Error(`Aborting R2 sync: data/network.json ${label}[${i}] is missing a valid string "id"`);
      }
      if (ids.has(id)) {
        throw new Error(`Aborting R2 sync: data/network.json has duplicate ${label} id "${id}"`);
      }
      ids.add(id);
    }
    return ids;
  };

  const nodeIds = collectUniqueIds(network.nodes, 'nodes');
  const edgeIds = collectUniqueIds(network.edges, 'edges');
  const stationIds = collectUniqueIds(network.stations, 'stations');
  const platformIds = collectUniqueIds(network.platforms, 'platforms');
  const sidingIds = collectUniqueIds(network.sidings, 'sidings');
  const depotIds = collectUniqueIds(network.depots, 'depots');
  const routeIds = collectUniqueIds(network.routes, 'routes');

  for (const nd of network.nodes) {
    if (Array.isArray(nd.edgeIds)) {
      for (const eid of nd.edgeIds) {
        if (!edgeIds.has(eid)) {
          throw new Error(`Aborting R2 sync: data/network.json node "${nd.id}" references missing edge "${eid}"`);
        }
      }
    }
  }

  for (const ed of network.edges) {
    if (!nodeIds.has(ed.u) || !nodeIds.has(ed.v)) {
      throw new Error(`Aborting R2 sync: data/network.json edge "${ed.id}" references missing endpoint node ("${ed.u}", "${ed.v}")`);
    }
    if (ed.platformId != null && !platformIds.has(ed.platformId)) {
      throw new Error(`Aborting R2 sync: data/network.json edge "${ed.id}" references missing platform "${ed.platformId}"`);
    }
    if (ed.sidingId != null && !sidingIds.has(ed.sidingId)) {
      throw new Error(`Aborting R2 sync: data/network.json edge "${ed.id}" references missing siding "${ed.sidingId}"`);
    }
    for (const rid of (ed.usedByRouteIds || [])) {
      if (!routeIds.has(rid)) {
        throw new Error(`Aborting R2 sync: data/network.json edge "${ed.id}" references missing route "${rid}" in usedByRouteIds`);
      }
    }
    for (const sid of (ed.usedBySidingPullOutIds || [])) {
      if (!sidingIds.has(sid)) {
        throw new Error(`Aborting R2 sync: data/network.json edge "${ed.id}" references missing siding "${sid}" in usedBySidingPullOutIds`);
      }
    }
    for (const sid of (ed.usedBySidingPullInIds || [])) {
      if (!sidingIds.has(sid)) {
        throw new Error(`Aborting R2 sync: data/network.json edge "${ed.id}" references missing siding "${sid}" in usedBySidingPullInIds`);
      }
    }
  }

  for (const pf of network.platforms) {
    if (pf.stationId != null && !stationIds.has(pf.stationId)) {
      throw new Error(`Aborting R2 sync: data/network.json platform "${pf.id}" references missing station "${pf.stationId}"`);
    }
    if (pf.edgeId != null && !edgeIds.has(pf.edgeId)) {
      throw new Error(`Aborting R2 sync: data/network.json platform "${pf.id}" references missing edge "${pf.edgeId}"`);
    }
    if (pf.u != null && !nodeIds.has(pf.u)) {
      throw new Error(`Aborting R2 sync: data/network.json platform "${pf.id}" references missing node "${pf.u}"`);
    }
    if (pf.v != null && !nodeIds.has(pf.v)) {
      throw new Error(`Aborting R2 sync: data/network.json platform "${pf.id}" references missing node "${pf.v}"`);
    }
  }

  for (const sd of network.sidings) {
    if (sd.depotId != null && !depotIds.has(sd.depotId)) {
      throw new Error(`Aborting R2 sync: data/network.json siding "${sd.id}" references missing depot "${sd.depotId}"`);
    }
    if (sd.edgeId != null && !edgeIds.has(sd.edgeId)) {
      throw new Error(`Aborting R2 sync: data/network.json siding "${sd.id}" references missing edge "${sd.edgeId}"`);
    }
    for (const stp of [...(sd.pullOut?.steps || []), ...(sd.pullIn?.steps || [])]) {
      if (!edgeIds.has(stp?.edgeId)) {
        throw new Error(`Aborting R2 sync: data/network.json siding "${sd.id}" step references missing edge "${stp?.edgeId}"`);
      }
    }
  }

  for (const rt of network.routes) {
    for (const did of (rt.depotIds || [])) {
      if (!depotIds.has(did)) {
        throw new Error(`Aborting R2 sync: data/network.json route "${rt.id}" references missing depot "${did}"`);
      }
    }
    for (const pfRef of (rt.platforms || [])) {
      if (!pfRef?.missing && !platformIds.has(pfRef?.platformId)) {
        throw new Error(`Aborting R2 sync: data/network.json route "${rt.id}" references missing platform "${pfRef?.platformId}" without missing=true`);
      }
    }
    for (const eid of (rt.usedEdgeIds || [])) {
      if (!edgeIds.has(eid)) {
        throw new Error(`Aborting R2 sync: data/network.json route "${rt.id}" references missing edge "${eid}" in usedEdgeIds`);
      }
    }
    for (const hop of (rt.hops || [])) {
      for (const stp of (hop?.steps || [])) {
        if (!edgeIds.has(stp?.edgeId)) {
          throw new Error(`Aborting R2 sync: data/network.json route "${rt.id}" hop step references missing edge "${stp?.edgeId}"`);
        }
      }
    }
  }

  if (network.stats && typeof network.stats === 'object') {
    for (const field of requiredArrays) {
      if (typeof network.stats[field] === 'number' && network.stats[field] !== network[field].length) {
        throw new Error(
          `Aborting R2 sync: data/network.json stats.${field} (${network.stats[field]}) does not match ${field}.length (${network[field].length})`
        );
      }
    }
  }

  return {
    nodes: network.nodes.length,
    edges: network.edges.length,
    stations: network.stations.length,
    platforms: network.platforms.length,
    sidings: network.sidings.length,
    depots: network.depots.length,
    routes: network.routes.length,
  };
}

export function checkNetworkShrinkage(prevScope, currentCounts, prefix = '', { allowMassDelete = false } = {}) {
  if (allowMassDelete || !prevScope || typeof prevScope !== 'object' || !currentCounts) return;
  const pfx = String(prefix || '').replace(/^\/+|\/+$/g, '');
  const networkKey = pfx ? `${pfx}/data/network.json` : 'data/network.json';
  const prevMeta = prevScope[networkKey]?.meta;
  if (!prevMeta || typeof prevMeta !== 'object') return;

  const checks = [
    { key: 'edges', zeroMinPrev: 10, dropMinPrev: 20, label: 'edges' },
    { key: 'routes', zeroMinPrev: 5, dropMinPrev: 10, label: 'routes' },
    { key: 'platforms', zeroMinPrev: 10, dropMinPrev: 20, label: 'platforms' },
  ];
  for (const { key, zeroMinPrev, dropMinPrev, label } of checks) {
    const prevVal = Number(prevMeta[key] || 0);
    const curVal = Number(currentCounts[key] || 0);
    if (prevVal >= zeroMinPrev && curVal === 0) {
      throw new Error(
        `Aborting R2 sync: data/network.json ${label} dropped abruptly from ${prevVal} to 0. ` +
        'Check for MTR input errors or partial generation, or re-run with --allow-mass-delete if intentional.'
      );
    }
    if (prevVal >= dropMinPrev && curVal < prevVal * 0.5) {
      throw new Error(
        `Aborting R2 sync: data/network.json ${label} dropped by >50% (${prevVal} -> ${curVal}). ` +
        'Check for partial/corrupt generation, or re-run with --allow-mass-delete if intentional.'
      );
    }
  }
}

export function validateDistDir(outDir) {
  const manifestPath = path.join(outDir, 'manifest.json');
  const overlayPath = path.join(outDir, 'data', 'overlay.json');
  if (!fs.existsSync(manifestPath)) {
    throw new Error(`Aborting R2 sync: missing ${manifestPath}`);
  }
  if (!fs.existsSync(overlayPath)) {
    throw new Error(`Aborting R2 sync: missing ${overlayPath}`);
  }
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  const overlay = JSON.parse(fs.readFileSync(overlayPath, 'utf8'));
  for (const field of ['stations', 'createStations', 'mtrRails', 'routes']) {
    if (!Array.isArray(overlay?.[field])) {
      throw new Error(`Aborting R2 sync: overlay.json is missing required array "${field}"`);
    }
  }
  const networkPath = path.join(outDir, 'data', 'network.json');
  if (fs.existsSync(networkPath)) {
    let network;
    try {
      network = JSON.parse(fs.readFileSync(networkPath, 'utf8'));
    } catch (err) {
      throw new Error(`Aborting R2 sync: malformed data/network.json (${err?.message || err})`);
    }
    validateNetworkData(network);
  }
  const z0 = manifest?.tileIndex?.['0'];
  const exts = Array.isArray(manifest?.availableExts) && manifest.availableExts.length > 0
    ? manifest.availableExts
    : [manifest?.primaryExt || 'jxl'];
  if (!Array.isArray(z0) || z0.length < 2 || z0.length % 2 !== 0) {
    throw new Error('Aborting R2 sync: manifest.json has invalid or empty z0 tileIndex');
  }
  let missingCount = 0;
  let firstMissing = '';
  for (const [zStr, arr] of Object.entries(manifest.tileIndex || {})) {
    if (!Array.isArray(arr) || arr.length % 2 !== 0) {
      throw new Error(`Aborting R2 sync: manifest.json tileIndex[${zStr}] must have even length`);
    }
    for (let i = 0; i < arr.length; i += 2) {
      const tx = arr[i], ty = arr[i + 1];
      for (const ext of exts) {
        const tp = path.join(outDir, 'tiles', zStr, String(tx), `${ty}.${ext}`);
        if (!fs.existsSync(tp)) {
          missingCount++;
          if (!firstMissing) firstMissing = path.relative(outDir, tp);
        }
      }
      if (zStr === '0') {
        const hp = path.join(outDir, 'hm', String(tx), `${ty}.bin`);
        let hmOk = false;
        try {
          hmOk = fs.statSync(hp).size === 8192;
        } catch {
          hmOk = false;
        }
        if (!hmOk) {
          missingCount++;
          if (!firstMissing) firstMissing = path.relative(outDir, hp);
        }
      }
    }
  }
  if (missingCount > 0) {
    throw new Error(`Aborting R2 sync: ${missingCount} tiles/heightmaps referenced in manifest.json are missing or invalid (e.g. ${firstMissing})`);
  }

  // Validate optional 3D buildings & natural ground texture layer when present
  const bldgDir = path.join(outDir, 'bldg');
  const bldgIdxPath = path.join(bldgDir, 'index.json');
  const groundDir = path.join(outDir, 'ground');
  const hasBldgDir = fs.existsSync(bldgDir) && fs.statSync(bldgDir).isDirectory();
  const hasBldgIdx = fs.existsSync(bldgIdxPath);
  const hasGroundDir = fs.existsSync(groundDir) && fs.statSync(groundDir).isDirectory();

  if ((hasBldgDir || hasGroundDir) && !hasBldgIdx) {
    const hasEntries = (dir) => fs.existsSync(dir) && fs.readdirSync(dir).length > 0;
    if (hasEntries(bldgDir) || hasEntries(groundDir)) {
      throw new Error(`Aborting R2 sync: bldg/ or ground/ files exist without ${bldgIdxPath}`);
    }
  }

  if (hasBldgIdx) {
    let bidx;
    try {
      bidx = JSON.parse(fs.readFileSync(bldgIdxPath, 'utf8'));
    } catch (err) {
      throw new Error(`Aborting R2 sync: malformed bldg/index.json (${err?.message || err})`);
    }
    const regs = bidx?.regions;
    if (!Array.isArray(regs) || regs.length % 2 !== 0) {
      throw new Error('Aborting R2 sync: bldg/index.json "regions" must be an even-length array');
    }
    let bldgMissing = 0;
    let firstBldgMissing = '';
    for (let i = 0; i < regs.length; i += 2) {
      const rx = regs[i], rz = regs[i + 1];
      if (!Number.isInteger(rx) || !Number.isInteger(rz)) {
        throw new Error(`Aborting R2 sync: bldg/index.json contains non-integer region coord at index ${i}`);
      }
      const bp = path.join(bldgDir, String(rx), `${rz}.bin`);
      let bOk = false;
      try {
        bOk = fs.statSync(bp).size >= 16;
      } catch {
        bOk = false;
      }
      if (!bOk) {
        bldgMissing++;
        if (!firstBldgMissing) firstBldgMissing = path.relative(outDir, bp);
      }
      if (hasGroundDir) {
        const gp = path.join(groundDir, String(rx), `${rz}.webp`);
        let gOk = false;
        try {
          gOk = fs.statSync(gp).size > 0;
        } catch {
          gOk = false;
        }
        if (!gOk) {
          bldgMissing++;
          if (!firstBldgMissing) firstBldgMissing = path.relative(outDir, gp);
        }
      }
    }
    if (bldgMissing > 0) {
      throw new Error(
        `Aborting R2 sync: ${bldgMissing} building/ground files referenced in bldg/index.json are missing or invalid (e.g. ${firstBldgMissing})`
      );
    }
    if (bidx?.hasGround === true && !hasGroundDir) {
      throw new Error(
        `Aborting R2 sync: bldg/index.json declares hasGround=true, but ${groundDir} directory is missing`
      );
    }
  }

  return manifest;
}

export function checkMissingOptionalLayers(prevScope, currentKeys, prefix = '', { allowMassDelete = false } = {}) {
  if (allowMassDelete || !prevScope || typeof prevScope !== 'object') return;
  const pfx = String(prefix || '').replace(/^\/+|\/+$/g, '');
  const networkKey = pfx ? `${pfx}/data/network.json` : 'data/network.json';
  const bldgIdxKey = pfx ? `${pfx}/bldg/index.json` : 'bldg/index.json';
  const groundPrefix = pfx ? `${pfx}/ground/` : 'ground/';

  if (prevScope[networkKey] && !currentKeys.has(networkKey)) {
    throw new Error(
      `Aborting R2 sync: previously published network topology dataset (${networkKey}) is missing. ` +
      'Check if extract_network.py failed, or re-run with --allow-mass-delete if intentionally disabling.'
    );
  }

  if (prevScope[bldgIdxKey] && !currentKeys.has(bldgIdxKey)) {
    throw new Error(
      `Aborting R2 sync: previously published buildings layer (${bldgIdxKey}) is missing. ` +
      'Check if build_buildings.py failed, or re-run with --allow-mass-delete if intentionally disabling.'
    );
  }

  const hadGround = Object.keys(prevScope).some((k) => k.startsWith(groundPrefix));
  if (hadGround) {
    let hasGroundNow = false;
    for (const k of currentKeys) {
      if (k.startsWith(groundPrefix)) {
        hasGroundNow = true;
        break;
      }
    }
    if (!hasGroundNow) {
      throw new Error(
        `Aborting R2 sync: previously published natural ground texture layer (${groundPrefix}) is missing. ` +
        'Check if build_ground_tex.py / encode_ground_webp.mjs failed, or re-run with --allow-mass-delete if intentionally disabling.'
      );
    }
  }
}

async function main() {
  const allowMassDelete = process.argv.includes('--allow-mass-delete');
  const cfg = JSON.parse(fs.readFileSync(path.join(ROOT, 'config.json'), 'utf8'));
  const outDir = path.resolve(ROOT, cfg.outputDir || './dist');
  const cacheDir = path.resolve(ROOT, cfg.cacheDir || './.cache');
  const accountId = process.env.R2_ACCOUNT_ID || cfg.r2?.accountId;
  const bucket = process.env.R2_BUCKET || cfg.r2?.bucket;
  const accessKeyId = process.env.R2_ACCESS_KEY_ID;
  const secretAccessKey = process.env.R2_SECRET_ACCESS_KEY;
  const prefix = (cfg.r2?.prefix || '').replace(/^\/+|\/+$/g, '');
  const concurrency = Math.max(1, Number(cfg.r2?.concurrency || 16));

  if (!accountId || !bucket || !accessKeyId || !secretAccessKey) {
    console.error('Missing R2 credentials. Set R2_ACCOUNT_ID, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY (and R2_BUCKET).');
    process.exit(1);
  }

  // Safety check: verify manifest.json, overlay.json, network.json, and all indexed tiles/heightmaps before touching R2!
  const manifest = validateDistDir(outDir);
  let currentNetworkCounts = null;
  const networkPath = path.join(outDir, 'data', 'network.json');
  if (fs.existsSync(networkPath)) {
    const netObj = JSON.parse(fs.readFileSync(networkPath, 'utf8'));
    currentNetworkCounts = {
      nodes: netObj.nodes.length,
      edges: netObj.edges.length,
      stations: netObj.stations.length,
      platforms: netObj.platforms.length,
      sidings: netObj.sidings.length,
      depots: netObj.depots.length,
      routes: netObj.routes.length,
    };
  }

  const s3 = new S3Client({
    region: 'auto',
    endpoint: `https://${accountId}.r2.cloudflarestorage.com`,
    credentials: { accessKeyId, secretAccessKey },
  });

  const targetScope = `${accountId}/${bucket}/${prefix}`;
  const statePath = path.join(cacheDir, 'r2_sync_state.json');
  let allState = {};
  if (fs.existsSync(statePath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(statePath, 'utf8'));
      if (parsed && parsed.scopes && typeof parsed.scopes === 'object') {
        allState = parsed.scopes;
      }
    } catch {
      allState = {};
    }
  }
  const prevScope = allState[targetScope] || {};
  const nextScope = { ...prevScope };

  // Build sync list strictly from manifest.json (never sync leftover format/zoom files!)
  const files = collectManifestFiles(outDir, manifest);
  const currentKeys = new Set();
  const phase1 = []; // tiles, heightmaps, data/overlay.json
  const phase2 = []; // manifest.json (strictly uploaded last!)

  for (const f of files) {
    const st = fs.statSync(f.full);
    const mtimeMs = Math.trunc(st.mtimeMs);
    const size = st.size;
    const key = prefix ? `${prefix}/${f.rel}` : f.rel;
    currentKeys.add(key);
    const prev = prevScope[key];

    // Fast path: skip hashing when mtimeMs and size are identical to last synced state
    if (prev && prev.mtimeMs === mtimeMs && prev.size === size && prev.hash) {
      if (f.rel === 'data/network.json' && currentNetworkCounts && !prev.meta) {
        nextScope[key] = { ...prev, meta: currentNetworkCounts };
      }
      continue;
    }

    const buf = fs.readFileSync(f.full);
    const hash = crypto.createHash('sha256').update(buf).digest('hex');
    if (prev && prev.hash === hash) {
      nextScope[key] = f.rel === 'data/network.json' && currentNetworkCounts
        ? { hash, mtimeMs, size, meta: currentNetworkCounts }
        : { hash, mtimeMs, size };
      continue;
    }

    const item = { ...f, key, hash, mtimeMs, size };
    if (f.rel === 'manifest.json' || f.rel === 'bldg/index.json') phase2.push(item);
    else phase1.push(item);
  }

  checkMissingOptionalLayers(prevScope, currentKeys, prefix, { allowMassDelete });
  checkNetworkShrinkage(prevScope, currentNetworkCounts, prefix, { allowMassDelete });

  const liveKey = prefix ? `${prefix}/live.json` : 'live.json';
  const staleKeys = Object.keys(prevScope).filter((k) => !currentKeys.has(k) && k !== liveKey);
  const prevTotal = Object.keys(prevScope).length;
  const massThreshold = Math.max(50, Math.floor(prevTotal * 0.35));

  // Safety check BEFORE touching R2 (protects both existing tiles and the currently published manifest!)
  if (!allowMassDelete && staleKeys.length > massThreshold) {
    throw new Error(
      `Aborting R2 sync: ${staleKeys.length}/${prevTotal} previously synced objects are missing from ${outDir} ` +
      `(exceeds safety threshold ${massThreshold}). Check for partial/broken build, or re-run with --allow-mass-delete if intentional.`
    );
  }

  const totalChanged = phase1.length + phase2.length;
  console.log(`[sync_r2] Target=${targetScope} | Uploading ${totalChanged}/${files.length} changed files (phase1=${phase1.length}, manifest=${phase2.length}, prune=${staleKeys.length})...`);

  const saveState = () => {
    allState[targetScope] = nextScope;
    writeAtomicJson(statePath, { version: 2, scopes: allState });
  };

  try {
    // Phase 1: Upload all tiles, heightmaps, and overlay.json first and wait for 100% completion
    await uploadBatch(s3, bucket, phase1, concurrency, (item, done, total) => {
      nextScope[item.key] = item.rel === 'data/network.json' && currentNetworkCounts
        ? { hash: item.hash, mtimeMs: item.mtimeMs, size: item.size, meta: currentNetworkCounts }
        : { hash: item.hash, mtimeMs: item.mtimeMs, size: item.size };
      if (done % 100 === 0 || done === total) {
        console.log(`[sync_r2]   phase1: ${done}/${total}`);
      }
    });

    // Phase 2: Cutover manifest.json ONLY after every tile & overlay is safely in R2
    await uploadBatch(s3, bucket, phase2, 1, (item) => {
      nextScope[item.key] = { hash: item.hash, mtimeMs: item.mtimeMs, size: item.size };
      console.log(`[sync_r2]   phase2 (cutover): ${item.rel}`);
    });

    // Phase 3: Prune deleted objects from R2 ONLY after manifest cutover has succeeded
    if (staleKeys.length > 0) {
      let pruned = 0;
      let failedTotal = 0;
      for (let i = 0; i < staleKeys.length; i += 1000) {
        const chunk = staleKeys.slice(i, i + 1000);
        const result = await s3.send(new DeleteObjectsCommand({
          Bucket: bucket,
          Delete: { Objects: chunk.map((Key) => ({ Key })), Quiet: true },
        }));
        const failed = new Set((result?.Errors || []).map((e) => e.Key));
        for (const k of chunk) {
          if (!failed.has(k)) {
            delete nextScope[k];
            pruned++;
          } else {
            failedTotal++;
          }
        }
      }
      console.log(`[sync_r2]   phase3 (prune): deleted ${pruned}/${staleKeys.length} stale objects${failedTotal ? ` (${failedTotal} failed, will retry next sync)` : ''}`);
    }
  } finally {
    // Persist progress even if interrupted partway so retries resume cleanly
    saveState();
  }

  console.log('[sync_r2] Sync complete.');
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
