#!/usr/bin/env node
/**
 * Incremental Cloudflare R2 uploader with content-versioned immutable objects,
 * legacy compatibility keys, and strict manifest cutover:
 *   Phase 1 : Upload changed versioned objects (v/<version>/...) in parallel.
 *   Phase 1b: Upload legacy unversioned compatibility objects (short-cache endpoints).
 *   Phase 2 : Upload _manifests/<manifestVersion>.json, then manifest.json LAST (concurrency 1).
 *   Phase 3 : Prune deleted legacy keys and versioned/manifest generations outside retention.
 *
 * A partial failure leaves the previous manifest live. The manifest is validated against
 * actual layer content hashes before upload, and versioned keys are never overwritten
 * with different content.
 *
 * Required env vars:
 *   R2_ACCOUNT_ID, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY
 * Optional env vars:
 *   R2_BUCKET (overrides config.json r2.bucket)
 * CLI:
 *   node generator/sync_r2.mjs [--allow-mass-delete]
 *   node generator/sync_r2.mjs --rollback-to <manifestVersion>
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { S3Client, PutObjectCommand, DeleteObjectsCommand, GetObjectCommand, ListObjectsV2Command } from '@aws-sdk/client-s3';
import {
  LAYER_ORDER,
  VERSION_PATTERN,
  collectLayerFiles,
  computeManifestVersion,
  finalizeManifestFile,
  stableStringify,
} from './data_versions.mjs';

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

export const CACHE_CONTROL = {
  manifest: 'private, no-cache',
  immutable: 'private, max-age=31536000, immutable',
  legacyJson: 'private, max-age=60, must-revalidate',
  legacyAsset: 'private, max-age=3600',
};

function cacheControlFor(rel, { versioned = false } = {}) {
  if (versioned) return CACHE_CONTROL.immutable;
  if (rel === 'manifest.json') return CACHE_CONTROL.manifest;
  if (rel.endsWith('.json')) return CACHE_CONTROL.legacyJson;
  return CACHE_CONTROL.legacyAsset;
}

export function isVersionedKey(key, prefix = '') {
  const pfx = String(prefix || '').replace(/^\/+|\/+$/g, '');
  const rel = pfx && key.startsWith(`${pfx}/`) ? key.slice(pfx.length + 1) : key;
  return /^v\/[0-9a-f]{16,64}\//.test(rel);
}

export function extractVersionFromKey(key, prefix = '') {
  const pfx = String(prefix || '').replace(/^\/+|\/+$/g, '');
  const rel = pfx && key.startsWith(`${pfx}/`) ? key.slice(pfx.length + 1) : key;
  const m = rel.match(/^v\/([0-9a-f]{16,64})\//);
  return m ? m[1] : null;
}

export function isManifestArchiveKey(key, prefix = '') {
  return extractArchiveVersionFromKey(key, prefix) !== null;
}

export function extractArchiveVersionFromKey(key, prefix = '') {
  const pfx = String(prefix || '').replace(/^\/+|\/+$/g, '');
  const rel = pfx && key.startsWith(`${pfx}/`) ? key.slice(pfx.length + 1) : key;
  const m = rel.match(/^_manifests\/([0-9a-f]{16,64})\.json$/);
  return m ? m[1] : null;
}

/**
 * Build the immutable versioned + legacy compatibility upload plan for a finalized manifest.
 * Versioned keys always contain the exact content version in their R2 path, so a URL
 * for version X can never be served from an object uploaded for another version.
 */
