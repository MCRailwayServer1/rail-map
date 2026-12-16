/**
 * MTR Utilities External API v1 -> rail-map vehicle coordinate relay.
 *
 * - Direct HTTP only (`fetch` with connection reuse). Never shells out to Podman.
 * - Strict schema + signed 64-bit string vehicle ID validation; IDs are never numeric-converted.
 * - Single-flight coalescing (at most one in-flight upstream request), short success cache,
 *   conservative snapshot-age calculation (`X-Server-Time - capturedAt` + request elapsed +
 *   monotonic clock), 2 s display freshness ceiling, and lazy failure backoff (no timers).
 * - Errors expose only fixed machine codes; secrets and upstream bodies never leave this module.
 */

import { parsePublicRouteAllowlist } from './live_mtr.mjs';

export const LIVE_VEHICLES_DEFAULT_DIMENSION = 'minecraft:overworld';
export const LIVE_VEHICLES_DEFAULT_CACHE_MS = 250;
export const LIVE_VEHICLES_DEFAULT_TIMEOUT_MS = 1500;
export const LIVE_VEHICLES_DEFAULT_MAX_AGE_MS = 2000;
export const LIVE_VEHICLES_MAX_JSON_BYTES = 4 * 1024 * 1024;
export const LIVE_VEHICLES_MAX_FUTURE_SKEW_MS = 10_000;
export const LIVE_VEHICLES_CEILING_AGE_MS = 2000;
export const LIVE_VEHICLES_DEFAULT_VISIBILITY_TTL_MS = 60_000;

export const VEHICLE_ERROR_CODES = Object.freeze({
  DISABLED: 'VEHICLES_DISABLED',
  CONFIG_ERROR: 'VEHICLES_CONFIG_ERROR',
  STALE: 'VEHICLES_STALE',
  TIMEOUT: 'VEHICLES_TIMEOUT',
  UPSTREAM_UNAUTHORIZED: 'VEHICLES_UPSTREAM_UNAUTHORIZED',
  UPSTREAM_NOT_FOUND: 'VEHICLES_UPSTREAM_NOT_FOUND',
  UPSTREAM_HTTP_ERROR: 'VEHICLES_UPSTREAM_HTTP_ERROR',
  UPSTREAM_REDIRECT: 'VEHICLES_UPSTREAM_REDIRECT',
  NETWORK_ERROR: 'VEHICLES_NETWORK_ERROR',
  INVALID_JSON: 'VEHICLES_INVALID_JSON',
  SCHEMA_MISMATCH: 'VEHICLES_SCHEMA_MISMATCH',
  PAYLOAD_TOO_LARGE: 'VEHICLES_PAYLOAD_TOO_LARGE',
  CLOCK_INVALID: 'VEHICLES_CLOCK_INVALID',
  SEQUENCE_REGRESSION: 'VEHICLES_UPSTREAM_SEQUENCE_REGRESSION',
  UPSTREAM_INCONSISTENT: 'VEHICLES_UPSTREAM_INCONSISTENT',
  VISIBILITY_UNAVAILABLE: 'VEHICLES_VISIBILITY_UNAVAILABLE',
  VISIBILITY_CHANGED: 'VEHICLES_VISIBILITY_CHANGED',
});

const LONG_MIN = -(1n << 63n);
const LONG_MAX = (1n << 63n) - 1n;
const LONG_DECIMAL_RE = /^-?(0|[1-9]\d*)$/;
const ROUTE_ID_RE = /^[0-9a-fA-F]{16}$/;

function parseEnvMs(raw, fallback, { min = 0, max = Number.MAX_SAFE_INTEGER } = {}) {
  if (raw === undefined || raw === null || String(raw).trim() === '') return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.round(n)));
}

function normalizeOptionalBaseUrl(raw, label) {
  const text = String(raw || '').trim();
  if (!text) return { url: '', error: null };
  try {
    const parsed = new URL(text);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return { url: '', error: `invalid_protocol_${label}` };
    }
    if (parsed.username || parsed.password) {
      return { url: '', error: `credentials_in_url_not_allowed_${label}` };
    }
    if (parsed.search || parsed.hash) {
      return { url: '', error: `query_or_hash_not_allowed_${label}` };
    }
    return { url: parsed.href.replace(/\/+$/, ''), error: null };
  } catch {
    return { url: '', error: `invalid_url_${label}` };
  }
}

