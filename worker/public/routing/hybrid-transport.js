/**
 * Phase 7 hybrid client transport (DOM/fetch-stream friendly):
 *  - SSE single stream for live / vehicles / status / invalidate / heartbeat / error
 *  - bounded SSE frame parser (max event bytes, multi-line data, comments)
 *  - monotonic 15s HTTP fallback (never 1Hz, no burst catch-up) with bounded backoff + jitter
 *  - tab visibility pause, auth expiry handling, abortable fetch
 *
 * Defaults are prototype values; final intervals require operator acceptance after measurement.
 */

export const HYBRID_TRANSPORT_DEFAULTS = Object.freeze({
  intervalMs: 15000,
  fallbackBackoffMs: [15000, 30000, 60000],
  maxEventBytes: 256 * 1024,
  sseHeaderTimeoutMs: 10000,
  reconnectBaseMs: 1000,
  reconnectMaxMs: 60000,
  sseRetryAfterFallbackMs: 120000,
});

export function parseTrainMode(searchOrUrl = '') {
  let raw = String(searchOrUrl || '');
  try {
    if (raw.includes('?')) {
      const params = new URLSearchParams(raw.slice(raw.indexOf('?') + 1).split('#')[0]);
      raw = params.get('trainMode') || params.get('vehicleMode') || '';
    } else if (raw.includes('=')) {
      const params = new URLSearchParams(raw);
      raw = params.get('trainMode') || params.get('vehicleMode') || '';
    }
  } catch { raw = ''; }
  const mode = raw.toLowerCase();
  if (mode === 'hybrid') return 'hybrid';
  if (mode === 'estimate') return 'estimate';
  if (mode === 'measured' || mode === 'vehicle') return 'measured';
  return null;
}

/**
 * Resolve the initial train mode from URL query + runtime-provided default/disabled lists.
 * Disabled modes are never selected; an explicit disabled query falls back safely to the
 * next available mode (estimate first; legacy null when no defaults are configured).
 */
export function resolveInitialTrainMode(searchOrUrl = '', opts = {}) {
  const allowed = ['hybrid', 'estimate', 'measured'];
  const fallbackOrder = ['estimate', 'measured', 'hybrid'];
  const disabled = new Set(
    (Array.isArray(opts.disabledModes) ? opts.disabledModes : [])
      .map((m) => String(m || '').toLowerCase())
      .filter((m) => allowed.includes(m))
  );
  const pick = (m) => allowed.includes(m) && !disabled.has(m) ? m : null;
  const parsed = parseTrainMode(searchOrUrl);
  if (parsed) {
    if (!disabled.has(parsed)) return parsed;
    for (const m of fallbackOrder) { const fb = pick(m); if (fb) return fb; }
    return null;
  }
  const configuredDefault = String(opts.defaultMode || '').toLowerCase();
  if (allowed.includes(configuredDefault)) {
    const chosen = pick(configuredDefault);
    if (chosen) return chosen;
    for (const m of fallbackOrder) { const fb = pick(m); if (fb) return fb; }
  }
  return null;
}

/** Incremental Server-Sent Events frame parser with a hard per-event byte limit. */
export class SseEventParser {
  constructor(opts = {}) {
    this.maxEventBytes = opts.maxEventBytes ?? HYBRID_TRANSPORT_DEFAULTS.maxEventBytes;
    this._decoder = new TextDecoder('utf-8', { fatal: false });
    this._buffer = '';
    this._event = null;
    this._dataLines = [];
    this._id = null;
    this._eventBytes = 0;
    this._currentFieldBytes = 0;
    this._currentField = null;
    this._currentFieldTooLarge = false;
  }

  _resetFrame() {
    this._event = null;
    this._dataLines = [];
    this._id = null;
    this._eventBytes = 0;
  }

  _beginField() {
    this._currentField = '';
    this._currentFieldBytes = 0;
    this._currentFieldTooLarge = false;
  }

  _appendField(text) {
    if (this._currentFieldTooLarge) return;
    const bytes = new TextEncoder().encode(text).length;
    if (this._eventBytes + bytes > this.maxEventBytes) {
      this._currentFieldTooLarge = true;
      return;
    }
    this._eventBytes += bytes;
    this._currentField += text;
  }