export function buildPublishPlan(outDir, manifest, { prefix = '', layerData = null } = {}) {
  const pfx = String(prefix || '').replace(/^\/+|\/+$/g, '');
  const makeKey = (rel) => (pfx ? `${pfx}/${rel}` : rel);
  if (!manifest || typeof manifest !== 'object') throw new Error('buildPublishPlan: manifest required');
  if (!VERSION_PATTERN.test(String(manifest.manifestVersion || ''))) {
    throw new Error('buildPublishPlan: manifest.manifestVersion is missing or invalid');
  }
  if (!manifest.versions || typeof manifest.versions !== 'object') {
    throw new Error('buildPublishPlan: manifest.versions is missing');
  }
  const layerFiles = layerData?.layers || collectLayerFiles(outDir, manifest);
  const fileHashes = layerData?.fileHashes || null;
  if (layerData?.versions) {
    if (stableStringify(layerData.versions) !== stableStringify(manifest.versions)) {
      throw new Error('buildPublishPlan: manifest.versions does not match current layer content hashes');
    }
  }
  if (computeManifestVersion(manifest) !== manifest.manifestVersion) {
    throw new Error('buildPublishPlan: manifestVersion does not match manifest content');
  }

  const versionedItems = [];
  for (const layer of LAYER_ORDER) {
    const version = manifest.versions[layer];
    if (version == null) continue;
    if (!VERSION_PATTERN.test(String(version))) {
      throw new Error(`buildPublishPlan: invalid version for layer ${layer}`);
    }
    const rels = layerFiles[layer] || [];
    for (const rel of rels) {
      versionedItems.push({
        full: path.join(outDir, rel),
        rel,
        key: makeKey(`v/${version}/${rel}`),
        versioned: true,
        layer,
        version,
        cacheControl: CACHE_CONTROL.immutable,
        knownHash: fileHashes ? fileHashes[rel] || null : null,
      });
    }
  }

  const legacyFiles = collectManifestFiles(outDir, manifest);
  const legacyItems = [];
  for (const f of legacyFiles) {
    if (f.rel === 'manifest.json') continue;
    legacyItems.push({
      ...f,
      key: makeKey(f.rel),
      versioned: false,
      cacheControl: cacheControlFor(f.rel, { versioned: false }),
      knownHash: fileHashes ? fileHashes[f.rel] || null : null,
    });
  }
  const archiveRel = `_manifests/${manifest.manifestVersion}.json`;
  const archiveItem = {
    full: path.join(outDir, 'manifest.json'),
    rel: archiveRel,
    key: makeKey(archiveRel),
    versioned: false,
    cacheControl: CACHE_CONTROL.manifest,
    knownHash: null,
  };
  const manifestItem = {
    full: path.join(outDir, 'manifest.json'),
    rel: 'manifest.json',
    key: makeKey('manifest.json'),
    versioned: false,
    cacheControl: CACHE_CONTROL.manifest,
    knownHash: null,
  };
  return { versionedItems, legacyItems, archiveItem, manifestItem, layerFiles };
}

function hasAnyVersion(map) {
  if (!map || typeof map !== 'object') return false;
  return Object.values(map).some((v) => typeof v === 'string' && v.length > 0);
}

function filterVersionMap(map) {
  const out = {};
  if (!map || typeof map !== 'object') return out;
  for (const layer of LAYER_ORDER) {
    if (typeof map[layer] === 'string' && map[layer]) out[layer] = map[layer];
  }
  return out;
}

export function nextRetentionMeta(prevMeta, manifest, retentionGenerations) {
  const retentionNum = Number(retentionGenerations);
  const retention = Math.max(0, Number.isFinite(retentionNum) ? Math.floor(retentionNum) : 1);
  const currentVersions = filterVersionMap(manifest.versions);
  const prevVersionMap = filterVersionMap(prevMeta?.currentVersions);
  const prevHistory = Array.isArray(prevMeta?.versionHistory)
    ? prevMeta.versionHistory.map(filterVersionMap).filter(hasAnyVersion)
    : [];
  const prevManifestHistory = Array.isArray(prevMeta?.manifestHistory)
    ? prevMeta.manifestHistory.filter((v) => typeof v === 'string' && VERSION_PATTERN.test(v))
    : [];
  const changed = !prevMeta?.manifestVersion || prevMeta.manifestVersion !== manifest.manifestVersion;
  let versionHistory;
  let manifestHistory;
  if (changed) {
    versionHistory = [];
    if (hasAnyVersion(prevVersionMap)) versionHistory.push(prevVersionMap);
    for (const h of prevHistory) {
      if (versionHistory.length >= retention) break;
      if (stableStringify(h) === stableStringify(prevVersionMap)) continue;
      versionHistory.push(h);
    }
    versionHistory = versionHistory.slice(0, retention);
    manifestHistory = [];
    if (typeof prevMeta?.manifestVersion === 'string' && VERSION_PATTERN.test(prevMeta.manifestVersion)) {
      manifestHistory.push(prevMeta.manifestVersion);
    }
    for (const mv of prevManifestHistory) {
      if (manifestHistory.length >= retention) break;
      if (manifestHistory.includes(mv)) continue;
      manifestHistory.push(mv);
    }
    manifestHistory = manifestHistory.filter((mv) => mv !== manifest.manifestVersion).slice(0, retention);
  } else {
    versionHistory = prevHistory.slice(0, retention);
    manifestHistory = prevManifestHistory.filter((mv) => mv !== manifest.manifestVersion).slice(0, retention);
  }
  const retainedVersions = new Set(Object.values(currentVersions));
  for (const h of versionHistory) for (const v of Object.values(h)) retainedVersions.add(v);
  const retainedManifests = new Set([manifest.manifestVersion, ...manifestHistory]);
  return {
    meta: {
      version: 1,
      currentVersions,
      versionHistory,
      manifestVersion: manifest.manifestVersion,
      manifestHistory,
      updatedAt: new Date().toISOString(),
    },
    retainedVersions,
    retainedManifests,
  };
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
        CacheControl: item.cacheControl || cacheControlFor(item.rel, { versioned: Boolean(item.versioned) }),
      }));
      done++;
      if (onDone) onDone(item, done, items.length);
    }
  });
  // Wait for all in-flight uploads to settle before propagating the first error so no
  // background writes race with state persistence or a retry.
  const settled = await Promise.allSettled(workers);
  const failed = settled.find((r) => r.status === 'rejected');
  if (failed) throw failed.reason;
}

