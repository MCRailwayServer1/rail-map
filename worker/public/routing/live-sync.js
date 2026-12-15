import { evalPiecewiseKinematicsAtDist } from './network-track.js?v=2';

/**
 * Pure, DOM-independent live snapshot clock synchronization and accuracy-first train motion smoothing.
 *
 * 1. `computeLiveSnapshotAnchor`:
 *    - Anchors `rel` offsets to `data.serverTime` (MTR4 `cachedResponseTime`) instead of `fetchedAt`,
 *      eliminating up to 10-second sawtooth rewinds caused by MTR4's internal departure cache.
 *    - Uses Worker's NTP-synced `X-Server-Time` header so browser PC clock skew never causes jumps.
 *    - Enforces monotonic `serverTime`: ignores older snapshots and preserves the existing monotonic
 *      `performance.now()` anchor when an identical cached snapshot arrives.
 *
 * 2. `TrainVisualSmoother`:
 *    - Uses error-offset decay (zero lag during steady cruising!).
 *    - On snapshot swaps, absorbs small position deltas into a per-train `offset` so there is zero
 *      instantaneous teleport.
 *    - When a train is slightly behind its displayed position (e.g. `deviation` delay increased by +2s),
 *      holds/slows gently instead of reversing backward down the track!
 */

export const DEFAULT_LIVE_STALE_MS = 95_000;
export const MAX_FUTURE_SKEW_MS = 10_000;

/**
 * Evaluate snapshot timestamp freshness against NTP-aligned server clock (or client clock fallback).
 * - Never resets an expired age (`signedAge > liveStaleMs`) back to 0.
 * - Rejects missing/non-positive timestamps and timestamps too far in the future (`> maxFutureSkewMs`).
 * - Clamps tiny negative jitter (`-maxFutureSkewMs <= signedAge < 0`) to `baseOffsetMs = 0`.
 */
export function evaluateLiveFreshness(data, opts = {}) {
  const {
    clientNowMs = Date.now(),
    serverNowHeaderMs = 0,
    rttMs = 0,
    liveStaleMs = DEFAULT_LIVE_STALE_MS,
    maxFutureSkewMs = MAX_FUTURE_SKEW_MS,
  } = opts;

  if (!data || !data.ok) {
    return { valid: false, isStale: true, baseOffsetMs: Infinity, serverTime: 0, reason: 'not_ok' };
  }

  const snapTime = (Number.isFinite(data.serverTime) && Number(data.serverTime) > 0)
    ? Number(data.serverTime)
    : ((Number.isFinite(data.fetchedAt) && Number(data.fetchedAt) > 0) ? Number(data.fetchedAt) : 0);

  if (!(snapTime > 0)) {
    return { valid: false, isStale: true, baseOffsetMs: Infinity, serverTime: 0, reason: 'invalid_timestamp' };
  }

  const rttHalf = Math.min(2000, Math.max(0, Number(rttMs || 0) * 0.5));
  const hasServerHdr = Number.isFinite(serverNowHeaderMs) && Number(serverNowHeaderMs) > 0;
  const refNowMs = hasServerHdr
    ? (Number(serverNowHeaderMs) + rttHalf)
    : Number(clientNowMs);

  if (!Number.isFinite(refNowMs) || refNowMs <= 0) {
    return { valid: false, isStale: true, baseOffsetMs: Infinity, serverTime: snapTime, reason: 'invalid_clock' };
  }

  const signedAge = refNowMs - snapTime;
  if (!Number.isFinite(signedAge) || signedAge < -maxFutureSkewMs) {
    return { valid: false, isStale: true, baseOffsetMs: Infinity, serverTime: snapTime, reason: 'future_timestamp' };
  }

  const baseOffsetMs = signedAge < 0 ? 0 : signedAge;
  const isStale = baseOffsetMs > liveStaleMs;
  return {
    valid: true,
    isStale,
    baseOffsetMs,
    serverTime: snapTime,
    reason: isStale ? 'stale' : 'fresh',
  };
}

/**
 * Resolve how to apply an incoming `/api/live` snapshot against the previous monotonic anchor.
 * Returns:
 *   - `{ action: 'ignore', serverTime, isStale }` when an older cached snapshot arrives out of order
 *   - `{ action: 'keep_anchor', serverTime, ageMs, isStale }` when the exact same MTR4 `serverTime` repeats
 *     (preserves the original monotonic anchor so repeated identical snapshots NEVER extend freshness)
 *   - `{ action: 'replace', baseOffsetMs, fetchedPerf, serverTime, isStale }` when a newer (or offline) snapshot arrives
 */