  _commitField() {
    if (this._currentField === null) return;
    if (this._currentFieldTooLarge) {
      this._resetFrame();
      this._currentField = null;
      throw Object.assign(new Error('SSE event exceeds maxEventBytes'), { code: 'SSE_EVENT_TOO_LARGE' });
    }
    const field = this._currentField;
    const value = field.slice(field.indexOf(':') + 1).replace(/^ /, '');
    const name = field.slice(0, field.indexOf(':'));
    if (name === 'data') this._dataLines.push(value);
    else if (name === 'event') this._event = value;
    else if (name === 'id') this._id = value;
    this._currentField = null;
  }

  feed(chunk) {
    const events = [];
    this._buffer += typeof chunk === 'string' ? chunk : this._decoder.decode(chunk, { stream: true });
    let pos = 0;
    while (pos < this._buffer.length) {
      const ch = this._buffer[pos];
      if (this._currentField === null) {
        if (ch === '\n') {
          // Blank line dispatches the accumulated frame.
          if (this._dataLines.length > 0 || this._event || this._id) {
            const dataText = this._dataLines.join('\n');
            let data = dataText;
            if (dataText) {
              try { data = JSON.parse(dataText); } catch { data = dataText; }
            }
            events.push({ event: this._event || 'message', data, id: this._id, bytes: this._eventBytes });
          }
          this._resetFrame();
          pos++;
          continue;
        }
        if (ch === '\r') { pos++; continue; }
        if (ch === ':') {
          // Comment/heartbeat line: ignore until newline.
          const nl = this._buffer.indexOf('\n', pos);
          if (nl === -1) { this._buffer = ''; return events; }
          pos = nl + 1;
          continue;
        }
        this._beginField();
        // fall through to consume character into field
      }
      // Current field accumulation until newline.
      const nl = this._buffer.indexOf('\n', pos);
      if (nl === -1) {
        // Retain partial line; enforce be safe by checking after commit/append next time.
        const rest = this._buffer.slice(pos);
        if (rest) {
          const bytes = new TextEncoder().encode(rest).length;
          if (this._eventBytes + this._currentFieldBytes + bytes > this.maxEventBytes) {
            this._eventBytes += bytes;
            this._currentFieldTooLarge = true;
          } else {
            this._currentField += rest;
            this._currentFieldBytes += bytes;
          }
          this._eventBytes += bytes;
        }
        this._buffer = '';
        return events;
      }
      let line = this._buffer.slice(pos, nl);
      if (line.endsWith('\r')) line = line.slice(0, -1);
      pos = nl + 1;
      this._appendField(line);
      this._commitField();
    }
    this._buffer = this._buffer.slice(pos);
    return events;
  }

  end() {
    // Ignore an incomplete trailing frame; do not synthesize data.
    this._buffer = '';
    this._currentField = null;
    this._resetFrame();
  }
}

/**
 * Hybrid transport with SSE primary + 15s HTTP fallback. Inject fetch/timers for deterministic tests.
 * Callbacks:
 *   onEvent({type, data, id}) for SSE events
 *   onVehicles(snapshot, meta) / onLive(snapshot, meta) for SSE or HTTP fallback
 *   onAuthExpired(meta), onError(info), onStateChange(state)
 */
export class HybridStreamTransport {
  constructor(opts = {}) {
    this.opts = { ...HYBRID_TRANSPORT_DEFAULTS, ...opts };
    this.fetchImpl = opts.fetchImpl || ((...args) => fetch(...args));
    this.nowPerf = opts.nowPerf || (() => (typeof performance !== 'undefined' ? performance.now() : Date.now()));
    this.random = opts.random || Math.random;
    this.setTimer = opts.setTimer || ((fn, ms) => setTimeout(fn, ms));
    this.clearTimer = opts.clearTimer || ((id) => clearTimeout(id));
    this.urls = {
      stream: opts.urls?.stream || '/api/stream',
      live: opts.urls?.live || '/api/live',
      vehicles: opts.urls?.vehicles || '/api/vehicles',
    };
    this.onEvent = opts.onEvent || (() => {});
    this.onVehicles = opts.onVehicles || (() => {});
    this.onLive = opts.onLive || (() => {});
    this.onAuthExpired = opts.onAuthExpired || (() => {});
    this.onError = opts.onError || (() => {});
    this.onStateChange = opts.onStateChange || (() => {});
    this._running = false;
    this._active = false;
    this._mode = 'idle'; // idle | sse | fallback
    this._abortController = null;
    this._fallbackControllers = new Set();
    this._streamOpened = false;
    this._timerId = null;
    this._sseRetryTimer = null;
    this._failureCount = 0;
    this._fallbackActive = false;
    this._pendingLive = false;
    this._pendingVehicles = false;
    this._nextLivePerf = null;
    this._nextVehiclesPerf = null;
    this._lastEventId = null;
    this._stats = {
      sseConnects: 0, sseOpenCount: 0, sseEvents: 0, sseErrors: 0,
      fallbackLiveRequests: 0, fallbackVehicleRequests: 0, fallbackErrors: 0,
      authExpiredCount: 0, eventTooLarge: 0,
    };
    this._parser = new SseEventParser({ maxEventBytes: this.opts.maxEventBytes });
  }

