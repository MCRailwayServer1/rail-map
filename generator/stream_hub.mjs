/**
 * Phase 7 shared SSE hub (Node origin side, DOM/Worker independent).
 *
 * - One shared 15s schedule per data kind (live / vehicles); clients share upstream fetches.
 * - Scheduled starts use a monotonic clock; late/overlapping cycles are skipped (no catch-up burst).
 * - No clients => all timers stop; new client gets full current live/vehicles/status state.
 * - Bounded per-client queue; slow clients are disconnected (reconnect gets full snapshot).
 * - Heartbeats are separate from live/vehicles freshness.
 * - Optional reliable statusProbe distinguishes stopped/starting/running; stopped probes at 60s.
 * - All defaults are prototype values to be validated in H4/H5.
 */

export const STREAM_HUB_DEFAULTS = Object.freeze({
  intervalMs: 15000,
  heartbeatMs: 10000,
  statusProbeRunningMs: 60000,
  statusProbeStoppedMs: 60000,
  statusProbeStartingMs: 15000,
  maxClients: 32,
  maxQueueBytes: 256 * 1024,
  maxEventBytes: 256 * 1024,
  sseDeliveryAllowanceMs: 250,
  liveVisibilityTtlMs: 60000,
  liveCacheFreshMs: 95000,
});

const SCHEMA = 'rail-map.sse/1';

function eventFrame(event, data, id) {
  const payload = JSON.stringify(data);
  return `${id ? `id: ${id}\n` : ''}event: ${event}\ndata: ${payload}\n\n`;
}

export class SharedStreamHub {
  constructor(opts = {}) {
    this.opts = { ...STREAM_HUB_DEFAULTS, ...opts };
    this.fetchLive = opts.fetchLive || (async () => ({ ok: false, error: 'LIVE_FETCH_NOT_CONFIGURED' }));
    this.fetchVehicles = opts.fetchVehicles || (async () => ({ ok: false, status: 503, error: 'VEHICLES_FETCH_NOT_CONFIGURED' }));
    this.statusProbe = typeof opts.statusProbe === 'function' ? opts.statusProbe : null;
    this.nowMs = opts.nowMs || (() => Date.now());
    this.nowMonoMs = opts.nowMonoMs || (() => (typeof performance !== 'undefined' ? performance.now() : Date.now()));
    this.setTimer = opts.setTimer || ((fn, ms) => setTimeout(fn, ms));
    this.clearTimer = opts.clearTimer || ((id) => clearTimeout(id));
    this.random = opts.random || Math.random;
    this._clients = new Map();
    this._nextClientId = 1;
    this._timerId = null;
    this._heartbeatId = null;
    this._due = { live: null, vehicles: null, status: null };
    this._inFlight = { live: false, vehicles: false, status: false };
    this._state = {
      state: 'unknown', reason: 'not_probed', changedAtMs: 0,
      normalZero: false,
    };
    this._liveRevision = 0;
    this._vehiclesRevision = 0;
    this._eventId = 0;
    this._lastLive = null;
    this._lastVehicles = null;
    this._lastVehicleEmission = null;
    this._statusProbedOnce = false;
    this.stats = {
      clientsAdded: 0, clientsRemoved: 0, slowClientsDropped: 0,
      fetchLive: 0, fetchVehicles: 0, statusProbes: 0,
      eventsBroadcast: 0, heartbeats: 0, errors: 0,
      liveErrors: 0, vehicleErrors: 0, eventsSentBytes: 0,
      maxQueuedBytesObserved: 0, maxQueueLengthObserved: 0,
    };
  }

  get clientCount() { return this._clients.size; }
  getInfo() {
    return {
      clientCount: this._clients.size,
      state: { ...this._state },
      nextDue: { ...this._due },
      inFlight: { ...this._inFlight },
      timerActive: this._timerId !== null,
      heartbeatActive: this._heartbeatId !== null,
      revisions: { live: this._liveRevision, vehicles: this._vehiclesRevision },
      limits: {
        intervalMs: this.opts.intervalMs,
        heartbeatMs: this.opts.heartbeatMs,
        statusProbeStoppedMs: this.opts.statusProbeStoppedMs,
        statusProbeStartingMs: this.opts.statusProbeStartingMs,
        statusProbeRunningMs: this.opts.statusProbeRunningMs,
        maxClients: this.opts.maxClients,
        maxQueueBytes: this.opts.maxQueueBytes,
        maxEventBytes: this.opts.maxEventBytes,
        sseDeliveryAllowanceMs: this.opts.sseDeliveryAllowanceMs,
        liveCacheFreshMs: this.opts.liveCacheFreshMs,
      },
      stats: { ...this.stats },
    };
  }

