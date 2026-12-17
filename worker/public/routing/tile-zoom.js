/**
 * Pure zoom-level selection helper for the 2D tile pyramid.
 * Adds hysteresis around zoom-level boundaries so wheel jitter does not
 * repeatedly switch levels, without constraining the actual scale/zoom factor.
 */
export const DEFAULT_ZOOM_HYSTERESIS_BITS = 0.2;

export function pickHystereticZoomLevel(scale, {
  zoomMin = 0,
  zoomMax = Infinity,
  current = null,
  hysteresisBits = DEFAULT_ZOOM_HYSTERESIS_BITS,
} = {}) {
  const safeScale = Math.max(1e-6, Number.isFinite(scale) ? scale : 1e-6);
  const raw = Math.log2(1 / safeScale);
  const min = Number.isFinite(zoomMin) ? zoomMin : 0;
  const max = Number.isFinite(zoomMax) ? zoomMax : Infinity;
  const ideal = Math.max(min, Math.min(max, Math.floor(raw)));
  if (current === null || !Number.isFinite(current) || current < min || current > max) {
    return ideal;
  }
  if (ideal === current) return current;
  if (ideal > current) {
    // Zooming out (coarser level): stay on the current level until past the
    // next boundary by hysteresisBits, unless a large jump crossed >1 level.
    if (ideal > current + 1 || raw >= current + 1 + hysteresisBits) return ideal;
    return current;
  }
  // Zooming in (finer level): stay on the current level until past the
  // lower boundary by hysteresisBits, unless a large jump crossed >1 level.
  if (ideal < current - 1 || raw <= current - hysteresisBits) return ideal;
  return current;
}
