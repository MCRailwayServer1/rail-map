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

export const LIVE_VEHICLES_DEFAULT_DIMENSION = 'minecraft:overworld';
export const LIVE_VEHICLES_DEFAULT_CACHE_MS = 250;
export const LIVE_VEHICLES_DEFAULT_TIMEOUT_MS = 1500;
export const LIVE_VEHICLES_DEFAULT_MAX_AGE_MS = 2000;
export const LIVE_VEHICLES_MAX_JSON_BYTES = 4 * 1024 * 1024;
export const LIVE_VEHICLES_MAX_FUTURE_SKEW_MS = 10_000;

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

export function getLiveVehiclesConfig(env = process.env) {
  const rawUrl = String(env?.MTR_UTILITIES_API_URL || '').trim();
  let baseUrl = '';
  let configError = null;
  if (rawUrl) {
    try {
      const parsed = new URL(rawUrl);
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        configError = 'invalid_protocol';
      } else if (parsed.username || parsed.password) {
        configError = 'credentials_in_url_not_allowed';
      } else {
        baseUrl = parsed.href.replace(/\/+$/, '');
      }
    } catch {
      configError = 'invalid_url';
    }
  }
  const dimension = String(env?.LIVE_VEHICLES_DIMENSION || LIVE_VEHICLES_DEFAULT_DIMENSION).trim()
    || LIVE_VEHICLES_DEFAULT_DIMENSION;
  return {
    enabled: Boolean(rawUrl && baseUrl && !configError),
    configured: Boolean(rawUrl),
    configError,
    baseUrl,
    token: String(env?.MTR_UTILITIES_API_TOKEN || '').trim(),
    cacheTtlMs: parseEnvMs(env?.LIVE_VEHICLES_CACHE_MS, LIVE_VEHICLES_DEFAULT_CACHE_MS, { min: 0, max: 60_000 }),
    timeoutMs: parseEnvMs(env?.LIVE_VEHICLES_TIMEOUT_MS, LIVE_VEHICLES_DEFAULT_TIMEOUT_MS, { min: 1, max: 60_000 }),
    maxAgeMs: parseEnvMs(env?.LIVE_VEHICLES_MAX_AGE_MS, LIVE_VEHICLES_DEFAULT_MAX_AGE_MS, { min: 1, max: 60_000 }),
    maxBytes: parseEnvMs(env?.LIVE_VEHICLES_MAX_BYTES, LIVE_VEHICLES_MAX_JSON_BYTES, { min: 1, max: 64 * 1024 * 1024 }),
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
    if (!finiteNumber(v.deviationMillis)) {
      return fail('invalid_deviation', `${p}.deviationMillis must be a finite number`);
    }
    if (typeof v.scheduleAvailable !== 'boolean' || typeof v.realTimeSchedule !== 'boolean') {
      return fail('invalid_schedule_flags', `${p}.scheduleAvailable/realTimeSchedule must be boolean`);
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

  let cached = null; // { snapshot, baseAgeMs, receivedPerf, capturedAt, sequence, sessionId }
  let cacheValidUntilPerf = -Infinity;
  let nextFetchAllowedAtPerf = -Infinity;
  let consecutiveFailures = 0;
  let inflightPromise = null;
  let lastAcceptedSessionId = null;
  let lastAcceptedSequence = -1;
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

  async function fetchOnce(config) {
    const requestUrl = `${config.baseUrl}/api/v1/vehicles?dimension=${encodeURIComponent(config.dimension)}`;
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

    const startPerf = nowPerf();
    const headers = { Accept: 'application/json' };
    if (config.token) headers.Authorization = `Bearer ${config.token}`;

    const work = (async () => {
      const res = await fetchImpl(requestUrl, {
        method: 'GET',
        headers,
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
        // Cancel the upstream body only so error text can never leak or block keep-alive reuse.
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

    let result;
    try {
      result = await Promise.race([work, timeoutPromise]);
    } catch (err) {
      throw describeFetchError(err, timedOut);
    } finally {
      if (timeoutHandle !== null) clearTimeout(timeoutHandle);
    }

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
    // Small negative skew (within maxFutureSkew) clamps to zero; full request elapsed is then
    // added conservatively so clock correction can never make a snapshot look newer than it is.
    const baseAgeMs = Math.max(0, rawAgeAtHeader) + rttMs;
    if (!Number.isFinite(baseAgeMs) || baseAgeMs < 0) {
      throw new VehicleRelayError(VEHICLE_ERROR_CODES.CLOCK_INVALID, 'clock_invalid', { reason: 'non_finite_age' });
    }
    if (baseAgeMs > config.maxAgeMs) {
      throw new VehicleRelayError(VEHICLE_ERROR_CODES.STALE, 'stale', { ageMs: baseAgeMs, maxAgeMs: config.maxAgeMs });
    }

    if (lastAcceptedSessionId === snapshot.sessionId && snapshot.sequence < lastAcceptedSequence) {
      throw new VehicleRelayError(VEHICLE_ERROR_CODES.SEQUENCE_REGRESSION, 'sequence_regression', {
        sequence: snapshot.sequence,
        previousSequence: lastAcceptedSequence,
      });
    }
    if (lastAcceptedSessionId !== snapshot.sessionId || snapshot.sequence >= lastAcceptedSequence) {
      lastAcceptedSessionId = snapshot.sessionId;
      lastAcceptedSequence = snapshot.sequence;
    }

    const wasRecovering = consecutiveFailures > 0 || Boolean(lastErrorInfo);
    cached = {
      snapshot,
      baseAgeMs,
      receivedPerf: endPerf,
      capturedAt: snapshot.capturedAt,
      sequence: snapshot.sequence,
      sessionId: snapshot.sessionId,
    };
    cacheValidUntilPerf = endPerf + config.cacheTtlMs;
    nextFetchAllowedAtPerf = -Infinity;
    consecutiveFailures = 0;
    lastErrorInfo = null;
    stats.successes++;
    stats.lastSuccessAtPerf = endPerf;
    if (wasRecovering) rateLimitedLog('recovered', 'OK', `ageMs=${Math.round(baseAgeMs)}`);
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

    const now = nowPerf();
    if (cached && now < cacheValidUntilPerf) {
      const ageMs = cached.baseAgeMs + Math.max(0, now - cached.receivedPerf);
      if (ageMs <= config.maxAgeMs) {
        stats.cacheHits++;
        return {
          ok: true,
          status: 200,
          error: null,
          category: 'cache',
          snapshot: cached.snapshot,
          ageMs,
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
    inflightPromise = fetchOnce(config)
      .then((entry) => {
        const endNow = nowPerf();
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
        };
      })
      .catch((err) => {
        const relayErr = err instanceof VehicleRelayError
          ? err
          : describeFetchError(err, false);
        consecutiveFailures++;
        const retryAt = nowPerf() + computeRetryBackoffMs(consecutiveFailures);
        nextFetchAllowedAtPerf = retryAt;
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