  addClient(client) {
    if (!client || typeof client.write !== 'function' || typeof client.close !== 'function') return null;
    if (this._clients.size >= this.opts.maxClients) return null;
    const isFirstClient = this._clients.size === 0;
    const id = this._nextClientId++;
    const entry = {
      id, client, queue: [], queuedBytes: 0, draining: false, closed: false,
    };
    this._clients.set(id, entry);
    this.stats.clientsAdded++;
    if (!this.statusProbe && !this._statusProbedOnce) {
      this._statusProbedOnce = true;
      this._state = { state: 'running', reason: 'no_status_probe_configured', changedAtMs: this.nowMs(), normalZero: false };
    }
    if (isFirstClient && this.statusProbe) {
      // Status from a previous connection may be stale after the idle/0-client period.
      // Never advertise or schedule normal polling from that cached state; probe now.
      this._resetStatusForIdle();
    }
    // Initial status advertisement; probe result (if any) broadcasts an updated status.
    this._sendTo(entry, 'status', {
      schema: SCHEMA, type: 'status', state: this._state.state,
      reason: this._state.reason, changedAtMs: this._state.changedAtMs,
      normalZero: this._state.normalZero,
    });
    // Cached full-state delivery is only allowed for a confirmed running session.
    // While unknown/stopped/starting (including probe-in-flight), wait for fresh data.
    if (this._state.state === 'running') {
      const nowMs = this.nowMs();
      const liveEvent = this._buildCachedLiveEvent(nowMs);
      if (liveEvent) this._sendTo(entry, 'live', liveEvent);
      const vehicleEvent = this._buildCachedVehiclesEvent(nowMs, this.nowMonoMs());
      if (vehicleEvent) this._sendTo(entry, 'vehicles', vehicleEvent);
    }
    if (isFirstClient) {
      if (this.statusProbe) this._probeStatus();
      this._scheduleDueForNewClient();
    }
    // Additional clients reuse the active schedules as-is: do not move probe deadlines.
    this._ensureHeartbeat();
    this._ensureTimer();
    this._kick();
    return id;
  }

  removeClient(id) {
    const entry = this._clients.get(id);
    if (!entry) return;
    entry.closed = true;
    this._clients.delete(id);
    this.stats.clientsRemoved++;
    if (this._clients.size === 0) this._stopAllTimers();
  }

  notifyDrain(id) {
    const entry = this._clients.get(id);
    if (!entry || entry.closed) return;
    entry.draining = false;
    this._flushClient(entry);
  }

  closeAll(reason = 'hub_close') {
    for (const entry of Array.from(this._clients.values())) this._dropClient(entry, reason);
    this._stopAllTimers();
  }

  _dropClient(entry, reason) {
    if (!entry || entry.closed) return;
    entry.closed = true;
    this._clients.delete(entry.id);
    this.stats.clientsRemoved++;
    try { entry.client.close(reason); } catch { /* ignore */ }
    if (this._clients.size === 0) this._stopAllTimers();
  }

  _clearCachedStreamData() {
    this._lastLive = null;
    this._lastVehicleEmission = null;
  }

  _buildCachedLiveEvent(nowMs) {
    const snap = this._lastLive;
    if (!snap || !this._isFreshLiveSnapshot(snap, nowMs)) return null;
    return {
      schema: SCHEMA, type: 'live', liveRevision: this._liveRevision,
      serverTime: snap.serverTime, fetchedAt: snap.fetchedAt ?? null,
      emittedAtMs: nowMs, eventId: `live-${this._liveRevision}`, cached: true,
      payload: snap,
    };
  }

