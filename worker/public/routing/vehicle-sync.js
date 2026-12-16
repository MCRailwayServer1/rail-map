/**
 * DOM-independent Phase 5 real vehicle coordinate state:
 *   - strict External API v1 snapshot validation (signed 64-bit string IDs, anchors/dimensions)
 *   - per-session sequence/generation management (max 3 snapshot generations)
 *   - conservative relay-age/RTT + monotonic-clock freshness and 2 s source selection
 *   - indexed per-car anchor interpolation with flip pairing and discontinuity snap
 *   - bounded retry/backoff polling loop (serialized, abortable, visibility-aware)
 *   - fixed-capacity diagnostics aggregation (manual correspondence only)
 *
 * No DOM, canvas, or browser-only globals are required so Node tests can import this directly.
 */

export const VEHICLE_SCHEMA_VERSION = 1;
export const VEHICLE_DIMENSION = 'minecraft:overworld';
export const VEHICLE_POLL_INTERVAL_MS = 1000;
export const VEHICLE_INTERPOLATION_DELAY_MS = 1500;
export const VEHICLE_MAX_SNAPSHOT_AGE_MS = 2000;
export const VEHICLE_MAX_JSON_BYTES = 4 * 1024 * 1024;
export const VEHICLE_MAX_HISTORY = 3;
export const VEHICLE_FETCH_TIMEOUT_MS = 3000;
export const VEHICLE_RETRY_BASE_MS = 1000;
export const VEHICLE_RETRY_MAX_MS = 15000;
export const VEHICLE_MAX_FUTURE_SKEW_MS = 10000;
export const VEHICLE_IDLE_INTERPOLATION_RESET_MS = 2000;
export const VEHICLE_INTERPOLATION_GAP_MS = 5000;
export const VEHICLE_MIN_AXIS_LENGTH = 0.001;
export const VEHICLE_MAX_TURN_COS = 0.2; // ~78.5 deg: sharper changes snap to latest
export const VEHICLE_DISABLED_CODE = 'VEHICLES_DISABLED';
export const VEHICLE_RETRY_SCHEDULE_MS = Object.freeze([1000, 2000, 4000, 8000, 15000]);
export const VEHICLE_KNOWN_ERROR_CODES = Object.freeze(new Set([
  'VEHICLES_DISABLED',
  'VEHICLES_CONFIG_ERROR',
  'VEHICLES_STALE',
  'VEHICLES_TIMEOUT',
  'VEHICLES_UPSTREAM_UNAUTHORIZED',
  'VEHICLES_UPSTREAM_NOT_FOUND',
  'VEHICLES_UPSTREAM_HTTP_ERROR',
  'VEHICLES_UPSTREAM_REDIRECT',
  'VEHICLES_NETWORK_ERROR',
  'VEHICLES_INVALID_JSON',
  'VEHICLES_SCHEMA_MISMATCH',
  'VEHICLES_PAYLOAD_TOO_LARGE',
  'VEHICLES_CLOCK_INVALID',
  'VEHICLES_UPSTREAM_SEQUENCE_REGRESSION',
  'VEHICLES_UPSTREAM_INCONSISTENT',
  'VEHICLES_VISIBILITY_UNAVAILABLE',
  'VEHICLES_VISIBILITY_CHANGED',
  'VEHICLES_INVALID_AGE_HEADER',
  'VEHICLES_INVALID_RESPONSE',
  'VEHICLES_UNAUTHORIZED',
]));

export const VEHICLE_BADGE_LABELS = Object.freeze({
  vehicle: '実座標',
  vehiclePartial: '実座標（一部欠損）',
  estimate: '推定',
  none: '取得停止',
});

const LONG_MIN = -(1n << 63n);
const LONG_MAX = (1n << 63n) - 1n;
const LONG_DECIMAL_RE = /^-?(0|[1-9]\d*)$/;
const ROUTE_ID_RE = /^[0-9a-fA-F]{16}$/;

function isFiniteNumber(v) {
  return typeof v === 'number' && Number.isFinite(v);
}

function isAnchor(a) {
  return Array.isArray(a) && a.length === 3 && isFiniteNumber(a[0]) && isFiniteNumber(a[1]) && isFiniteNumber(a[2]);
}

function isNullableString(v) {
  return v === null || typeof v === 'string';
}

export function isValidVehicleId(value) {
  if (typeof value !== 'string' || !LONG_DECIMAL_RE.test(value) || value === '-0') return false;
  try {
    const n = BigInt(value);
    return n >= LONG_MIN && n <= LONG_MAX;
  } catch {
    return false;
  }
}

export function isValidRouteId(routeId) {
  return routeId === null || (typeof routeId === 'string' && ROUTE_ID_RE.test(routeId));
}

/** Normalize matching-only case; never drops leading zeroes. */
export function normalizeRouteId(routeId) {
  if (typeof routeId !== 'string') return null;
  if (!ROUTE_ID_RE.test(routeId)) return null;
  return routeId.toUpperCase();
}

export function getVehicleUid(vehicleId) {
  return `veh:${vehicleId}`;
}

export function getVehicleInternalKey(sessionId, dimension, vehicleId) {
  return `${sessionId}\u0000${dimension}\u0000${vehicleId}`;
}

export function routeColorToCss(color) {
  if (!Number.isInteger(color) || color < 0 || color > 0xFFFFFF) return null;
  return `#${color.toString(16).padStart(6, '0')}`;
}

function utf8ByteLength(text) {
  if (typeof TextEncoder !== 'undefined') return new TextEncoder().encode(text).byteLength;
  return text.length * 3;
}

export function checkVehiclePayloadSize(input, maxBytes = VEHICLE_MAX_JSON_BYTES) {
  let bytes;
  if (typeof input === 'string') bytes = utf8ByteLength(input);
  else if (input instanceof Uint8Array) bytes = input.byteLength;
  else if (input instanceof ArrayBuffer) bytes = input.byteLength;
  else bytes = 0;
  return { ok: bytes <= maxBytes, bytes, maxBytes };
}

/**
 * Validate one response payload as a whole. Any malformed vehicle/car rejects the whole snapshot;
 * a normal zero-vehicle snapshot (`partial:false, vehicles:[]`) is valid.
 */
export function validateVehicleSnapshot(data, opts = {}) {
  const dimension = opts.dimension || VEHICLE_DIMENSION;
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    return { valid: false, ok: false, error: 'not_object', errors: ['snapshot must be an object'], snapshot: null };
  }
  if (data.schemaVersion !== VEHICLE_SCHEMA_VERSION) {
    return { valid: false, ok: false, error: 'unsupported_schema', errors: ['schemaVersion must be 1'], snapshot: null };
  }
  if (typeof data.sessionId !== 'string' || data.sessionId.length === 0) {
    return { valid: false, ok: false, error: 'invalid_session_id', errors: ['sessionId must be a non-empty string'], snapshot: null };
  }
  if (!Number.isSafeInteger(data.sequence) || data.sequence < 0) {
    return { valid: false, ok: false, error: 'invalid_sequence', errors: ['sequence must be a non-negative safe integer'], snapshot: null };
  }
  if (!Number.isSafeInteger(data.capturedAt) || data.capturedAt <= 0) {
    return { valid: false, ok: false, error: 'invalid_captured_at', errors: ['capturedAt must be a positive safe integer'], snapshot: null };
  }
  if (data.dimension !== dimension) {
    return { valid: false, ok: false, error: 'dimension_mismatch', errors: [`dimension must be ${dimension}`], snapshot: null };
  }
  if (typeof data.partial !== 'boolean') {
    return { valid: false, ok: false, error: 'invalid_partial', errors: ['partial must be boolean'], snapshot: null };
  }
  if (!Array.isArray(data.vehicles)) {
    return { valid: false, ok: false, error: 'invalid_vehicles', errors: ['vehicles must be an array'], snapshot: null };
  }

  const seenIds = new Set();
  for (let vi = 0; vi < data.vehicles.length; vi++) {
    const v = data.vehicles[vi];
    const p = `vehicles[${vi}]`;
    if (!v || typeof v !== 'object' || Array.isArray(v)) {
      return { valid: false, ok: false, error: 'invalid_vehicle', errors: [`${p} must be an object`], snapshot: null };
    }
    if (!isValidVehicleId(v.id)) {
      return { valid: false, ok: false, error: 'invalid_vehicle_id', errors: [`${p}.id must be a signed 64-bit decimal string`], snapshot: null };
    }
    if (seenIds.has(v.id)) {
      return { valid: false, ok: false, error: 'duplicate_vehicle_id', errors: [`${p}.id is duplicated`], snapshot: null };
    }
    seenIds.add(v.id);
    if (!Object.prototype.hasOwnProperty.call(v, 'routeId') || !isValidRouteId(v.routeId)) {
      return { valid: false, ok: false, error: 'invalid_route_id', errors: [`${p}.routeId must be 16 hex chars or null`], snapshot: null };
    }
    for (const key of ['routeName', 'routeNumber', 'destination', 'nextStation']) {
      if (!Object.prototype.hasOwnProperty.call(v, key) || !isNullableString(v[key])) {
        return { valid: false, ok: false, error: 'invalid_vehicle_field', errors: [`${p}.${key} must be string or null`], snapshot: null };
      }
    }
    if (!Object.prototype.hasOwnProperty.call(v, 'routeColor')) {
      return { valid: false, ok: false, error: 'invalid_route_color', errors: [`${p}.routeColor is required`], snapshot: null };
    }
    if (v.routeColor !== null && (!Number.isInteger(v.routeColor) || v.routeColor < 0 || v.routeColor > 0xFFFFFF)) {
      return { valid: false, ok: false, error: 'invalid_route_color', errors: [`${p}.routeColor must be RGB int or null`], snapshot: null };
    }
    if (!isFiniteNumber(v.speedKmh) || v.speedKmh < 0) {
      return { valid: false, ok: false, error: 'invalid_speed', errors: [`${p}.speedKmh must be non-negative finite`], snapshot: null };
    }
    if (v.deviationMillis !== null && !isFiniteNumber(v.deviationMillis)) {
      return { valid: false, ok: false, error: 'invalid_deviation', errors: [`${p}.deviationMillis must be finite or null`], snapshot: null };
    }
    if (typeof v.scheduleAvailable !== 'boolean' || (v.realTimeSchedule !== null && typeof v.realTimeSchedule !== 'boolean')) {
      return { valid: false, ok: false, error: 'invalid_schedule_flags', errors: [`${p} scheduleAvailable must be boolean and realTimeSchedule boolean or null`], snapshot: null };
    }
    if (!Array.isArray(v.cars)) {
      return { valid: false, ok: false, error: 'invalid_cars', errors: [`${p}.cars must be an array`], snapshot: null };
    }
    const seenIndexes = new Set();
    for (let ci = 0; ci < v.cars.length; ci++) {
      const c = v.cars[ci];
      const cp = `${p}.cars[${ci}]`;
      if (!c || typeof c !== 'object' || Array.isArray(c)) {
        return { valid: false, ok: false, error: 'invalid_car', errors: [`${cp} must be an object`], snapshot: null };
      }
      if (!Number.isInteger(c.index) || c.index < 0) {
        return { valid: false, ok: false, error: 'invalid_car_index', errors: [`${cp}.index must be non-negative integer`], snapshot: null };
      }
      if (seenIndexes.has(c.index)) {
        return { valid: false, ok: false, error: 'duplicate_car_index', errors: [`${cp}.index is duplicated`], snapshot: null };
      }
      seenIndexes.add(c.index);
      if (!isAnchor(c.anchor1) || !isAnchor(c.anchor2)) {
        return { valid: false, ok: false, error: 'invalid_anchor', errors: [`${cp} anchors must be finite [x,y,z]`], snapshot: null };
      }
      if (!isFiniteNumber(c.length) || c.length <= 0) {
        return { valid: false, ok: false, error: 'invalid_car_length', errors: [`${cp}.length must be positive finite`], snapshot: null };
      }
      if (!isFiniteNumber(c.width) || c.width <= 0) {
        return { valid: false, ok: false, error: 'invalid_car_width', errors: [`${cp}.width must be positive finite`], snapshot: null };
      }
    }
  }

  return { valid: true, ok: true, error: null, errors: [], snapshot: data };
}

