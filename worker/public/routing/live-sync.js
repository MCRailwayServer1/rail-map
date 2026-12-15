/**
 * Pure, DOM-independent live snapshot clock synchronization and anti-rewind train motion smoothing.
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
 * Per-train error-offset smoother prioritizing positional accuracy and relative train ordering:
 *   - Zero lag during steady cruising (`offset === 0`).
 *   - Smoothly eases small/medium snapshot corrections (`<= maxSnapDelta`) exponentially to 0
 *     in BOTH forward and backward directions — whether moving OR stopped (no permanent residual error!).
 *   - Immediately snaps large discontinuities (`> maxSnapDelta`) so train spacing and front/back
 *     ordering never stay inverted or visually overlapped.
 */
export class TrainVisualSmoother {
  constructor(opts = {}) {
    this.maxSnapDelta = opts.maxSnapDelta ?? 40;      // snap directly if jump > 40 blocks (preserves spacing & order!)
    this.forwardTauSec = opts.forwardTauSec ?? 0.5;   // smooth forward catch-up time constant
    this.backwardTauSec = opts.backwardTauSec ?? 0.6; // smooth backward convergence time constant (even when stopped!)
    this.staleResetMs = opts.staleResetMs ?? 5_000;   // snap after long pauses (e.g. hidden tab)
    this._state = new Map(); // uid -> { rawDist, offset, lastPerf, lastSeenEpoch }
    this._epoch = 0;
  }

  clear() {
    this._state.clear();
  }

  /** Begin a frame evaluation pass. */
  beginFrame() {
    this._epoch++;
  }

  /**
   * Compute smoothed `centerDist` for train `uid` given its current raw computed `rawDist` (in blocks)
   * clamped within `[0, maxDist]`.
   */
  step(uid, rawDist, nowPerf, maxDist = Infinity) {
    const clampedRaw = Math.max(0, Math.min(maxDist, rawDist));
    const prev = this._state.get(uid);
    if (!prev || !Number.isFinite(prev.rawDist) || (nowPerf - prev.lastPerf) > this.staleResetMs || nowPerf < prev.lastPerf) {
      this._state.set(uid, { rawDist: clampedRaw, offset: 0, lastPerf: nowPerf, lastSeenEpoch: this._epoch });
      return clampedRaw;
    }

    const dtMs = Math.max(0, nowPerf - prev.lastPerf);
    const dtSec = dtMs / 1000;
    const prevRendered = prev.rawDist + prev.offset;
    const rawDelta = clampedRaw - prev.rawDist;

    let offset = prev.offset;
    // Detect discontinuous jump in raw position vs normal forward integration
    const maxNormalStep = Math.max(0.5, dtSec * 120 + 2.0);
    if (Math.abs(rawDelta) > this.maxSnapDelta) {
      // Large jump: snap immediately so train ordering and spacing stay faithful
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
    return rendered;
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
 * Generate a collision-free, snapshot-stable train UID from routeId + scheduled departure epoch (1s resolution).
 * Pass a per-frame `seenCounts` Map so even two departures within the exact same second get distinct `#2`, `#3` UIDs.
 */
export function makeLiveTrainUid(routeId, serverTimeMs, relMs, seenCounts = null) {
  const schedSec = Math.round(((Number(serverTimeMs) || 0) + Number(relMs || 0)) / 1000);
  const base = `${routeId}:${schedSec}`;
  if (!seenCounts) return base;
  const n = (seenCounts.get(base) || 0) + 1;
  seenCounts.set(base, n);
  return n === 1 ? base : `${base}#${n}`;
}

/**
 * Derive train display metadata strictly consistent with the post-smoothing rendered `centerDist`.
 * Prevents contradictions such as showing a train mid-segment on the map while its detail card claims "stopped at station".
 */
export function deriveTrainStateAtDist(rt, centerDist, rawState, durs, dwells, nHops) {
  const stops = rt?.stops || [];
  const stopDists = rt?._stopDists;
  if (!stopDists || stops.length < 2 || nHops <= 0) {
    return rawState;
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
    };
  }

  // Check if rendered position is right at a stop where the train is actually stopped
  if (rawState.stopped && rawState.curStopIdx >= 0 && rawState.curStopIdx < stopDists.length) {
    if (Math.abs(centerDist - stopDists[rawState.curStopIdx]) <= 0.5) {
      return {
        stopped: true,
        speedKmh: 0,
        phase: 'stopped',
        curStopIdx: rawState.curStopIdx,
        hopFrac: 0,
        atStopName: rawState.atStopName,
        nextStopName: rawState.nextStopName,
        etaSec: rawState.etaSec,
      };
    }
  }

  // Locate the hop [k, k+1] containing the rendered centerDist
  let k = 0;
  for (let i = 0; i < nHops; i++) {
    if (centerDist >= stopDists[i] - 1e-6) k = i;
    else break;
  }
  const d0 = stopDists[k];
  const d1 = stopDists[k + 1] ?? d0;
  const hopDist = Math.max(0, d1 - d0);
  const hopFrac = hopDist > 1e-4 ? Math.max(0, Math.min(1, (centerDist - d0) / hopDist)) : 0;
  const hopDurSec = Math.max(1, Number(durs[k] || 1000)) / 1000;

  // If rendered position is strictly at an endpoint stop (< 0.5m) and speed is ~0
  if (hopFrac <= 0.001 && rawState.stopped && rawState.curStopIdx === k) {
    return {
      stopped: true,
      speedKmh: 0,
      phase: 'stopped',
      curStopIdx: k,
      hopFrac: 0,
      atStopName: (stops[k]?.name || '').split('|')[0],
      nextStopName: (stops[k + 1]?.name || '終点').split('|')[0],
      etaSec: rawState.etaSec,
    };
  }

  const remFrac = Math.max(0, 1 - hopFrac);
  const etaSec = Math.max(0, Math.round(remFrac * hopDurSec));
  const avgKmh = hopDist > 0 ? Math.round((hopDist / hopDurSec) * 3.6) : 0;
  const speedKmh = rawState.stopped ? Math.max(1, Math.min(avgKmh, 30)) : rawState.speedKmh;
  const phase = rawState.stopped
    ? (hopFrac > 0.7 ? 'decel' : 'cruise')
    : rawState.phase;

  return {
    stopped: false,
    speedKmh,
    phase,
    curStopIdx: k,
    hopFrac,
    atStopName: '',
    nextStopName: (stops[k + 1]?.name || '終点').split('|')[0],
    etaSec,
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