  get stats() { return { ...this._stats }; }

  get state() {
    return {
      running: this._running, active: this._active, mode: this._mode,
      fallback: this._fallbackActive, streamOpen: this._streamOpened,
      failureCount: this._failureCount, stats: { ...this._stats },
    };
  }

  _setState(reason) {
    this._mode = this._streamOpened ? 'sse' : (this._fallbackActive ? 'fallback' : 'idle');
    this.onStateChange({ ...this.state, reason });
  }

  start(active = true) {
    this._running = true;
    if (active) this.setActive(true);
  }

  stop() {
    this._running = false;
    this._active = false;
    this._abortStream();
    this._abortFallback();
    this._clearTimers();
    this._fallbackActive = false;
    this._streamOpened = false;
    this._setState('stop');
  }

  setActive(active) {
    const next = Boolean(active);
    if (next === this._active) {
      if (next && this._running && !this._streamOpened && !this._fallbackActive && this._timerId === null) {
        this._connectSseOrFallback();
      }
      return;
    }
    if (next) {
      this._active = true;
      if (this._running) this._connectSseOrFallback();
    } else {
      this._active = false;
      this._abortStream();
      this._abortFallback();
      this._clearTimers();
      this._fallbackActive = false;
      this._streamOpened = false;
      this._pendingLive = false;
      this._pendingVehicles = false;
      this._nextLivePerf = null;
      this._nextVehiclesPerf = null;
      this._setState('inactive');
    }
  }

  _clearTimers() {
    if (this._timerId !== null) { this.clearTimer(this._timerId); this._timerId = null; }
    if (this._sseRetryTimer !== null) { this.clearTimer(this._sseRetryTimer); this._sseRetryTimer = null; }
  }

  _abortStream() {
    const ac = this._abortController;
    if (!ac) return;
    this._abortController = null;
    try { ac.abort(); } catch { /* ignore */ }
  }

  _abortFallback() {
    for (const ac of this._fallbackControllers) {
      try { ac.abort(); } catch { /* ignore */ }
    }
    this._fallbackControllers.clear();
  }

  _backoffDelay(attempt) {
    const base = Math.min(this.opts.reconnectMaxMs, this.opts.reconnectBaseMs * (2 ** Math.max(0, attempt - 1)));
    const jitter = base * 0.25 * Math.max(0, Math.min(1, this.random()));
    return Math.round(Math.min(this.opts.reconnectMaxMs, base + jitter));
  }

