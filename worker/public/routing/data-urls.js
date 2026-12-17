/**
 * Manifest-driven URL builders for versioned immutable map data.
 *
 * When a manifest provides content-hash versions (manifestSchema 2), every map
 * data URL contains the version in its path. Old manifests without `versions`
 * fall back to the legacy unversioned short-cache URLs.
 */

const VERSION_RE = /^[0-9a-f]{16,64}$/;

export function resolveDataVersions(manifest) {
  const raw = manifest && typeof manifest === 'object' && manifest.versions && typeof manifest.versions === 'object'
    ? manifest.versions
    : {};
  const pick = (key) => (typeof raw[key] === 'string' && VERSION_RE.test(raw[key]) ? raw[key] : null);
  return {
    tiles: pick('tiles'),
    terrainTextures: pick('terrainTextures'),
    elevation: pick('elevation'),
    buildings: pick('buildings'),
    overlay: pick('overlay'),
    network: pick('network'),
  };
}

export function createDataUrls(manifest) {
  const versions = resolveDataVersions(manifest);
  const legacyVer = String(Date.parse(manifest?.generatedAt || '') || Date.now());
  return {
    versions,
    legacyVer,
    hasVersioning: Object.values(versions).some(Boolean),
    tile(z, tx, ty, ext) {
      if (versions.tiles) return `/v/${versions.tiles}/tiles/${z}/${tx}/${ty}.${ext}`;
      return `/tiles/${z}/${tx}/${ty}.${ext}?v=${legacyVer}`;
    },
    elevation(rx, rz) {
      if (versions.elevation) return `/v/${versions.elevation}/hm/${rx}/${rz}.bin`;
      return `/hm/${rx}/${rz}.bin?v=${legacyVer}`;
    },
    terrainTexture(rx, rz, fallbackVer = legacyVer) {
      if (versions.terrainTextures) return `/v/${versions.terrainTextures}/ground/${rx}/${rz}.webp`;
      return `/ground/${rx}/${rz}.webp?v=${fallbackVer}`;
    },
    buildingsIndex() {
      if (versions.buildings) return `/v/${versions.buildings}/bldg/index.json`;
      return `/bldg/index.json?v=${legacyVer}`;
    },
    building(rx, rz, fallbackVer = legacyVer) {
      if (versions.buildings) return `/v/${versions.buildings}/bldg/${rx}/${rz}.bin`;
      return `/bldg/${rx}/${rz}.bin?v=${fallbackVer}`;
    },
    overlay() {
      if (versions.overlay) return `/v/${versions.overlay}/data/overlay.json`;
      return '/data/overlay.json';
    },
    network() {
      if (versions.network) return `/v/${versions.network}/data/network.json`;
      return '/data/network.json';
    },
  };
}