  _isFreshLiveSnapshot(snap, nowMs = this.nowMs()) {
    if (!snap || snap.ok !== true || snap.stale === true) return false;
    const serverTime = Number(snap.serverTime);
    const fetchedAt = Number(snap.fetchedAt);
    const snapTime = Number.isFinite(serverTime) && serverTime > 0
      ? serverTime
      : (Number.isFinite(fetchedAt) && fetchedAt > 0 ? fetchedAt : 0);
    if (!(snapTime > 0) || !Number.isFinite(nowMs)) return false;
    const ageMs = nowMs - snapTime;
    if (!Number.isFinite(ageMs) || ageMs < -10_000) return false;
    return ageMs <= this.opts.liveCacheFreshMs;
  }

  _buildCachedVehiclesEvent(nowMs, nowMonoMs) {
    const last = this._lastVehicleEmission;
    if (!last || !last.snapshot) return null;
    const ageUpperMs = Number(last.ageUpperMs);
    const emittedMono = Number(last.emittedMono);
    if (!Number.isFinite(ageUpperMs) || !Number.isFinite(emittedMono)) return null;
    const elapsed = Math.max(0, nowMonoMs - emittedMono);
    const age = ageUpperMs + Math.ceil(elapsed);
    if (!Number.isFinite(age) || age < 0 || age > 2000) return null;
    const storedVis = last.visibility;
    if (!storedVis || typeof storedVis !== 'object') return null;
    if (typeof storedVis.generation !== 'string' || storedVis.generation.length === 0) return null;
    const validUntilMs = Number(storedVis.validUntilMs);
    if (!Number.isFinite(validUntilMs)) return null;
    const cachedValidFor = validUntilMs - nowMs;
    if (!Number.isFinite(cachedValidFor) || cachedValidFor <= 0) return null;
    return {
      schema: SCHEMA, type: 'vehicles', vehiclesRevision: last.revision,
      eventId: `vehicles-${last.revision}`, emittedAtMs: nowMs,
      ageUpperMs: age, deliveryAllowanceMs: this.opts.sseDeliveryAllowanceMs,
      visibility: {
        ...storedVis,
        validForMs: cachedValidFor,
      },
      cached: true,
      payload: last.snapshot,
    };
  }

  _resetStatusForIdle() {
    this._statusProbedOnce = false;
    this._state = {
      state: 'unknown', reason: 'not_probed', changedAtMs: 0,
      normalZero: false,
    };
    this._clearCachedStreamData();
  }

  _stopAllTimers() {
    if (this._timerId !== null) { this.clearTimer(this._timerId); this._timerId = null; }
    if (this._heartbeatId !== null) { this.clearTimer(this._heartbeatId); this._heartbeatId = null; }
    this._due = { live: null, vehicles: null, status: null };
    // With no viewers, the hub stops probing and cannot vouch for the last state.
    // The next 0→1 connection must perform an immediate probe rather than reuse it.
    if (this.statusProbe) this._resetStatusForIdle();
  }

  _setMinecraftState(state, reason, extra = {}) {
    const changed = this._state.state !== state || this._state.reason !== reason;
    this._state = {
      state, reason,
      changedAtMs: this.nowMs(),
      normalZero: Boolean(extra.normalZero),
    };
    if (state !== 'running') this._clearCachedStreamData();
    if (changed) {
      this._broadcast('status', {
        schema: SCHEMA, type: 'status', state, reason,
        changedAtMs: this._state.changedAtMs, normalZero: this._state.normalZero,
      });
    }
    this._configureDueForState();
  }

  _configureDueForState() {
    const now = this.nowMonoMs();
    if (this._state.state === 'stopped') {
      this._due.live = null;
      this._due.vehicles = null;
      if (this.statusProbe) {
        this._due.status = now + this.opts.statusProbeStoppedMs;
      } else {
        this._due.status = null;
      }
    } else if (this._state.state === 'starting') {
      this._due.live = null;
      this._due.vehicles = null;
      if (this.statusProbe) this._due.status = now + this.opts.statusProbeStartingMs;
      else this._due.status = null;
    } else {
      if (this._due.live === null) this._due.live = now;
      if (this._due.vehicles === null) {
        const offset = Math.min(2000, Math.round(this.opts.intervalMs / 4));
        this._due.vehicles = now + offset;
      }
      if (this.statusProbe) this._due.status = now + this.opts.statusProbeRunningMs;
      else this._due.status = null;
    }
  }