export function getLiveVehiclesConfig(env = process.env) {
  const rawUrl = String(env?.MTR_UTILITIES_API_URL || '').trim();
  const parsedUrl = normalizeOptionalBaseUrl(rawUrl, 'vehicles');
  const baseUrl = parsedUrl.url;
  let configError = rawUrl ? parsedUrl.error : null;
  const mtrBase = normalizeOptionalBaseUrl(env?.MTR_API_URL, 'mtr');
  const dimension = String(env?.LIVE_VEHICLES_DIMENSION || LIVE_VEHICLES_DEFAULT_DIMENSION).trim()
    || LIVE_VEHICLES_DEFAULT_DIMENSION;
  const rawVisibility = env?.LIVE_VEHICLES_VISIBILITY;
  const visibilityIsSet = rawVisibility !== undefined && rawVisibility !== null && rawVisibility !== '';
  const visibilityText = visibilityIsSet ? String(rawVisibility) : '';
  let visibility = 'public';
  let visibilityError = null;
  if (visibilityIsSet) {
    if (visibilityText === 'public' || visibilityText === 'all') visibility = visibilityText;
    else {
      visibility = null;
      visibilityError = 'invalid_visibility';
      configError = configError || visibilityError;
    }
  }
  const configuredMaxAge = parseEnvMs(env?.LIVE_VEHICLES_MAX_AGE_MS, LIVE_VEHICLES_CEILING_AGE_MS, { min: 1, max: 60_000 });
  return {
    enabled: Boolean(rawUrl && baseUrl && !configError),
    configured: Boolean(rawUrl),
    configError,
    visibilityError,
    baseUrl,
    mtrApiUrl: mtrBase.url,
    mtrApiConfigError: mtrBase.error,
    token: String(env?.MTR_UTILITIES_API_TOKEN || '').trim(),
    cacheTtlMs: parseEnvMs(env?.LIVE_VEHICLES_CACHE_MS, LIVE_VEHICLES_DEFAULT_CACHE_MS, { min: 0, max: 60_000 }),
    timeoutMs: parseEnvMs(env?.LIVE_VEHICLES_TIMEOUT_MS, LIVE_VEHICLES_DEFAULT_TIMEOUT_MS, { min: 1, max: 60_000 }),
    // Worker and browser enforce a hard 2000 ms ceiling; this config can only tighten it.
    maxAgeMs: Math.min(LIVE_VEHICLES_CEILING_AGE_MS, configuredMaxAge),
    maxBytes: parseEnvMs(env?.LIVE_VEHICLES_MAX_BYTES, LIVE_VEHICLES_MAX_JSON_BYTES, { min: 1, max: 64 * 1024 * 1024 }),
    visibility,
    visibilityTtlMs: parseEnvMs(env?.LIVE_VEHICLES_VISIBILITY_TTL_MS, LIVE_VEHICLES_DEFAULT_VISIBILITY_TTL_MS, { min: 0, max: LIVE_VEHICLES_DEFAULT_VISIBILITY_TTL_MS }),
    dimension,
  };
}

export function isValidJavaLongString(value) {
  if (typeof value !== 'string' || !LONG_DECIMAL_RE.test(value) || value === '-0') return false;
  try {
    const n = BigInt(value);
    return n >= LONG_MIN && n <= LONG_MAX;
  } catch {
    return false;
  }
}

export function isValidVehicleRouteId(routeId) {
  return routeId === null || (typeof routeId === 'string' && ROUTE_ID_RE.test(routeId));
}

function finiteNumber(v) {
  return typeof v === 'number' && Number.isFinite(v);
}

function validNullableString(v) {
  return v === null || typeof v === 'string';
}

function validAnchor(a) {
  return Array.isArray(a) && a.length === 3 && finiteNumber(a[0]) && finiteNumber(a[1]) && finiteNumber(a[2]);
}

/**
 * Validate a whole External API v1 vehicle snapshot. Returns a structured result so callers can
 * map validation failures to fixed error codes without ever accepting partially malformed payloads.
 */
export function validateVehicleSnapshot(data, opts = {}) {
  const dimension = opts.dimension || LIVE_VEHICLES_DEFAULT_DIMENSION;
  const errors = [];
  const fail = (code, detail) => {
    errors.push(detail || code);
    return {
      valid: false,
      ok: false,
      error: code,
      errors,
      snapshot: null,
    };
  };

  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    return fail('not_object', 'snapshot must be a JSON object');
  }
  if (data.schemaVersion !== 1) return fail('unsupported_schema', 'schemaVersion must be 1');
  if (typeof data.sessionId !== 'string' || data.sessionId.length === 0) {
    return fail('invalid_session_id', 'sessionId must be a non-empty string');
  }
  if (!Number.isSafeInteger(data.sequence) || data.sequence < 0) {
    return fail('invalid_sequence', 'sequence must be a non-negative safe integer');
  }
  if (!Number.isSafeInteger(data.capturedAt) || data.capturedAt <= 0) {
    return fail('invalid_captured_at', 'capturedAt must be a positive safe integer epoch ms');
  }
  if (typeof data.dimension !== 'string' || data.dimension !== dimension) {
    return fail('dimension_mismatch', `dimension must be ${dimension}`);
  }
  if (typeof data.partial !== 'boolean') return fail('invalid_partial', 'partial must be boolean');
  if (!Array.isArray(data.vehicles)) return fail('invalid_vehicles', 'vehicles must be an array');

  const seenIds = new Set();
  for (let vi = 0; vi < data.vehicles.length; vi++) {
    const v = data.vehicles[vi];
    const p = `vehicles[${vi}]`;
    if (!v || typeof v !== 'object' || Array.isArray(v)) return fail('invalid_vehicle', `${p} must be an object`);
    if (!isValidJavaLongString(v.id)) return fail('invalid_vehicle_id', `${p}.id must be a signed 64-bit decimal string`);
    if (seenIds.has(v.id)) return fail('duplicate_vehicle_id', `${p}.id duplicates another vehicle`);
    seenIds.add(v.id);
    if (!Object.prototype.hasOwnProperty.call(v, 'routeId') || !isValidVehicleRouteId(v.routeId)) {
      return fail('invalid_route_id', `${p}.routeId must be 16 hex chars or null`);
    }
    for (const key of ['routeName', 'routeNumber', 'destination', 'nextStation']) {
      if (!Object.prototype.hasOwnProperty.call(v, key) || !validNullableString(v[key])) {
        return fail('invalid_vehicle_field', `${p}.${key} must be a string or null`);
      }
    }
    if (!Object.prototype.hasOwnProperty.call(v, 'routeColor')) {
      return fail('invalid_route_color', `${p}.routeColor is required`);
    }
    if (v.routeColor !== null && (!Number.isInteger(v.routeColor) || v.routeColor < 0 || v.routeColor > 0xFFFFFF)) {
      return fail('invalid_route_color', `${p}.routeColor must be an RGB integer 0..16777215 or null`);
    }
    if (!finiteNumber(v.speedKmh) || v.speedKmh < 0) {
      return fail('invalid_speed', `${p}.speedKmh must be a finite non-negative number`);
    }
    if (v.deviationMillis !== null && !finiteNumber(v.deviationMillis)) {
      return fail('invalid_deviation', `${p}.deviationMillis must be a finite number or null`);
    }
    if (typeof v.scheduleAvailable !== 'boolean'
      || (v.realTimeSchedule !== null && typeof v.realTimeSchedule !== 'boolean')) {
      return fail('invalid_schedule_flags', `${p}.scheduleAvailable must be boolean and realTimeSchedule boolean or null`);
    }
    if (!Array.isArray(v.cars)) return fail('invalid_cars', `${p}.cars must be an array`);

    const seenCarIndexes = new Set();
    for (let ci = 0; ci < v.cars.length; ci++) {
      const c = v.cars[ci];
      const cp = `${p}.cars[${ci}]`;
      if (!c || typeof c !== 'object' || Array.isArray(c)) return fail('invalid_car', `${cp} must be an object`);
      if (!Number.isInteger(c.index) || c.index < 0) {
        return fail('invalid_car_index', `${cp}.index must be a non-negative integer`);
      }
      if (seenCarIndexes.has(c.index)) return fail('duplicate_car_index', `${cp}.index duplicates another car`);
      seenCarIndexes.add(c.index);
      if (!validAnchor(c.anchor1) || !validAnchor(c.anchor2)) {
        return fail('invalid_anchor', `${cp}.anchor1/anchor2 must be finite [x,y,z] arrays`);
      }
      if (!finiteNumber(c.length) || c.length <= 0) {
        return fail('invalid_car_length', `${cp}.length must be a positive finite number`);
      }
      if (!finiteNumber(c.width) || c.width <= 0) {
        return fail('invalid_car_width', `${cp}.width must be a positive finite number`);
      }
    }
  }

  if (errors.length > 0) {
    return { valid: false, ok: false, error: 'invalid_snapshot', errors, snapshot: null };
  }
  return { valid: true, ok: true, error: null, errors: [], snapshot: data };
}