export function computeLiveSnapshotAnchor(data, prevSnapshot, prevAnchor, opts = {}) {
  const {
    nowPerf = 0,
    clientNowMs = Date.now(),
    serverNowHeaderMs = 0,
    rttMs = 0,
    liveStaleMs = DEFAULT_LIVE_STALE_MS,
    maxFutureSkewMs = MAX_FUTURE_SKEW_MS,
  } = opts;

  if (!data || !data.ok) {
    return { action: 'replace', baseOffsetMs: Infinity, fetchedPerf: nowPerf, serverTime: 0, isStale: true };
  }

  const evalRes = evaluateLiveFreshness(data, {
    clientNowMs,
    serverNowHeaderMs,
    rttMs,
    liveStaleMs,
    maxFutureSkewMs,
  });

  const snapTime = evalRes.serverTime;
  const prevServerTime = Number(prevAnchor?.serverTime || 0);
  if (prevSnapshot?.ok && prevServerTime > 0 && snapTime > 0) {
    const prevBase = Number(prevAnchor?.baseOffsetMs);
    const prevPerf = Number(prevAnchor?.fetchedPerf || 0);
    const prevAgeMs = Number.isFinite(prevBase) ? (prevBase + Math.max(0, nowPerf - prevPerf)) : Infinity;
    if (snapTime < prevServerTime) {
      return {
        action: 'ignore',
        serverTime: prevServerTime,
        ageMs: prevAgeMs,
        isStale: !Number.isFinite(prevAgeMs) || prevAgeMs > liveStaleMs,
      };
    }
    if (snapTime === prevServerTime) {
      return {
        action: 'keep_anchor',
        serverTime: prevServerTime,
        ageMs: prevAgeMs,
        isStale: !Number.isFinite(prevAgeMs) || prevAgeMs > liveStaleMs,
      };
    }
  }

  return {
    action: 'replace',
    baseOffsetMs: evalRes.baseOffsetMs,
    fetchedPerf: nowPerf,
    serverTime: evalRes.valid ? snapTime : 0,
    isStale: evalRes.isStale,
  };
}

/**
 * Per-train error-offset smoother prioritizing positional accuracy and same-route ordering (B-03, L-07):
 *   - Zero lag during steady cruising (`offset === 0`).
 *   - Smoothly eases small/medium snapshot corrections (`<= maxSnapDelta`) exponentially to 0
 *     in BOTH forward and backward directions — whether moving OR stopped (no permanent residual error).
 *   - Immediately snaps large discontinuities (`> maxSnapDelta`), contiguous-run changes (`runId`),
 *     or ambiguous UIDs (`disableSmoothing: true`) so offset never crosses unresolved gaps or
 *     transfers between distinct trains.
 *
 * Scope & limitations (L-07):
 *   - `maxSnapDelta = 40` alone does NOT guarantee cross-route train spacing or prevent all
 *     short-headway ordering inversions; `enforceSameRouteOrdering()` cancels artificial smoother
 *     inversions within the same `(routeId, runId)` without fabricating raw positions.
 *   - Cross-route physical spacing, signaling, and overtaking remain Phase 5 (real vehicle telemetry).
 */
export class TrainVisualSmoother {
  constructor(opts = {}) {
    this.maxSnapDelta = opts.maxSnapDelta ?? 40;      // snap directly if jump > 40 blocks
    this.forwardTauSec = opts.forwardTauSec ?? 0.5;   // smooth forward catch-up time constant
    this.backwardTauSec = opts.backwardTauSec ?? 0.6; // smooth backward convergence time constant (even when stopped)
    this.staleResetMs = opts.staleResetMs ?? 5_000;   // snap after long pauses (e.g. hidden tab)
    this._state = new Map(); // uid -> { rawDist, offset, lastPerf, lastSeenEpoch, runId }
    this._epoch = 0;
  }

  clear() {
    this._state.clear();
  }

  /** Begin a frame evaluation pass. */
  beginFrame() {
    this._epoch++;
  }

  /** Cancel any residual smoother offset for `uid` (used by same-route order guard). */
  resetOffset(uid) {
    const st = this._state.get(uid);
    if (st) st.offset = 0;
  }

