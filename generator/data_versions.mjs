#!/usr/bin/env node
/**
 * Content-addressed data layer versions for map data.
 *
 * Each independently cacheable layer is hashed from the exact files that will be
 * published to R2 (relative path + SHA-256 of bytes). Timestamps such as
 * generatedAt are not included in layer versions, so regenerating unchanged data
 * keeps the same version and therefore the same immutable URLs.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const MANIFEST_SCHEMA_VERSION = 2;
export const LAYER_ORDER = ['tiles', 'terrainTextures', 'elevation', 'buildings', 'overlay', 'network'];
export const VERSION_PATTERN = /^[0-9a-f]{16,64}$/;

function normalizeForStableJson(value) {
  if (Array.isArray(value)) return value.map(normalizeForStableJson);
  if (value && typeof value === 'object') {
    const out = {};
    for (const key of Object.keys(value).sort()) {
      if (value[key] === undefined) continue;
      out[key] = normalizeForStableJson(value[key]);
    }
    return out;
  }
  return value;
}

export function stableStringify(value) {
  return JSON.stringify(normalizeForStableJson(value));
}

function walkFiles(outDir, relDir) {
  const root = path.join(outDir, relDir);
  if (!fs.existsSync(root) || !fs.statSync(root).isDirectory()) return [];
  const out = [];
  const visit = (absDir, relPrefix) => {
    for (const ent of fs.readdirSync(absDir, { withFileTypes: true })) {
      const abs = path.join(absDir, ent.name);
      const rel = relPrefix ? `${relPrefix}/${ent.name}` : ent.name;
      if (ent.isDirectory()) visit(abs, rel);
      else if (ent.isFile()) out.push(rel);
    }
  };
  visit(root, relDir);
  return out;
}

/**
 * Enumerate the exact files that belong to each independent data layer.
 * The returned relative paths are also the canonical URL/R2 paths under /v/<version>/.
 */
export function collectLayerFiles(outDir, manifest) {
  const layers = {
    tiles: [],
    terrainTextures: [],
    elevation: [],
    buildings: [],
    overlay: [],
    network: [],
  };

  const exts = Array.isArray(manifest?.availableExts) && manifest.availableExts.length > 0
    ? manifest.availableExts
    : [manifest?.primaryExt || 'jxl'];

  for (const [zStr, arr] of Object.entries(manifest?.tileIndex || {})) {
    if (!Array.isArray(arr)) continue;
    for (let i = 0; i + 1 < arr.length; i += 2) {
      const tx = arr[i];
      const ty = arr[i + 1];
      if (!Number.isInteger(tx) || !Number.isInteger(ty)) continue;
      for (const ext of exts) {
        layers.tiles.push(`tiles/${zStr}/${tx}/${ty}.${ext}`);
      }
      if (zStr === '0') {
        layers.elevation.push(`hm/${tx}/${ty}.bin`);
      }
    }
  }

  const bldgIdxPath = path.join(outDir, 'bldg', 'index.json');
  const groundDir = path.join(outDir, 'ground');
  const hasGroundDir = fs.existsSync(groundDir) && fs.statSync(groundDir).isDirectory();

  if (fs.existsSync(bldgIdxPath)) {
    const bidx = JSON.parse(fs.readFileSync(bldgIdxPath, 'utf8'));
    layers.buildings.push('bldg/index.json');
    const regs = Array.isArray(bidx?.regions) ? bidx.regions : [];
    for (let i = 0; i + 1 < regs.length; i += 2) {
      const rx = regs[i];
      const rz = regs[i + 1];
      if (!Number.isInteger(rx) || !Number.isInteger(rz)) continue;
      layers.buildings.push(`bldg/${rx}/${rz}.bin`);
      if (hasGroundDir) {
        layers.terrainTextures.push(`ground/${rx}/${rz}.webp`);
      }
    }
  } else if (hasGroundDir) {
    // Invalid dist (validation rejects ground without bldg/index.json), but keep
    // hashing deterministic so callers can report a useful error.
    layers.terrainTextures.push(...walkFiles(outDir, 'ground'));
  }

  if (fs.existsSync(path.join(outDir, 'data', 'overlay.json'))) {
    layers.overlay.push('data/overlay.json');
  }
  if (fs.existsSync(path.join(outDir, 'data', 'network.json'))) {
    layers.network.push('data/network.json');
  }

  for (const key of LAYER_ORDER) {
    layers[key] = Array.from(new Set(layers[key])).sort();
  }
  return layers;
}