function textFingerprint(text) {
  let hash = 2166136261;
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return `${(hash >>> 0).toString(16)}:${text.length}`;
}

function setsEqual(a, b) {
  if (!a || !b || a.size !== b.size) return false;
  for (const v of a) if (!b.has(v)) return false;
  return true;
}

export function filterVehicleSnapshotByVisibility(snapshot, allowlist, visibility = 'public') {
  if (visibility === 'all') return snapshot;
  const allowed = allowlist instanceof Set ? allowlist : new Set(allowlist || []);
  const filtered = snapshot.vehicles.filter((v) => {
    if (typeof v.routeId !== 'string') return false;
    return allowed.has(v.routeId.toUpperCase());
  });
  return { ...snapshot, vehicles: filtered };
}

class VehicleRelayError extends Error {
  constructor(code, category, details = {}) {
    super(code);
    this.name = 'VehicleRelayError';
    this.code = code;
    this.category = category;
    this.details = details;
  }
}

async function readResponseTextLimited(response, maxBytes) {
  const contentLengthRaw = response?.headers?.get?.('content-length');
  if (contentLengthRaw !== null && contentLengthRaw !== undefined && contentLengthRaw !== '') {
    const contentLength = Number(contentLengthRaw);
    if (Number.isFinite(contentLength) && contentLength > maxBytes) {
      throw new VehicleRelayError(VEHICLE_ERROR_CODES.PAYLOAD_TOO_LARGE, 'payload_too_large', {
        contentLength,
        maxBytes,
      });
    }
  }

  const decoder = new TextDecoder('utf-8', { fatal: false });
  if (!response?.body || typeof response.body.getReader !== 'function') {
    const buffer = await response.arrayBuffer();
    if (buffer.byteLength > maxBytes) {
      throw new VehicleRelayError(VEHICLE_ERROR_CODES.PAYLOAD_TOO_LARGE, 'payload_too_large', {
        bytes: buffer.byteLength,
        maxBytes,
      });
    }
    return { text: decoder.decode(buffer), bytes: buffer.byteLength };
  }

  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        try { await reader.cancel(); } catch { /* ignore */ }
        throw new VehicleRelayError(VEHICLE_ERROR_CODES.PAYLOAD_TOO_LARGE, 'payload_too_large', {
          bytes: total,
          maxBytes,
        });
      }
      chunks.push(value);
    }
  } finally {
    try { reader.releaseLock(); } catch { /* ignore */ }
  }
  let combined;
  if (chunks.length === 1) {
    combined = chunks[0];
  } else {
    combined = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      combined.set(chunk, offset);
      offset += chunk.byteLength;
    }
  }
  return { text: decoder.decode(combined), bytes: total };
}

function describeFetchError(err, timedOut) {
  if (timedOut || err?.name === 'TimeoutError' || err?.name === 'AbortError') {
    return new VehicleRelayError(VEHICLE_ERROR_CODES.TIMEOUT, 'timeout');
  }
  if (err instanceof VehicleRelayError) return err;
  const msg = String(err?.message || '');
  if (/redirect/i.test(msg)) {
    return new VehicleRelayError(VEHICLE_ERROR_CODES.UPSTREAM_REDIRECT, 'upstream_redirect');
  }
  return new VehicleRelayError(VEHICLE_ERROR_CODES.NETWORK_ERROR, 'network_error');
}

export function computeRetryBackoffMs(failureCount) {
  const n = Math.max(1, Math.floor(Number(failureCount) || 1));
  const schedule = [1000, 2000, 4000, 8000, 15000];
  return schedule[Math.min(schedule.length - 1, n - 1)];
}

/**
 * Create an isolated relay client. Injecting clocks/fetch/env makes deterministic Node tests easy
 * while the module-level default client reads process.env and global fetch dynamically.
 */