  /**
   * Compute smoothed distance for train `uid` given its current raw computed `rawDist` (in blocks)
   * clamped within `[0, maxDist]`.
   * Pass `opts.runId` to isolate smoothing per contiguous resolved track run (L-01/L-07),
   * and `opts.disableSmoothing = true` for ambiguous provisional UIDs (L-06).
   */
  step(uid, rawDist, nowPerf, maxDist = Infinity, opts = {}) {
    const clampedRaw = Math.max(0, Math.min(maxDist, rawDist));
    const runId = opts.runId ?? 0;
    if (opts.disableSmoothing) {
      this._state.delete(uid);
      return clampedRaw;
    }

    const prev = this._state.get(uid);
    if (
      !prev ||
      !Number.isFinite(prev.rawDist) ||
      prev.runId !== runId ||
      (nowPerf - prev.lastPerf) > this.staleResetMs ||
      nowPerf < prev.lastPerf
    ) {
      this._state.set(uid, { rawDist: clampedRaw, offset: 0, lastPerf: nowPerf, lastSeenEpoch: this._epoch, runId });
      return clampedRaw;
    }

    const dtMs = Math.max(0, nowPerf - prev.lastPerf);
    const dtSec = dtMs / 1000;
    const prevRendered = prev.rawDist + prev.offset;
    const rawDelta = clampedRaw - prev.rawDist;

    let offset = prev.offset;
    const maxNormalStep = Math.max(0.5, dtSec * 120 + 2.0);
    if (Math.abs(rawDelta) > this.maxSnapDelta) {
      offset = 0;
    } else if (rawDelta < -0.01 || rawDelta > maxNormalStep) {
      const candidateOffset = prevRendered - clampedRaw;
      offset = Math.abs(candidateOffset) > this.maxSnapDelta ? 0 : candidateOffset;
    }

    if (dtSec > 0 && offset !== 0) {
      const tau = offset < 0 ? this.forwardTauSec : this.backwardTauSec;
      offset *= Math.exp(-dtSec / Math.max(0.05, tau));
      if (Math.abs(offset) < 0.05) offset = 0;
    }

    const rendered = Math.max(0, Math.min(maxDist, clampedRaw + offset));
    prev.rawDist = clampedRaw;
    prev.offset = rendered - clampedRaw;
    prev.lastPerf = nowPerf;
    prev.lastSeenEpoch = this._epoch;
    prev.runId = runId;
    return rendered;
  }

  /**
   * Same-route, same-contiguous-run ordering guard (L-07).
   * If smoothing alone causes two trains on the SAME `(routeId, runId)` to invert their raw front/back order,
   * cancels the offending smoother offsets back to `rawDist` (never alters raw positions and never compares
   * cumulative distances across different routes).
   */
  enforceSameRouteOrdering(entries) {
    if (!Array.isArray(entries) || entries.length < 2) return;
    const groups = new Map();
    for (const ent of entries) {
      if (!ent || !Number.isFinite(ent.rawDist) || !Number.isFinite(ent.renderedDist)) continue;
      const key = `${ent.routeId}::${ent.runId ?? 0}`;
      let arr = groups.get(key);
      if (!arr) {
        arr = [];
        groups.set(key, arr);
      }
      arr.push(ent);
    }

    for (const arr of groups.values()) {
      if (arr.length < 2) continue;
      arr.sort((a, b) => a.rawDist - b.rawDist);
      // Scan for any inversion where a trailing train (smaller rawDist) rendered ahead of a leading train
      for (let i = 0; i < arr.length - 1; i++) {
        const behind = arr[i];
        const ahead = arr[i + 1];
        if (ahead.rawDist - behind.rawDist > 0.1 && behind.renderedDist > ahead.renderedDist) {
          behind.renderedDist = behind.rawDist;
          ahead.renderedDist = ahead.rawDist;
          this.resetOffset(behind.uid);
          this.resetOffset(ahead.uid);
        }
      }
    }
  }

  /** Prune trains that disappeared from the active snapshot. */
  endFrame() {
    for (const [uid, st] of this._state) {
      if (st.lastSeenEpoch !== this._epoch) {
        this._state.delete(uid);
      }
    }
  }
}

/**
 * Provisional train UID generator (B-05, L-06).
 *
 * NOTE: Schedule-based UIDs (`routeId:schedSec`) are PROVISIONAL identifiers until Phase 5
 * provides persistent MTR4 `vehicleId` values (`veh:<id>`).
 * - Within a single frame, `seenCounts` guarantees uniqueness (`#2`, `#3` suffix on same-second collisions).
 * - Across snapshots, same-second duplicates CANNOT be reliably distinguished by array order alone;
 *   use `assignFrameTrainUids()` to mark those duplicates `ambiguous: true` so smoothing and camera follow
 *   do not silently attach to a different train.
 */