export function isValidVehicleSnapshot(data, opts = {}) {
  return validateVehicleSnapshot(data, opts).valid;
}

export function parseVehicleSnapshotText(text, opts = {}) {
  const maxBytes = opts.maxBytes ?? VEHICLE_MAX_JSON_BYTES;
  const size = checkVehiclePayloadSize(text, maxBytes);
  if (!size.ok) {
    return { valid: false, ok: false, error: 'payload_too_large', errors: [`${size.bytes} bytes > ${maxBytes}`], snapshot: null };
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { valid: false, ok: false, error: 'invalid_json', errors: ['response is not valid JSON'], snapshot: null };
  }
  return validateVehicleSnapshot(parsed, opts);
}

function vecSub(a, b) {
  return [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
}

function vecAdd(a, b) {
  return [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
}

function vecScale(a, s) {
  return [a[0] * s, a[1] * s, a[2] * s];
}

function vecLen(a) {
  return Math.hypot(a[0], a[1], a[2]);
}

function dist3(a, b) {
  return Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
}

function lerpPoint(a, b, t) {
  return [
    a[0] + (b[0] - a[0]) * t,
    a[1] + (b[1] - a[1]) * t,
    a[2] + (b[2] - a[2]) * t,
  ];
}

function axisUnit(a1, a2) {
  const d = vecSub(a2, a1);
  const l = vecLen(d);
  if (!Number.isFinite(l) || l < VEHICLE_MIN_AXIS_LENGTH) return null;
  return [d[0] / l, d[1] / l, d[2] / l];
}

/**
 * Build one car's drawing axis from bogie anchors:
 *   center = (A + B) / 2, u = normalize(B - A), end1/end2 = center -/+ u * L / 2
 * Degenerate axes never get normalized; they report `directionUnknown: true` and collapse to center.
 * Y coordinates are preserved verbatim (never replaced with terrain elevation here).
 */
export function buildCarGeometry(car) {
  const a1 = car.anchor1;
  const a2 = car.anchor2;
  const center = [
    (a1[0] + a2[0]) * 0.5,
    (a1[1] + a2[1]) * 0.5,
    (a1[2] + a2[2]) * 0.5,
  ];
  const u = axisUnit(a1, a2);
  const length = car.length;
  const width = car.width;
  if (!u) {
    return {
      index: car.index,
      center: { x: center[0], y: center[1], z: center[2] },
      axis: null,
      direction: null,
      directionUnknown: true,
      end1: { x: center[0], y: center[1], z: center[2] },
      end2: { x: center[0], y: center[1], z: center[2] },
      length,
      width,
    };
  }
  const half = length * 0.5;
  const end1 = vecSub(center, vecScale(u, half));
  const end2 = vecAdd(center, vecScale(u, half));
  return {
    index: car.index,
    center: { x: center[0], y: center[1], z: center[2] },
    axis: { x: u[0], y: u[1], z: u[2] },
    direction: [u[0], u[1], u[2]],
    directionUnknown: false,
    end1: { x: end1[0], y: end1[1], z: end1[2] },
    end2: { x: end2[0], y: end2[1], z: end2[2] },
    length,
    width,
  };
}

/**
 * Resolve per-car anchors between two vehicle snapshots using matching car `index` only
 * (never array positions/route/name/schedule). Anchor order reversal picks the lower-error pairing.
 */
export function resolveCarInterpolation(prevVehicle, nextVehicle, alpha, opts = {}) {
  const a = Math.max(0, Math.min(1, Number.isFinite(alpha) ? alpha : 1));
  let prevCars = opts.prevCarsMap instanceof Map ? opts.prevCarsMap : null;
  if (!prevCars) {
    prevCars = new Map();
    if (prevVehicle && Array.isArray(prevVehicle.cars)) {
      for (const c of prevVehicle.cars) prevCars.set(c.index, c);
    }
  }
  const nextCars = nextVehicle.cars || [];
  const hasPrevVehicle = Boolean(prevVehicle);
  const sameIndexSet = hasPrevVehicle
    && prevCars.size === nextCars.length
    && nextCars.every((c) => prevCars.has(c.index));
  const prevCapturedAt = opts.prevCapturedAt ?? prevVehicle?.capturedAt;
  const nextCapturedAt = opts.nextCapturedAt ?? nextVehicle?.capturedAt;
  const dtMs = hasPrevVehicle ? Number(nextCapturedAt) - Number(prevCapturedAt) : 0;
  const dtSec = dtMs > 0 ? dtMs / 1000 : 0;
  const maxSpeedMps = Math.max(
    Number(prevVehicle?.speedKmh || 0),
    Number(nextVehicle?.speedKmh || 0)
  ) / 3.6;
  const margin = opts.discontinuityMargin ?? 10;
  const speedSafety = opts.speedSafetyFactor ?? 1.5;
  const allowedMove = Math.max(margin, maxSpeedMps * dtSec * speedSafety + margin);
  const maxTurnCos = opts.maxTurnCos ?? VEHICLE_MAX_TURN_COS;
  const maxGapMs = opts.interpolationGapMs ?? VEHICLE_INTERPOLATION_GAP_MS;

  const rawCars = nextCars.map((car) => ({
    index: car.index,
    anchor1: [car.anchor1[0], car.anchor1[1], car.anchor1[2]],
    anchor2: [car.anchor2[0], car.anchor2[1], car.anchor2[2]],
    length: car.length,
    width: car.width,
    interpolated: false,
    snapped: true,
    reason: hasPrevVehicle ? 'new_car' : 'new_vehicle',
  }));

  if (!hasPrevVehicle || !sameIndexSet || dtMs <= 0 || dtMs > maxGapMs) {
    const reason = !hasPrevVehicle
      ? 'new_vehicle'
      : (!sameIndexSet ? 'consist_change' : (dtMs <= 0 ? 'invalid_interval' : 'capture_gap'));
    for (const c of rawCars) {
      if (reason !== 'new_vehicle') c.reason = prevCars.has(c.index) ? reason : 'new_car';
    }
    return { cars: rawCars.sort((x, y) => x.index - y.index), snapped: true, reason, alpha: a };
  }

  const resolved = [];
  let vehicleSnapReason = null;
  for (const nextCar of nextCars) {
    const prevCar = prevCars.get(nextCar.index);
    const rawNext = {
      index: nextCar.index,
      anchor1: [nextCar.anchor1[0], nextCar.anchor1[1], nextCar.anchor1[2]],
      anchor2: [nextCar.anchor2[0], nextCar.anchor2[1], nextCar.anchor2[2]],
      length: nextCar.length,
      width: nextCar.width,
      interpolated: false,
      snapped: true,
      reason: 'new_car',
    };
    if (!prevCar) {
      resolved.push(rawNext);
      continue;
    }

    const pa1 = prevCar.anchor1;
    const pa2 = prevCar.anchor2;
    const na1 = nextCar.anchor1;
    const na2 = nextCar.anchor2;
    const directError = dist3(pa1, na1) + dist3(pa2, na2);
    const swappedError = dist3(pa1, na2) + dist3(pa2, na1);
    const prevAxis = axisUnit(pa1, pa2);
    const nextAxisDirect = axisUnit(na1, na2);
    const nextAxisSwapped = axisUnit(na2, na1);
    // When a car moves farther than its bogie anchor spacing in one snapshot interval,
    // direct and swapped endpoint sums become nearly equal (in 1D they tie exactly).
    // Choosing swapped on a tiny floating-point difference reverses the car axis and
    // falsely triggers sharp_turn for normal high-speed travel. Only prefer swapped
    // when it is clearly better, or on a near-tie when it preserves axis direction.
    const tieTolerance = Math.max(1e-6, Math.max(1, directError, swappedError) * (opts.pairingTieTolerance ?? 0.05));
    let flipped = swappedError < directError - tieTolerance;
    if (!flipped
      && Math.abs(swappedError - directError) <= tieTolerance
      && prevAxis && nextAxisDirect && nextAxisSwapped) {
      const dotDirect = prevAxis[0] * nextAxisDirect[0] + prevAxis[1] * nextAxisDirect[1] + prevAxis[2] * nextAxisDirect[2];
      const dotSwapped = prevAxis[0] * nextAxisSwapped[0] + prevAxis[1] * nextAxisSwapped[1] + prevAxis[2] * nextAxisSwapped[2];
      if (dotSwapped > dotDirect + 1e-6) flipped = true;
    }
    const target1 = flipped ? na2 : na1;
    const target2 = flipped ? na1 : na2;

    let snapReason = null;
    if (Math.abs(prevCar.length - nextCar.length) > 1e-3 || Math.abs(prevCar.width - nextCar.width) > 1e-3) {
      snapReason = 'car_dimension_change';
    }
    const nextAxis = axisUnit(target1, target2);
    if (!snapReason && (!prevAxis || !nextAxis)) snapReason = 'degenerate_anchor';
    if (!snapReason) {
      const dot = prevAxis[0] * nextAxis[0] + prevAxis[1] * nextAxis[1] + prevAxis[2] * nextAxis[2];
      if (dot < maxTurnCos) snapReason = 'sharp_turn';
    }
    if (!snapReason) {
      const move1 = dist3(pa1, target1);
      const move2 = dist3(pa2, target2);
      const prevCenter = [
        (pa1[0] + pa2[0]) * 0.5,
        (pa1[1] + pa2[1]) * 0.5,
        (pa1[2] + pa2[2]) * 0.5,
      ];
      const nextCenter = [
        (target1[0] + target2[0]) * 0.5,
        (target1[1] + target2[1]) * 0.5,
        (target1[2] + target2[2]) * 0.5,
      ];
      const centerMove = dist3(prevCenter, nextCenter);
      if (Math.max(move1, move2, centerMove) > allowedMove) snapReason = 'discontinuity';
    }

    if (snapReason) {
      if (!vehicleSnapReason) vehicleSnapReason = snapReason;
      rawNext.reason = snapReason;
      resolved.push(rawNext);
      continue;
    }

    resolved.push({
      index: nextCar.index,
      anchor1: lerpPoint(pa1, target1, a),
      anchor2: lerpPoint(pa2, target2, a),
      length: nextCar.length,
      width: nextCar.width,
      interpolated: a > 0 && a < 1,
      snapped: false,
      reason: flipped ? 'interpolated_flipped' : 'interpolated',
    });
  }

  if (vehicleSnapReason) {
    // Any unreliable telemetry on a matched car snaps the entire consist to the latest snapshot.
    const nextByIndex = new Map(nextCars.map((nc) => [nc.index, nc]));
    for (let i = 0; i < resolved.length; i++) {
      const c = resolved[i];
      if (c.reason === 'new_car') continue;
      const nc = nextByIndex.get(c.index);
      resolved[i] = {
        index: nc.index,
        anchor1: [nc.anchor1[0], nc.anchor1[1], nc.anchor1[2]],
        anchor2: [nc.anchor2[0], nc.anchor2[1], nc.anchor2[2]],
        length: nc.length,
        width: nc.width,
        interpolated: false,
        snapped: true,
        reason: vehicleSnapReason,
      };
    }
  }

  return {
    cars: resolved.sort((x, y) => x.index - y.index),
    snapped: Boolean(vehicleSnapReason),
    reason: vehicleSnapReason || (resolved.some((c) => c.interpolated) ? 'interpolated' : 'latest'),
    alpha: a,
  };
}

/**
 * Build a renderable vehicle model from resolved car anchors. Uses API metadata verbatim
 * (Y preserved, per-car length/width, 64-bit string ID) and a consistent representative center
 * (arithmetic mean of available valid car centers).
 */
export function buildVehicleRenderable(vehicle, resolvedCars, opts = {}) {
  const geometries = [];
  for (const c of resolvedCars) {
    if (!c || c.index === undefined) continue;
    const geom = buildCarGeometry(c);
    geometries.push({
      ...geom,
      interpolated: Boolean(c.interpolated),
      snapped: Boolean(c.snapped),
      reason: c.reason || '',
    });
  }
  if (geometries.length === 0) return null;

  let sx = 0, sy = 0, sz = 0;
  for (const g of geometries) {
    sx += g.center.x;
    sy += g.center.y;
    sz += g.center.z;
  }
  const cx = sx / geometries.length;
  const cy = sy / geometries.length;
  const cz = sz / geometries.length;

  const firstAxis = geometries.find((g) => !g.directionUnknown && g.direction);
  const angle = firstAxis ? Math.atan2(firstAxis.direction[2], firstAxis.direction[0]) : 0;
  const totalLength = geometries.reduce((sum, g) => sum + g.length, 0);
  const avgLength = totalLength / geometries.length;
  const maxWidth = Math.max(...geometries.map((g) => g.width));

  const routeIdNormalized = normalizeRouteId(vehicle.routeId);
  const routeColorCss = routeColorToCss(vehicle.routeColor) || opts.fallbackColor || '#38bdf8';
  const cars = geometries.map((g) => ({
    index: g.index,
    x1: g.end1.x,
    y1: g.end1.y,
    z1: g.end1.z,
    x2: g.end2.x,
    y2: g.end2.y,
    z2: g.end2.z,
    cx: g.center.x,
    cy: g.center.y,
    cz: g.center.z,
    width: g.width,
    length: g.length,
    directionUnknown: g.directionUnknown,
    interpolated: g.interpolated,
    snapped: g.snapped,
    reason: g.reason,
  }));

  return {
    source: 'vehicle',
    telemetryActual: true,
    telemetryEstimated: false,
    uid: getVehicleUid(vehicle.id),
    vehicleId: vehicle.id,
    sessionId: opts.sessionId || null,
    sequence: opts.sequence ?? null,
    capturedAt: opts.capturedAt ?? null,
    renderedAt: opts.renderedAt ?? null,
    partial: Boolean(opts.partial),
    routeId: vehicle.routeId,
    routeIdNormalized,
    routeName: vehicle.routeName,
    routeNumber: vehicle.routeNumber,
    routeColor: vehicle.routeColor,
    color: routeColorCss,
    destination: vehicle.destination,
    nextStation: vehicle.nextStation,
    speedKmh: vehicle.speedKmh,
    deviationMillis: vehicle.deviationMillis,
    scheduleAvailable: vehicle.scheduleAvailable,
    realTimeSchedule: vehicle.realTimeSchedule,
    stopped: vehicle.speedKmh === 0,
    carsCount: geometries.length,
    cars: geometries.length,
    carLen: avgLength,
    totalLength,
    width: maxWidth,
    carSegs: cars,
    carGeometries: geometries,
    x: cx,
    y: cy,
    z: cz,
    angle,
    directionUnknown: !firstAxis,
    name: vehicle.routeName || opts.fallbackName || '列車',
    destName: vehicle.destination || '',
    atStopName: '',
    nextStopName: vehicle.nextStation || '',
    etaSec: null,
    phase: 'unknown',
  };
}

export function interpolateVehiclePair(prevVehicle, nextVehicle, alpha, opts = {}) {
  const prevForTime = prevVehicle ? { ...prevVehicle, capturedAt: opts.prevCapturedAt ?? prevVehicle.capturedAt } : null;
  const nextForTime = { ...nextVehicle, capturedAt: opts.nextCapturedAt ?? nextVehicle.capturedAt };
  const resolved = resolveCarInterpolation(prevForTime, nextForTime, alpha, opts);
  const renderable = buildVehicleRenderable(nextVehicle, resolved.cars, opts);
  if (!renderable) return null;
  return {
    ...renderable,
    interpolation: {
      alpha: resolved.alpha,
      snapped: resolved.snapped,
      reason: resolved.reason,
      cars: resolved.cars.map((c) => ({
        index: c.index,
        interpolated: c.interpolated,
        snapped: c.snapped,
        reason: c.reason,
      })),
    },
  };
}

function buildSnapshotMaps(snapshot, includeCars = true) {
  const byId = new Map();
  const carsById = includeCars ? new Map() : null;
  if (snapshot && Array.isArray(snapshot.vehicles)) {
    for (const v of snapshot.vehicles) {
      byId.set(v.id, v);
      if (includeCars) {
        const cars = new Map();
        if (Array.isArray(v.cars)) {
          for (const c of v.cars) cars.set(c.index, c);
        }
        carsById.set(v.id, cars);
      }
    }
  }
  return { byId, carsById };
}

function mapsFor(source) {
  if (!source) return null;
  if (source.byId instanceof Map) {
    return {
      byId: source.byId,
      carsById: source.carsById instanceof Map ? source.carsById : new Map(),
    };
  }
  if (source.vehiclesById instanceof Map) {
    return {
      byId: source.vehiclesById,
      carsById: source.carsByVehicleId instanceof Map ? source.carsByVehicleId : new Map(),
    };
  }
  return buildSnapshotMaps(source, true);
}

function rawLatestResolvedCars(vehicle, reason = 'latest_raw', sourceVehicle = vehicle) {
  const sourceByIndex = new Map((sourceVehicle?.cars || []).map((c) => [c.index, c]));
  return (vehicle.cars || []).map((c) => {
    const src = sourceByIndex.get(c.index) || c;
    return {
      index: c.index,
      anchor1: [src.anchor1[0], src.anchor1[1], src.anchor1[2]],
      anchor2: [src.anchor2[0], src.anchor2[1], src.anchor2[2]],
      length: c.length,
      width: c.width,
      interpolated: false,
      snapped: true,
      reason,
    };
  });
}

function buildResolvedVehicleModel(latestVehicle, resolvedCars, opts = {}) {
  const model = buildVehicleRenderable(latestVehicle, resolvedCars, opts);
  if (!model) return null;
  const snappedCars = resolvedCars.filter((c) => c.snapped).length;
  return {
    ...model,
    renderedAt: opts.renderedAt ?? null,
    interpolation: {
      alpha: opts.alpha ?? 1,
      clamped: opts.clamped ?? null,
      segment: opts.segment || null,
      snapped: snappedCars === resolvedCars.length,
      reason: opts.reason || (resolvedCars.some((c) => c.interpolated) ? 'interpolated' : 'latest'),
      cars: resolvedCars.map((c) => ({
        index: c.index,
        interpolated: c.interpolated,
        snapped: c.snapped,
        reason: c.reason,
      })),
    },
  };
}

/**
 * Render at a selected adjacent snapshot segment (V-R01). Presence and car index sets come from
 * the latest snapshot only; the selected pair (which may be older than latest when rendering
 * 1500 ms behind with 3 stored generations) provides the two interpolation endpoints.
 */
function interpolateDisplayVehicles(latestSnapshot, pairPrev, pairNext, alpha, opts = {}) {
  if (!latestSnapshot) return { alpha: 1, vehicles: [] };
  const a = Math.max(0, Math.min(1, Number.isFinite(alpha) ? alpha : 1));
  const latestMaps = mapsFor(opts.latestMaps || latestSnapshot);
  const prevMaps = pairPrev ? mapsFor(opts.prevMaps || pairPrev) : null;
  const nextMaps = pairNext ? mapsFor(opts.nextMaps || pairNext) : null;
  const vehicles = [];
  const latestList = latestSnapshot.vehicles || [];
  for (let vi = 0; vi < latestList.length; vi++) {
    const latestVehicle = latestList[vi];
    const prevVehicle = prevMaps ? (prevMaps.byId.get(latestVehicle.id) || null) : null;
    const nextVehicle = nextMaps ? (nextMaps.byId.get(latestVehicle.id) || null) : null;
    const baseOpts = {
      ...opts,
      sessionId: opts.sessionId ?? latestSnapshot.sessionId,
      sequence: opts.sequence ?? latestSnapshot.sequence,
      partial: opts.partial ?? latestSnapshot.partial,
      capturedAt: opts.capturedAt ?? latestSnapshot.capturedAt,
      renderedAt: opts.renderedAt ?? null,
      alpha: a,
    };
    if (!prevVehicle || !nextVehicle || !pairPrev || !pairNext) {
      // Newly appearing vehicles should hold the next generation's raw position while
      // their first segment is still outside the render-time window; this keeps the
      // eventual transition into interpolation continuous instead of starting ahead at
      // the latest (future) snapshot and snapping backward later.
      const rawSource = (!pairPrev || !pairNext)
        ? latestVehicle
        : ((!prevVehicle && nextVehicle && nextVehicle.routeId === latestVehicle.routeId) ? nextVehicle : latestVehicle);
      const rawCars = rawLatestResolvedCars(latestVehicle, !pairPrev || !pairNext ? 'single_generation' : 'missing_vehicle', rawSource);
      const model = buildResolvedVehicleModel(latestVehicle, rawCars, {
        ...baseOpts,
        alpha: 1,
        clamped: opts.clamped ?? null,
        segment: opts.segment || null,
        reason: !pairPrev || !pairNext ? 'single_generation' : 'missing_vehicle',
        renderedAt: opts.renderedAt ?? null,
      });
      if (model) vehicles.push(model);
      continue;
    }
    const routeUnchanged = prevVehicle.routeId === nextVehicle.routeId
      && nextVehicle.routeId === latestVehicle.routeId;
    const prevEntryTs = pairPrev.capturedAt ?? prevVehicle.capturedAt;
    const nextEntryTs = pairNext.capturedAt ?? nextVehicle.capturedAt;
    let resolvedPair = routeUnchanged
      ? resolveCarInterpolation(
          { ...prevVehicle, capturedAt: prevEntryTs },
          { ...nextVehicle, capturedAt: nextEntryTs },
          a,
          {
            ...opts,
            prevCarsMap: prevMaps.carsById.get(latestVehicle.id) || null,
            prevCapturedAt: prevEntryTs,
            nextCapturedAt: nextEntryTs,
          }
        )
      : null;
    if (!routeUnchanged || (resolvedPair && resolvedPair.snapped)) {
      const reason = !routeUnchanged ? 'route_change' : resolvedPair.reason;
      // Snap to the selected segment's next endpoint, not a future latest snapshot.
      // This keeps the snap aligned with renderTime and avoids jumping ahead by the
      // interpolation delay and then moving backward when the segment advances.
      const snapSource = (nextVehicle && nextVehicle.routeId === latestVehicle.routeId) ? nextVehicle : latestVehicle;
      const rawCars = rawLatestResolvedCars(latestVehicle, reason, snapSource);
      const model = buildResolvedVehicleModel(latestVehicle, rawCars, {
        ...baseOpts,
        alpha: 1,
        clamped: opts.clamped ?? null,
        segment: opts.segment || null,
        reason,
      });
      if (model) vehicles.push(model);
      continue;
    }
    const byIndex = new Map(resolvedPair.cars.map((c) => [c.index, c]));
    const latestCars = [];
    for (const lc of latestVehicle.cars || []) {
      const match = byIndex.get(lc.index);
      if (match && !match.snapped) {
        latestCars.push({
          index: lc.index,
          anchor1: match.anchor1,
          anchor2: match.anchor2,
          length: lc.length,
          width: lc.width,
          interpolated: match.interpolated,
          snapped: false,
          reason: match.reason,
        });
      } else {
        latestCars.push({
          index: lc.index,
          anchor1: [lc.anchor1[0], lc.anchor1[1], lc.anchor1[2]],
          anchor2: [lc.anchor2[0], lc.anchor2[1], lc.anchor2[2]],
          length: lc.length,
          width: lc.width,
          interpolated: false,
          snapped: true,
          reason: match ? match.reason : 'missing_in_segment',
        });
      }
    }
    const model = buildResolvedVehicleModel(latestVehicle, latestCars, {
      ...baseOpts,
      alpha: a,
      clamped: opts.clamped ?? null,
      segment: {
        fromCapturedAt: prevEntryTs,
        toCapturedAt: nextEntryTs,
        fromSequence: pairPrev.sequence ?? null,
        toSequence: pairNext.sequence ?? null,
      },
      reason: resolvedPair.reason,
    });
    if (model) vehicles.push(model);
  }
  return { alpha: a, vehicles };
}

export function interpolateSnapshotPair(prevSnapshot, nextSnapshot, alpha, opts = {}) {
  const prevMaps = buildSnapshotMaps(prevSnapshot, true);
  const nextMaps = buildSnapshotMaps(nextSnapshot, false);
  return interpolateDisplayVehicles(nextSnapshot, prevSnapshot, nextSnapshot, alpha, {
    ...opts,
    prevMaps,
    nextMaps,
    latestMaps: nextMaps,
  });
}

export function interpolateVehicleDisplaySet({ latestSnapshot, prevSnapshot, nextSnapshot, alpha, opts = {} }) {
  return interpolateDisplayVehicles(latestSnapshot, prevSnapshot, nextSnapshot, alpha, opts);
}

function segmentsAllFinite(segments) {
  if (!Array.isArray(segments) || segments.length === 0) return false;
  for (const s of segments) {
    if (!s || !Number.isFinite(s.x1) || !Number.isFinite(s.y1) || !Number.isFinite(s.z1)
      || !Number.isFinite(s.x2) || !Number.isFinite(s.y2) || !Number.isFinite(s.z2)) return false;
  }
  return true;
}

/** Arithmetic mean of valid car-body endpoints' centers (same definition for real and estimate). */
export function computeTrainBodyCenterFromSegments(segments) {
  if (!Array.isArray(segments) || segments.length === 0) return null;
  let sx = 0, sy = 0, sz = 0;
  let count = 0;
  for (const s of segments) {
    if (!s || !Number.isFinite(s.x1) || !Number.isFinite(s.y1) || !Number.isFinite(s.z1)
      || !Number.isFinite(s.x2) || !Number.isFinite(s.y2) || !Number.isFinite(s.z2)) continue;
    sx += (s.x1 + s.x2) * 0.5;
    sy += (s.y1 + s.y2) * 0.5;
    sz += (s.z1 + s.z2) * 0.5;
    count++;
  }
  if (count === 0) return null;
  return { x: sx / count, y: sy / count, z: sz / count, count };
}

export const computeTrainBodyCenter = computeTrainBodyCenterFromSegments;

function carIndexConsistent(realSegs, estimateSegs) {
  if (realSegs.length !== estimateSegs.length) return false;
  const rIdx = realSegs.map((s) => s?.index);
  const eIdx = estimateSegs.map((s) => s?.index);
  const rHas = rIdx.every((i) => Number.isInteger(i));
  const eHas = eIdx.every((i) => Number.isInteger(i));
  if (!rHas || !eHas) return true; // both counts already matched; legacy synthetic segments may omit indexes
  const rs = rIdx.slice().sort((a, b) => a - b);
  const es = eIdx.slice().sort((a, b) => a - b);
  for (let i = 0; i < rs.length; i++) if (rs[i] !== es[i]) return false;
  return true;
}

/**
 * V-R02 pure comparison input check for simultaneous real (raw latest snapshot) and estimate
 * (re-evaluated at the same capturedAt) train models.
 */
export function evaluateVehicleEstimateComparison({ partial = false, realTrain, estimateTrain } = {}) {
  if (partial) return { included: false, reason: 'partial_snapshot' };
  if (!realTrain || !estimateTrain) return { included: false, reason: 'out_of_range' };
  if (estimateTrain.uidAmbiguous) return { included: false, reason: 'ambiguous_uid' };
  if (!segmentsAllFinite(realTrain.carSegs) || !segmentsAllFinite(estimateTrain.carSegs)) {
    return { included: false, reason: 'invalid_coords' };
  }
  const realCenter = computeTrainBodyCenterFromSegments(realTrain.carSegs);
  const estimateCenter = computeTrainBodyCenterFromSegments(estimateTrain.carSegs);
  if (!realCenter || !estimateCenter) return { included: false, reason: 'invalid_coords' };
  if (!carIndexConsistent(realTrain.carSegs, estimateTrain.carSegs)) {
    return { included: false, reason: 'consist_mismatch', realCenter, estimateCenter };
  }
  const vehicleSpeedKmh = Number(realTrain.speedKmh ?? 0);
  const estimateSpeedKmh = Number(estimateTrain.speedKmh ?? 0);
  if (!Number.isFinite(vehicleSpeedKmh) || !Number.isFinite(estimateSpeedKmh)) {
    return { included: false, reason: 'invalid_coords', realCenter, estimateCenter };
  }
  const dx = estimateCenter.x - realCenter.x;
  const dy = estimateCenter.y - realCenter.y;
  const dz = estimateCenter.z - realCenter.z;
  return {
    included: true,
    reason: null,
    realCenter,
    estimateCenter,
    vehiclePosition: realCenter,
    estimatePosition: estimateCenter,
    distance3d: Math.hypot(dx, dy, dz),
    horizontalDistance: Math.hypot(dx, dz),
    yDiff: dy,
    speedDiffKmh: vehicleSpeedKmh - estimateSpeedKmh,
  };
}

/**
 * V-R09: whether the diagnostic overlay still represents the current real snapshot.
 * A previous snapshot may stay displayed only while it is fresh (< 2 s) and polling has not
 * stopped for auth/disabled reasons. Historical statistics live elsewhere and are preserved.
 */
export function evaluateDiagnosticOverlayAvailability({ enabled = true, state, nowPerf } = {}) {
  if (!enabled) return { current: false, reason: 'diagnostics_off' };
  if (!state || typeof state.getLatestEntry !== 'function') {
    return { current: false, reason: 'no_state' };
  }
  if (state.authExpired) return { current: false, reason: 'auth_expired' };
  if (state.disabled) return { current: false, reason: 'disabled' };
  const latest = state.getLatestEntry();
  if (!latest) return { current: false, reason: 'no_snapshot' };
  if (!state.isFresh(nowPerf)) return { current: false, reason: 'stale' };
  return {
    current: true,
    reason: 'current',
    sessionId: latest.sessionId,
    sequence: latest.sequence,
    capturedAt: latest.capturedAt,
    partial: Boolean(latest.partial),
  };
}

/**
 * Pure source-selection table (Section 8). Vehicle source always wins as one whole unit;
 * partial snapshots never mix estimate trains into missing slots.
 */
export function selectVehicleSource(input) {
  const {
    vehicleFresh = false,
    latestPartial = false,
    authExpired = false,
    liveAvailable = false,
    liveFresh = false,
  } = input || {};
  if (authExpired) {
    return {
      source: 'none',
      status: 'auth_expired',
      badgeLabel: VEHICLE_BADGE_LABELS.none,
      partial: false,
    };
  }
  if (vehicleFresh) {
    return {
      source: 'vehicle',
      status: latestPartial ? 'vehicle_partial' : 'vehicle',
      badgeLabel: latestPartial ? VEHICLE_BADGE_LABELS.vehiclePartial : VEHICLE_BADGE_LABELS.vehicle,
      partial: latestPartial,
    };
  }
  if (liveAvailable && liveFresh) {
    return {
      source: 'estimate',
      status: 'estimate',
      badgeLabel: VEHICLE_BADGE_LABELS.estimate,
      partial: false,
    };
  }
  return {
    source: 'none',
    status: 'none',
    badgeLabel: VEHICLE_BADGE_LABELS.none,
    partial: false,
  };
}

export function parseVehicleAgeHeaderMs(raw) {
  if (typeof raw !== 'string') return null;
  if (!/^(0|[1-9]\d*)$/.test(raw)) return null;
  const n = Number(raw);
  return Number.isSafeInteger(n) && n >= 0 ? n : null;
}

function normalizeAgeMeta(raw) {
  if (typeof raw === 'string') return parseVehicleAgeHeaderMs(raw);
  if (typeof raw === 'number' && Number.isSafeInteger(raw) && raw >= 0) return raw;
  return null;
}

export function computeVehicleRetryDelayMs(failureCount, random = Math.random) {
  const n = Math.max(1, Math.floor(Number(failureCount) || 1));
  const schedule = [1000, 2000, 4000, 8000, 15000];
  const base = schedule[Math.min(schedule.length - 1, n - 1)];
  const rnd = Math.max(0, Math.min(1, Number(random()) || 0));
  const jitter = base * 0.25 * rnd;
  return Math.min(VEHICLE_RETRY_MAX_MS, Math.round(base + jitter));
}

function makeEntry(snapshot, meta, sessionEpoch) {
  const { byId: vehiclesById, carsById: carsByVehicleId } = buildSnapshotMaps(snapshot);
  return {
    snapshot,
    sessionId: snapshot.sessionId,
    dimension: snapshot.dimension,
    sequence: snapshot.sequence,
    capturedAt: snapshot.capturedAt,
    partial: snapshot.partial,
    receivedPerf: meta.nowPerf,
    ageHeaderMs: meta.ageMs,
    rttMs: meta.rttMs,
    baseAgeMs: meta.ageMs + meta.rttMs,
    sessionEpoch,
    vehiclesById,
    carsByVehicleId,
  };
}

export class VehicleSyncState {
  constructor(opts = {}) {
    this.dimension = opts.dimension || VEHICLE_DIMENSION;
    this.maxAgeMs = Math.min(VEHICLE_MAX_SNAPSHOT_AGE_MS, opts.maxAgeMs ?? VEHICLE_MAX_SNAPSHOT_AGE_MS);
    this.interpolationDelayMs = opts.interpolationDelayMs ?? VEHICLE_INTERPOLATION_DELAY_MS;
    this.interpolationGapMs = opts.interpolationGapMs ?? VEHICLE_INTERPOLATION_GAP_MS;
    this.idleResetMs = opts.idleResetMs ?? VEHICLE_IDLE_INTERPOLATION_RESET_MS;
    this.maxBytes = opts.maxBytes ?? VEHICLE_MAX_JSON_BYTES;
    this._nowPerf = opts.nowPerf || (() => performance.now());
    this._entries = []; // max 3, chronological
    this._currentSessionId = null;
    this._supersededSessions = new Set();
    this._lastSequence = -1;
    this._sessionEpoch = 0;
    this._requestGeneration = 0;
    this._disabled = false;
    this._authExpired = false;
    this._fetchState = 'idle';
    this._lastError = null;
    this._lastSuccessPerf = null;
    this._pausedAtPerf = null;
    this._lastPayloadBytes = null;
    this._lastRttMs = null;
    this._lastAgeHeaderMs = null;
    this._lastSessionChangedPerf = null;
    this._interpolationResetReason = null;
    this._sequenceGaps = 0;
    this._interpolationClamps = { beforeOldest: 0, afterLatest: 0, total: 0 };
    this._renderClockMaxCorrectionRate = Math.max(0.01, Math.min(0.9, opts.renderClockCorrectionRate ?? 0.25));
    this._renderClock = { initialized: false, perf: 0, upstreamMs: 0, correctionMs: 0 };
  }

  beginRequest() {
    this._requestGeneration++;
    return this._requestGeneration;
  }

  cancelPending() {
    this._requestGeneration++;
  }

  getRequestGeneration() {
    return this._requestGeneration;
  }

  getSessionEpoch() {
    return this._sessionEpoch;
  }

  getSessionId() {
    return this._currentSessionId;
  }

  get disabled() {
    return this._disabled;
  }

  get authExpired() {
    return this._authExpired;
  }

  get fetchState() {
    return this._fetchState;
  }

  get lastError() {
    return this._lastError;
  }

  markError(code, meta = {}) {
    const nowPerf = Number.isFinite(meta.nowPerf) ? meta.nowPerf : this._nowPerf();
    this._lastError = {
      code: String(code || 'VEHICLES_UNKNOWN_ERROR'),
      status: meta.status ?? null,
      category: meta.category || null,
      atPerf: nowPerf,
      detail: meta.detail || null,
    };
    this._fetchState = 'error';
    this._lastFetchFailedAtPerf = nowPerf;
  }

  markAuthExpired(meta = {}) {
    const code = meta.code || 'VEHICLES_UNAUTHORIZED';
    this._authExpired = true;
    this._fetchState = 'auth_expired';
    this._lastError = {
      code,
      status: 401,
      category: 'auth_expired',
      atPerf: meta.nowPerf ?? this._nowPerf(),
      detail: null,
    };
  }

  markDisabled(meta = {}) {
    const code = meta.code || VEHICLE_DISABLED_CODE;
    this._disabled = true;
    this._fetchState = 'disabled';
    this._lastError = {
      code,
      status: 404,
      category: 'disabled',
      atPerf: meta.nowPerf ?? this._nowPerf(),
      detail: null,
    };
  }

  markTransportSuccess(meta = {}) {
    this._fetchState = 'ok';
    this._lastError = null;
    this._lastSuccessPerf = meta.nowPerf ?? this._nowPerf();
  }

  /**
   * Apply a raw HTTP response payload (object or JSON text) with relay age/RTT metadata.
   * `ageMs` is the Worker-adjusted X-Vehicle-Age-Ms header; RTT is added conservatively.
   */
  ingest(input, meta = {}) {
    return this.applySnapshot(input, meta);
  }

  applySnapshot(input, meta = {}) {
    if (meta.requestGeneration !== undefined && meta.requestGeneration !== this._requestGeneration) {
      return { accepted: false, reason: 'stale_generation', error: null };
    }
    const nowPerf = Number.isFinite(meta.nowPerf)
      ? meta.nowPerf
      : (Number.isFinite(meta.receivedPerf) ? meta.receivedPerf : this._nowPerf());
    if (this._disabled || this._authExpired) {
      return { accepted: false, reason: this._authExpired ? 'auth_expired' : 'disabled', error: null };
    }

    let validation;
    if (typeof input === 'string') {
      const maxBytes = meta.maxBytes ?? this.maxBytes;
      const byteLen = Number.isFinite(meta.byteLength) ? meta.byteLength : utf8ByteLength(input);
      if (byteLen > maxBytes) {
        validation = { valid: false, error: 'payload_too_large', snapshot: null };
      } else {
        try {
          const parsed = JSON.parse(input);
          validation = validateVehicleSnapshot(parsed, { dimension: this.dimension });
        } catch {
          validation = { valid: false, error: 'invalid_json', snapshot: null };
        }
      }
    } else {
      validation = validateVehicleSnapshot(input, { dimension: this.dimension });
    }
    if (!validation.valid) {
      const code = `VEHICLES_${String(validation.error || 'INVALID_RESPONSE').toUpperCase()}`;
      this.markError(code, { nowPerf, detail: validation.error });
      return { accepted: false, reason: 'invalid', error: code, validationError: validation.error };
    }

    const rawAgeHeader = meta.ageMs !== undefined ? meta.ageMs
      : (meta.relayAgeMs !== undefined ? meta.relayAgeMs : meta.vehicleAgeMs);
    const ageHeader = normalizeAgeMeta(rawAgeHeader);
    if (ageHeader === null) {
      this.markError('VEHICLES_INVALID_AGE_HEADER', { nowPerf, detail: 'bad_age_header' });
      return { accepted: false, reason: 'invalid_age_header', error: 'VEHICLES_INVALID_AGE_HEADER' };
    }
    const rawRtt = meta.rttMs !== undefined ? meta.rttMs : meta.roundTripMs;
    let rttMs = rawRtt === undefined ? 0 : Number(rawRtt);
    if (!isFiniteNumber(rttMs) || rttMs < 0) {
      this.markError('VEHICLES_INVALID_RTT', { nowPerf, detail: 'bad_rtt' });
      return { accepted: false, reason: 'invalid_rtt', error: 'VEHICLES_INVALID_RTT' };
    }
    if (!Number.isFinite(nowPerf)) {
      this.markError('VEHICLES_INVALID_CLOCK', { nowPerf: 0, detail: 'bad_clock' });
      return { accepted: false, reason: 'invalid_clock', error: 'VEHICLES_INVALID_CLOCK' };
    }
    // Freshness ceiling is enforced before mutating session/sequence/history. A stale response
    // must never overwrite a still-fresh generation or mask an expired one as recovery.
    if (ageHeader + rttMs > this.maxAgeMs) {
      this.markError('VEHICLES_STALE', { nowPerf, detail: 'stale_snapshot' });
      return {
        accepted: false,
        reason: 'stale_snapshot',
        error: 'VEHICLES_STALE',
        ageMs: ageHeader + rttMs,
      };
    }

    const snapshot = validation.snapshot;
    let sessionChanged = false;

    if (this._currentSessionId && snapshot.sessionId !== this._currentSessionId) {
      if (this._supersededSessions.has(snapshot.sessionId)) {
        this.markTransportSuccess({ nowPerf });
        return { accepted: false, reason: 'stale_session', error: null };
      }
      this._supersededSessions.add(this._currentSessionId);
      if (this._supersededSessions.size > 16) {
        const oldest = this._supersededSessions.values().next().value;
        this._supersededSessions.delete(oldest);
      }
      sessionChanged = true;
      this._entries = [];
      this._lastSequence = -1;
      this._sessionEpoch++;
      this._lastSessionChangedPerf = nowPerf;
      this._currentSessionId = snapshot.sessionId;
      this._interpolationResetReason = 'session_change';
    } else if (!this._currentSessionId) {
      this._currentSessionId = snapshot.sessionId;
    }

    if (snapshot.sessionId === this._currentSessionId) {
      if (this._lastSequence >= 0 && snapshot.sequence < this._lastSequence) {
        this.markTransportSuccess({ nowPerf });
        return { accepted: false, reason: 'stale_sequence', error: null };
      }
      if (this._lastSequence >= 0 && snapshot.sequence === this._lastSequence) {
        // Re-received generation: never reset freshness or interpolation anchor times.
        this.markTransportSuccess({ nowPerf });
        return { accepted: false, duplicate: true, reason: 'duplicate_sequence', error: null };
      }
      if (this._lastSequence >= 0 && snapshot.sequence > this._lastSequence + 1) {
        this._sequenceGaps += snapshot.sequence - this._lastSequence - 1;
      }
      this._lastSequence = snapshot.sequence;
    }

    const entry = makeEntry(snapshot, { nowPerf, ageMs: ageHeader, rttMs }, this._sessionEpoch);
    let interpolationReset = false;
    let interpolationResetReason = null;

    const latest = this._entries[this._entries.length - 1] || null;
    if (!sessionChanged && latest && latest.sessionId === snapshot.sessionId) {
      const dtCapture = snapshot.capturedAt - latest.capturedAt;
      if (dtCapture < 0) {
        interpolationReset = true;
        interpolationResetReason = 'captured_at_regression';
      } else if (dtCapture === 0) {
        interpolationReset = true;
        interpolationResetReason = 'captured_at_unchanged';
      } else if (dtCapture > this.interpolationGapMs) {
        interpolationReset = true;
        interpolationResetReason = 'capture_gap';
      }
      if (interpolationReset) {
        this._entries = [entry];
      } else {
        this._entries.push(entry);
        while (this._entries.length > VEHICLE_MAX_HISTORY) this._entries.shift();
      }
    } else {
      if (sessionChanged) {
        interpolationReset = true;
        interpolationResetReason = 'session_change';
      }
      this._entries = [entry];
    }
    if (interpolationReset) this._interpolationResetReason = interpolationResetReason;
    this._updateRenderClock(entry, nowPerf, Boolean(sessionChanged || interpolationReset || this._entries.length === 1));

    this._fetchState = 'ok';
    this._lastError = null;
    this._lastSuccessPerf = nowPerf;
    this._lastPayloadBytes = meta.payloadBytes ?? meta.byteLength ?? null;
    this._lastRttMs = rttMs;
    this._lastAgeHeaderMs = ageHeader;

    return {
      accepted: true,
      reason: 'accepted',
      error: null,
      sessionChanged,
      interpolationReset,
      interpolationResetReason,
      entry,
      ageMs: entry.baseAgeMs,
      ageAtNowMs: this.getEntryAgeMs(entry, nowPerf),
    };
  }

  getLatestEntry() {
    return this._entries.length > 0 ? this._entries[this._entries.length - 1] : null;
  }

  getPreviousEntry() {
    return this._entries.length > 1 ? this._entries[this._entries.length - 2] : null;
  }

  getEntries() {
    return this._entries.slice();
  }

  getEntryAgeMs(entry, nowPerf) {
    if (!entry) return Infinity;
    return entry.baseAgeMs + Math.max(0, nowPerf - entry.receivedPerf);
  }

  getAgeMs(nowPerf) {
    const latest = this.getLatestEntry();
    if (!latest) return Infinity;
    return this.getEntryAgeMs(latest, nowPerf);
  }

  isFresh(nowPerf) {
    if (this._authExpired || this._disabled) return false;
    const latest = this.getLatestEntry();
    if (!latest) return false;
    const age = this.getEntryAgeMs(latest, nowPerf);
    return Number.isFinite(age) && age <= this.maxAgeMs;
  }

  isLoading() {
    return Boolean(this._lastError) && !this._disabled && !this._authExpired;
  }

  getSource(nowPerf, opts = {}) {
    const latest = this.getLatestEntry();
    return selectVehicleSource({
      vehicleFresh: this.isFresh(nowPerf),
      latestPartial: Boolean(latest?.partial),
      authExpired: this._authExpired,
      liveAvailable: Boolean(opts.liveAvailable),
      liveFresh: Boolean(opts.liveFresh),
    });
  }

  /**
   * Advance the continuous render clock. Freshness still uses the conservative
   * ageHeader + RTT value on entries; only the render timeline is smoothed so
   * varying network delay does not jump positions at snapshot boundaries.
   */
  _advanceRenderClock(nowPerf) {
    const clock = this._renderClock;
    if (!clock.initialized) return null;
    if (!Number.isFinite(nowPerf)) return clock.upstreamMs;
    const elapsed = nowPerf - clock.perf;
    if (elapsed <= 0) return clock.upstreamMs;
    let advance = elapsed;
    const remaining = clock.correctionMs || 0;
    if (remaining !== 0) {
      const maxAdjust = elapsed * this._renderClockMaxCorrectionRate;
      if (remaining > 0) {
        const adjust = Math.min(remaining, maxAdjust);
        advance += adjust;
        clock.correctionMs = remaining - adjust;
      } else {
        const adjust = Math.min(-remaining, maxAdjust);
        advance -= adjust;
        clock.correctionMs = remaining + adjust;
      }
    }
    clock.upstreamMs += advance;
    clock.perf = nowPerf;
    return clock.upstreamMs;
  }

  _updateRenderClock(entry, nowPerf, reset) {
    const naiveUpstream = entry.capturedAt + entry.baseAgeMs;
    if (!Number.isFinite(naiveUpstream)) return;
    const clock = this._renderClock;
    if (reset || !clock.initialized) {
      this._renderClock = { initialized: true, perf: nowPerf, upstreamMs: naiveUpstream, correctionMs: 0 };
      return;
    }
    const current = this._advanceRenderClock(nowPerf);
    if (!Number.isFinite(current)) {
      this._renderClock = { initialized: true, perf: nowPerf, upstreamMs: naiveUpstream, correctionMs: 0 };
      return;
    }
    const error = naiveUpstream - current;
    clock.correctionMs = Number.isFinite(error) ? error : 0;
    clock.perf = nowPerf;
  }

  /** Upstream time mapped from a continuous monotonic render clock; wall clock is never consulted. */
  getEstimatedUpstreamTimeMs(nowPerf) {
    const latest = this.getLatestEntry();
    if (!latest) return null;
    return this._advanceRenderClock(nowPerf);
  }

  getRenderTimeMs(nowPerf) {
    const upstreamNow = this.getEstimatedUpstreamTimeMs(nowPerf);
    if (upstreamNow === null) return null;
    return upstreamNow - this.interpolationDelayMs;
  }

  getInterpolationState(nowPerf) {
    const entries = this._entries;
    const latest = entries.length > 0 ? entries[entries.length - 1] : null;
    if (!latest) {
      return { hasPair: false, alpha: 1, renderTimeMs: null, previous: null, next: null, latest: null, reason: 'no_snapshot' };
    }
    const renderTimeMs = this.getRenderTimeMs(nowPerf);
    if (entries.length < 2) {
      return { hasPair: false, alpha: 1, renderTimeMs, previous: null, next: null, latest, reason: 'single_generation' };
    }
    // Defensive: all retained entries must share a session and ascending capturedAt.
    const sameSession = entries.every((e) => e.sessionId === latest.sessionId);
    let ascending = true;
    for (let i = 1; i < entries.length; i++) {
      if (!(entries[i].capturedAt > entries[i - 1].capturedAt)) ascending = false;
    }
    if (!sameSession || !ascending) {
      return { hasPair: false, alpha: 1, renderTimeMs, previous: null, next: null, latest, reason: 'invalid_history' };
    }

    let prev;
    let next;
    let clamped = null;
    if (renderTimeMs <= entries[0].capturedAt) {
      prev = entries[0];
      next = entries[1];
      clamped = 'before_oldest';
      this._interpolationClamps.beforeOldest++;
      this._interpolationClamps.total++;
    } else if (renderTimeMs >= latest.capturedAt) {
      prev = entries[entries.length - 2];
      next = latest;
      clamped = 'after_latest';
      this._interpolationClamps.afterLatest++;
      this._interpolationClamps.total++;
    } else {
      for (let i = 0; i < entries.length - 1; i++) {
        if (renderTimeMs >= entries[i].capturedAt && renderTimeMs <= entries[i + 1].capturedAt) {
          prev = entries[i];
          next = entries[i + 1];
          break;
        }
      }
      if (!prev || !next) {
        prev = entries[entries.length - 2];
        next = latest;
        clamped = renderTimeMs < latest.capturedAt ? 'before_oldest' : 'after_latest';
        this._interpolationClamps.beforeOldest += clamped === 'before_oldest' ? 1 : 0;
        this._interpolationClamps.afterLatest += clamped === 'after_latest' ? 1 : 0;
        this._interpolationClamps.total++;
      }
    }
    const span = next.capturedAt - prev.capturedAt;
    if (!(span > 0)) {
      return { hasPair: false, alpha: 1, renderTimeMs, previous: prev, next, latest, reason: 'invalid_span' };
    }
    const rawAlpha = (renderTimeMs - prev.capturedAt) / span;
    const alpha = Math.max(0, Math.min(1, rawAlpha));
    return {
      hasPair: true,
      alpha,
      rawAlpha,
      clamped,
      beforePrevious: renderTimeMs < entries[0].capturedAt,
      afterLatest: renderTimeMs > latest.capturedAt,
      renderTimeMs,
      previous: prev,
      next,
      latest,
      segmentIndex: entries.indexOf(prev),
      reason: clamped || 'ok',
    };
  }

  getLatestRawVehicles(opts = {}) {
    const latest = this.getLatestEntry();
    if (!latest) return [];
    return interpolateDisplayVehicles(latest.snapshot, null, null, 1, {
      ...opts,
      latestMaps: latest,
      sessionId: latest.sessionId,
      sequence: latest.sequence,
      partial: latest.partial,
      capturedAt: latest.capturedAt,
      renderedAt: latest.capturedAt,
    }).vehicles;
  }

  getRenderableVehicles(nowPerf, opts = {}) {
    if (!this.isFresh(nowPerf)) return [];
    const latest = this.getLatestEntry();
    if (!latest) return [];
    const interp = this.getInterpolationState(nowPerf);
    if (interp.hasPair && interp.previous && interp.next) {
      return interpolateDisplayVehicles(latest.snapshot, interp.previous.snapshot, interp.next.snapshot, interp.alpha, {
        ...opts,
        latestMaps: latest,
        prevMaps: interp.previous,
        nextMaps: interp.next,
        sessionId: latest.sessionId,
        sequence: latest.sequence,
        partial: latest.partial,
        capturedAt: latest.capturedAt,
        renderedAt: interp.renderTimeMs,
        clamped: interp.clamped,
        interpolationGapMs: this.interpolationGapMs,
      }).vehicles;
    }
    return interpolateDisplayVehicles(latest.snapshot, null, null, 1, {
      ...opts,
      latestMaps: latest,
      sessionId: latest.sessionId,
      sequence: latest.sequence,
      partial: latest.partial,
      capturedAt: latest.capturedAt,
      renderedAt: interp.renderTimeMs,
    }).vehicles;
  }

  resetInterpolation() {
    this._entries = [];
    this._renderClock = { initialized: false, perf: 0, upstreamMs: 0, correctionMs: 0 };
    this._interpolationResetReason = 'manual_reset';
  }

  markInactive(nowPerf) {
    this._pausedAtPerf = nowPerf;
  }

  resumeFromInactive(nowPerf) {
    if (this._pausedAtPerf === null) return false;
    const idleMs = Math.max(0, nowPerf - this._pausedAtPerf);
    this._pausedAtPerf = null;
    if (idleMs > this.idleResetMs) {
      this.resetInterpolation();
      return true;
    }
    return false;
  }

  getMetrics() {
    const latest = this.getLatestEntry();
    return {
      sessionId: this._currentSessionId,
      sessionEpoch: this._sessionEpoch,
      sequence: latest?.sequence ?? null,
      capturedAt: latest?.capturedAt ?? null,
      partial: latest?.partial ?? null,
      ageHeaderMs: this._lastAgeHeaderMs,
      rttMs: this._lastRttMs,
      payloadBytes: this._lastPayloadBytes,
      sequenceGaps: this._sequenceGaps,
      interpolationResetReason: this._interpolationResetReason,
      entries: this._entries.length,
      interpolationClamps: { ...this._interpolationClamps },
      fetchState: this._fetchState,
      lastError: this._lastError,
    };
  }
}

function readChunkWithAbort(reader, signal) {
  if (!signal) return reader.read();
  if (signal.aborted) {
    const err = new Error('aborted');
    err.name = 'AbortError';
    return Promise.reject(err);
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      const err = new Error('aborted');
      err.name = 'AbortError';
      reject(err);
    };
    signal.addEventListener('abort', onAbort, { once: true });
    reader.read().then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (err) => {
        signal.removeEventListener('abort', onAbort);
        reject(err);
      }
    );
  });
}