export function createLiveVehiclesClient(options = {}) {
  const {
    nowPerf = () => performance.now(),
    env = () => process.env,
    fetchImpl = (...args) => fetch(...args),
    random = Math.random,
    log = console,
  } = options;

  let cached = null; // { snapshot(filtered), baseAgeMs, receivedPerf, capturedAt, sequence, sessionId, fingerprint, visibilityGeneration }
  let cacheValidUntilPerf = -Infinity;
  let nextFetchAllowedAtPerf = -Infinity;
  let consecutiveFailures = 0;
  let inflightPromise = null;
  let lastAcceptedSessionId = null;
  let lastAcceptedSequence = -1;
  let lastAcceptedFingerprint = null;
  let lastAcceptedCapturedAt = null;
  let lastAcceptedAnchor = null; // monotonic age anchor for duplicate sequence consistency
  let lastServed = null; // { sessionId, sequence, visibilityGeneration }
  let visibilityState = {
    allowlist: null,
    generation: 0,
    epoch: 0,
    sourceUrl: null,
    fetchedPerf: null,
    validUntilPerf: -Infinity,
  };
  let visibilityInflight = null;
  let visibilityNextFetchAllowedPerf = -Infinity;
  let visibilityFailures = 0;
  let visibilityLastError = null;
  let lastErrorInfo = null;
  let lastLogAt = -Infinity;
  let lastLogMessage = '';
  const stats = {
    requests: 0,
    cacheHits: 0,
    coalesced: 0,
    successes: 0,
    failures: 0,
    lastSuccessAtPerf: null,
    lastFailureAtPerf: null,
    lastUpstreamStatus: null,
    lastPayloadBytes: null,
    lastRttMs: null,
  };

  function rateLimitedLog(kind, code, details) {
    const now = nowPerf();
    const message = `${kind}:${code}`;
    if (message === lastLogMessage && now - lastLogAt < 10_000) return;
    lastLogAt = now;
    lastLogMessage = message;
    const logger = kind === 'error' ? log.error : log.info;
    if (typeof logger === 'function') {
      logger.call(log, `[live_vehicles] ${kind} code=${code}${details ? ` ${details}` : ''}`);
    }
  }

  function recordFailure(err, now) {
    stats.failures++;
    stats.lastFailureAtPerf = now;
    lastErrorInfo = {
      code: err.code || VEHICLE_ERROR_CODES.NETWORK_ERROR,
      category: err.category || 'unknown',
      details: err.details || null,
      atPerf: now,
      upstreamStatus: err.details?.upstreamStatus ?? null,
    };
  }

  function failureResult(err, { status = 503 } = {}) {
    const now = nowPerf();
    recordFailure(err, now);
    return {
      ok: false,
      status,
      error: err.code || VEHICLE_ERROR_CODES.NETWORK_ERROR,
      category: err.category || 'unknown',
      snapshot: null,
      ageMs: null,
    };
  }

  function currentVisibilityMeta(config) {
    const now = nowPerf();
    const generatedAtMs = Date.now();
    if (config?.visibility === 'public' && visibilityState.allowlist && Number.isFinite(visibilityState.validUntilPerf)) {
      const remainingMs = Math.max(0, visibilityState.validUntilPerf - now);
      return {
        visibilityMode: 'public',
        visibilityGeneration: visibilityState.generation,
        visibilityEpoch: visibilityState.epoch,
        generatedAtMs,
        visibilityValidUntilMs: generatedAtMs + remainingMs,
        visibilityValidForMs: remainingMs,
      };
    }
    return {
      visibilityMode: config?.visibility || 'public',
      visibilityGeneration: 0,
      visibilityEpoch: 0,
      generatedAtMs,
      visibilityValidUntilMs: null,
      visibilityValidForMs: null,
    };
  }

  async function fetchJsonWithTimeout(url, config, extraHeaders = {}) {
    const controller = new AbortController();
    let timedOut = false;
    let timeoutHandle = null;
    const timeoutPromise = new Promise((_, reject) => {
      timeoutHandle = setTimeout(() => {
        timedOut = true;
        controller.abort();
        reject(new VehicleRelayError(VEHICLE_ERROR_CODES.TIMEOUT, 'timeout'));
      }, config.timeoutMs);
    });
    const work = (async () => {
      const res = await fetchImpl(url, {
        method: 'GET',
        headers: { Accept: 'application/json', ...extraHeaders },
        redirect: 'error',
        signal: controller.signal,
      });
      if (res.redirected) {
        throw new VehicleRelayError(VEHICLE_ERROR_CODES.UPSTREAM_REDIRECT, 'upstream_redirect');
      }
      const status = Number(res.status || 0);
      stats.lastUpstreamStatus = status;
      if (status >= 300 && status < 400) {
        throw new VehicleRelayError(VEHICLE_ERROR_CODES.UPSTREAM_REDIRECT, 'upstream_redirect', { upstreamStatus: status });
      }
      if (status === 401 || status === 404 || !res.ok) {
        try {
          if (res.body && typeof res.body.cancel === 'function') await res.body.cancel();
          else if (res.body && typeof res.body.getReader === 'function') {
            const reader = res.body.getReader();
            await reader.cancel().catch(() => {});
          }
        } catch { /* ignore */ }
        if (status === 401) {
          throw new VehicleRelayError(VEHICLE_ERROR_CODES.UPSTREAM_UNAUTHORIZED, 'upstream_unauthorized', { upstreamStatus: status });
        }
        if (status === 404) {
          throw new VehicleRelayError(VEHICLE_ERROR_CODES.UPSTREAM_NOT_FOUND, 'upstream_not_found', { upstreamStatus: status });
        }
        throw new VehicleRelayError(VEHICLE_ERROR_CODES.UPSTREAM_HTTP_ERROR, 'upstream_http', { upstreamStatus: status });
      }
      const serverTimeHeader = res.headers?.get?.('x-server-time');
      const { text, bytes } = await readResponseTextLimited(res, config.maxBytes);
      return { res, text, bytes, serverTimeHeader, status };
    })();
    work.catch(() => {});
    try {
      return await Promise.race([work, timeoutPromise]);
    } catch (err) {
      throw describeFetchError(err, timedOut);
    } finally {
      if (timeoutHandle !== null) clearTimeout(timeoutHandle);
    }
  }

  async function fetchVisibilityMetadataOnce(config) {
    if (config.mtrApiConfigError) {
      throw new VehicleRelayError(VEHICLE_ERROR_CODES.VISIBILITY_UNAVAILABLE, 'visibility_unavailable', { reason: config.mtrApiConfigError });
    }
    if (!config.mtrApiUrl) {
      throw new VehicleRelayError(VEHICLE_ERROR_CODES.VISIBILITY_UNAVAILABLE, 'visibility_unavailable', { reason: 'mtr_api_url_missing' });
    }
    const requestUrl = `${config.mtrApiUrl}/mtr/api/map/stations-and-routes`;
    let result;
    try {
      result = await fetchJsonWithTimeout(requestUrl, config);
    } catch (err) {
      const relayErr = err instanceof VehicleRelayError ? err : describeFetchError(err, false);
      throw new VehicleRelayError(VEHICLE_ERROR_CODES.VISIBILITY_UNAVAILABLE, 'visibility_unavailable', {
        reason: relayErr.category,
        upstreamStatus: relayErr.details?.upstreamStatus ?? null,
      });
    }
    let parsed;
    try {
      parsed = JSON.parse(result.text);
    } catch {
      throw new VehicleRelayError(VEHICLE_ERROR_CODES.VISIBILITY_UNAVAILABLE, 'visibility_unavailable', { reason: 'invalid_json' });
    }
    const allow = parsePublicRouteAllowlist(parsed);
    if (!allow.ok) {
      throw new VehicleRelayError(VEHICLE_ERROR_CODES.VISIBILITY_UNAVAILABLE, 'visibility_unavailable', { reason: allow.reason });
    }
    return allow.allowlist;
  }

  function invalidateVisibilityState() {
    visibilityState.allowlist = null;
    visibilityState.sourceUrl = null;
    visibilityState.fetchedPerf = null;
    visibilityState.validUntilPerf = -Infinity;
    cached = null;
    cacheValidUntilPerf = -Infinity;
  }

  function visibilityContextInvalidReason(config, context, now) {
    if (config.visibility !== 'public' || !context) return 'not_public';
    if (!visibilityState.allowlist || visibilityState.sourceUrl !== config.mtrApiUrl) {
      return 'metadata_invalid';
    }
    if (context.sourceUrl !== visibilityState.sourceUrl
      || context.generation !== visibilityState.generation
      || context.epoch !== visibilityState.epoch) {
      return 'generation_mismatch';
    }
    if (!(context.allowlist instanceof Set) || !setsEqual(context.allowlist, visibilityState.allowlist)) {
      return 'allowlist_mismatch';
    }
    if (!(now < visibilityState.validUntilPerf)) return 'expired';
    // The current environment configuration must still match the request that started
    // with this allowlist. Switching public <-> all or changing MTR_API_URL invalidates it.
    const currentConfig = getLiveVehiclesConfig(env());
    if (!currentConfig.enabled
      || currentConfig.visibility !== 'public'
      || currentConfig.mtrApiUrl !== visibilityState.sourceUrl
      || currentConfig.dimension !== config.dimension) {
      return 'config_changed';
    }
    return null;
  }

  function assertVisibilityContextValid(config, context, now = nowPerf()) {
    const reason = visibilityContextInvalidReason(config, context, now);
    if (reason) {
      throw new VehicleRelayError(VEHICLE_ERROR_CODES.VISIBILITY_CHANGED, 'visibility_changed', { reason });
    }
  }

  function assertRequestConfigStillMatches(config) {
    const currentConfig = getLiveVehiclesConfig(env());
    if (!currentConfig.enabled
      || currentConfig.visibility !== config.visibility
      || currentConfig.dimension !== config.dimension
      || (config.visibility === 'public' && currentConfig.mtrApiUrl !== config.mtrApiUrl)) {
      throw new VehicleRelayError(VEHICLE_ERROR_CODES.VISIBILITY_CHANGED, 'visibility_changed', {
        reason: 'config_changed',
      });
    }
  }

  async function ensureVisibility(config) {
    const now = nowPerf();
    if (visibilityState.allowlist && visibilityState.sourceUrl !== config.mtrApiUrl) {
      // Metadata from a different MTR API origin cannot validate this request.
      invalidateVisibilityState();
      visibilityState.generation++;
      visibilityState.epoch++;
      visibilityNextFetchAllowedPerf = -Infinity;
      visibilityFailures = 0;
      visibilityLastError = null;
    }
    if (visibilityState.allowlist
      && visibilityState.sourceUrl === config.mtrApiUrl
      && now < visibilityState.validUntilPerf) {
      return {
        ok: true,
        allowlist: visibilityState.allowlist,
        generation: visibilityState.generation,
        epoch: visibilityState.epoch,
        sourceUrl: visibilityState.sourceUrl,
      };
    }
    if (visibilityState.allowlist && now >= visibilityState.validUntilPerf) {
      // Expired public metadata always takes priority over the short vehicle cache.
      cached = null;
      cacheValidUntilPerf = -Infinity;
    }
    if (now < visibilityNextFetchAllowedPerf) {
      return {
        ok: false,
        error: VEHICLE_ERROR_CODES.VISIBILITY_UNAVAILABLE,
        category: 'visibility_unavailable',
      };
    }
    if (visibilityInflight) return visibilityInflight;
    visibilityInflight = (async () => {
      const newAllowlist = await fetchVisibilityMetadataOnce(config);
      const endPerf = nowPerf();
      const oldAllowlist = visibilityState.allowlist;
      const changed = oldAllowlist !== null && !setsEqual(oldAllowlist, newAllowlist);
      visibilityState.allowlist = newAllowlist;
      visibilityState.sourceUrl = config.mtrApiUrl;
      visibilityState.fetchedPerf = endPerf;
      visibilityState.validUntilPerf = endPerf + config.visibilityTtlMs;
      // Every successful metadata refresh starts a new validity epoch so requests that
      // started under the previous (possibly expired) allowlist cannot publish 200.
      visibilityState.epoch++;
      visibilityFailures = 0;
      visibilityLastError = null;
      visibilityNextFetchAllowedPerf = -Infinity;
      if (changed) {
        visibilityState.generation++;
        cached = null;
        cacheValidUntilPerf = -Infinity;
      }
      return {
        ok: true,
        allowlist: newAllowlist,
        generation: visibilityState.generation,
        epoch: visibilityState.epoch,
        sourceUrl: visibilityState.sourceUrl,
      };
    })()
      .catch((err) => {
        visibilityFailures++;
        visibilityNextFetchAllowedPerf = nowPerf() + computeRetryBackoffMs(visibilityFailures);
        const relayErr = err instanceof VehicleRelayError
          ? err
          : new VehicleRelayError(VEHICLE_ERROR_CODES.VISIBILITY_UNAVAILABLE, 'visibility_unavailable');
        visibilityLastError = {
          code: VEHICLE_ERROR_CODES.VISIBILITY_UNAVAILABLE,
          category: relayErr.category || 'visibility_unavailable',
          details: relayErr.details || null,
          atPerf: nowPerf(),
        };
        rateLimitedLog('error', VEHICLE_ERROR_CODES.VISIBILITY_UNAVAILABLE, 'visibility');
        return {
          ok: false,
          error: VEHICLE_ERROR_CODES.VISIBILITY_UNAVAILABLE,
          category: 'visibility_unavailable',
        };
      })
      .finally(() => {
        visibilityInflight = null;
      });
    return visibilityInflight;
  }

  async function fetchOnce(config, visibilityContext) {
    const requestUrl = `${config.baseUrl}/api/v1/vehicles?dimension=${encodeURIComponent(config.dimension)}`;
    const startPerf = nowPerf();
    const result = await fetchJsonWithTimeout(requestUrl, config, config.token ? { Authorization: `Bearer ${config.token}` } : {});
    const endPerf = nowPerf();
    const rttMs = Math.max(0, endPerf - startPerf);
    stats.lastRttMs = rttMs;
    stats.lastPayloadBytes = result.bytes;

    let parsed;
    try {
      parsed = JSON.parse(result.text);
    } catch {
      throw new VehicleRelayError(VEHICLE_ERROR_CODES.INVALID_JSON, 'invalid_json', { bytes: result.bytes });
    }
    const validation = validateVehicleSnapshot(parsed, { dimension: config.dimension });
    if (!validation.valid) {
      throw new VehicleRelayError(VEHICLE_ERROR_CODES.SCHEMA_MISMATCH, 'schema_mismatch', {
        validationError: validation.error,
        bytes: result.bytes,
      });
    }
    const snapshot = validation.snapshot;

    if (result.serverTimeHeader === null || result.serverTimeHeader === undefined || String(result.serverTimeHeader).trim() === '') {
      throw new VehicleRelayError(VEHICLE_ERROR_CODES.CLOCK_INVALID, 'clock_invalid', { reason: 'missing_x_server_time' });
    }
    const serverTime = Number(result.serverTimeHeader);
    if (!Number.isFinite(serverTime) || serverTime <= 0) {
      throw new VehicleRelayError(VEHICLE_ERROR_CODES.CLOCK_INVALID, 'clock_invalid', { reason: 'invalid_x_server_time' });
    }
    const rawAgeAtHeader = serverTime - snapshot.capturedAt;
    if (!Number.isFinite(rawAgeAtHeader) || rawAgeAtHeader < -LIVE_VEHICLES_MAX_FUTURE_SKEW_MS) {
      throw new VehicleRelayError(VEHICLE_ERROR_CODES.CLOCK_INVALID, 'clock_invalid', { reason: 'implausible_age' });
    }
    const newBaseAgeMs = Math.max(0, rawAgeAtHeader) + rttMs;
    if (!Number.isFinite(newBaseAgeMs) || newBaseAgeMs < 0) {
      throw new VehicleRelayError(VEHICLE_ERROR_CODES.CLOCK_INVALID, 'clock_invalid', { reason: 'non_finite_age' });
    }

    const fingerprint = textFingerprint(result.text);
    const sameSession = lastAcceptedSessionId === snapshot.sessionId;
    if (sameSession && snapshot.sequence < lastAcceptedSequence) {
      throw new VehicleRelayError(VEHICLE_ERROR_CODES.SEQUENCE_REGRESSION, 'sequence_regression', {
        sequence: snapshot.sequence,
        previousSequence: lastAcceptedSequence,
      });
    }
    const isDuplicate = sameSession && snapshot.sequence === lastAcceptedSequence;
    let effectiveBaseAgeMs = newBaseAgeMs;
    if (isDuplicate) {
      if (snapshot.capturedAt !== lastAcceptedCapturedAt || fingerprint !== lastAcceptedFingerprint) {
        throw new VehicleRelayError(VEHICLE_ERROR_CODES.UPSTREAM_INCONSISTENT, 'upstream_inconsistent', {
          sequence: snapshot.sequence,
        });
      }
      // Wall-clock rollback must never make a repeated generation look fresher.
      const existingAgeMs = lastAcceptedAnchor
        ? lastAcceptedAnchor.baseAgeMs + Math.max(0, endPerf - lastAcceptedAnchor.receivedPerf)
        : -Infinity;
      if (Number.isFinite(existingAgeMs) && existingAgeMs > effectiveBaseAgeMs) {
        effectiveBaseAgeMs = existingAgeMs;
      }
    }
    if (effectiveBaseAgeMs > config.maxAgeMs) {
      throw new VehicleRelayError(VEHICLE_ERROR_CODES.STALE, 'stale', { ageMs: effectiveBaseAgeMs, maxAgeMs: config.maxAgeMs });
    }

    // Revalidate the visibility decision and current configuration at vehicle-fetch
    // completion, before accepting the snapshot or publishing the cache entry.
    assertRequestConfigStillMatches(config);
    let visibilityGeneration = 0;
    let visibilityEpoch = 0;
    let outgoingSnapshot = snapshot;
    if (config.visibility === 'public') {
      assertVisibilityContextValid(config, visibilityContext, nowPerf());
      visibilityGeneration = visibilityState.generation;
      visibilityEpoch = visibilityState.epoch;
      if (lastServed
        && lastServed.sessionId === snapshot.sessionId
        && snapshot.sequence <= lastServed.sequence
        && lastServed.visibilityGeneration !== visibilityGeneration) {
        throw new VehicleRelayError(VEHICLE_ERROR_CODES.VISIBILITY_CHANGED, 'visibility_changed', { reason: 'same_sequence_after_policy_change' });
      }
      outgoingSnapshot = filterVehicleSnapshotByVisibility(snapshot, visibilityContext.allowlist, 'public');
    }

    if (!isDuplicate) {
      lastAcceptedSessionId = snapshot.sessionId;
      lastAcceptedSequence = snapshot.sequence;
      lastAcceptedFingerprint = fingerprint;
      lastAcceptedCapturedAt = snapshot.capturedAt;
    }
    lastAcceptedAnchor = {
      sessionId: snapshot.sessionId,
      sequence: snapshot.sequence,
      baseAgeMs: effectiveBaseAgeMs,
      receivedPerf: endPerf,
      capturedAt: snapshot.capturedAt,
      fingerprint,
    };

    const wasRecovering = consecutiveFailures > 0 || Boolean(lastErrorInfo);
    cached = {
      snapshot: outgoingSnapshot,
      baseAgeMs: effectiveBaseAgeMs,
      receivedPerf: endPerf,
      capturedAt: snapshot.capturedAt,
      sequence: snapshot.sequence,
      sessionId: snapshot.sessionId,
      fingerprint,
      visibilityMode: config.visibility,
      visibilityGeneration,
      visibilityEpoch,
    };
    cacheValidUntilPerf = endPerf + config.cacheTtlMs;
    nextFetchAllowedAtPerf = -Infinity;
    consecutiveFailures = 0;
    lastErrorInfo = null;
    stats.successes++;
    stats.lastSuccessAtPerf = endPerf;
    lastServed = {
      sessionId: snapshot.sessionId,
      sequence: snapshot.sequence,
      visibilityGeneration,
    };
    if (wasRecovering) rateLimitedLog('recovered', 'OK', `ageMs=${Math.round(effectiveBaseAgeMs)}`);
    return cached;
  }

  async function getResponse(requestOptions = {}) {
    const config = getLiveVehiclesConfig(env());
    if (!config.configured) {
      return {
        ok: false,
        status: 404,
        error: VEHICLE_ERROR_CODES.DISABLED,
        category: 'disabled',
        snapshot: null,
        ageMs: null,
      };
    }
    if (!config.enabled) {
      return {
        ok: false,
        status: 503,
        error: VEHICLE_ERROR_CODES.CONFIG_ERROR,
        category: 'config_error',
        snapshot: null,
        ageMs: null,
      };
    }

    let visibilityContext = null;
    if (config.visibility === 'public') {
      const visibility = await ensureVisibility(config);
      if (!visibility.ok) {
        const err = new VehicleRelayError(VEHICLE_ERROR_CODES.VISIBILITY_UNAVAILABLE, 'visibility_unavailable');
        return failureResult(err, { status: 503 });
      }
      visibilityContext = {
        allowlist: visibility.allowlist,
        generation: visibility.generation,
        epoch: visibility.epoch,
        sourceUrl: visibility.sourceUrl,
      };
    }

    const now = nowPerf();
    if (config.visibility === 'public') {
      try {
        assertVisibilityContextValid(config, visibilityContext, now);
      } catch (err) {
        return failureResult(err, { status: 503 });
      }
    }
    const currentVisibilityGeneration = config.visibility === 'public' ? visibilityState.generation : 0;
    const currentVisibilityEpoch = config.visibility === 'public' ? visibilityState.epoch : 0;
    if (cached && (cached.visibilityMode !== config.visibility
      || (config.visibility === 'public' && (
        cached.visibilityGeneration !== currentVisibilityGeneration
        || cached.visibilityEpoch !== currentVisibilityEpoch
      )))) {
      cached = null;
      cacheValidUntilPerf = -Infinity;
    }
    if (cached && now < cacheValidUntilPerf) {
      const ageMs = cached.baseAgeMs + Math.max(0, now - cached.receivedPerf);
      if (ageMs <= config.maxAgeMs) {
        if (config.visibility === 'public') {
          try {
            assertVisibilityContextValid(config, visibilityContext, nowPerf());
          } catch (err) {
            cached = null;
            cacheValidUntilPerf = -Infinity;
            return failureResult(err, { status: 503 });
          }
        }
        stats.cacheHits++;
        lastServed = {
          sessionId: cached.sessionId,
          sequence: cached.sequence,
          visibilityGeneration: cached.visibilityGeneration ?? 0,
        };
        return {
          ok: true,
          status: 200,
          error: null,
          category: 'cache',
          snapshot: cached.snapshot,
          ageMs,
          ...currentVisibilityMeta(config),
        };
      }
      cacheValidUntilPerf = -Infinity;
      consecutiveFailures++;
      nextFetchAllowedAtPerf = now + computeRetryBackoffMs(consecutiveFailures);
      const staleErr = new VehicleRelayError(VEHICLE_ERROR_CODES.STALE, 'stale', { ageMs, maxAgeMs: config.maxAgeMs });
      return failureResult(staleErr, { status: 503 });
    }

    if (now < nextFetchAllowedAtPerf) {
      stats.coalesced++;
      return {
        ok: false,
        status: 503,
        error: lastErrorInfo?.code || VEHICLE_ERROR_CODES.NETWORK_ERROR,
        category: lastErrorInfo?.category || 'backoff',
        snapshot: null,
        ageMs: null,
      };
    }

    if (inflightPromise) {
      stats.coalesced++;
      return inflightPromise;
    }

    stats.requests++;
    inflightPromise = fetchOnce(config, visibilityContext)
      .then((entry) => {
        const endNow = nowPerf();
        if (config.visibility === 'public') {
          try {
            assertVisibilityContextValid(config, visibilityContext, endNow);
          } catch (err) {
            cached = null;
            cacheValidUntilPerf = -Infinity;
            return failureResult(err, { status: 503 });
          }
        }
        const ageMs = entry.baseAgeMs + Math.max(0, endNow - entry.receivedPerf);
        if (ageMs > config.maxAgeMs) {
          const err = new VehicleRelayError(VEHICLE_ERROR_CODES.STALE, 'stale', { ageMs, maxAgeMs: config.maxAgeMs });
          return failureResult(err, { status: 503 });
        }
        return {
          ok: true,
          status: 200,
          error: null,
          category: 'upstream',
          snapshot: entry.snapshot,
          ageMs,
          capturedAt: entry.capturedAt,
          sequence: entry.sequence,
          sessionId: entry.sessionId,
          payloadBytes: stats.lastPayloadBytes,
          rttMs: stats.lastRttMs,
          ...currentVisibilityMeta(config),
        };
      })
      .catch((err) => {
        const relayErr = err instanceof VehicleRelayError
          ? err
          : describeFetchError(err, false);
        if (relayErr.code !== VEHICLE_ERROR_CODES.VISIBILITY_CHANGED) {
          consecutiveFailures++;
          const retryAt = nowPerf() + computeRetryBackoffMs(consecutiveFailures);
          nextFetchAllowedAtPerf = retryAt;
        }
        const result = failureResult(relayErr, { status: 503 });
        rateLimitedLog('error', relayErr.code, relayErr.details?.upstreamStatus ? `upstreamStatus=${relayErr.details.upstreamStatus}` : '');
        return result;
      })
      .finally(() => {
        inflightPromise = null;
      });

    return inflightPromise;
  }

  return {
    getResponse,
    reset() {
      cached = null;
      cacheValidUntilPerf = -Infinity;
      nextFetchAllowedAtPerf = -Infinity;
      consecutiveFailures = 0;
      inflightPromise = null;
      lastAcceptedSessionId = null;
      lastAcceptedSequence = -1;
      lastAcceptedFingerprint = null;
      lastAcceptedCapturedAt = null;
      lastAcceptedAnchor = null;
      lastServed = null;
      visibilityState = {
        allowlist: null,
        generation: 0,
        epoch: 0,
        sourceUrl: null,
        fetchedPerf: null,
        validUntilPerf: -Infinity,
      };
      visibilityInflight = null;
      visibilityNextFetchAllowedPerf = -Infinity;
      visibilityFailures = 0;
      visibilityLastError = null;
      lastErrorInfo = null;
      lastLogAt = -Infinity;
      lastLogMessage = '';
      stats.requests = 0;
      stats.cacheHits = 0;
      stats.coalesced = 0;
      stats.successes = 0;
      stats.failures = 0;
      stats.lastSuccessAtPerf = null;
      stats.lastFailureAtPerf = null;
      stats.lastUpstreamStatus = null;
      stats.lastPayloadBytes = null;
      stats.lastRttMs = null;
    },
    getDiagnostics() {
      return {
        ...stats,
        consecutiveFailures,
        visibilityGeneration: visibilityState.generation,
        visibilityHasAllowlist: Boolean(visibilityState.allowlist),
        visibilityLastError: visibilityLastError
          ? { code: visibilityLastError.code, category: visibilityLastError.category, atPerf: visibilityLastError.atPerf }
          : null,
        lastError: lastErrorInfo ? { ...lastErrorInfo, details: lastErrorInfo.details ? { ...lastErrorInfo.details } : null } : null,
        hasCachedSnapshot: Boolean(cached),
      };
    },
    getConfig() {
      const cfg = getLiveVehiclesConfig(env());
      return { ...cfg, token: cfg.token ? '[redacted]' : '' };
    },
  };
}

const defaultClient = createLiveVehiclesClient();

export function getLiveVehiclesResponse(requestOptions = {}) {
  return defaultClient.getResponse(requestOptions);
}

export const getLiveVehiclesSnapshot = getLiveVehiclesResponse;

export function resetLiveVehiclesStateForTests() {
  defaultClient.reset();
}

export function getLiveVehiclesDiagnostics() {
  return defaultClient.getDiagnostics();
}