  _scheduleDueForNewClient() {
    const now = this.nowMonoMs();
    if (this._state.state === 'unknown') {
      if (this.statusProbe) {
        // Wait for the immediate status probe before scheduling normal live/vehicle fetches.
        this._due.live = null;
        this._due.vehicles = null;
        if (this._due.status === null) this._due.status = now;
      } else {
        if (this._due.live === null) this._due.live = now;
        if (this._due.vehicles === null) {
          this._due.vehicles = now + Math.min(2000, Math.round(this.opts.intervalMs / 4));
        }
      }
      return;
    }
    if (this.statusProbe) {
      if (this._state.state === 'stopped' || this._state.state === 'starting') {
        this._due.live = null;
        this._due.vehicles = null;
        if (this._due.status === null) {
          this._due.status = now + (this._state.state === 'stopped'
            ? this.opts.statusProbeStoppedMs
            : this.opts.statusProbeStartingMs);
        }
      } else {
        if (this._due.live === null) this._due.live = now;
        if (this._due.vehicles === null) {
          this._due.vehicles = now + Math.min(2000, Math.round(this.opts.intervalMs / 4));
        }
        // Preserve an already scheduled probe deadline; only initialize when missing.
        if (this._due.status === null) this._due.status = now + this.opts.statusProbeRunningMs;
      }
      return;
    }
    this._configureDueForState();
  }

  _ensureTimer(force = false) {
    if (this._clients.size === 0) return;
    if (this._timerId !== null) {
      if (!force) return;
      this.clearTimer(this._timerId);
      this._timerId = null;
    }
    let next = Infinity;
    for (const v of Object.values(this._due)) if (typeof v === 'number' && v < next) next = v;
    if (!Number.isFinite(next)) return;
    const delay = Math.max(0, next - this.nowMonoMs());
    this._timerId = this.setTimer(() => {
      this._timerId = null;
      if (this._clients.size === 0) return;
      this._tick();
      this._ensureTimer();
    }, delay);
  }

  _ensureHeartbeat() {
    if (this._clients.size === 0) return;
    if (this._heartbeatId !== null) return;
    this._heartbeatId = this.setTimer(() => {
      this._heartbeatId = null;
      if (this._clients.size === 0) return;
      this.stats.heartbeats++;
      this._broadcast('heartbeat', {
        schema: SCHEMA, type: 'heartbeat', emittedAtMs: this.nowMs(),
        note: 'heartbeat does not refresh live/vehicle freshness or auth/visibility expiry',
      });
      this._ensureHeartbeat();
    }, Math.max(1, this.opts.heartbeatMs));
  }

  _tick() {
    if (this._clients.size === 0) return;
    const now = this.nowMonoMs();
    const probeConfigured = Boolean(this.statusProbe);
    if (probeConfigured && this._due.status !== null && now >= this._due.status) {
      const period = this._state.state === 'stopped' ? this.opts.statusProbeStoppedMs
        : (this._state.state === 'starting' ? this.opts.statusProbeStartingMs : this.opts.statusProbeRunningMs);
      this._advanceDue('status', now, period);
      if (!this._inFlight.status) this._probeStatus();
      else if (this._due.status !== null) this._due.status = now + period;
    }
    if (this._state.state !== 'stopped' && this._state.state !== 'starting') {
      for (const kind of ['live', 'vehicles']) {
        if (this._due[kind] === null || now < this._due[kind]) continue;
        this._advanceDue(kind, now, this.opts.intervalMs);
        if (this._inFlight[kind]) {
          if (this._due[kind] !== null) this._due[kind] = now + this.opts.intervalMs;
          continue;
        }
        if (kind === 'live') this._runLive();
        else this._runVehicles();
      }
    }
  }

  _advanceDue(kind, now, period) {
    let next = this._due[kind];
    if (next === null) return;
    do { next += period; } while (next <= now);
    this._due[kind] = next;
  }

  _kick() {
    if (this._clients.size === 0) return;
    Promise.resolve().then(() => {
      if (this._clients.size === 0) return;
      this._tick();
      this._ensureTimer();
    });
  }