async function readResponseBodyLimited(response, maxBytes, signal) {
  const headers = response?.headers;
  const contentLengthRaw = typeof headers?.get === 'function' ? headers.get('content-length') : null;
  if (contentLengthRaw !== null && contentLengthRaw !== undefined && contentLengthRaw !== '') {
    const cl = Number(contentLengthRaw);
    if (Number.isFinite(cl) && cl > maxBytes) {
      const err = new Error('payload_too_large');
      err.code = 'VEHICLES_PAYLOAD_TOO_LARGE';
      throw err;
    }
  }
  const decoder = new TextDecoder('utf-8', { fatal: false });
  if (!response?.body || typeof response.body.getReader !== 'function') {
    const ab = await response.arrayBuffer();
    if (ab.byteLength > maxBytes) {
      const err = new Error('payload_too_large');
      err.code = 'VEHICLES_PAYLOAD_TOO_LARGE';
      throw err;
    }
    return { text: decoder.decode(ab), bytes: ab.byteLength };
  }
  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await readChunkWithAbort(reader, signal);
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        try { await reader.cancel(); } catch { /* ignore */ }
        const err = new Error('payload_too_large');
        err.code = 'VEHICLES_PAYLOAD_TOO_LARGE';
        throw err;
      }
      chunks.push(value);
    }
  } catch (err) {
    try { await reader.cancel(); } catch { /* ignore */ }
    throw err;
  } finally {
    try { reader.releaseLock(); } catch { /* ignore */ }
  }
  let combined;
  if (chunks.length === 1) combined = chunks[0];
  else {
    combined = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      combined.set(chunk, offset);
      offset += chunk.byteLength;
    }
  }
  return { text: decoder.decode(combined), bytes: total };
}