  _connectSseOrFallback() {
    if (!this._running || !this._active) return;
    this._clearTimers();
    this._abortStream();
    this._streamOpened = false;
    this._fallbackActive = false;
    this._setState('connect_sse');
    const ac = new AbortController();
    this._abortController = ac;
    const connectStartedPerf = this.nowPerf();
    let headerTimer = null;
    const headerTimeoutMs = Math.max(10, this.opts.sseHeaderTimeoutMs);
    headerTimer = this.setTimer(() => {
      try { ac.abort(); } catch { /* ignore */ }
    }, headerTimeoutMs);
    const clearHeaderTimer = () => { if (headerTimer !== null) { this.clearTimer(headerTimer); headerTimer = null; } };
    this._stats.sseConnects++;
    Promise.resolve().then(async () => {
      let res;
      try {
        res = await this.fetchImpl(this.urls.stream, {
          method: 'GET',
          headers: { Accept: 'text/event-stream' },
          cache: 'no-store',
          credentials: 'same-origin',
          signal: ac.signal,
        });
      } catch (err) {
        clearHeaderTimer();
        if (!this._active || !this._running || ac.signal.aborted && this._abortController !== ac) return;
        this._handleStreamFailure('sse_connect_error', err);
        return;
      }
      clearHeaderTimer();
      if (this._abortController !== ac || !this._active || !this._running) {
        try { res.body?.cancel?.(); } catch { /* ignore */ }
        return;
      }
      if (res.status === 401) {
        this._handleAuthExpired({ source: 'stream', status: 401 });
        return;
      }
      const ctype = String(res.headers?.get?.('content-type') || '');
      if (!res.ok || !ctype.includes('text/event-stream') || !res.body) {
        try { res.body?.cancel?.(); } catch { /* ignore */ }
        this._enterFallback(`sse_http_${res.status}`);
        return;
      }
      const connectLatencyMs = Math.max(0, this.nowPerf() - connectStartedPerf);
      this._streamOpened = true;
      this._fallbackActive = false;
      this._failureCount = 0;
      this._stats.sseOpenCount++;
      this._setState('sse_open');
      this.onEvent({ type: 'transport', data: { connected: true, mode: 'sse' }, id: null });
      const reader = res.body.getReader();
      this._parser = new SseEventParser({ maxEventBytes: this.opts.maxEventBytes });
      try {
        while (this._active && this._running && this._abortController === ac) {
          const { done, value } = await reader.read();
          if (done) break;
          let frames;
          try { frames = this._parser.feed(value); }
          catch (err) {
            if (err?.code === 'SSE_EVENT_TOO_LARGE') this._stats.eventTooLarge++;
            throw err;
          }
          for (const frame of frames) this._dispatchFrame(frame, connectLatencyMs);
        }
      } catch (err) {
        if (this._abortController === ac && (this._active && this._running)) {
          this._handleStreamFailure(err?.code === 'SSE_EVENT_TOO_LARGE' ? 'sse_event_too_large' : 'sse_stream_error', err);
          return;
        }
      } finally {
        try { reader.releaseLock?.(); } catch { /* ignore */ }
      }
      if (this._abortController === ac && this._active && this._running) {
        this._streamOpened = false;
        this._handleStreamFailure('sse_closed');
      }
    });
  }

  _dispatchFrame(frame, connectLatencyMs = 0) {
    this._stats.sseEvents++;
    this._lastEventId = frame.id ?? this._lastEventId;
    const type = frame.event || (typeof frame.data === 'object' ? frame.data?.type : 'message') || 'message';
    const receivedPerf = this.nowPerf();
    this.onEvent({ type, data: frame.data, id: frame.id });
    if (type === 'heartbeat' || type === 'status' || type === 'error' || type === 'invalidate') return;
    if (type === 'live') {
      const p = frame.data?.payload;
      if (p && typeof p === 'object') {
        this.onLive(p, {
          source: 'sse', eventType: type, eventId: frame.id,
          emittedAtMs: frame.data.emittedAtMs, liveRevision: frame.data.liveRevision,
          serverTime: frame.data.serverTime,
          receivedPerf,
        });
      }
      return;
    }
    if (type === 'vehicles') {
      const p = frame.data?.payload;
      if (p && typeof p === 'object') {
        const eventAllowance = Number(frame.data.deliveryAllowanceMs);
        const latency = Math.max(0, Number(connectLatencyMs) || 0);
        // Conservative SSE delivery allowance: server-provided margin + measured stream
        // connection latency (header round trip) for this connection.
        const deliveryAllowanceMs = Number.isFinite(eventAllowance) && eventAllowance >= 0 && Number.isFinite(connectLatencyMs)
          ? eventAllowance + latency : NaN;
        this.onVehicles(p, {
          source: 'sse', eventType: type, eventId: frame.id,
          emittedAtMs: frame.data.emittedAtMs,
          ageUpperMs: frame.data.ageUpperMs,
          visibility: frame.data.visibility,
          deliveryAllowanceMs,
          rawDeliveryAllowanceMs: frame.data.deliveryAllowanceMs,
          connectLatencyMs: Number.isFinite(connectLatencyMs) ? latency : null,
          receivedPerf,
        });
      }
    }
  }

  _handleAuthExpired(meta) {
    this._stats.authExpiredCount++;
    this._abortStream();
    this._abortFallback();
    this._clearTimers();
    this._fallbackActive = false;
    this._streamOpened = false;
    this._active = false;
    this._setState('auth_expired');
    this.onAuthExpired(meta);
  }

