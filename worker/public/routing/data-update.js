/**
 * Versioned map data 404 recovery helper.
 *
 * When a versioned data URL returns 404, re-check /manifest.json once (single-flight,
 * cooldown-bounded) to distinguish a normal missing object from an old generation that
 * was pruned after a new manifest was published. A newer manifest only raises an
 * update prompt; it never auto-reloads the page (prevents reload loops).
 */

const VERSIONED_PATH_RE = /^\/v\/([0-9a-f]{16,64})\/(.+)$/;

export function layerForDataPath(rel) {
  if (rel.startsWith('tiles/')) return 'tiles';
  if (rel.startsWith('hm/')) return 'elevation';
  if (rel.startsWith('bldg/')) return 'buildings';
  if (rel.startsWith('ground/')) return 'terrainTextures';
  if (rel === 'data/overlay.json') return 'overlay';
  if (rel === 'data/network.json') return 'network';
  return null;
}

export function parseVersionedDataUrl(url) {
  let pathname = String(url || '');
  try {
    if (/^https?:\/\//i.test(pathname)) pathname = new URL(pathname).pathname;
  } catch {
    return null;
  }
  const m = pathname.match(VERSIONED_PATH_RE);
  if (!m) return null;
  const [, version, rel] = m;
  const layer = layerForDataPath(rel);
  if (!layer) return null;
  return { version, rel, layer, pathname };
}

export function isManifestNewer(remote, current) {
  if (!remote || typeof remote !== 'object' || !current || typeof current !== 'object') return false;
  const remoteVersion = typeof remote.manifestVersion === 'string' ? remote.manifestVersion : null;
  const currentVersion = typeof current.manifestVersion === 'string' ? current.manifestVersion : null;
  if (remoteVersion && currentVersion && remoteVersion !== currentVersion) return true;
  const rv = remote.versions && typeof remote.versions === 'object' ? remote.versions : null;
  const cv = current.versions && typeof current.versions === 'object' ? current.versions : null;
  if (rv && cv) {
    for (const key of Object.keys(cv)) {
      if (typeof rv[key] === 'string' && typeof cv[key] === 'string' && rv[key] !== cv[key]) return true;
    }
  }
  return false;
}

export function createManifestUpdateChecker({
  getCurrentManifest,
  fetchManifest,
  onUpdateAvailable = null,
  now = () => Date.now(),
  cooldownMs = 10_000,
}) {
  let inFlight = null;
  let lastCheckedAt = -Infinity;
  let updateAvailable = false;
  let prompted = false;

  async function reportVersionedNotFound(url) {
    const parsed = parseVersionedDataUrl(url);
    if (!parsed) return 'legacy_missing';
    if (updateAvailable) return 'stale';
    if (inFlight) return inFlight;

    const current = getCurrentManifest();
    const currentLayerVersion = current?.versions && typeof current.versions === 'object'
      ? current.versions[parsed.layer]
      : null;
    if (!currentLayerVersion) return 'current_missing';
    if (parsed.version !== currentLayerVersion) {
      // The page asked for a version that is not even the manifest version it loaded.
      return 'stale';
    }
    const t = now();
    if (Number.isFinite(lastCheckedAt) && t - lastCheckedAt < cooldownMs) {
      return 'current_missing';
    }

    inFlight = (async () => {
      try {
        const remote = await fetchManifest();
        if (!remote || typeof remote !== 'object') return 'check_failed';
        if (isManifestNewer(remote, current)) {
          updateAvailable = true;
          if (!prompted) {
            prompted = true;
            try { onUpdateAvailable?.(remote, current); } catch { /* UI callback failure must not break data handling */ }
          }
          return 'stale';
        }
        lastCheckedAt = now();
        return 'current_missing';
      } catch {
        return 'check_failed';
      } finally {
        inFlight = null;
      }
    })();
    return inFlight;
  }

  return {
    reportVersionedNotFound,
    isUpdateAvailable: () => updateAvailable,
    isCheckInFlight: () => Boolean(inFlight),
  };
}