function getResponseHeader(response, name) {
  const headers = response?.headers;
  if (!headers) return null;
  if (typeof headers.get === 'function') return headers.get(name);
  const lower = name.toLowerCase();
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() === lower) return headers[key];
  }
  return null;
}

/**
 * Serialized browser polling loop. One request is ever in flight; next run is scheduled only
 * after the previous completes. Hidden/inactive tabs abort in-flight requests and stop timers.
 */
export class VehiclePoller {
  constructor(opts = {}) {
    this.state = opts.state || new VehicleSyncState({
      nowPerf: opts.nowPerf,
      dimension: opts.dimension,
      maxAgeMs: opts.maxAgeMs,
      interpolationDelayMs: opts.interpolationDelayMs,
      maxBytes: opts.maxBytes,
    });
    this.url = opts.url || '/api/vehicles';
    this.fetchImpl = opts.fetchImpl || ((...args) => fetch(...args));
    this.nowPerf = opts.nowPerf || (() => performance.now());
    this.setTimer = opts.setTimer || ((fn, ms) => setTimeout(fn, ms));
    this.clearTimer = opts.clearTimer || ((id) => clearTimeout(id));
    this.random = opts.random || Math.random;
    this.timeoutMs = opts.timeoutMs ?? VEHICLE_FETCH_TIMEOUT_MS;
    this.intervalMs = opts.intervalMs ?? VEHICLE_POLL_INTERVAL_MS;
    this.maxBytes = opts.maxBytes ?? VEHICLE_MAX_JSON_BYTES;
    this.idleResetMs = opts.idleResetMs ?? VEHICLE_IDLE_INTERPOLATION_RESET_MS;
    this.onSnapshot = opts.onSnapshot || (() => {});
    this.onError = opts.onError || (() => {});
    this.onDisabled = opts.onDisabled || (() => {});
    this.onAuthExpired = opts.onAuthExpired || (() => {});
    this.onStateChange = opts.onStateChange || (() => {});

    this._running = false;
    this._active = false;
    this._timerId = null;
    this._inflight = null;
    this._requestGeneration = 0;
    this._failureCount = 0;
    this._pausedAtPerf = null;
    this._nextDelayMs = null;
    this._lastRequestCount = 0;
  }