  _probeStatus() {
    if (!this.statusProbe || this._inFlight.status || this._clients.size === 0) return;
    this._inFlight.status = true;
    this.stats.statusProbes++;
    Promise.resolve().then(async () => {
      let result = null;
      try { result = await this.statusProbe(); }
      catch { result = { state: 'degraded', reason: 'status_probe_error' }; }
      this._inFlight.status = false;
      if (this._clients.size === 0) return;
      const state = ['running', 'stopped', 'starting', 'degraded'].includes(result?.state) ? result.state : 'degraded';
      const reason = String(result?.reason || 'status_probe');
      this._statusProbedOnce = true;
      // Once a probe reports running, immediately kick a due live/vehicles cycle if it was stopped/starting.
      this._setMinecraftState(state, reason);
      if (state === 'running') this._kick();
      this._ensureTimer(true);
    });
  }

  _sendTo(entry, event, data) {
    if (!entry || entry.closed) return;
    const id = ++this._eventId;
    const frame = eventFrame(event, data, id);
    const bytes = Buffer.byteLength(frame, 'utf8');
    if (bytes > this.opts.maxEventBytes) {
      this.stats.errors++;
      const errFrame = eventFrame('error', { schema: SCHEMA, type: 'error', code: 'SSE_EVENT_TOO_LARGE', emittedAtMs: this.nowMs() }, ++this._eventId);
      try { entry.client.write(errFrame); } catch { /* ignore */ }
      return;
    }
    if (!entry.draining && entry.queue.length === 0) {
      let ok = true;
      try { ok = entry.client.write(frame) !== false; }
      catch { this._dropClient(entry, 'write_error'); return; }
      this.stats.eventsSentBytes += bytes;
      if (ok !== false) return;
      entry.draining = true;
      return;
    }
    if (entry.queuedBytes + bytes > this.opts.maxQueueBytes) {
      this.stats.slowClientsDropped++;
      const errFrame = eventFrame('error', { schema: SCHEMA, type: 'error', code: 'SSE_SLOW_CLIENT_CLOSED', emittedAtMs: this.nowMs() }, ++this._eventId);
      try { entry.client.write(errFrame); } catch { /* ignore */ }
      this._dropClient(entry, 'slow_client');
      return;
    }
    entry.queue.push({ frame, bytes });
    entry.queuedBytes += bytes;
    if (entry.queuedBytes > this.stats.maxQueuedBytesObserved) this.stats.maxQueuedBytesObserved = entry.queuedBytes;
    if (entry.queue.length > this.stats.maxQueueLengthObserved) this.stats.maxQueueLengthObserved = entry.queue.length;
    this._flushClient(entry);
  }

  _flushClient(entry) {
    if (!entry || entry.closed || entry.draining) return;
    while (entry.queue.length > 0) {
      const item = entry.queue[0];
      let ok = true;
      try { ok = entry.client.write(item.frame) !== false; }
      catch { this._dropClient(entry, 'write_error'); return; }
      entry.queue.shift();
      entry.queuedBytes -= item.bytes;
      this.stats.eventsSentBytes += item.bytes;
      if (ok === false) { entry.draining = true; break; }
    }
  }

  _broadcast(event, data) {
    this.stats.eventsBroadcast++;
    for (const entry of Array.from(this._clients.values())) this._sendTo(entry, event, data);
  }

  _runLive() {
    if (this._inFlight.live || this._clients.size === 0) return;
    this._inFlight.live = true;
    this.stats.fetchLive++;
    Promise.resolve().then(async () => {
      let snap = null;
      let errorCode = 'LIVE_UPSTREAM_ERROR';
      try { snap = await this.fetchLive(); }
      catch { snap = null; }
      this._inFlight.live = false;
      if (this._clients.size === 0) return;
      if (snap && snap.ok) {
        this._lastLive = snap;
        this._liveRevision++;
        this.stats.liveErrors = 0;
        const eventId = `live-${this._liveRevision}`;
        this._broadcast('live', {
          schema: SCHEMA, type: 'live', liveRevision: this._liveRevision,
          serverTime: snap.serverTime, fetchedAt: snap.fetchedAt ?? null,
          emittedAtMs: this.nowMs(), eventId,
          payload: snap,
        });
      } else {
        this.stats.liveErrors++;
        this.stats.errors++;
        const rawCode = typeof snap?.error === 'string' && /^[A-Z0-9_]{3,64}$/.test(snap.error) ? snap.error : null;
        if (rawCode) errorCode = rawCode;
        this._broadcast('error', {
          schema: SCHEMA, type: 'error', scope: 'live', code: errorCode,
          emittedAtMs: this.nowMs(),
        });
        if (this.statusProbe && !this._inFlight.status) this._probeStatus();
        else if (!this.statusProbe && this._state.state === 'running') {
          this._setMinecraftState('degraded', 'live_upstream_error');
          this._configureDueForState();
        }
      }
    });
  }