  _handleStreamFailure(reason, err) {
    this._stats.sseErrors++;
    this._failureCount++;
    this._streamOpened = false;
    this._abortStream();
    this._setState(reason);
    this.onError({ scope: 'sse', reason, error: err ? String(err?.name || err?.message || err).slice(0, 120) : null });
    if (!this._active || !this._running) return;
    if (reason === 'sse_event_too_large') {
      // Fail closed: switch to HTTP fallback rather than accepting corrupt stream frames.
      this._enterFallback(reason);
      return;
    }
    if (reason === 'sse_connect_error' && this._failureCount < 2) {
      const delay = this._backoffDelay(this._failureCount);
      this._timerId = this.setTimer(() => {
        this._timerId = null;
        if (this._active && this._running) this._connectSseOrFallback();
      }, delay);
      return;
    }
    this._enterFallback(reason);
  }

  _enterFallback(reason) {
    if (!this._active || !this._running) return;
    this._abortStream();
    this._clearTimers();
    this._fallbackActive = true;
    this._streamOpened = false;
    this._failureCount = 0;
    this._setState(`fallback:${reason}`);
    const now = this.nowPerf();
    if (this._nextLivePerf === null || this._nextLivePerf < now - this.opts.intervalMs) this._nextLivePerf = now;
    if (this._nextVehiclesPerf === null || this._nextVehiclesPerf < now - this.opts.intervalMs) this._nextVehiclesPerf = now + Math.min(2000, Math.round(this.opts.intervalMs / 4));
    this._scheduleFallback();
    this._scheduleSseRetry();
    this._runFallbackDue();
  }

  _scheduleSseRetry() {
    if (this._sseRetryTimer !== null) return;
    const delay = Math.max(1, Number(this.opts.sseRetryAfterFallbackMs) || 120000);
    this._sseRetryTimer = this.setTimer(() => {
      this._sseRetryTimer = null;
      if (!this._fallbackActive || !this._active || !this._running) return;
      // Retry the SSE primary after a bounded fallback period; if it still fails,
      // _enterFallback re-arms this timer and HTTP fallback continues.
      this._connectSseOrFallback();
    }, delay);
  }

  _scheduleFallback() {
    if (!this._fallbackActive || !this._active || !this._running) return;
    if (this._timerId !== null) { this.clearTimer(this._timerId); this._timerId = null; }
    const now = this.nowPerf();
    const next = Math.min(
      this._nextLivePerf === null ? Infinity : this._nextLivePerf,
      this._nextVehiclesPerf === null ? Infinity : this._nextVehiclesPerf
    );
    if (!Number.isFinite(next)) return;
    const delay = Math.max(0, next - now);
    const generation = this._failureCount;
    this._timerId = this.setTimer(() => {
      this._timerId = null;
      if (!this._fallbackActive || !this._active || !this._running) return;
      if (generation !== this._failureCount) return;
      this._runFallbackDue();
    }, delay);
  }

  _runFallbackDue() {
    if (!this._fallbackActive || !this._active || !this._running) return;
    const now = this.nowPerf();
    if (this._nextVehiclesPerf !== null && now >= this._nextVehiclesPerf - 1) {
      if (!this._pendingVehicles) {
        this._pendingVehicles = true;
        this._fetchFallback('vehicles', now);
      }
      this._nextVehiclesPerf = now + this._fallbackPeriodMs();
    }
    if (this._nextLivePerf !== null && now >= this._nextLivePerf - 1) {
      if (!this._pendingLive) {
        this._pendingLive = true;
        this._fetchFallback('live', now);
      }
      this._nextLivePerf = now + this._fallbackPeriodMs();
    }
    this._scheduleFallback();
  }

  _fallbackPeriodMs() {
    const schedule = this.opts.fallbackBackoffMs;
    const idx = Math.max(0, Math.min(schedule.length - 1, this._failureCount));
    const base = Math.max(this.opts.intervalMs, Number(schedule[idx]) || this.opts.intervalMs);
    const jitter = this._failureCount > 0 ? base * 0.2 * Math.max(0, Math.min(1, this.random())) : 0;
    return Math.round(base + jitter);
  }