export function makeLiveTrainUid(routeId, serverTimeMs, relMs, seenCounts = null, vehicleId = null) {
  if (vehicleId !== null && vehicleId !== undefined && String(vehicleId) !== '') {
    return `veh:${vehicleId}`;
  }
  const schedSec = Math.round(((Number(serverTimeMs) || 0) + Number(relMs || 0)) / 1000);
  const base = `${routeId}:${schedSec}`;
  if (!seenCounts) return base;
  const n = (seenCounts.get(base) || 0) + 1;
  seenCounts.set(base, n);
  return n === 1 ? base : `${base}#${n}`;
}

/**
 * Assign frame-unique UIDs and explicitly flag same-second duplicates as `ambiguous: true` (L-06).
 * Input: `entries` = `[{ rel, vehicleId? }, ...]`.
 * Output: array parallel to `entries` of `{ uid, baseKey, ambiguous, uidSource }`.
 */
export function assignFrameTrainUids(routeId, serverTimeMs, entries) {
  const baseCounts = new Map();
  const prelim = entries.map((e) => {
    if (e?.vehicleId !== null && e?.vehicleId !== undefined && String(e.vehicleId) !== '') {
      return { baseKey: `veh:${e.vehicleId}`, isVehicleId: true };
    }
    const schedSec = Math.round(((Number(serverTimeMs) || 0) + Number(e?.rel || 0)) / 1000);
    const baseKey = `${routeId}:${schedSec}`;
    baseCounts.set(baseKey, (baseCounts.get(baseKey) || 0) + 1);
    return { baseKey, isVehicleId: false };
  });

  const occ = new Map();
  return prelim.map((p) => {
    if (p.isVehicleId) {
      return { uid: p.baseKey, baseKey: p.baseKey, ambiguous: false, uidSource: 'vehicle_id' };
    }
    const total = baseCounts.get(p.baseKey) || 1;
    const idx = (occ.get(p.baseKey) || 0) + 1;
    occ.set(p.baseKey, idx);
    const uid = idx === 1 ? p.baseKey : `${p.baseKey}#${idx}`;
    return {
      uid,
      baseKey: p.baseKey,
      ambiguous: total > 1,
      uidSource: total > 1 ? 'schedule_ambiguous' : 'schedule_provisional',
    };
  });
}

/**
 * Derive train display metadata strictly consistent with the post-smoothing rendered distance (B-07, L-10).
 * When a piecewise kinematics profile is available for the active hop, uses `evalPiecewiseKinematicsAtDist()`
 * so rendered map position and detail panel speed/phase/ETA share the exact same kinematic model.
 *
 * Accepts either:
 *   - Network contiguous-run coordinates (`opts.track`, `opts.runId`, `opts.hopProfiles`), OR
 *   - Legacy continuous `rt._stopDists` coordinates (backwards-compatible with existing tests & fallback).
 */