  get requestCount() {
    return this._lastRequestCount;
  }

  start(active = true) {
    this._running = true;
    if (active) this.setActive(true);
  }

  stop() {
    this._running = false;
    this._active = false;
    this._abortInflight();
    this._clearScheduled();
    this.state.cancelPending();
    this._pausedAtPerf = this.nowPerf();
  }

  setActive(active) {
    const next = Boolean(active);
    if (next === this._active) {
      if (next && this._running && !this._inflight && this._timerId === null && !this.state.disabled && !this.state.authExpired) {
        this._scheduleImmediate();
      }
      return;
    }
    if (next) {
      const now = this.nowPerf();
      const pausedAt = this._pausedAtPerf;
      this._pausedAtPerf = null;
      if (pausedAt !== null && now - pausedAt > this.idleResetMs) {
        this.state.resetInterpolation();
      }
      this.state.resumeFromInactive(now);
      this._active = true;
      if (this._running && !this.state.disabled && !this.state.authExpired) {
        this._scheduleImmediate();
      }
    } else {
      this._active = false;
      this._pausedAtPerf = this.nowPerf();
      this.state.markInactive(this._pausedAtPerf);
      this._abortInflight();
      this._clearScheduled();
      this.state.cancelPending();
      this._requestGeneration++;
    }
  }