  _fetchFallback(kind, plannedPerf) {
    if (!this._active || !this._running) return;
    const requestStartedPerf = this.nowPerf();
    const ac = new AbortController();
    this._fallbackControllers.add(ac);
    const url = kind === 'live' ? this.urls.live : this.urls.vehicles;
    if (kind === 'live') this._stats.fallbackLiveRequests++; else this._stats.fallbackVehicleRequests++;
    Promise.resolve().then(async () => {
      let res, buf;
      try {
        res = await this.fetchImpl(url, {
          method: 'GET', headers: { Accept: 'application/json' }, cache: 'no-store',
          credentials: 'same-origin', signal: ac.signal,
        });
        buf = await res.arrayBuffer();
      } catch (err) {
        this._fallbackControllers.delete(ac);
        if (!this._active || !this._running) return;
        this._finishFallback(kind, false, { reason: 'fallback_network_error' }, err);
        return;
      }
      this._fallbackControllers.delete(ac);
      if (!this._active || !this._running) return;
      if (res.status === 401) {
        this._finishFallback(kind, false, { authExpired: true });
        this._handleAuthExpired({ source: kind, status: 401 });
        return;
      }
      let json = null;
      try { json = JSON.parse(new TextDecoder().decode(new Uint8Array(buf))); } catch { json = null; }
      if (!res.ok || !json) {
        this._stats.fallbackErrors++;
        const code = typeof json?.error === 'string' && /^[A-Z0-9_]{3,64}$/.test(json.error) ? json.error : null;
        this._finishFallback(kind, false, { status: res.status, code });
        return;
      }
      const now = this.nowPerf();
      const visibility = (() => {
        const header = (name) => {
          const v = res.headers?.get?.(name);
          return (v === null || v === undefined || v === '') ? null : String(v);
        };
        const g = header('x-vehicle-visibility-generation');
        const e = header('x-vehicle-visibility-epoch');
        const uStr = header('x-vehicle-visibility-valid-until-ms');
        const fStr = header('x-vehicle-visibility-valid-for-ms');
        if (g === null && e === null && uStr === null && fStr === null) return undefined;
        const u = uStr !== null ? Number(uStr) : NaN;
        const f = fStr !== null ? Number(fStr) : NaN;
        return {
          generation: g,
          epoch: e,
          validUntilMs: Number.isFinite(u) && u > 0 ? u : undefined,
          validForMs: Number.isFinite(f) && f >= 0 ? f : undefined,
        };
      })();
      const meta = {
        source: 'http-fallback', status: res.status,
        ageHeaderMs: res.headers?.get?.('x-vehicle-age-ms') ?? null,
        xServerTime: res.headers?.get?.('x-server-time') ?? null,
        receivedPerf: now, plannedPerf, rttMs: Math.max(0, now - requestStartedPerf),
        visibility,
      };
      this._failureCount = 0;
      if (kind === 'live') {
        this.onLive(json, meta);
        if (this._nextLivePerf !== null) this._nextLivePerf = Math.max(this._nextLivePerf, now + this.opts.intervalMs);
      } else {
        this.onVehicles(json, meta);
        if (this._nextVehiclesPerf !== null) this._nextVehiclesPerf = Math.max(this._nextVehiclesPerf, now + this.opts.intervalMs);
      }
      this._finishFallback(kind, true, meta);
    });
  }

  _finishFallback(kind, ok, meta, err) {
    if (kind === 'live') this._pendingLive = false; else this._pendingVehicles = false;
    if (!ok) {
      this._failureCount++;
      this.onError({
        scope: 'http-fallback', kind, reason: meta?.reason || 'request_failed',
        status: meta?.status ?? null, code: meta?.code ?? null,
      });
    }
    if (this._fallbackActive && this._active && this._running) {
      const now = this.nowPerf();
      if (kind === 'live') this._nextLivePerf = now + this._fallbackPeriodMs();
      else this._nextVehiclesPerf = now + this._fallbackPeriodMs();
      this._scheduleFallback();
    }
    void meta; void err;
  }

  /** Optional manual trigger for diagnostics/tests; still respects monotonic schedule and active state. */
  requestImmediateRefresh() {
    if (!this._active || !this._running) return false;
    if (this._fallbackActive) {
      const now = this.nowPerf();
      if (this._nextLivePerf !== null) this._nextLivePerf = Math.min(this._nextLivePerf, now);
      if (this._nextVehiclesPerf !== null) this._nextVehiclesPerf = Math.min(this._nextVehiclesPerf, now);
      this._scheduleFallback();
      return true;
    }
    if (this._streamOpened) {
      // SSE stream will deliver the next event; never issue duplicate HTTP requests alongside an open stream.
      return false;
    }
    this._connectSseOrFallback();
    return true;
  }
}

export { HYBRID_TRANSPORT_DEFAULTS as DEFAULT_TRANSPORT_OPTIONS };