export function deriveTrainStateAtDist(rt, centerDist, rawState, durs, dwells, nHops, opts = {}) {
  const stops = rt?.stops || [];
  const track = opts.track || null;
  const runId = opts.runId ?? -1;
  const hopProfiles = opts.hopProfiles || null;

  // Determine stop distances along the active coordinate space (run-local or legacy route-global)
  let hopStart = 0;
  let hopEnd = nHops - 1;
  let getHopBounds;
  if (track && runId >= 0 && track.runs?.[runId]) {
    const run = track.runs[runId];
    hopStart = run.startHop;
    hopEnd = run.endHop;
    getHopBounds = (h) => ({ d0: track.hops[h].runStartDist, d1: track.hops[h].runEndDist });
  } else if (rt?._stopDists && stops.length >= 2 && nHops > 0) {
    getHopBounds = (h) => ({ d0: rt._stopDists[h], d1: rt._stopDists[h + 1] ?? rt._stopDists[h] });
  } else {
    return { ...rawState, telemetryEstimated: true };
  }

  // If smoother made negligible change (<= 0.5 blocks), raw kinematic state is already exact
  if (Math.abs(centerDist - rawState.rawCenterDist) <= 0.5) {
    return {
      stopped: rawState.stopped,
      speedKmh: rawState.speedKmh,
      phase: rawState.phase,
      curStopIdx: rawState.curStopIdx,
      hopFrac: rawState.hopFrac,
      atStopName: rawState.atStopName,
      nextStopName: rawState.nextStopName,
      etaSec: rawState.etaSec,
      telemetryEstimated: true,
    };
  }

  // Locate hop [k, k+1] within active run containing rendered `centerDist`
  let k = hopStart;
  for (let h = hopStart; h <= hopEnd; h++) {
    const { d0 } = getHopBounds(h);
    if (centerDist >= d0 - 1e-6) k = h;
    else break;
  }
  const { d0, d1 } = getHopBounds(k);
  const hopDist = Math.max(0, d1 - d0);
  const localDist = Math.max(0, Math.min(hopDist, centerDist - d0));
  const hopFrac = hopDist > 1e-4 ? Math.max(0, Math.min(1, localDist / hopDist)) : 0;

  // Check boundary stop conditions (within 0.5 blocks of stop endpoint while raw state is stopped there)
  if (rawState.stopped) {
    if (rawState.curStopIdx === k && localDist <= 0.5) {
      return {
        stopped: true,
        speedKmh: 0,
        phase: 'stopped',
        curStopIdx: k,
        hopFrac: 0,
        atStopName: (stops[k]?.name || '').split('|')[0],
        nextStopName: (stops[k + 1]?.name || '終点').split('|')[0],
        etaSec: rawState.etaSec,
        telemetryEstimated: true,
      };
    }
    if (rawState.curStopIdx === k + 1 && hopDist - localDist <= 0.5) {
      return {
        stopped: true,
        speedKmh: 0,
        phase: 'stopped',
        curStopIdx: k + 1,
        hopFrac: 0,
        atStopName: (stops[k + 1]?.name || '').split('|')[0],
        nextStopName: (stops[k + 2]?.name || '終点').split('|')[0],
        etaSec: rawState.etaSec,
        telemetryEstimated: true,
      };
    }
  }

  // Prefer exact inverse kinematics on the piecewise speed profile when available (L-10)
  const prof = hopProfiles?.[k];
  let speedKmh;
  let phase;
  let etaSec;
  if (prof && prof.phases && prof.phases.length > 0 && prof.totalDist > 1e-4) {
    const inv = evalPiecewiseKinematicsAtDist(prof, localDist);
    speedKmh = Math.round(inv.speedMps * 3.6);
    phase = inv.phase === 'stopped' ? (hopFrac > 0.5 ? 'decel' : 'accel') : inv.phase;
    etaSec = Math.max(0, Math.round(inv.remSec));
  } else {
    const hopDurSec = Math.max(1, Number(durs[k] || 1000)) / 1000;
    const remFrac = Math.max(0, 1 - hopFrac);
    etaSec = Math.max(0, Math.round(remFrac * hopDurSec));
    const avgKmh = hopDist > 0 ? Math.round((hopDist / hopDurSec) * 3.6) : 0;
    speedKmh = rawState.stopped ? Math.max(1, Math.min(avgKmh, 30)) : rawState.speedKmh;
    phase = rawState.stopped ? (hopFrac > 0.7 ? 'decel' : 'cruise') : rawState.phase;
  }

  return {
    stopped: false,
    speedKmh,
    phase,
    curStopIdx: k,
    hopFrac,
    atStopName: '',
    nextStopName: (stops[k + 1]?.name || '終点').split('|')[0],
    etaSec,
    telemetryEstimated: true,
  };
}

/**
 * Classify Japanese MTR train service label & badge color accurately (checking 特快/特別快速 before 快速).
 */
export function inferTrainServiceType(rt) {
  const s = `${rt?.name || ''} ${rt?.number || ''}`;
  if (rt?.mode === 1) return { label: 'ロープウェイ', bg: '#f59e0b' };
  if (rt?.mode === 2) return { label: '航路', bg: '#2dd4bf' };
  if (rt?.mode === 3) return { label: '航空', bg: '#0ea5e9' };
  if (/新幹線/.test(s)) return { label: '新幹線', bg: '#f43f5e' };
  if (/astral/i.test(s)) return { label: '新幹線 / 特急', bg: '#f43f5e' };
  if (/特別快速|特快/.test(s)) return { label: '特快', bg: '#ec4899' };
  if (/区間快速|区快/.test(s)) return { label: '区間快速', bg: '#06b6d4' };
  if (/通勤快速/.test(s)) return { label: '通勤快速', bg: '#6366f1' };
  if (/特急|limited/i.test(s)) return { label: '特急', bg: '#ef4444' };
  if (/準急/.test(s)) return { label: '準急', bg: '#84cc16' };
  if (/急行|express/i.test(s)) return { label: '急行', bg: '#f97316' };
  if (/快速|rapid/i.test(s)) return { label: '快速', bg: '#3b82f6' };
  if (/普通|各停|local/i.test(s)) return { label: '普通', bg: '#22c55e' };
  return { label: '列車', bg: rt?.color || '#38bdf8' };
}