  refreshNow() {
    if (!this._running || !this._active) return;
    if (this.state.disabled || this.state.authExpired) return;
    if (this._inflight) return;
    this._clearScheduled();
    this._scheduleImmediate();
  }

  _scheduleImmediate() {
    this._clearScheduled();
    this._runRequest();
  }

  _clearScheduled() {
    if (this._timerId !== null) {
      this.clearTimer(this._timerId);
      this._timerId = null;
    }
  }

  _abortInflight() {
    const ctx = this._inflight;
    if (!ctx) return;
    ctx.abortedByLifecycle = true;
    if (ctx.timeoutId !== null) {
      this.clearTimer(ctx.timeoutId);
      ctx.timeoutId = null;
    }
    try { ctx.controller.abort(); } catch { /* ignore */ }
    this._inflight = null;
  }

  _schedule(delayMs) {
    if (!this._running || !this._active) return;
    this._clearScheduled();
    this._nextDelayMs = delayMs;
    const generation = this._requestGeneration;
    this._timerId = this.setTimer(() => {
      this._timerId = null;
      if (!this._running || !this._active) return;
      if (generation !== this._requestGeneration) return;
      this._runRequest();
    }, delayMs);
  }

  async _runRequest() {
    if (!this._running || !this._active || this._inflight) return;
    if (this.state.disabled || this.state.authExpired) return;
    const controller = new AbortController();
    const ctx = {
      controller,
      generation: ++this._requestGeneration,
      requestGeneration: this.state.beginRequest(),
      timeoutId: null,
      timedOut: false,
      abortedByLifecycle: false,
    };
    this._inflight = ctx;
    this._lastRequestCount++;
    this._nextDelayMs = null;

    const startPerf = this.nowPerf();
    if (this.timeoutMs > 0) {
      ctx.timeoutId = this.setTimer(() => {
        ctx.timedOut = true;
        try { controller.abort(); } catch { /* ignore */ }
      }, this.timeoutMs);
    }

    const isCurrent = () => this._inflight === ctx
      && this._running
      && this._active
      && ctx.generation === this._requestGeneration
      && !ctx.abortedByLifecycle;

    try {
      const res = await this.fetchImpl(this.url, {
        method: 'GET',
        headers: { Accept: 'application/json' },
        cache: 'no-store',
        redirect: 'error',
        signal: controller.signal,
      });
      if (!isCurrent()) return;

      const status = Number(res?.status || 0);
      if (status === 401) {
        this.state.markAuthExpired({ nowPerf: this.nowPerf() });
        this._clearAndStopForTerminal((ctx.timeoutId !== null) && this.clearTimer, ctx);
        this.onAuthExpired({ status });
        this.onStateChange();
        return;
      }

      if (!res?.ok) {
        let code = null;
        try {
          const body = await readResponseBodyLimited(res, 4096, controller.signal);
          const parsed = JSON.parse(body.text);
          if (typeof parsed?.error === 'string'
            && (parsed.error === VEHICLE_DISABLED_CODE || VEHICLE_KNOWN_ERROR_CODES.has(parsed.error))) {
            code = parsed.error;
          }
        } catch { /* ignore malformed/oversized error body */ }
        if (!isCurrent()) return;
        if (status === 404 && code === VEHICLE_DISABLED_CODE) {
          this.state.markDisabled({ nowPerf: this.nowPerf(), code });
          this._finish(ctx);
          this._clearScheduled();
          this.onDisabled({ code, status: 404 });
          this.onStateChange();
          return;
        }
        const errCode = status === 404
          ? 'VEHICLES_HTTP_404'
          : (code || `VEHICLES_HTTP_${status}`);
        const now = this.nowPerf();
        this._failureCount++;
        const delayMs = computeVehicleRetryDelayMs(this._failureCount, this.random);
        this.state.markError(errCode, { nowPerf: now, status });
        this.onError({ code: errCode, status, delayMs, failureCount: this._failureCount });
        this.onStateChange();
        this._finish(ctx);
        this._schedule(delayMs);
        return;
      }

      const ageRaw = getResponseHeader(res, 'X-Vehicle-Age-Ms');
      const ageHeaderMs = parseVehicleAgeHeaderMs(ageRaw);
      if (ageHeaderMs === null) {
        try { await res.body?.cancel?.(); } catch { /* ignore */ }
        if (!isCurrent()) return;
        const now = this.nowPerf();
        this._failureCount++;
        const delayMs = computeVehicleRetryDelayMs(this._failureCount, this.random);
        this.state.markError('VEHICLES_INVALID_AGE_HEADER', { nowPerf: now, status, detail: 'bad_age_header' });
        this.onError({ code: 'VEHICLES_INVALID_AGE_HEADER', status, delayMs, failureCount: this._failureCount });
        this.onStateChange();
        this._finish(ctx);
        this._schedule(delayMs);
        return;
      }
      const body = await readResponseBodyLimited(res, this.maxBytes, controller.signal);
      if (!isCurrent()) return;

      const endPerf = this.nowPerf();
      const rttMs = Math.max(0, endPerf - startPerf);
      const applied = this.state.applySnapshot(body.text, {
        ageMs: ageHeaderMs,
        rttMs,
        nowPerf: endPerf,
        requestGeneration: ctx.requestGeneration,
        byteLength: body.bytes,
        payloadBytes: body.bytes,
      });
      if (!isCurrent()) return;
      this._finish(ctx);

      if (!applied.accepted && applied.reason === 'invalid') {
        this._failureCount++;
        const delayMs = computeVehicleRetryDelayMs(this._failureCount, this.random);
        this.onError({
          code: applied.error || 'VEHICLES_INVALID_RESPONSE',
          status,
          delayMs,
          failureCount: this._failureCount,
          reason: applied.validationError || 'invalid',
        });
        this.onStateChange();
        this._schedule(delayMs);
        return;
      }
      if (!applied.accepted && (applied.reason === 'invalid_age_header' || applied.reason === 'invalid_rtt' || applied.reason === 'stale_snapshot')) {
        this._failureCount++;
        const delayMs = computeVehicleRetryDelayMs(this._failureCount, this.random);
        this.onError({ code: applied.error, status, delayMs, failureCount: this._failureCount, reason: applied.reason });
        this.onStateChange();
        this._schedule(delayMs);
        return;
      }
      if (!applied.accepted && applied.reason === 'stale_generation') {
        return;
      }

      // HTTP succeeded even when a duplicate/stale/older generation was ignored.
      this._failureCount = 0;
      this.onSnapshot({
        ...applied,
        status,
        ageHeaderMs,
        rttMs,
        payloadBytes: body.bytes,
        requestCount: this._lastRequestCount,
        sessionId: this.state.getSessionId(),
        sequence: applied.entry?.sequence ?? this.state.getLatestEntry()?.sequence ?? null,
        capturedAt: applied.entry?.capturedAt ?? this.state.getLatestEntry()?.capturedAt ?? null,
        partial: applied.entry?.partial ?? this.state.getLatestEntry()?.partial ?? false,
      });
      this.onStateChange();
      this._schedule(this.intervalMs);
    } catch (err) {
      if (!isCurrent() && !ctx.timedOut) return;
      if (ctx.abortedByLifecycle || !this._running || !this._active) return;
      this._finish(ctx);
      if (ctx.timedOut) {
        const now = this.nowPerf();
        this._failureCount++;
        const delayMs = computeVehicleRetryDelayMs(this._failureCount, this.random);
        this.state.markError('VEHICLES_TIMEOUT', { nowPerf: now, category: 'timeout' });
        this.onError({ code: 'VEHICLES_TIMEOUT', status: 0, delayMs, failureCount: this._failureCount });
        this.onStateChange();
        this._schedule(delayMs);
        return;
      }
      const code = err?.code && /^[A-Z0-9_]+$/.test(err.code)
        ? err.code
        : (err?.name === 'AbortError' ? 'VEHICLES_TIMEOUT' : 'VEHICLES_NETWORK_ERROR');
      const now = this.nowPerf();
      this._failureCount++;
      const delayMs = computeVehicleRetryDelayMs(this._failureCount, this.random);
      this.state.markError(code, { nowPerf: now });
      this.onError({ code, status: 0, delayMs, failureCount: this._failureCount });
      this.onStateChange();
      this._schedule(delayMs);
    } finally {
      if (ctx.timeoutId !== null) {
        this.clearTimer(ctx.timeoutId);
        ctx.timeoutId = null;
      }
      if (this._inflight === ctx) this._inflight = null;
    }
  }