async function bodyToText(body) {
  if (body && typeof body.transformToString === 'function') {
    return await body.transformToString();
  }
  const chunks = [];
  for await (const chunk of body) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString('utf8');
}

async function bodyToBuffer(body) {
  if (!body) return Buffer.alloc(0);
  if (Buffer.isBuffer(body)) return body;
  if (body instanceof Uint8Array) return Buffer.from(body);
  if (typeof body.transformToByteArray === 'function') {
    return Buffer.from(await body.transformToByteArray());
  }
  const chunks = [];
  for await (const chunk of body) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

async function listAllKeys(s3, bucket, keyPrefix) {
  const keys = [];
  let continuationToken;
  do {
    const res = await s3.send(new ListObjectsV2Command({
      Bucket: bucket,
      Prefix: keyPrefix,
      ...(continuationToken ? { ContinuationToken: continuationToken } : {}),
    }));
    for (const item of (res?.Contents || [])) {
      if (item && typeof item.Key === 'string') keys.push(item.Key);
    }
    continuationToken = res?.IsTruncated && res?.NextContinuationToken ? res.NextContinuationToken : null;
  } while (continuationToken);
  return keys;
}

function layerForRelPath(rel) {
  if (rel.startsWith('tiles/')) return 'tiles';
  if (rel.startsWith('hm/')) return 'elevation';
  if (rel.startsWith('bldg/')) return 'buildings';
  if (rel.startsWith('ground/')) return 'terrainTextures';
  if (rel === 'data/overlay.json') return 'overlay';
  if (rel === 'data/network.json') return 'network';
  return null;
}

async function verifyRollbackTargetData(s3, bucket, makeKey, targetManifest, listedByLayer) {
  const exts = Array.isArray(targetManifest.availableExts) && targetManifest.availableExts.length > 0
    ? targetManifest.availableExts
    : [targetManifest.primaryExt || 'jxl'];
  const expected = {
    tiles: new Set(),
    elevation: new Set(),
    buildings: new Set(),
    terrainTextures: new Set(),
    overlay: new Set(),
    network: new Set(),
  };
  for (const [zStr, arr] of Object.entries(targetManifest.tileIndex || {})) {
    if (!Array.isArray(arr)) continue;
    for (let i = 0; i + 1 < arr.length; i += 2) {
      const tx = arr[i], ty = arr[i + 1];
      for (const ext of exts) expected.tiles.add(makeKey(`v/${targetManifest.versions.tiles}/tiles/${zStr}/${tx}/${ty}.${ext}`));
      if (zStr === '0') expected.elevation.add(makeKey(`v/${targetManifest.versions.elevation}/hm/${tx}/${ty}.bin`));
    }
  }
  if (targetManifest.versions.overlay) {
    expected.overlay.add(makeKey(`v/${targetManifest.versions.overlay}/data/overlay.json`));
  }
  if (targetManifest.versions.network) {
    expected.network.add(makeKey(`v/${targetManifest.versions.network}/data/network.json`));
  }
  let bldgRegions = null;
  if (targetManifest.versions.buildings) {
    const idxRelKey = makeKey(`v/${targetManifest.versions.buildings}/bldg/index.json`);
    expected.buildings.add(idxRelKey);
    let idxObj = null;
    try {
      const idxRes = await s3.send(new GetObjectCommand({ Bucket: bucket, Key: idxRelKey }));
      idxObj = JSON.parse(await bodyToText(idxRes.Body));
    } catch (err) {
      throw new Error(`Cannot roll back: buildings index is missing or unreadable (${idxRelKey}: ${err?.message || err})`);
    }
    if (!idxObj || !Array.isArray(idxObj.regions) || idxObj.regions.length % 2 !== 0) {
      throw new Error(`Cannot roll back: buildings index is malformed (${idxRelKey})`);
    }
    bldgRegions = idxObj.regions;
    for (let i = 0; i < bldgRegions.length; i += 2) {
      expected.buildings.add(makeKey(`v/${targetManifest.versions.buildings}/bldg/${bldgRegions[i]}/${bldgRegions[i + 1]}.bin`));
    }
  }
  if (targetManifest.versions.terrainTextures) {
    if (bldgRegions) {
      for (let i = 0; i < bldgRegions.length; i += 2) {
        expected.terrainTextures.add(makeKey(`v/${targetManifest.versions.terrainTextures}/ground/${bldgRegions[i]}/${bldgRegions[i + 1]}.webp`));
      }
    }
    if (expected.terrainTextures.size === 0 && listedByLayer.terrainTextures.length === 0) {
      throw new Error(`Cannot roll back: terrain texture objects (${targetManifest.versions.terrainTextures}) are missing`);
    }
  }
  for (const layer of LAYER_ORDER) {
    const version = targetManifest.versions[layer];
    if (version == null) continue;
    const listed = listedByLayer[layer];
    if (!listed.length) {
      throw new Error(`Cannot roll back: versioned ${layer} objects (${version}) are no longer retained`);
    }
    const listedSet = new Set(listed);
    const exp = expected[layer];
    if (exp.size === 0) continue;
    const missing = [];
    for (const key of exp) {
      if (!listedSet.has(key)) missing.push(key);
    }
    if (missing.length > 0) {
      throw new Error(
        `Cannot roll back: versioned ${layer} data is incomplete (${missing.length}/${exp.size} missing, ` +
        `e.g. ${missing[0]})`
      );
    }
  }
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

function loadSyncState(statePath) {
  let allState = {};
  let allMeta = {};
  if (fs.existsSync(statePath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(statePath, 'utf8'));
      if (parsed && parsed.scopes && typeof parsed.scopes === 'object') {
        allState = parsed.scopes;
      }
      if (parsed && parsed.meta && typeof parsed.meta === 'object') {
        allMeta = parsed.meta;
      }
    } catch {
      allState = {};
      allMeta = {};
    }
  }
  return { allState, allMeta };
}

export async function rollbackManifestInR2({
  s3,
  bucket,
  prefix = '',
  targetScope,
  cacheDir,
  rollbackTo,
  retentionGenerations = 1,
  concurrency = 16,
}) {
  const pfx = String(prefix || '').replace(/^\/+|\/+$/g, '');
  const makeKey = (rel) => (pfx ? `${pfx}/${rel}` : rel);
  const statePath = path.join(cacheDir, 'r2_sync_state.json');
  const { allState, allMeta } = loadSyncState(statePath);
  const prevScope = allState[targetScope] || {};
  const prevMeta = allMeta[targetScope] || {};

  if (!VERSION_PATTERN.test(String(rollbackTo || ''))) {
    throw new Error(`Invalid manifest version for rollback: ${rollbackTo}`);
  }
  const archiveKey = makeKey(`_manifests/${rollbackTo}.json`);
  let archiveRes;
  try {
    archiveRes = await s3.send(new GetObjectCommand({ Bucket: bucket, Key: archiveKey }));
  } catch (err) {
    throw new Error(`Cannot roll back: archived manifest ${archiveKey} is missing or unreadable (${err?.message || err})`);
  }
  const archiveText = await bodyToText(archiveRes.Body);
  let targetManifest;
  try {
    targetManifest = JSON.parse(archiveText);
  } catch (err) {
    throw new Error(`Archived manifest ${archiveKey} is malformed: ${err?.message || err}`);
  }
  if (targetManifest.manifestVersion !== rollbackTo || computeManifestVersion(targetManifest) !== rollbackTo) {
    throw new Error(`Archived manifest ${archiveKey} failed manifestVersion integrity check`);
  }
  if (!targetManifest.versions || typeof targetManifest.versions !== 'object') {
    throw new Error('Archived manifest is missing versions');
  }
  for (const layer of LAYER_ORDER) {
    const version = targetManifest.versions[layer];
    if (version == null) continue;
    if (!VERSION_PATTERN.test(String(version))) {
      throw new Error(`Archived manifest has invalid ${layer} version`);
    }
  }

  // Enumerate and verify every expected versioned object before changing anything.
  const listedByLayer = {};
  const versionPrefixes = {};
  for (const layer of LAYER_ORDER) {
    const version = targetManifest.versions[layer];
    if (version == null) {
      listedByLayer[layer] = [];
      continue;
    }
    const layerPrefix = makeKey(`v/${version}/`);
    const keys = await listAllKeys(s3, bucket, layerPrefix);
    listedByLayer[layer] = keys;
    versionPrefixes[layer] = { version, layerPrefix };
  }
  await verifyRollbackTargetData(s3, bucket, makeKey, targetManifest, listedByLayer);

  // Restore legacy compatibility keys to the rolled-back content so unversioned
  // endpoints (old clients / SDK) cannot serve newer data with the old manifest.
  const nextScope = { ...prevScope };
  const legacyCopyJobs = [];
  let skippedLegacyKeys = 0;
  const seenRels = new Set();
  for (const layer of LAYER_ORDER) {
    const prefixInfo = versionPrefixes[layer];
    if (!prefixInfo) continue;
    for (const sourceKey of listedByLayer[layer]) {
      if (!sourceKey.startsWith(prefixInfo.layerPrefix)) continue;
      const rel = sourceKey.slice(prefixInfo.layerPrefix.length);
      if (!rel || seenRels.has(rel)) continue;
      seenRels.add(rel);
      const actualLayer = layerForRelPath(rel);
      if (actualLayer !== layer) {
        throw new Error(`Cannot roll back: unexpected object ${sourceKey} for layer ${layer}`);
      }
      const destKey = makeKey(rel);
      const srcRec = prevScope[sourceKey];
      const dstRec = prevScope[destKey];
      if (srcRec?.hash && dstRec?.hash && srcRec.hash === dstRec.hash) {
        skippedLegacyKeys++;
        continue;
      }
      legacyCopyJobs.push({ sourceKey, destKey, rel, layer });
    }
  }

  let restoredLegacyKeys = 0;
  if (legacyCopyJobs.length > 0) {
    let idx = 0;
    const workerCount = Math.min(Math.max(1, Number(concurrency) || 16), legacyCopyJobs.length);
    const workers = Array.from({ length: workerCount }, async () => {
      while (idx < legacyCopyJobs.length) {
        const job = legacyCopyJobs[idx++];
        const res = await s3.send(new GetObjectCommand({ Bucket: bucket, Key: job.sourceKey }));
        const buf = await bodyToBuffer(res.Body);
        const hash = crypto.createHash('sha256').update(buf).digest('hex');
        await s3.send(new PutObjectCommand({
          Bucket: bucket,
          Key: job.destKey,
          Body: buf,
          ContentType: contentTypeFor(job.rel),
          CacheControl: cacheControlFor(job.rel, { versioned: false }),
        }));
        const rec = { hash, mtimeMs: 0, size: buf.length };
        const meta = prevScope[job.destKey]?.meta || prevScope[job.sourceKey]?.meta;
        if (job.rel === 'data/network.json' && meta) rec.meta = meta;
        nextScope[job.destKey] = rec;
        restoredLegacyKeys++;
      }
    });
    const settled = await Promise.allSettled(workers);
    const failed = settled.find((r) => r.status === 'rejected');
    if (failed) {
      throw new Error(`Cannot roll back: failed to restore legacy compatibility keys (${failed.reason?.message || failed.reason})`);
    }
  }

  // Cut over manifest.json only after versioned verification and legacy restoration succeed.
  await s3.send(new PutObjectCommand({
    Bucket: bucket,
    Key: makeKey('manifest.json'),
    Body: Buffer.from(archiveText),
    ContentType: contentTypeFor('manifest.json'),
    CacheControl: CACHE_CONTROL.manifest,
  }));
  const retention = Math.max(0, Number.isFinite(Number(retentionGenerations))
    ? Math.floor(Number(retentionGenerations)) : 1);
  const currentVersions = filterVersionMap(targetManifest.versions);
  const oldCurrent = filterVersionMap(prevMeta.currentVersions);
  const versionHistory = [];
  if (hasAnyVersion(oldCurrent)) versionHistory.push(oldCurrent);
  for (const h of (Array.isArray(prevMeta.versionHistory) ? prevMeta.versionHistory : [])) {
    if (versionHistory.length >= retention) break;
    const filtered = filterVersionMap(h);
    if (!hasAnyVersion(filtered)) continue;
    if (versionHistory.some((e) => stableStringify(e) === stableStringify(filtered))) continue;
    versionHistory.push(filtered);
  }
  const manifestHistory = [];
  if (typeof prevMeta.manifestVersion === 'string' && VERSION_PATTERN.test(prevMeta.manifestVersion)
    && prevMeta.manifestVersion !== rollbackTo) {
    manifestHistory.push(prevMeta.manifestVersion);
  }
  for (const mv of (Array.isArray(prevMeta.manifestHistory) ? prevMeta.manifestHistory : [])) {
    if (manifestHistory.length >= retention) break;
    if (typeof mv !== 'string' || mv === rollbackTo || manifestHistory.includes(mv)) continue;
    manifestHistory.push(mv);
  }
  const nextMeta = {
    version: 1,
    currentVersions,
    versionHistory: versionHistory.slice(0, retention),
    manifestVersion: rollbackTo,
    manifestHistory: manifestHistory.slice(0, retention),
    updatedAt: new Date().toISOString(),
  };
  const manifestHash = crypto.createHash('sha256').update(archiveText).digest('hex');
  nextScope[makeKey('manifest.json')] = {
    hash: manifestHash,
    mtimeMs: 0,
    size: Buffer.byteLength(archiveText),
  };
  if (!nextScope[archiveKey]?.hash) {
    nextScope[archiveKey] = { hash: manifestHash, mtimeMs: 0, size: Buffer.byteLength(archiveText) };
  }
  allState[targetScope] = nextScope;
  allMeta[targetScope] = nextMeta;
  writeAtomicJson(statePath, { version: 3, scopes: allState, meta: allMeta });
  console.log(
    `[sync_r2] Rolled back manifest.json to ${rollbackTo} ` +
    `(restoredLegacy=${restoredLegacyKeys}, unchangedLegacy=${skippedLegacyKeys}, versioned data retained).`
  );
  return { manifestVersion: rollbackTo, restoredLegacyKeys, skippedLegacyKeys };
}

export async function syncMapDataToR2({
  s3,
  bucket,
  prefix = '',
  targetScope,
  outDir,
  cacheDir,
  concurrency = 16,
  allowMassDelete = false,
  retentionGenerations = 1,
}) {
  const pfx = String(prefix || '').replace(/^\/+|\/+$/g, '');
  const makeKey = (rel) => (pfx ? `${pfx}/${rel}` : rel);
  const statePath = path.join(cacheDir, 'r2_sync_state.json');
  const { allState, allMeta } = loadSyncState(statePath);
  const prevScope = allState[targetScope] || {};
  const prevMeta = allMeta[targetScope] || {};
  const liveKey = makeKey('live.json');

  // Safety check: verify manifest.json, overlay.json, network.json, and all indexed tiles/heightmaps before touching R2!
  validateDistDir(outDir);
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

  // Canonicalize manifest.json with independent content-hash versions and per-file hashes.
  const finalized = finalizeManifestFile(outDir, { cacheDir });
  const manifest = finalized.manifest;
  const plan = buildPublishPlan(outDir, manifest, { prefix: pfx, layerData: finalized.data });

  const nextScope = { ...prevScope };
  const currentKeys = new Set();
  const uploadVersioned = [];
  const uploadLegacy = [];

  const prepareItem = (item) => {
    const st = fs.statSync(item.full);
    let hash = item.knownHash;
    if (!hash) {
      const buf = fs.readFileSync(item.full);
      hash = crypto.createHash('sha256').update(buf).digest('hex');
    }
    const prev = prevScope[item.key];
    if (item.versioned && prev && prev.hash && prev.hash !== hash) {
      throw new Error(
        `Aborting R2 sync: immutable versioned key ${item.key} already exists with different content ` +
        `(existing=${prev.hash}, new=${hash})`
      );
    }
    return {
      ...item,
      mtimeMs: Math.trunc(st.mtimeMs),
      size: st.size,
      hash,
    };
  };
  const stateRecord = (item) => {
    const rec = { hash: item.hash, mtimeMs: item.mtimeMs, size: item.size };
    if (item.rel === 'data/network.json' && currentNetworkCounts) rec.meta = currentNetworkCounts;
    return rec;
  };

  for (const rawItem of [...plan.versionedItems, ...plan.legacyItems]) {
    const item = prepareItem(rawItem);
    currentKeys.add(item.key);
    const prev = prevScope[item.key];
    if (prev && prev.hash === item.hash) {
      const rec = stateRecord(item);
      if (item.rel === 'data/network.json' && !prev.meta && rec.meta) {
        nextScope[item.key] = { ...prev, meta: rec.meta };
      }
      continue;
    }
    if (item.versioned) uploadVersioned.push(item);
    else uploadLegacy.push(item);
  }
  const archiveItem = prepareItem(plan.archiveItem);
  const manifestItem = prepareItem(plan.manifestItem);
  currentKeys.add(archiveItem.key);
  currentKeys.add(manifestItem.key);
  const uploadArchive = !(prevScope[archiveItem.key] && prevScope[archiveItem.key].hash === archiveItem.hash);
  const uploadManifest = !(prevScope[manifestItem.key] && prevScope[manifestItem.key].hash === manifestItem.hash);

  checkMissingOptionalLayers(prevScope, currentKeys, pfx, { allowMassDelete });
  checkNetworkShrinkage(prevScope, currentNetworkCounts, pfx, { allowMassDelete });

  const legacyPrevKeys = Object.keys(prevScope).filter(
    (k) => !isVersionedKey(k, pfx) && !isManifestArchiveKey(k, pfx)
  );
  const staleLegacyForGuard = legacyPrevKeys.filter((k) => !currentKeys.has(k) && k !== liveKey);
  const legacyPrevTotal = legacyPrevKeys.length;
  const massThreshold = Math.max(50, Math.floor(legacyPrevTotal * 0.35));
  if (!allowMassDelete && staleLegacyForGuard.length > massThreshold) {
    throw new Error(
      `Aborting R2 sync: ${staleLegacyForGuard.length}/${legacyPrevTotal} previously synced objects are missing from ${outDir} ` +
      `(exceeds safety threshold ${massThreshold}). Check for partial/broken build, or re-run with --allow-mass-delete if intentional.`
    );
  }

  const { meta: nextMeta, retainedVersions, retainedManifests } = nextRetentionMeta(prevMeta, manifest, retentionGenerations);
  const staleKeys = Object.keys(prevScope).filter((k) => {
    if (k === liveKey || currentKeys.has(k)) return false;
    if (isVersionedKey(k, pfx)) {
      const v = extractVersionFromKey(k, pfx);
      return !retainedVersions.has(v);
    }
    if (isManifestArchiveKey(k, pfx)) {
      const mv = extractArchiveVersionFromKey(k, pfx);
      return !retainedManifests.has(mv);
    }
    return true;
  });

  const totalChanged = uploadVersioned.length + uploadLegacy.length
    + (uploadArchive ? 1 : 0) + (uploadManifest ? 1 : 0);
  console.log(
    `[sync_r2] Target=${targetScope} | manifest=${manifest.manifestVersion} ` +
    `versioned=${uploadVersioned.length}, legacy=${uploadLegacy.length}, manifestUpload=${uploadManifest ? 1 : 0}, ` +
    `archiveUpload=${uploadArchive ? 1 : 0}, prune=${staleKeys.length}, totalChanged=${totalChanged}`
  );
  console.log(
    `[sync_r2] Versions: ${JSON.stringify(manifest.versions)} (retentionPreviousGenerations=${Math.max(0, Number(retentionGenerations) || 0)})`
  );

  let committed = false;
  const saveState = () => {
    allState[targetScope] = nextScope;
    if (committed) allMeta[targetScope] = nextMeta;
    writeAtomicJson(statePath, { version: 3, scopes: allState, meta: allMeta });
  };

  let prunedCount = 0;
  try {
    // Phase 1: versioned immutable objects first. Old manifest keeps serving old versioned keys
    // if anything fails or the process is interrupted here.
    await uploadBatch(s3, bucket, uploadVersioned, concurrency, (item, done, total) => {
      nextScope[item.key] = stateRecord(item);
      if (done % 100 === 0 || done === total) {
        console.log(`[sync_r2]   phase1 versioned: ${done}/${total}`);
      }
    });

    // Phase 1b: legacy unversioned compatibility copies (short cache endpoints).
    await uploadBatch(s3, bucket, uploadLegacy, concurrency, (item, done, total) => {
      nextScope[item.key] = stateRecord(item);
      if (done % 100 === 0 || done === total) {
        console.log(`[sync_r2]   phase1 legacy: ${done}/${total}`);
      }
    });

    // Phase 2: archive manifest, then cut over manifest.json strictly last (concurrency 1).
    if (uploadArchive) {
      await uploadBatch(s3, bucket, [archiveItem], 1, (item) => {
        nextScope[item.key] = stateRecord(item);
        console.log(`[sync_r2]   phase2 archive: ${item.rel}`);
      });
    }
    if (uploadManifest) {
      await uploadBatch(s3, bucket, [manifestItem], 1, (item) => {
        nextScope[item.key] = stateRecord(item);
        console.log(`[sync_r2]   phase2 cutover: manifest.json (${manifest.manifestVersion})`);
      });
    } else {
      console.log(`[sync_r2]   phase2 unchanged: manifest.json (${manifest.manifestVersion})`);
    }

    committed = true;
    allMeta[targetScope] = nextMeta;

    // Phase 3: prune stale legacy objects and versioned objects outside retention window.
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
      prunedCount = pruned;
      console.log(`[sync_r2]   phase3 (prune): deleted ${pruned}/${staleKeys.length} stale objects${failedTotal ? ` (${failedTotal} failed, will retry next sync)` : ''}`);
    }
  } finally {
    // Persist progress even if interrupted partway so retries resume cleanly.
    saveState();
  }

  console.log('[sync_r2] Sync complete.');
  return {
    manifest,
    manifestVersion: manifest.manifestVersion,
    uploadedVersioned: uploadVersioned.length,
    uploadedLegacy: uploadLegacy.length,
    uploadedArchive: uploadArchive,
    uploadedManifest: uploadManifest,
    pruned: prunedCount,
  };
}