  _runVehicles() {
    if (this._inFlight.vehicles || this._clients.size === 0) return;
    this._inFlight.vehicles = true;
    this.stats.fetchVehicles++;
    Promise.resolve().then(async () => {
      let result = null;
      try { result = await this.fetchVehicles(); }
      catch { result = null; }
      this._inFlight.vehicles = false;
      if (this._clients.size === 0) return;
      if (result && result.ok && result.snapshot) {
        this._lastVehicles = result;
        this._vehiclesRevision++;
        const snapshot = result.snapshot;
        if (!snapshot.partial && Array.isArray(snapshot.vehicles) && snapshot.vehicles.length === 0) {
          // Normal zero is not stopped; record distinction while keeping running state semantics.
          if (this._state.state === 'running') this._state.normalZero = true;
        }
        const emittedAtMs = this.nowMs();
        const emittedMono = this.nowMonoMs();
        const generatedAtMs = Number.isFinite(result.generatedAtMs) ? result.generatedAtMs : emittedAtMs;
        const ageUpperMs = Math.max(0, Math.ceil(Number(result.ageMs) || 0) + Math.max(0, emittedAtMs - generatedAtMs));
        const eventId = `vehicles-${this._vehiclesRevision}`;
        const newGeneration = result.visibilityGeneration !== undefined && result.visibilityGeneration !== null
          ? `g${result.visibilityGeneration}` : `v${this._vehiclesRevision}`;
        if (this._lastVehicleEmission && this._lastVehicleEmission.visibility.generation !== newGeneration
            && !String(this._lastVehicleEmission.visibility.generation || '').startsWith('v')) {
          this._broadcast('invalidate', {
            schema: SCHEMA, type: 'invalidate', reason: 'visibility_generation_changed',
            generation: newGeneration, emittedAtMs,
          });
        }
        // Link event expiry to the actual allowlist validity returned by the origin; only
        // fall back to a bounded TTL when an injected/test fetcher omits expiry metadata.
        const actualValidUntilMs = Number.isFinite(result.visibilityValidUntilMs)
          ? result.visibilityValidUntilMs
          : null;
        const validUntilMs = actualValidUntilMs !== null ? actualValidUntilMs : emittedAtMs + this.opts.liveVisibilityTtlMs;
        const validForMs = Math.max(0, validUntilMs - emittedAtMs);
        const visibility = {
          generation: newGeneration,
          epoch: result.visibilityEpoch ?? null,
          validUntilMs,
          validForMs,
        };
        this._lastVehicleEmission = {
          revision: this._vehiclesRevision, ageUpperMs, visibility, snapshot,
          emittedMono,
        };
        this._broadcast('vehicles', {
          schema: SCHEMA, type: 'vehicles', vehiclesRevision: this._vehiclesRevision,
          eventId, emittedAtMs,
          ageUpperMs,
          deliveryAllowanceMs: this.opts.sseDeliveryAllowanceMs,
          visibility,
          payload: snapshot,
        });
      } else {
        this.stats.vehicleErrors++;
        this.stats.errors++;
        const rawCode = typeof result?.error === 'string' && /^[A-Z0-9_]{3,64}$/.test(result.error) ? result.error : null;
        const code = rawCode || 'VEHICLES_UPSTREAM_ERROR';
        this._broadcast('error', {
          schema: SCHEMA, type: 'error', scope: 'vehicles',
          code, emittedAtMs: this.nowMs(),
        });
        if (code === 'VEHICLES_VISIBILITY_UNAVAILABLE' || code === 'VEHICLES_VISIBILITY_CHANGED' || code === 'VEHICLES_CONFIG_ERROR') {
          this._lastVehicleEmission = null;
          this._broadcast('invalidate', {
            schema: SCHEMA, type: 'invalidate', reason: code, emittedAtMs: this.nowMs(),
          });
        }
        if (this.statusProbe && !this._inFlight.status) this._probeStatus();
      }
    });
  }
}