  _finish(ctx) {
    if (ctx.timeoutId !== null) {
      this.clearTimer(ctx.timeoutId);
      ctx.timeoutId = null;
    }
    if (this._inflight === ctx) this._inflight = null;
  }

  _clearAndStopForTerminal(_unused, ctx) {
    this._finish(ctx);
    this._clearScheduled();
  }

  getStatus() {
    return {
      running: this._running,
      active: this._active,
      inflight: Boolean(this._inflight),
      failureCount: this._failureCount,
      nextDelayMs: this._nextDelayMs,
      requestCount: this._lastRequestCount,
      state: this.state.getMetrics(),
    };
  }
}

/** Fixed-capacity diagnostics aggregator (max 256 samples, no persistence/auto-upload). */
export class VehicleDiagnostics {
  constructor(opts = {}) {
    this.enabled = Boolean(opts.enabled);
    this.maxSamples = Math.max(1, Math.min(256, Number(opts.maxSamples) || 256));
    this.samples = [];
    this.acquisitionSamples = [];
    this.resourceSamples = [];
    this.unmatchedCount = 0;
    this.excludedReasons = {};
    this._sampleKeys = new Set();
    this._exclusionKeys = new Set();
  }

  setEnabled(v) {
    this.enabled = Boolean(v);
  }