function hashLayer(outDir, layer, rels) {
  const outer = crypto.createHash('sha256');
  outer.update(`rail-map-layer:${layer}:v1\n`);
  const fileHashes = {};
  for (const rel of rels) {
    const buf = fs.readFileSync(path.join(outDir, rel));
    const hash = crypto.createHash('sha256').update(buf).digest('hex');
    fileHashes[rel] = hash;
    outer.update(`${rel}\0${hash}\n`);
  }
  return { version: outer.digest('hex').slice(0, 32), fileHashes };
}

/**
 * Compute independent versions and per-file hashes from the actual dist files.
 * Layers with no files are represented as `null`.
 */
export function computeLayerData(outDir, manifest) {
  const layers = collectLayerFiles(outDir, manifest);
  const versions = {};
  const fileHashes = {};
  for (const layer of LAYER_ORDER) {
    const rels = layers[layer];
    if (rels.length === 0) {
      versions[layer] = null;
      continue;
    }
    const { version, fileHashes: layerHashes } = hashLayer(outDir, layer, rels);
    versions[layer] = version;
    Object.assign(fileHashes, layerHashes);
  }
  return { versions, layers, fileHashes };
}

export function computeManifestVersion(manifest) {
  const clone = { ...manifest };
  delete clone.manifestVersion;
  delete clone.generatedAt;
  return crypto.createHash('sha256').update(stableStringify(clone)).digest('hex').slice(0, 32);
}

function writeAtomic(filePath, text) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = filePath + '.tmp';
  fs.writeFileSync(tmp, text);
  fs.renameSync(tmp, filePath);
}

/**
 * Apply v2 schema/version fields to a manifest and persist it atomically.
 * `generatedAt` is preserved when the manifest content hash is unchanged, so a
 * regeneration with identical data does not change the manifest bytes either.
 */
export function finalizeManifestFile(outDir, { cacheDir = null } = {}) {
  const manifestPath = path.join(outDir, 'manifest.json');
  if (!fs.existsSync(manifestPath)) {
    throw new Error(`Missing manifest.json in ${outDir}`);
  }
  const rawManifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  const data = computeLayerData(outDir, rawManifest);
  const statePath = cacheDir ? path.join(cacheDir, 'manifest_state.json') : null;
  let prevState = null;
  if (statePath && fs.existsSync(statePath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(statePath, 'utf8'));
      if (parsed && parsed.version === 1 && parsed.outDir === outDir) prevState = parsed;
    } catch {
      prevState = null;
    }
  }

  const withoutRuntimeFields = { ...rawManifest };
  delete withoutRuntimeFields.manifestVersion;
  delete withoutRuntimeFields.generatedAt;
  const next = {
    ...withoutRuntimeFields,
    manifestSchema: MANIFEST_SCHEMA_VERSION,
    versions: data.versions,
  };
  const manifestVersion = computeManifestVersion(next);
  let generatedAt = null;
  if (prevState?.manifestVersion === manifestVersion && typeof prevState.generatedAt === 'string') {
    generatedAt = prevState.generatedAt;
  } else if (rawManifest.manifestVersion === manifestVersion && typeof rawManifest.generatedAt === 'string') {
    generatedAt = rawManifest.generatedAt;
  }
  if (!generatedAt) generatedAt = new Date().toISOString();

  const finalized = {
    ...next,
    generatedAt,
    manifestVersion,
  };
  // Keep a stable key order with versions/manifest metadata near the front.
  const ordered = {
    version: finalized.version,
    manifestSchema: finalized.manifestSchema,
    manifestVersion: finalized.manifestVersion,
    generatedAt: finalized.generatedAt,
  };
  for (const key of Object.keys(finalized)) {
    if (key in ordered) continue;
    ordered[key] = finalized[key];
  }

  const serialized = JSON.stringify(ordered);
  const previousSerialized = fs.readFileSync(manifestPath, 'utf8');
  let changed = false;
  if (serialized !== previousSerialized) {
    writeAtomic(manifestPath, serialized);
    changed = true;
  }
  if (statePath) {
    writeAtomic(statePath, JSON.stringify({
      version: 1,
      outDir,
      manifestVersion,
      generatedAt,
      versions: data.versions,
    }));
  }
  return { manifest: ordered, data, changed };
}