async function main() {
  const argv = process.argv.slice(2);
  const allowMassDelete = argv.includes('--allow-mass-delete');
  let rollbackTo = null;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--rollback-to' && argv[i + 1] && !argv[i + 1].startsWith('--')) {
      rollbackTo = argv[i + 1];
      i++;
    } else if (argv[i].startsWith('--rollback-to=')) {
      rollbackTo = argv[i].slice('--rollback-to='.length);
    }
  }
  const cfg = JSON.parse(fs.readFileSync(path.join(ROOT, 'config.json'), 'utf8'));
  const outDir = path.resolve(ROOT, cfg.outputDir || './dist');
  const cacheDir = path.resolve(ROOT, cfg.cacheDir || './.cache');
  const accountId = process.env.R2_ACCOUNT_ID || cfg.r2?.accountId;
  const bucket = process.env.R2_BUCKET || cfg.r2?.bucket;
  const accessKeyId = process.env.R2_ACCESS_KEY_ID;
  const secretAccessKey = process.env.R2_SECRET_ACCESS_KEY;
  const prefix = (cfg.r2?.prefix || '').replace(/^\/+|\/+$/g, '');
  const concurrency = Math.max(1, Number(cfg.r2?.concurrency || 16));
  const retentionGenerations = cfg.r2?.versionRetentionGenerations ?? 1;

  if (!accountId || !bucket || !accessKeyId || !secretAccessKey) {
    console.error('Missing R2 credentials. Set R2_ACCOUNT_ID, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY (and R2_BUCKET).');
    process.exit(1);
  }

  const s3 = new S3Client({
    region: 'auto',
    endpoint: `https://${accountId}.r2.cloudflarestorage.com`,
    credentials: { accessKeyId, secretAccessKey },
  });
  const targetScope = `${accountId}/${bucket}/${prefix}`;
  if (rollbackTo) {
    await rollbackManifestInR2({
      s3, bucket, prefix, targetScope, cacheDir, rollbackTo, retentionGenerations, concurrency,
    });
    return;
  }
  await syncMapDataToR2({
    s3, bucket, prefix, targetScope, outDir, cacheDir, concurrency, allowMassDelete, retentionGenerations,
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