  clear() {
    this.samples = [];
    this.acquisitionSamples = [];
    this.resourceSamples = [];
    this.unmatchedCount = 0;
    this.excludedReasons = {};
    this._sampleKeys.clear();
    this._exclusionKeys.clear();
  }

  _pushBounded(arr, value) {
    arr.push(value);
    if (arr.length > this.maxSamples) arr.shift();
  }

  recordAcquisition(sample) {
    if (!this.enabled) return;
    this._pushBounded(this.acquisitionSamples, {
      sequence: sample?.sequence ?? null,
      capturedAt: sample?.capturedAt ?? null,
      sequenceDelta: sample?.sequenceDelta ?? null,
      capturedAtDeltaMs: sample?.capturedAtDeltaMs ?? null,
      sequenceGap: sample?.sequenceGap ?? null,
      ageHeaderMs: sample?.ageHeaderMs ?? null,
      rttMs: sample?.rttMs ?? null,
      payloadBytes: sample?.payloadBytes ?? null,
      requestCount: sample?.requestCount ?? null,
    });
  }

  recordResource(sample) {
    if (!this.enabled) return;
    this._pushBounded(this.resourceSamples, {
      renderMs: sample?.renderMs ?? null,
      frameMs: sample?.frameMs ?? null,
      cpuMs: sample?.cpuMs ?? sample?.renderMs ?? null,
      heapBytes: sample?.heapBytes ?? null,
      requests: sample?.requests ?? null,
      payloadBytes: sample?.payloadBytes ?? null,
      upstreamMspt: sample?.upstreamMspt ?? null,
      upstreamGc: sample?.upstreamGc ?? null,
      timestampPerf: sample?.timestampPerf ?? null,
    });
  }

  recordComparison(sample) {
    if (!this.enabled) return false;
    if (!sample || sample.correspondence !== 'manual') return false;
    const key = sample.key || null;
    if (key) {
      if (this._sampleKeys.has(key)) return false;
      this._sampleKeys.add(key);
      if (this._sampleKeys.size > this.maxSamples * 4) {
        this._sampleKeys.delete(this._sampleKeys.values().next().value);
      }
    }
    const vp = sample.vehiclePosition;
    const ep = sample.estimatePosition;
    if (!vp || !ep) return false;
    const dx = ep.x - vp.x;
    const dy = ep.y - vp.y;
    const dz = ep.z - vp.z;
    const horizontalDistance = Math.hypot(dx, dz);
    const distance3d = Math.hypot(dx, dy, dz);
    const yDiff = ep.y - vp.y;
    const vehicleSpeedKmh = Number(sample.vehicleSpeedKmh ?? 0);
    const estimateSpeedKmh = Number(sample.estimateSpeedKmh ?? 0);
    this._pushBounded(this.samples, {
      key,
      capturedAt: sample.capturedAt ?? null,
      vehicleUid: sample.vehicleUid || null,
      estimateUid: sample.estimateUid || null,
      correspondence: 'manual',
      distance3d,
      horizontalDistance,
      yDiff,
      speedDiffKmh: vehicleSpeedKmh - estimateSpeedKmh,
      ambiguous: Boolean(sample.ambiguous),
      unmatched: false,
      timestampPerf: sample.timestampPerf ?? null,
    });
    return true;
  }

  recordExcluded(reason, count = 1, key = null) {
    if (!this.enabled) return false;
    const r = String(reason || 'unknown');
    if (key) {
      if (this._exclusionKeys.has(key)) return false;
      this._exclusionKeys.add(key);
      if (this._exclusionKeys.size > this.maxSamples * 8) {
        this._exclusionKeys.delete(this._exclusionKeys.values().next().value);
      }
    }
    const n = Math.max(0, Math.floor(Number(count) || 0));
    this.excludedReasons[r] = (this.excludedReasons[r] || 0) + n;
    if (r === 'unmatched') this.unmatchedCount += n;
    return true;
  }

  recordUnmatched(count = 1, key = null) {
    return this.recordExcluded('unmatched', count, key);
  }

  _stats(values) {
    if (!values.length) return { count: 0, median: null, p95: null, max: null };
    const sorted = values.filter(Number.isFinite).slice().sort((a, b) => a - b);
    if (!sorted.length) return { count: 0, median: null, p95: null, max: null };
    const pick = (q) => {
      const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(q * sorted.length) - 1));
      return sorted[idx];
    };
    return {
      count: sorted.length,
      median: pick(0.5),
      p95: pick(0.95),
      max: sorted[sorted.length - 1],
    };
  }

  getStats() {
    return {
      sampleCap: this.maxSamples,
      comparison: {
        count: this.samples.length,
        unmatched: this.unmatchedCount,
        distance3d: this._stats(this.samples.map((s) => s.distance3d)),
        horizontalDistance: this._stats(this.samples.map((s) => s.horizontalDistance)),
        yDiff: this._stats(this.samples.map((s) => s.yDiff)),
        speedDiffKmh: this._stats(this.samples.map((s) => s.speedDiffKmh)),
        manualCount: this.samples.filter((s) => s.correspondence === 'manual').length,
        autoCount: 0,
        autoMatchingEnabled: false,
        excluded: { ...this.excludedReasons },
        excludedTotal: Object.values(this.excludedReasons).reduce((a, b) => a + b, 0),
      },
      acquisition: {
        count: this.acquisitionSamples.length,
        latest: this.acquisitionSamples[this.acquisitionSamples.length - 1] || null,
      },
      resource: {
        count: this.resourceSamples.length,
        latest: this.resourceSamples[this.resourceSamples.length - 1] || null,
        renderMs: this._stats(this.resourceSamples.map((s) => s.renderMs)),
        cpuMs: this._stats(this.resourceSamples.map((s) => s.cpuMs)),
        heapBytes: this._stats(this.resourceSamples.map((s) => s.heapBytes)),
      },
    };
  }

  exportJson() {
    return JSON.stringify({
      exportedAt: new Date().toISOString(),
      stats: this.getStats(),
      samples: this.samples,
      acquisitionSamples: this.acquisitionSamples,
      resourceSamples: this.resourceSamples,
    });
  }
}

// Friendly aliases for external/programmatic consumers and Node tests.
export const validateVehiclePayload = validateVehicleSnapshot;
export const parseVehicleSnapshot = parseVehicleSnapshotText;
export const computeCarGeometry = buildCarGeometry;
export const interpolateVehicleSnapshotPair = interpolateSnapshotPair;
export const interpolateVehicles = interpolateSnapshotPair;
export const evaluateVehicleComparison = evaluateVehicleEstimateComparison;
export const VehicleSyncStore = VehicleSyncState;
export const VehiclePollingLoop = VehiclePoller;
