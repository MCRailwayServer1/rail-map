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

/**
 * Resolve how to apply an incoming `/api/live` snapshot against the previous monotonic anchor.
 * Returns:
 *   - `{ action: 'ignore' }` when an older cached snapshot arrives out of order
 *   - `{ action: 'keep_anchor', serverTime }` when the exact same MTR4 `serverTime` snapshot repeats
 *   - `{ action: 'replace', baseOffsetMs, fetchedPerf, serverTime }` when a newer (or offline) snapshot arrives
 */
export function computeLiveSnapshotAnchor(data, prevSnapshot, prevAnchor, opts = {}) {
  const {
    nowPerf = 0,
    clientNowMs = Date.now(),
    serverNowHeaderMs = 0,
    rttMs = 0,
    liveStaleMs = 95_000,
  } = opts;

  if (!data || !data.ok) {
    return { action: 'replace', baseOffsetMs: 0, fetchedPerf: nowPerf, serverTime: 0 };
  }

  const snapTime = (Number.isFinite(data.serverTime) && Number(data.serverTime) > 0)
    ? Number(data.serverTime)
    : (Number.isFinite(data.fetchedAt) ? Number(data.fetchedAt) : 0);

  const prevServerTime = Number(prevAnchor?.serverTime || 0);
  if (prevSnapshot?.ok && prevServerTime > 0 && snapTime > 0) {
    if (snapTime < prevServerTime) {
      return { action: 'ignore', serverTime: prevServerTime };
    }
    if (snapTime === prevServerTime) {
      return { action: 'keep_anchor', serverTime: prevServerTime };
    }
  }

  const rttHalf = Math.min(2000, Math.max(0, Number(rttMs || 0) * 0.5));
  const refNowMs = (Number.isFinite(serverNowHeaderMs) && serverNowHeaderMs > 0)
    ? (Number(serverNowHeaderMs) + rttHalf)
    : Number(clientNowMs);

  const rawAge = snapTime > 0 ? (refNowMs - snapTime) : 0;
  const baseOffsetMs = (Number.isFinite(rawAge) && rawAge >= 0 && rawAge <= liveStaleMs) ? rawAge : 0;
  return {
    action: 'replace',
    baseOffsetMs,
    fetchedPerf: nowPerf,
    serverTime: snapTime,
  };
}

/**
 * Per-train error-offset smoother that prevents visual teleports & backward rewinds
 * when live snapshots refresh or MTR4 `deviation` shifts.
 */
export class TrainVisualSmoother {
  constructor(opts = {}) {
    this.maxSnapDelta = opts.maxSnapDelta ?? 180;      // snap directly if jump > 180 blocks
    this.forwardTauSec = opts.forwardTauSec ?? 1.5;    // smooth forward catch-up time constant
    this.maxHoldBackDist = opts.maxHoldBackDist ?? 70; // never visibly reverse for delays up to 70 blocks
    this.reverseCrawlMps = opts.reverseCrawlMps ?? 2.5;// very gentle drift only if > maxHoldBackDist
    this.staleResetMs = opts.staleResetMs ?? 5_000;    // snap after long pauses (e.g. hidden tab)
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
    const prev = this._state.get(uid);
    if (!prev || !Number.isFinite(prev.rawDist) || (nowPerf - prev.lastPerf) > this.staleResetMs || nowPerf < prev.lastPerf) {
      this._state.set(uid, { rawDist, offset: 0, lastPerf: nowPerf, lastSeenEpoch: this._epoch });
      return Math.max(0, Math.min(maxDist, rawDist));
    }

    const dtMs = Math.max(0, nowPerf - prev.lastPerf);
    const dtSec = dtMs / 1000;
    const prevRendered = prev.rawDist + prev.offset;
    const rawDelta = rawDist - prev.rawDist;

    let offset = prev.offset;
    if (Math.abs(rawDelta) > this.maxSnapDelta) {
      // Huge jump (e.g. loop wrap or stale resume): snap cleanly
      offset = 0;
    } else {
      // Detect snapshot jump vs normal forward integration:
      // Absorb any discontinuous jump (backward rawDelta or abnormal forward jump > 120 m/s) into offset!
      const maxNormalStep = Math.max(0.5, dtSec * 120 + 2.0);
      if (rawDelta < -0.01 || rawDelta > maxNormalStep) {
        offset = prevRendered - rawDist;
        if (Math.abs(offset) > this.maxSnapDelta) {
          offset = 0;
        }
      }

      if (dtSec > 0 && offset !== 0) {
        if (offset < 0) {
          // Displayed train is behind true position -> smoothly catch up forward
          offset *= Math.exp(-dtSec / this.forwardTauSec);
          if (Math.abs(offset) < 0.05) offset = 0;
        } else if (offset > 0) {
          // Displayed train is ahead of true position (delay increased):
          // Hold/slow gently forward so the real train catches up — NEVER rewind backward!
          if (rawDelta > 0) {
            // Absorb up to 75% of forward raw movement so train crawls forward at >=25% speed until caught up
            const absorb = Math.min(offset, rawDelta * 0.75);
            offset -= absorb;
          } else if (offset > this.maxHoldBackDist) {
            // Very large overshoot (>70 blocks) while stopped: gently ease down
            offset = Math.max(this.maxHoldBackDist, offset - this.reverseCrawlMps * dtSec);
          }
          if (offset < 0.05) offset = 0;
        }
      }
    }

    const rendered = Math.max(0, Math.min(maxDist, rawDist + offset));
    prev.rawDist = rawDist;
    prev.offset = rendered - rawDist;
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
