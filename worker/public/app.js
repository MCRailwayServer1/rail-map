/**
 * High-FPS (60-120fps) GPU-friendly Minecraft Terrain + MTR4/Create/FTB Chunks Tile Viewer
 * Features:
 *  - Multi-zoom 512x512 JXL/WebP tile pyramid with createImageBitmap off-thread decode
 *  - Curved MTR4 rails & Create Bezier tracks with surface/elevated/underground depth styles
 *  - MTR & Create stations with unified search, click inspector, route stop tables, and
 *    inter-station distance calculator (both straight-line & shortest rail-network path!)
 */

import { RailMap3D } from './view3d.js?v=34';

const appEl = document.getElementById('app');
const canvas = document.getElementById('map-canvas');
const ctx = canvas.getContext('2d', { alpha: false });
const hudCoords = document.getElementById('hud-coords');
const liveBadge = document.getElementById('live-badge');
const scaleLabelEl = document.getElementById('scale-label');
const scaleLineEl = document.getElementById('scale-line');
const scaleBarEl = document.getElementById('scale-bar');
const compassBtn = document.getElementById('compass-btn');
const compassRoseEl = document.getElementById('compass-rose');
const compassDirEl = document.getElementById('compass-dir');
const fmtBadge = document.getElementById('fmt-badge');
const searchInput = document.getElementById('station-search');
const searchResults = document.getElementById('search-results');
const toastEl = document.getElementById('toast');
const followBannerEl = document.getElementById('follow-banner');
const followBannerInfoBtn = document.getElementById('follow-banner-info');
const followBannerTextEl = document.getElementById('follow-banner-text');
const btnUnfollow = document.getElementById('btn-unfollow');
const pinChipEl = document.getElementById('pin-chip');
const btnPinJump = document.getElementById('btn-pin-jump');
const btnPinUndo = document.getElementById('btn-pin-undo');
const btnPinClear = document.getElementById('btn-pin-clear');
const ctxMenuEl = document.getElementById('ctx-menu');
const ctxHeadEl = document.getElementById('ctx-head');
const ctxPinBtn = document.getElementById('ctx-pin');
const ctxDelPinBtn = document.getElementById('ctx-del-pin');
const ctxCopyCoordBtn = document.getElementById('ctx-copy-coord');
const ctxCopyTpBtn = document.getElementById('ctx-copy-tp');
const ctxShareSpotBtn = document.getElementById('ctx-share-spot');

const sidePanel = document.getElementById('side-panel');
const tabInfo = document.getElementById('tab-info');
const tabTrains = document.getElementById('tab-trains');
const trainViewEl = document.getElementById('train-view');
const tabMeasure = document.getElementById('tab-measure');
const tabRoutes = document.getElementById('tab-routes');
const pickerFromEl = document.getElementById('picker-from');
const pickerToEl = document.getElementById('picker-to');
const mViasEl = document.getElementById('m-vias');
const selMode = document.getElementById('m-mode');
const mLiveBar = document.getElementById('m-live-bar');
const btnSchedLive = document.getElementById('btn-sched-live');
const btnSchedStd = document.getElementById('btn-sched-std');
const btnSchedRefresh = document.getElementById('btn-sched-refresh');
const selRouteWrap = document.getElementById('m-route-wrap');
const selRoute = document.getElementById('m-route');
const mResult = document.getElementById('m-result');
const pickBanner = document.getElementById('pick-banner');
const pickBannerText = document.getElementById('pick-banner-text');
const routeFilter = document.getElementById('route-filter');
const routeList = document.getElementById('route-list');

const CELL_SIZE = 1024;
const LIVE_STALE_MS = 90_000;

function getMaxCacheTiles() {
  // Viewport-proportional 2D tile cache cap (48..128 tiles = 48..128 MiB decoded RGBA max, mobile-friendly)
  const cols = Math.ceil((viewW || 1280) / 256) + 2;
  const rows = Math.ceil((viewH || 720) / 256) + 2;
  return Math.max(48, Math.min(128, cols * rows * 2));
}

// Viewer state
let manifest = null;
let overlay = null;
let view3d = null;
const tileSets = new Map();
const tileCache = new Map();
let tileExt = 'jxl';
let tileVer = '1';

// Unified Y-aware spatial index for Painter's Algorithm grade-separated rendering
// Each cell stores a Float32Array of 6-tuples: [x1, z1, x2, z2, yBand, styleCode]
// styleCode: 0..2 = MTR Train (surface/underground/elevated), 3 = Cable Car, 4 = Boat, 5 = Airplane,
//            10 + gauge*3 + depth = Create
const railSpatialGrid = new Map();
const MTR_MODE_META = [
  null,
  { label: 'ロープウェイ', tagCls: 'tag-cable', color: '#f59e0b', dash: [7, 5] },
  { label: '航路', tagCls: 'tag-boat', color: '#2dd4bf', dash: [3, 5] },
  { label: '航空', tagCls: 'tag-air', color: '#e879f9', dash: [10, 6] },
];
const CREATE_GAUGE_STYLE = [
  { color: '#c084fc', bg: 'rgba(30,16,44,0.86)', border: 'rgba(192,132,252,0.52)', fg: '#f5d0fe', lwMul: 1.0, tagCls: 'tag-create', tagLabel: 'Create' },
  { color: '#fb923c', bg: 'rgba(42,20,8,0.88)', border: 'rgba(251,146,60,0.58)', fg: '#ffedd5', lwMul: 1.15, tagCls: 'tag-mono', tagLabel: 'モノレール' },
  { color: '#4ade80', bg: 'rgba(10,36,20,0.88)', border: 'rgba(74,222,128,0.52)', fg: '#dcfce7', lwMul: 0.78, tagCls: 'tag-narrow', tagLabel: '狭軌' },
  { color: '#f43f5e', bg: 'rgba(46,12,22,0.88)', border: 'rgba(244,63,94,0.55)', fg: '#ffe4e6', lwMul: 1.35, tagCls: 'tag-wide', tagLabel: '広軌' },
];

// Prepped stations & station-to-station rail graphs
let mtrStations = [];    // { key: "m:0", kind: "mtr", id, name, shortName, cx, cz, x1, x2, z1, z2, labelW }
let createStations = []; // { key: "c:0", kind: "create", id, name, shortName, cx, cy, cz, labelW }
let allStations = [];
const stationByKey = new Map();
const mtrAdj = new Map();    // id -> [[neighborId, dist], ...]
const createAdj = new Map(); // id -> [[neighborId, dist], ...]
const routeById = new Map(); // routeIdHex -> route object (with precomputed _hopArcs)
const throughOutByRouteIdx = new Map(); // fromRIdx -> [{ toRIdx, stationId, dwellMs }]
const throughInByRouteIdx = new Map();  // toRIdx -> [{ fromRIdx, stationId, dwellMs }]

// Live MTR trains & online players state
let liveSnapshot = null;     // latest /api/live JSON
let liveFetchedPerf = 0;     // performance.now() when snapshot was received
let liveBaseOffsetMs = 0;    // snapshot wall-clock age on arrival (compensates R2/edge cache delay)
let liveTrainsCache = [];    // latest computed active trains for hover/click hit-testing
let livePlayersCache = [];   // pre-measured players { name, x, z, labelW, routeId }
let liveMarkedStale = false; // tracks transition from fresh LIVE -> stale offline state
let liveAnimTimer = 0;
let liveFreshTimer = 0;
let selectedTrainUid = null; // currently inspected live train in JR East view
let followTrainUid = null;   // camera auto-follow target train uid
let lastFollowPerf = 0;      // previous frame timestamp for smooth 60-120fps follow damping
let coordPins = [];          // [{ x, z, y }] multi-pin coordinates + straight-line distance
let ctxTarget = null;        // { x, y, z, nearPinIdx } for right-click context menu
let trainFilterText = '';    // filter text inside running trains list
let trainUiTimer = 0;

// Highlight / selection state
let selectedStation = null;
let highlightedRoute = null;
let measureFromKey = '';
let measureToKey = '';
let measureVias = [];            // ['m:12', ...] intermediate waypoint station keys
let measureDirectIdx = 0;        // selected direct/multi-route candidate index
let measureUseLive = true;       // prefer real-time MTR4 departure schedules when LIVE is online
let measureHighlight = null;     // { segments: [{ pts, color, dashed }], markers: [{ x, z, kind, tag }] }
let mapPickTarget = null;        // null or { kind: 'from'|'to'|'via', idx?: number, label: string, reopenPanel: boolean }

// Camera
let camX = 0;
let camZ = 0;
let scale = 0.25;
let viewW = 1;
let viewH = 1;
let dpr = 1;

const layers = {
  terrain: true,
  buildings: true,
  mtr: true,
  trains: true,
  trainCars: true,
  players: true,
  depth: false,
  routes: false,
  create: true,
  createSt: true,
  ftb: true,
  labels: true,
  grid: false,
};

let dirty = true;
let rafId = 0;
let _last3dHlSig = '';
let _lastScaleSig = '';
let _lastCompassSig = '';
let _lastFollowBannerSig = '';
let topbarHeightPx = 56;
const HUD_3D_HINT = '左ドラッグ/1本指:回転  右ドラッグ/2本指:移動  ホイール/ピンチ:拡縮 | 駅・列車クリックで詳細';
const SCALE_STEPS = [1, 2, 5, 10, 20, 50, 100, 200, 500, 1000, 2000, 5000, 10000, 20000, 50000];
const CARDINAL_EN = ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'];
const CARDINAL_JA = ['北', '北東', '東', '南東', '南', '南西', '西', '北西'];

function updateScaleBar(pxPerBlock, is3d = false) {
  if (!scaleLabelEl || !scaleLineEl || !Number.isFinite(pxPerBlock) || pxPerBlock <= 0) return;
  const maxPx = window.innerWidth <= 760 ? 96 : 136;
  let chosen = SCALE_STEPS[0];
  for (let i = 0; i < SCALE_STEPS.length; i++) {
    const s = SCALE_STEPS[i];
    if (s * pxPerBlock <= maxPx) chosen = s;
    else break;
  }
  const barPx = Math.max(24, Math.round(chosen * pxPerBlock));
  const label = chosen >= 1000 ? `${chosen / 1000} km` : `${chosen} m`;
  const sig = `${barPx}|${label}|${is3d ? 1 : 0}`;
  if (sig === _lastScaleSig) return;
  _lastScaleSig = sig;
  scaleLabelEl.textContent = is3d ? `~${label}` : label;
  scaleLineEl.style.width = `${barPx}px`;
  if (scaleBarEl) {
    scaleBarEl.title = is3d
      ? `画面中央付近の縮尺: 約 ${label} (1ブロック = 1m)`
      : `縮尺: ${label} = ${barPx}px (1ブロック = 1m)`;
  }
}

function updateCompass(yawRad = 0, is3d = false) {
  if (!compassRoseEl || !compassDirEl) return;
  const deg = Math.round(((yawRad * 180) / Math.PI) * 2) / 2;
  // Look direction bearing clockwise from North (-Z): bearing = -yaw
  const bearing = (((-yawRad * 180) / Math.PI) % 360 + 360) % 360;
  const idx = Math.round(bearing / 45) % 8;
  const sig = `${deg}|${idx}|${is3d ? 1 : 0}`;
  if (sig === _lastCompassSig) return;
  _lastCompassSig = sig;
  compassRoseEl.style.transform = `rotate(${deg}deg)`;
  compassDirEl.textContent = CARDINAL_EN[idx];
  if (compassBtn) {
    compassBtn.title = is3d
      ? `上方向: ${CARDINAL_JA[idx]} (${CARDINAL_EN[idx]} / ${Math.round(bearing)}°) — クリックで北を上にする`
      : `上方向: 北 (N / -Z) | 右: 東 (E / +X)`;
  }
}

function sync3dHighlight(force = false) {
  if (!view3d) return;
  let segments = [];
  if (measureHighlight?.segments?.length) {
    segments = measureHighlight.segments;
  } else if (highlightedRoute?.pts?.length >= 2) {
    segments = [{ pts: highlightedRoute.pts, color: highlightedRoute.color || '#38bdf8' }];
  }
  const stKey = selectedStation?.key || '';
  const trUid = selectedTrainUid || '';
  const sig = `${stKey}|${trUid}|${measureHighlight ? 'm' + segments.length + ':' + (segments[0]?.pts?.length || 0) : ''}|${highlightedRoute ? (highlightedRoute.id || highlightedRoute.name) : ''}`;
  if (!force && sig === _last3dHlSig) return;
  _last3dHlSig = sig;
  view3d.setHighlight({ segments, selectedStationKey: stKey || null, selectedTrainUid: trUid || null });
}

function focusWorld(x, z, { y = null, minScale = 0.95, dist3d = 280 } = {}) {
  if (!Number.isFinite(x) || !Number.isFinite(z)) return;
  camX = x;
  camZ = z;
  if (scale < minScale) scale = minScale;
  if (view3d && view3d.active) {
    view3d.focusOn(x, z, y, dist3d);
  }
  updateHash();
}

function scheduleRender() {
  dirty = true;
  if (!rafId) rafId = requestAnimationFrame(frame);
  if (view3d && view3d.active) {
    sync3dHighlight(false);
    view3d.scheduleRender();
  }
}

function showToast(msg) {
  toastEl.textContent = msg;
  toastEl.classList.remove('hidden');
  clearTimeout(showToast._t);
  showToast._t = setTimeout(() => toastEl.classList.add('hidden'), 1800);
}

function fmtDist(m) {
  if (m >= 1000) return `${(m / 1000).toFixed(2)} km (${Math.round(m).toLocaleString()} m)`;
  return `${Math.round(m).toLocaleString()} m`;
}

function fmtDistShort(m) {
  if (m >= 1000) return `${(m / 1000).toFixed(2)} km`;
  return `${Math.round(m)} m`;
}

function fmtDur(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return '';
  const totalSec = Math.round(ms / 1000);
  if (totalSec < 60) return `${totalSec}秒`;
  const h = Math.floor(totalSec / 3600);
  const m = Math.floor((totalSec % 3600) / 60);
  const s = totalSec % 60;
  if (h > 0) return `${h}時間${String(m).padStart(2, '0')}分`;
  return s > 0 ? `${m}分${String(s).padStart(2, '0')}秒` : `${m}分`;
}

function fmtClock(epochMs, withSec = false) {
  if (!Number.isFinite(epochMs)) return '';
  const dt = new Date(epochMs);
  const hh = String(dt.getHours()).padStart(2, '0');
  const mm = String(dt.getMinutes()).padStart(2, '0');
  if (!withSec) return `${hh}:${mm}`;
  const ss = String(dt.getSeconds()).padStart(2, '0');
  return `${hh}:${mm}:${ss}`;
}

function fmtCountdown(waitMs) {
  if (!Number.isFinite(waitMs)) return '';
  if (waitMs <= 15_000) return 'まもなく発';
  return `あと${fmtDur(waitMs)}発`;
}

function fmtPlatform(pf) {
  const s = String(pf || '').trim();
  if (!s) return '';
  if (/(番線|線|ホーム|本)$/.test(s)) return s;
  return `${s}番線`;
}

function pfBadgeHtml(pf, suffix = '', extraCls = '') {
  const label = fmtPlatform(pf);
  if (!label) return '';
  return `<span class="pf-badge${extraCls ? ' ' + extraCls : ''}">${escHtml(label + suffix)}</span>`;
}

function hasLiveDepartures(nowPerf = performance.now()) {
  return isLiveFresh(nowPerf) && Boolean(liveSnapshot?.routes) && Object.keys(liveSnapshot.routes).length > 0;
}

function syncMeasureLiveToggleUi() {
  const liveAvail = hasLiveDepartures();
  const usingLive = liveAvail && measureUseLive;
  if (btnSchedLive) {
    btnSchedLive.disabled = !liveAvail;
    btnSchedLive.textContent = liveAvail ? '● 今すぐ (LIVE)' : '○ LIVE 停止中';
    btnSchedLive.classList.toggle('active', usingLive);
    btnSchedLive.classList.toggle('is-live', usingLive);
  }
  if (btnSchedStd) {
    btnSchedStd.classList.toggle('active', !usingLive);
  }
  if (btnSchedRefresh) {
    btnSchedRefresh.classList.toggle('hidden', !usingLive);
  }
}

function getRouteTiming(rt) {
  if (!rt) return null;
  if (rt.id && liveSnapshot?.ok) {
    const tm = liveSnapshot.timings?.[rt.id];
    if (tm && Array.isArray(tm.d) && tm.d.length > 0) {
      return { d: tm.d, w: (Array.isArray(tm.w) && tm.w.length > 0) ? tm.w : (rt.dwells || []), source: 'live' };
    }
    const lr = liveSnapshot.routes?.[rt.id];
    if (lr && Array.isArray(lr.durations) && lr.durations.length > 0) {
      return { d: lr.durations, w: (Array.isArray(lr.dwells) && lr.dwells.length > 0) ? lr.dwells : (rt.dwells || []), source: 'live' };
    }
  }
  if (Array.isArray(rt.estDurs) && rt.estDurs.length > 0) {
    return { d: rt.estDurs, w: rt.dwells || [], source: 'est' };
  }
  return null;
}

function getThroughDwellMs(fromRt, link) {
  const tm = getRouteTiming(fromRt);
  if (tm?.source === 'live' && Array.isArray(tm.w) && tm.w.length > 0) {
    const lastW = Number(tm.w[tm.w.length - 1] || 0);
    if (lastW > 0 && lastW <= 600_000) return lastW;
  }
  const dw = Number(link?.dwellMs || 0);
  return dw > 0 ? dw : 20_000;
}

// Exact MTR4 travel time (ms) from stop startIdx to stop endIdx (including intermediate stop dwells)
function getRouteSpanTimeMs(rt, startIdx = 0, endIdx = null) {
  const tm = getRouteTiming(rt);
  if (!tm || !Array.isArray(tm.d) || tm.d.length === 0) return null;
  const last = endIdx !== null ? Math.min(endIdx, tm.d.length) : tm.d.length;
  if (last <= startIdx) return 0;
  let total = 0;
  for (let i = startIdx; i < last; i++) {
    total += Number(tm.d[i] || 0);
    if (i > startIdx && tm.w && tm.w[i]) {
      total += Number(tm.w[i] || 0);
    }
  }
  return total;
}

// Exact trapezoidal velocity profile (acceleration -> cruise -> braking) for hop distance D (blocks) and duration T (sec)
function evalTrapezoidKinematics(D, T, accel, decel, t) {
  if (T <= 1e-4 || D <= 1e-4) return { dist: D, speedMps: 0, phase: 'stopped' };
  const tc = Math.max(0, Math.min(T, t));
  const a = Math.max(0.25, accel || 1.0);
  const d = Math.max(0.25, decel || 1.3);
  const k = 0.5 * (1 / a + 1 / d);
  const disc = T * T - 4 * k * D;

  if (disc >= 0) {
    const vc = (T - Math.sqrt(disc)) / (2 * k);
    const t1 = vc / a;
    const t2 = vc / d;
    if (tc < t1) {
      return { dist: 0.5 * a * tc * tc, speedMps: a * tc, phase: 'accel' };
    }
    if (tc <= T - t2) {
      return { dist: 0.5 * a * t1 * t1 + vc * (tc - t1), speedMps: vc, phase: 'cruise' };
    }
    const rem = T - tc;
    return { dist: Math.max(0, D - 0.5 * d * rem * rem), speedMps: d * rem, phase: 'brake' };
  }

  // Short hop (triangular accel->brake profile with proportional accel/decel ratio)
  const tPeak = T * (d / (a + d));
  const vPeak = (2 * D) / T;
  if (tc < tPeak) {
    const aEff = vPeak / Math.max(1e-4, tPeak);
    return { dist: 0.5 * aEff * tc * tc, speedMps: aEff * tc, phase: 'accel' };
  }
  const rem = T - tc;
  const dEff = vPeak / Math.max(1e-4, T - tPeak);
  return { dist: Math.max(0, D - 0.5 * dEff * rem * rem), speedMps: dEff * rem, phase: 'brake' };
}

function escHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function w2sX(wx) { return (wx - camX) * scale + viewW * 0.5; }
function w2sZ(wz) { return (wz - camZ) * scale + viewH * 0.5; }
function s2wX(sx) { return (sx - viewW * 0.5) / scale + camX; }
function s2wZ(sy) { return (sy - viewH * 0.5) / scale + camZ; }

function pickZoomLevel() {
  if (!manifest) return 0;
  const ideal = Math.floor(Math.log2(Math.max(1e-6, 1 / scale)));
  return Math.max(manifest.zoomMin, Math.min(manifest.zoomMax, ideal));
}

function evictOldTiles() {
  const maxTiles = getMaxCacheTiles();
  if (tileCache.size <= maxTiles) return;
  const entries = Array.from(tileCache.entries()).sort((a, b) => {
    const aLoad = a[1].state === 'loading' ? 1 : 0;
    const bLoad = b[1].state === 'loading' ? 1 : 0;
    return aLoad - bLoad || a[1].ts - b[1].ts;
  });
  const dropCount = tileCache.size - Math.floor(maxTiles * 0.8);
  for (let i = 0; i < dropCount; i++) {
    const [k, v] = entries[i];
    v.abort?.abort();
    if (v.bmp && typeof v.bmp.close === 'function') v.bmp.close();
    tileCache.delete(k);
  }
}

let tileRetryTimer = 0;
let tileRetryAt = Infinity;
function scheduleTileRetry() {
  let earliest = Infinity;
  for (const [, v] of tileCache) {
    if (v.state === 'err' && Number.isFinite(v.retryAt) && v.retryAt < earliest) {
      earliest = v.retryAt;
    }
  }
  if (!Number.isFinite(earliest)) return;
  if (tileRetryTimer && tileRetryAt <= earliest) return;
  if (tileRetryTimer) clearTimeout(tileRetryTimer);
  tileRetryAt = earliest;
  const delay = Math.max(250, Math.ceil(earliest - performance.now()) + 100);
  tileRetryTimer = setTimeout(() => {
    tileRetryTimer = 0;
    tileRetryAt = Infinity;
    const now = performance.now();
    let cleared = 0;
    for (const [k, v] of tileCache) {
      if (v.state === 'err' && now >= (v.retryAt || 0)) {
        tileCache.delete(k);
        cleared++;
      }
    }
    // Only visible tiles are re-fetched during render; off-screen expired errors stay evicted (no loop!)
    if (cleared > 0 && !document.hidden && (!view3d || !view3d.active)) scheduleRender();
    scheduleTileRetry();
  }, delay);
}

function getTile(z, tx, ty) {
  const zSet = tileSets.get(z);
  if (!zSet || !zSet.has(`${tx},${ty}`)) return null;
  const key = `${z}/${tx}/${ty}`;
  const now = performance.now();
  let entry = tileCache.get(key);
  if (entry) {
    if (entry.state === 'err' && now >= (entry.retryAt || 0)) {
      tileCache.delete(key);
    } else {
      entry.ts = now;
      return entry;
    }
  }
  const abort = new AbortController();
  entry = { state: 'loading', bmp: null, ts: now, retryAt: 0, abort };
  tileCache.set(key, entry);
  evictOldTiles();

  fetch(`/tiles/${z}/${tx}/${ty}.${tileExt}?v=${tileVer}`, { signal: abort.signal })
    .then((res) => {
      if (res.status === 401) { location.href = '/auth/login'; throw new Error('Unauthorized'); }
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return res.blob();
    })
    .then((blob) => createImageBitmap(blob))
    .then((bmp) => {
      // Prevent orphaned ImageBitmap leak if entry was evicted mid-flight
      if (tileCache.get(key) !== entry) {
        if (bmp && typeof bmp.close === 'function') bmp.close();
        return;
      }
      entry.bmp = bmp;
      entry.abort = null;
      entry.state = 'ready';
      entry.ts = performance.now();
      scheduleRender();
    })
    .catch(() => {
      if (tileCache.get(key) === entry) {
        entry.abort = null;
        entry.state = 'err';
        entry.retryAt = performance.now() + 15_000;
        scheduleTileRetry();
      }
    });
  return entry;
}

function drawParentFallback(z, tx, ty, sx, sy, sizePx) {
  if (!manifest) return;
  let pz = z + 1;
  let ptx = Math.floor(tx / 2);
  let pty = Math.floor(ty / 2);
  while (pz <= manifest.zoomMax) {
    const pe = tileCache.get(`${pz}/${ptx}/${pty}`);
    if (pe && pe.state === 'ready' && pe.bmp) {
      const span = 1 << (pz - z);
      const subX = tx - ptx * span;
      const subY = ty - pty * span;
      const srcSize = 512 / span;
      ctx.drawImage(pe.bmp, subX * srcSize, subY * srcSize, srcSize, srcSize, sx, sy, sizePx, sizePx);
      return;
    }
    pz++;
    ptx = Math.floor(ptx / 2);
    pty = Math.floor(pty / 2);
  }
}

function insertRailSegment(x1, z1, x2, z2, yBand, styleCode) {
  const gx0 = Math.floor(Math.min(x1, x2) / CELL_SIZE);
  const gx1 = Math.floor(Math.max(x1, x2) / CELL_SIZE);
  const gz0 = Math.floor(Math.min(z1, z2) / CELL_SIZE);
  const gz1 = Math.floor(Math.max(z1, z2) / CELL_SIZE);
  for (let gx = gx0; gx <= gx1; gx++) {
    for (let gz = gz0; gz <= gz1; gz++) {
      const k = `${gx},${gz}`;
      let arr = railSpatialGrid.get(k);
      if (!arr) { arr = []; railSpatialGrid.set(k, arr); }
      arr.push(x1, z1, x2, z2, yBand, styleCode);
    }
  }
}

function buildSpatialIndexes() {
  railSpatialGrid.clear();
  mtrAdj.clear();
  createAdj.clear();
  stationByKey.clear();
  if (!overlay) return;

  for (const r of overlay.mtrRails) {
    // 3D segment format: [x1, y1, z1, x2, y2, z2, depth, mode?]
    const mode = r.length >= 8 ? r[7] : 0;
    const cls = r[6] === 1 ? 1 : (r[6] === 2 ? 2 : 0);
    const sc = mode === 1 ? 3 : (mode === 2 ? 4 : (mode === 3 ? 5 : cls));
    const y = (r[1] + r[4]) * 0.5;
    // 2-block elevation bands: same-level switches merge smoothly, overpasses (>=3 blocks higher) bridge cleanly!
    const yBand = Math.floor(y / 2);
    insertRailSegment(r[0], r[2], r[3], r[5], yBand, sc);
  }

  for (const c of overlay.createRails) {
    // 3D segment format: [x1, y1, z1, x2, y2, z2, depth, gauge]
    const cls = c[6] === 1 ? 1 : (c[6] === 2 ? 2 : 0);
    const gauge = (c[7] >= 0 && c[7] <= 3) ? c[7] : 0;
    const y = (c[1] + c[4]) * 0.5;
    const yBand = Math.floor(y / 2);
    insertRailSegment(c[0], c[2], c[3], c[5], yBand, 10 + gauge * 3 + cls);
  }

  for (const [k, arr] of railSpatialGrid.entries()) {
    railSpatialGrid.set(k, new Float32Array(arr));
  }

  // Pre-measure all MTR & Create station labels ONCE
  ctx.font = 'bold 11px system-ui, sans-serif';
  mtrStations = (overlay.stations || []).map((s, idx) => {
    const id = s.id !== undefined ? s.id : idx;
    const shortName = s.name.split('|')[0];
    const obj = {
      ...s,
      id,
      kind: 'mtr',
      key: `m:${id}`,
      shortName,
      labelW: Math.ceil(ctx.measureText(shortName).width) + 10,
    };
    stationByKey.set(obj.key, obj);
    return obj;
  });

  createStations = (overlay.createStations || []).map((s, idx) => {
    const id = s.id !== undefined ? s.id : idx;
    const shortName = s.name;
    const obj = {
      ...s,
      id,
      kind: 'create',
      key: `c:${id}`,
      shortName,
      labelW: Math.ceil(ctx.measureText(shortName).width) + 10,
    };
    stationByKey.set(obj.key, obj);
    return obj;
  });

  allStations = [...mtrStations, ...createStations];

  for (const edge of (overlay.mtrStationGraph || [])) {
    const [a, b, d, pts] = edge;
    if (!mtrAdj.has(a)) mtrAdj.set(a, []);
    if (!mtrAdj.has(b)) mtrAdj.set(b, []);
    mtrAdj.get(a).push([b, d, pts || null]);
    mtrAdj.get(b).push([a, d, pts ? pts.slice().reverse() : null]);
  }
  for (const edge of (overlay.createStationGraph || [])) {
    const [a, b, d, pts] = edge;
    if (!createAdj.has(a)) createAdj.set(a, []);
    if (!createAdj.has(b)) createAdj.set(b, []);
    createAdj.get(a).push([b, d, pts || null]);
    createAdj.get(b).push([a, d, pts ? pts.slice().reverse() : null]);
  }

  // Precompute routeId lookup + continuous route arc-length & elevation table aligned to exact platform midpoints!
  routeById.clear();
  for (const rt of (overlay.routes || [])) {
    if (!rt.id) continue;
    const stops = rt.stops || [];
    const pts = rt.pts || [];
    if (pts.length < 2 || stops.length < 2) continue;

    const fullCum = new Float64Array(pts.length);
    let cAcc = 0;
    for (let j = 1; j < pts.length; j++) {
      cAcc += Math.hypot(pts[j][0] - pts[j - 1][0], pts[j][1] - pts[j - 1][1]);
      fullCum[j] = cAcc;
    }

    const stopDists = new Float64Array(stops.length);
    const stopPi = new Int32Array(stops.length);
    for (let k = 0; k < stops.length; k++) {
      const pi = Math.max(0, Math.min(pts.length - 1, stops[k].pi ?? 0));
      stopPi[k] = pi;
      stopDists[k] = fullCum[pi];
    }

    const fullYs = new Float32Array(pts.length);
    const hasExactY = pts[0].length >= 3 && Number.isFinite(pts[0][2]);
    if (hasExactY) {
      for (let j = 0; j < pts.length; j++) {
        fullYs[j] = Number.isFinite(pts[j][2]) ? pts[j][2] : (j > 0 ? fullYs[j - 1] : 70);
      }
    } else {
      const y0 = mtrStations[stops[0].sid]?.cy ?? 70;
      for (let j = 0; j <= stopPi[0]; j++) fullYs[j] = y0;
      for (let k = 0; k < stops.length - 1; k++) {
        const i0 = stopPi[k], i1 = stopPi[k + 1];
        const d0 = fullCum[i0], d1 = fullCum[i1];
        const yA = mtrStations[stops[k].sid]?.cy ?? 70;
        const yB = mtrStations[stops[k + 1].sid]?.cy ?? 70;
        const span = Math.max(1e-6, d1 - d0);
        for (let j = i0; j <= i1; j++) {
          const frac = (fullCum[j] - d0) / span;
          fullYs[j] = yA + (yB - yA) * frac;
        }
      }
      const yLast = mtrStations[stops[stops.length - 1].sid]?.cy ?? 70;
      for (let j = stopPi[stops.length - 1]; j < pts.length; j++) fullYs[j] = yLast;
    }

    rt._fullPts = pts;
    rt._fullCum = fullCum;
    rt._fullYs = fullYs;
    rt._stopDists = stopDists;
    rt._totalArc = cAcc;
    rt._title = routeTitleAndSub(rt).title;
    routeById.set(rt.id, rt);
  }

  // Build same-train through-service / service-type change (種別変更) lookup maps
  throughOutByRouteIdx.clear();
  throughInByRouteIdx.clear();
  const routeIdxById = new Map();
  (overlay.routes || []).forEach((rt, idx) => {
    if (rt.id) routeIdxById.set(rt.id, idx);
  });
  for (const link of (overlay.throughLinks || [])) {
    const fromRIdx = routeIdxById.get(link.fromId);
    const toRIdx = routeIdxById.get(link.toId);
    if (fromRIdx === undefined || toRIdx === undefined || fromRIdx === toRIdx) continue;
    const entry = {
      fromRIdx,
      toRIdx,
      stationId: link.stationId,
      dwellMs: Number(link.dwellMs || 20000),
    };
    if (!throughOutByRouteIdx.has(fromRIdx)) throughOutByRouteIdx.set(fromRIdx, []);
    throughOutByRouteIdx.get(fromRIdx).push(entry);
    if (!throughInByRouteIdx.has(toRIdx)) throughInByRouteIdx.set(toRIdx, []);
    throughInByRouteIdx.get(toRIdx).push(entry);
  }
}

function sampleRouteAtDist(rt, targetDist) {
  const pts = rt._fullPts;
  const cum = rt._fullCum;
  const ys = rt._fullYs;
  if (!pts || pts.length === 0) return { x: 0, y: 70, z: 0, angle: 0 };
  if (pts.length === 1 || rt._totalArc <= 1e-6) return { x: pts[0][0], y: ys[0] ?? 70, z: pts[0][1], angle: 0 };
  const target = Math.max(0, Math.min(rt._totalArc, targetDist));
  let lo = 0, hi = cum.length - 1;
  while (lo + 1 < hi) {
    const mid = (lo + hi) >> 1;
    if (cum[mid] <= target) lo = mid; else hi = mid;
  }
  const segLen = Math.max(1e-6, cum[hi] - cum[lo]);
  const t = (target - cum[lo]) / segLen;
  const x = pts[lo][0] + (pts[hi][0] - pts[lo][0]) * t;
  const z = pts[lo][1] + (pts[hi][1] - pts[lo][1]) * t;
  const y = ys[lo] + (ys[hi] - ys[lo]) * t;
  const angle = Math.atan2(pts[hi][1] - pts[lo][1], pts[hi][0] - pts[lo][0]);
  return { x, y, z, angle };
}

function getLiveAgeMs(nowPerf = performance.now()) {
  if (!liveSnapshot || !liveSnapshot.ok) return Infinity;
  const localElapsed = Math.max(0, nowPerf - liveFetchedPerf);
  if (Number.isFinite(liveSnapshot.fetchedAt)) {
    const wallAge = Date.now() - liveSnapshot.fetchedAt;
    return Math.max(localElapsed, wallAge > -15_000 ? Math.max(0, wallAge) : localElapsed);
  }
  return localElapsed;
}

function isLiveFresh(nowPerf = performance.now()) {
  return Boolean(liveSnapshot?.ok) && getLiveAgeMs(nowPerf) <= LIVE_STALE_MS;
}

function precomputeLiveSchedule(snapshot) {
  if (!snapshot || !snapshot.routes) return;
  for (const [rid, rLive] of Object.entries(snapshot.routes)) {
    const rt = routeById.get(rid);
    if (!rt || !rt.stops) continue;
    const durs = rLive.durations || [];
    const dwells = rLive.dwells || [];
    const nHops = Math.min(rt.stops.length - 1, durs.length);
    if (nHops <= 0) continue;
    let totalDur = 0;
    const stopArrOff = new Float64Array(rt.stops.length);
    const stopDepOff = new Float64Array(rt.stops.length);
    const dwell0 = dwells[0] || 0;
    stopArrOff[0] = -dwell0;
    stopDepOff[0] = 0;
    let tCursor = 0;
    for (let k = 0; k < nHops; k++) {
      const hop = durs[k] || 0;
      const dwNext = dwells[k + 1] || 0;
      totalDur += hop + dwNext;
      tCursor += hop;
      stopArrOff[k + 1] = tCursor;
      tCursor += dwNext;
      stopDepOff[k + 1] = tCursor;
    }
    rLive._nHops = nHops;
    rLive._totalDur = totalDur;
    rLive._dwell0 = dwell0;
    rLive._stopArrOff = stopArrOff;
    rLive._stopDepOff = stopDepOff;

    // Sorted departure list [{ t0: rel + dev, dev }] for O(log N) real-time transit routing
    const depList = [];
    for (const grp of (rLive.departures || [])) {
      const dev = Number(grp.dev || 0);
      for (const rel of (grp.rels || [])) {
        depList.push({ t0: Number(rel) + dev, dev });
      }
    }
    depList.sort((a, b) => a.t0 - b.t0);
    const dedup = [];
    for (const d of depList) {
      if (dedup.length === 0 || Math.abs(d.t0 - dedup[dedup.length - 1].t0) > 1000) {
        dedup.push(d);
      }
    }
    rLive._depList = dedup;
  }
}

// Binary search for up to maxCount real departures at stop sIdx with depMs >= minRelMs (relative to "now")
function findNextLiveDeps(rLive, sIdx, minRelMs, dtSinceFetch, maxCount = 1) {
  const deps = rLive?._depList;
  if (!deps || deps.length === 0 || !rLive._stopDepOff) return [];
  const off = rLive._stopDepOff[sIdx];
  if (!Number.isFinite(off)) return [];
  const minT0 = minRelMs + dtSinceFetch - off;
  let lo = 0, hi = deps.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (deps[mid].t0 < minT0) lo = mid + 1;
    else hi = mid;
  }
  const out = [];
  for (let i = lo; i < deps.length && out.length < maxCount; i++) {
    const d = deps[i];
    out.push({
      depMs: d.t0 + off - dtSinceFetch,
      t0: d.t0,
      dev: d.dev,
    });
  }
  return out;
}

// Match the exact same-vehicle continuation departure on toLive (sIdx = 0) after service-type change (種別変更)
function matchThroughLiveDep(toLive, expectedDepMs, dtSinceFetch, tolMs = 25_000) {
  const deps = toLive?._depList;
  if (!deps || deps.length === 0) return null;
  const targetT0 = expectedDepMs + dtSinceFetch;
  let lo = 0, hi = deps.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (deps[mid].t0 < targetT0) lo = mid + 1;
    else hi = mid;
  }
  let best = null;
  let bestDiff = tolMs + 1;
  for (let i = Math.max(0, lo - 1); i <= Math.min(deps.length - 1, lo); i++) {
    const diff = Math.abs(deps[i].t0 - targetT0);
    if (diff < bestDiff) {
      bestDiff = diff;
      best = deps[i];
    }
  }
  if (!best || bestDiff > tolMs) return null;
  return {
    depMs: best.t0 - dtSinceFetch,
    t0: best.t0,
    dev: best.dev,
  };
}

function computeLiveTrains(nowPerf = performance.now()) {
  if (!isLiveFresh(nowPerf) || !liveSnapshot.routes) return [];
  const dtSinceFetch = liveBaseOffsetMs + Math.max(0, nowPerf - liveFetchedPerf);
  const out = [];

  for (const [rid, rLive] of Object.entries(liveSnapshot.routes)) {
    const rt = routeById.get(rid);
    if (!rt || !rt._fullPts || rt._fullPts.length < 2) continue;
    const stops = rt.stops;
    const durs = rLive.durations || [];
    const dwells = rLive.dwells || [];
    const nHops = rLive._nHops || Math.min(stops.length - 1, durs.length);
    if (nHops <= 0) continue;

    const totalDur = rLive._totalDur ?? 0;
    const dwell0 = rLive._dwell0 ?? (dwells[0] || 0);
    const carsN = Math.max(1, Number(rt.cars || 4));
    const carLen = Math.max(4, Number(rt.carLen || 20));
    const accel = Number(rt.accel || 1.0);
    const decel = Number(rt.decel || 1.3);
    const totalTrainLen = carsN * carLen;
    const destName = (stops[stops.length - 1]?.name || '').split('|')[0];
    const stopArrOff = rLive._stopArrOff || new Float64Array(stops.length);
    const stopDepOff = rLive._stopDepOff || new Float64Array(stops.length);

    const depGroups = rLive.departures || [];
    for (let gi = 0; gi < depGroups.length; gi++) {
      const grp = depGroups[gi];
      const dev = grp.dev || 0;
      for (const rel of (grp.rels || [])) {
        // elapsed = ms since this train departed stop 0
        const elapsed = dtSinceFetch - (rel + dev);
        if (elapsed < -dwell0 || elapsed > totalDur) continue;

        const uid = `${rid}:${Math.round(((liveSnapshot.serverTime || 0) + rel) / 30000)}`;
        let centerDist = 0;
        let stopped = false;
        let speedKmh = 0;
        let phase = 'stopped';
        let curStopIdx = 0;
        let hopFrac = 0;
        let atStopName = '';
        let nextStopName = (stops[1]?.name || '').split('|')[0];
        let etaSec = 0;

        if (elapsed < 0) {
          centerDist = rt._stopDists[0];
          stopped = true;
          curStopIdx = 0;
          atStopName = (stops[0].name || '').split('|')[0];
          etaSec = Math.max(0, Math.round(-elapsed / 1000));
        } else {
          let rem = elapsed;
          for (let k = 0; k < nHops; k++) {
            const hopDur = Math.max(1, durs[k]);
            if (rem < hopDur) {
              const d0 = rt._stopDists[k];
              const d1 = rt._stopDists[k + 1];
              const hopDist = Math.max(0, d1 - d0);
              const kin = evalTrapezoidKinematics(hopDist, hopDur / 1000, accel, decel, rem / 1000);
              centerDist = d0 + kin.dist;
              speedKmh = Math.round(kin.speedMps * 3.6);
              phase = kin.phase;
              stopped = false;
              curStopIdx = k;
              hopFrac = hopDist > 1e-4 ? Math.max(0, Math.min(1, kin.dist / hopDist)) : (rem / hopDur);
              nextStopName = (stops[k + 1]?.name || '').split('|')[0];
              etaSec = Math.max(0, Math.round((hopDur - rem) / 1000));
              break;
            }
            rem -= hopDur;
            const dw = dwells[k + 1] || 0;
            if (rem <= dw || k === nHops - 1) {
              centerDist = rt._stopDists[k + 1];
              stopped = true;
              curStopIdx = k + 1;
              atStopName = (stops[k + 1]?.name || '').split('|')[0];
              nextStopName = (stops[k + 2]?.name || '終点').split('|')[0];
              etaSec = Math.max(0, Math.round((dw - rem) / 1000));
              break;
            }
            rem -= dw;
          }
        }

        const headPos = sampleRouteAtDist(rt, centerDist);
        // Build articulated per-car segments centered strictly on centerDist (exact platform center when stopped!)
        const carSegs = [];
        const gap = Math.min(1.1, carLen * 0.12);
        const frontMost = centerDist + totalTrainLen * 0.5;
        for (let ci = 0; ci < carsN; ci++) {
          const dFront = Math.max(0, Math.min(rt._totalArc, frontMost - ci * carLen));
          const dBack = Math.max(0, Math.min(rt._totalArc, frontMost - ci * carLen - (carLen - gap)));
          const pF = sampleRouteAtDist(rt, dFront);
          const pB = sampleRouteAtDist(rt, dBack);
          carSegs.push({
            x1: pF.x, y1: pF.y, z1: pF.z,
            x2: pB.x, y2: pB.y, z2: pB.z,
          });
        }

        out.push({
          uid,
          routeId: rid,
          route: rt,
          color: rt.color || '#38bdf8',
          name: rt._title || rt.name,
          destName,
          cars: carsN,
          carLen,
          carSegs,
          x: headPos.x, y: headPos.y, z: headPos.z, angle: headPos.angle,
          stopped,
          speedKmh,
          phase,
          curStopIdx,
          hopFrac,
          elapsed,
          stopArrOff,
          stopDepOff,
          atStopName,
          nextStopName,
          etaSec,
          devSec: Math.round(dev / 1000),
        });
      }
    }
  }
  return out;
}

function getStationLiveArrivals(stationId, limit = 6) {
  if (!isLiveFresh() || !liveSnapshot.routes) return [];
  const dtSinceFetch = liveBaseOffsetMs + Math.max(0, performance.now() - liveFetchedPerf);
  const hits = [];
  for (const [rid, rLive] of Object.entries(liveSnapshot.routes)) {
    const rt = routeById.get(rid);
    if (!rt) continue;
    const stops = rt.stops || [];
    const durs = rLive.durations || [];
    const dwells = rLive.dwells || [];
    for (let si = 0; si < stops.length; si++) {
      if (stops[si].sid !== stationId) continue;
      let offsetArr = 0;
      for (let k = 0; k < si && k < durs.length; k++) {
        offsetArr += durs[k] + (k > 0 ? (dwells[k] || 0) : 0);
      }
      const dw = dwells[si] || 0;
      const dest = (stops[stops.length - 1]?.name || '').split('|')[0];
      for (const grp of (rLive.departures || [])) {
        const dev = grp.dev || 0;
        for (const rel of (grp.rels || [])) {
          const arrInMs = (rel + dev + offsetArr) - dtSinceFetch;
          const depInMs = arrInMs + dw;
          if (depInMs >= -2000 && arrInMs <= 900_000) {
            hits.push({
              route: rt,
              rIdx: overlay.routes.indexOf(rt),
              title: rt._title || rt.name,
              dest,
              pf: stops[si].pf || '',
              arrSec: Math.round(arrInMs / 1000),
              depSec: Math.round(depInMs / 1000),
              devSec: Math.round(dev / 1000),
            });
          }
        }
      }
    }
  }
  hits.sort((a, b) => a.arrSec - b.arrSec);
  return hits.slice(0, limit);
}

async function pollLiveMtr() {
  if (document.hidden) return;
  try {
    const hadTimings = Boolean(liveSnapshot?.timings);
    const res = await fetch('/api/live', { cache: 'no-store' });
    if (res.status === 401 || !res.ok) return;
    const data = await res.json();
    liveSnapshot = data;
    liveFetchedPerf = performance.now();
    const rawWallAge = Number.isFinite(data.fetchedAt) ? (Date.now() - data.fetchedAt) : 0;
    liveBaseOffsetMs = rawWallAge > 0 && rawWallAge <= LIVE_STALE_MS ? rawWallAge : 0;
    precomputeLiveSchedule(data);

    const fresh = isLiveFresh(liveFetchedPerf);
    ctx.font = 'bold 11px system-ui, sans-serif';
    livePlayersCache = fresh
      ? (data.players || []).map((p) => ({
          ...p,
          labelW: Math.ceil(ctx.measureText(p.name || 'Player').width) + 12,
        }))
      : [];

    if (liveBadge) {
      if (fresh) {
        liveMarkedStale = false;
        const trs = computeLiveTrains(liveFetchedPerf);
        liveTrainsCache = trs;
        liveBadge.textContent = `● LIVE 列車:${trs.length} 人:${livePlayersCache.length}`;
        liveBadge.classList.remove('hidden', 'stale');
      } else if (data.ok && Number.isFinite(data.fetchedAt)) {
        liveMarkedStale = true;
        liveTrainsCache = [];
        liveBadge.textContent = '○ LIVE 停止中';
        liveBadge.classList.remove('hidden');
        liveBadge.classList.add('stale');
      } else {
        liveMarkedStale = false;
        liveTrainsCache = [];
        liveBadge.classList.add('hidden');
        liveBadge.classList.remove('stale');
      }
    }
    if (!hadTimings && data.timings) {
      renderRouteList();
    }
    syncMeasureLiveToggleUi();
    if (!hadTimings && fresh && measureFromKey && measureToKey && !sidePanel.classList.contains('hidden') && !tabMeasure.classList.contains('hidden')) {
      recalcMeasure({ fit: false });
    }
    if (selectedStation && !sidePanel.classList.contains('hidden') && !tabInfo.classList.contains('hidden')) {
      renderStationInfo(selectedStation);
    }
    scheduleRender();
    ensureLiveAnimLoop();
  } catch {
    // Offline or no live upstream — silently keep static map working
  }
}

function checkLiveFreshness() {
  if (!liveSnapshot?.ok || liveMarkedStale) return;
  if (!isLiveFresh()) {
    liveMarkedStale = true;
    liveTrainsCache = [];
    livePlayersCache = [];
    syncMeasureLiveToggleUi();
    if (liveBadge) {
      liveBadge.textContent = '○ LIVE 停止中';
      liveBadge.classList.remove('hidden');
      liveBadge.classList.add('stale');
    }
    if (selectedStation && !sidePanel.classList.contains('hidden') && !tabInfo.classList.contains('hidden')) {
      renderStationInfo(selectedStation);
    }
    scheduleRender();
  }
}

function ensureLiveAnimLoop() {
  if (!liveFreshTimer) {
    // Independent 2D/3D freshness watchdog (works even with 0 trains or while in 3D view!)
    liveFreshTimer = setInterval(checkLiveFreshness, 2000);
  }
  if (liveAnimTimer) return;
  liveAnimTimer = setInterval(() => {
    if (document.hidden || (view3d && view3d.active)) return;
    if (isLiveFresh() && layers.trains && Object.keys(liveSnapshot?.routes || {}).length > 0) {
      scheduleRender();
    }
  }, 50); // smooth 20fps live train motion only when fresh trains are active!
}

function pointToSegDist(px, py, ax, ay, bx, by) {
  const dx = bx - ax, dy = by - ay;
  const lenSq = dx * dx + dy * dy;
  if (lenSq < 1e-6) return Math.hypot(px - ax, py - ay);
  const t = Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / lenSq));
  return Math.hypot(px - (ax + dx * t), py - (ay + dy * t));
}

function findLiveTrainAtScreen(mx, my) {
  if (!layers.trains || liveTrainsCache.length === 0) return null;
  let best = null;
  let bestD = 15;
  for (let i = 0; i < liveTrainsCache.length; i++) {
    const tr = liveTrainsCache[i];
    let d = Math.hypot(w2sX(tr.x) - mx, w2sZ(tr.z) - my);
    if (layers.trainCars && tr.carSegs && tr.carSegs.length > 0) {
      for (let ci = 0; ci < tr.carSegs.length; ci++) {
        const seg = tr.carSegs[ci];
        const sd = pointToSegDist(mx, my, w2sX(seg.x1), w2sZ(seg.z1), w2sX(seg.x2), w2sZ(seg.z2));
        if (sd < d) d = sd;
      }
    }
    if (d < bestD) { bestD = d; best = tr; }
  }
  return best;
}

// Dijkstra on compact station adjacency graph (<0.5ms in browser!)
function shortestStationPath(adjMap, startId, goalId) {
  if (startId === goalId) return { dist: 0, path: [startId], legs: [], pts: [] };
  const dist = new Map([[startId, 0]]);
  const prev = new Map(); // id -> { from, w, edgePts }
  const visited = new Set();
  const pq = [[0, startId]];

  while (pq.length > 0) {
    let bestIdx = 0;
    for (let i = 1; i < pq.length; i++) {
      if (pq[i][0] < pq[bestIdx][0]) bestIdx = i;
    }
    const [d, u] = pq.splice(bestIdx, 1)[0];
    if (visited.has(u)) continue;
    visited.add(u);
    if (u === goalId) {
      const path = [goalId];
      const legs = [];
      let cur = goalId;
      while (prev.has(cur)) {
        const p = prev.get(cur);
        legs.push({ from: p.from, to: cur, dist: p.w, edgePts: p.edgePts });
        cur = p.from;
        path.push(cur);
      }
      path.reverse();
      legs.reverse();
      const pts = [];
      for (const leg of legs) {
        if (leg.edgePts && leg.edgePts.length >= 2) {
          for (let i = 0; i < leg.edgePts.length; i++) {
            const pt = leg.edgePts[i];
            if (pts.length > 0 && pts[pts.length - 1][0] === pt[0] && pts[pts.length - 1][1] === pt[1]) continue;
            pts.push(pt);
          }
        }
      }
      return { dist: d, path, legs, pts };
    }
    for (const [v, w, edgePts] of (adjMap.get(u) || [])) {
      const nd = d + w;
      if (nd < (dist.get(v) ?? Infinity)) {
        dist.set(v, nd);
        prev.set(v, { from: u, w, edgePts });
        pq.push([nd, v]);
      }
    }
  }
  return null;
}

// Offscreen vector layer cache (1.8x viewport): turns 25,000+ rail strokes during drag into 1 GPU drawImage()!
const vecCanvas = document.createElement('canvas');
const vecCtx = vecCanvas.getContext('2d');
const VEC_PAD = 0.4; // extra margin on each side -> 1.8x width & height
let vecValid = false;
let vecCamX = 0;
let vecCamZ = 0;
let vecScale = 0;
let vecW = 0;
let vecH = 0;
let vecDpr = 1;
let vecRebuildTimer = 0;

function invalidateVectorLayer() {
  clearTimeout(vecRebuildTimer);
  vecRebuildTimer = 0;
  vecValid = false;
  scheduleRender();
}

function scheduleVectorRefresh(delayMs = 110, forceReset = false) {
  if (vecRebuildTimer && !forceReset) return;
  clearTimeout(vecRebuildTimer);
  vecRebuildTimer = setTimeout(() => {
    vecRebuildTimer = 0;
    vecValid = false;
    scheduleRender();
  }, delayMs);
}

function strokeFlatCoords(targetCtx, coords, toX, toZ, strokeStyle, lineWidth, dash = null) {
  if (!coords || coords.length === 0) return;
  targetCtx.beginPath();
  let lastX = NaN, lastZ = NaN;
  for (let i = 0; i < coords.length; i += 4) {
    const x1 = toX(coords[i]), z1 = toZ(coords[i + 1]);
    const x2 = toX(coords[i + 2]), z2 = toZ(coords[i + 3]);
    if (Math.abs(x1 - lastX) < 0.15 && Math.abs(z1 - lastZ) < 0.15) {
      targetCtx.lineTo(x2, z2);
    } else {
      targetCtx.moveTo(x1, z1);
      targetCtx.lineTo(x2, z2);
    }
    lastX = x2;
    lastZ = z2;
  }
  targetCtx.lineCap = dash ? 'butt' : 'round';
  targetCtx.lineJoin = 'round';
  if (dash) targetCtx.setLineDash(dash);
  targetCtx.strokeStyle = strokeStyle;
  targetCtx.lineWidth = lineWidth;
  targetCtx.stroke();
  if (dash) targetCtx.setLineDash([]);
}

function rebuildVectorLayer() {
  if (!overlay) return;
  clearTimeout(vecRebuildTimer);
  vecRebuildTimer = 0;
  const padX = Math.ceil(viewW * VEC_PAD);
  const padY = Math.ceil(viewH * VEC_PAD);
  const bw = viewW + padX * 2;
  const bh = viewH + padY * 2;
  const useDpr = Math.min(dpr, 1.5); // crisp yet light on mobile GPU memory

  if (vecW !== bw || vecH !== bh || vecDpr !== useDpr) {
    vecW = bw;
    vecH = bh;
    vecDpr = useDpr;
    vecCanvas.width = Math.max(1, Math.round(bw * useDpr));
    vecCanvas.height = Math.max(1, Math.round(bh * useDpr));
  }

  vecCamX = camX;
  vecCamZ = camZ;
  vecScale = scale;
  vecValid = true;

  vecCtx.setTransform(useDpr, 0, 0, useDpr, 0, 0);
  vecCtx.clearRect(0, 0, bw, bh);

  const halfW = bw * 0.5;
  const halfH = bh * 0.5;
  const toX = (wx) => (wx - vecCamX) * vecScale + halfW;
  const toZ = (wz) => (wz - vecCamZ) * vecScale + halfH;

  const vx0 = vecCamX - halfW / vecScale;
  const vx1 = vecCamX + halfW / vecScale;
  const vz0 = vecCamZ - halfH / vecScale;
  const vz1 = vecCamZ + halfH / vecScale;

  // FTB Chunks claims (batched into single fill + stroke path)
  if (layers.ftb && overlay.ftbClaims.length > 0) {
    const sz = Math.max(2, 16 * vecScale);
    const drawBorder = sz >= 4.5;
    vecCtx.beginPath();
    for (let i = 0; i < overlay.ftbClaims.length; i++) {
      const cx = overlay.ftbClaims[i][0] * 16;
      const cz = overlay.ftbClaims[i][1] * 16;
      if (cx + 16 < vx0 || cx > vx1 || cz + 16 < vz0 || cz > vz1) continue;
      vecCtx.rect(toX(cx), toZ(cz), sz, sz);
    }
    vecCtx.fillStyle = 'rgba(239, 68, 68, 0.30)';
    vecCtx.fill();
    if (drawBorder) {
      vecCtx.strokeStyle = 'rgba(239, 68, 68, 0.78)';
      vecCtx.lineWidth = 0.8;
      vecCtx.stroke();
    }
  }

  const gx0 = Math.floor(vx0 / CELL_SIZE), gx1 = Math.floor(vx1 / CELL_SIZE);
  const gz0 = Math.floor(vz0 / CELL_SIZE), gz1 = Math.floor(vz1 / CELL_SIZE);

  // Unified Y-sorted Painter's Algorithm (bottom-to-top per 2-block elevation band):
  // Upper tracks draw dark bridge casing over lower tracks so grade-separated overpasses read clearly!
  if (layers.mtr || layers.create) {
    const byBand = new Map(); // yBand -> Map<styleCode, number[]>
    for (let gx = gx0; gx <= gx1; gx++) {
      for (let gz = gz0; gz <= gz1; gz++) {
        const segs = railSpatialGrid.get(`${gx},${gz}`);
        if (!segs) continue;
        for (let i = 0; i < segs.length; i += 6) {
          const sc = segs[i + 5];
          const isMtr = sc < 10;
          if (isMtr && !layers.mtr) continue;
          if (!isMtr && !layers.create) continue;
          const yb = segs[i + 4];
          let bandMap = byBand.get(yb);
          if (!bandMap) { bandMap = new Map(); byBand.set(yb, bandMap); }
          let arr = bandMap.get(sc);
          if (!arr) { arr = []; bandMap.set(sc, arr); }
          arr.push(segs[i], segs[i + 1], segs[i + 2], segs[i + 3]);
        }
      }
    }

    const sortedBands = Array.from(byBand.keys()).sort((a, b) => a - b);
    const mtrLw = Math.max(1.6, Math.min(4.2, 6 * vecScale));
    const createBaseLw = Math.max(1.4, Math.min(3.4, 5 * vecScale));
    const drawCasing = vecScale >= 0.14;
    const casingPad = Math.max(2.0, Math.min(3.2, mtrLw * 0.65));

    for (const yb of sortedBands) {
      const bandMap = byBand.get(yb);

      // Pass 1: Dark bridge casing for all tracks at this elevation band (cuts cleanly over lower bands!)
      if (drawCasing) {
        for (const [sc, coords] of bandMap.entries()) {
          if (sc < 10) {
            if (sc === 4 || sc === 5) continue; // Boat & airplane routes don't draw dark viaduct casing
            if (sc === 3) {
              strokeFlatCoords(vecCtx, coords, toX, toZ, 'rgba(10, 14, 20, 0.85)', Math.max(2.2, mtrLw * 0.72 + 1.6), [7, 5]);
              continue;
            }
            const isUgDash = layers.depth && sc === 1;
            const lw = (layers.depth && sc === 2) ? mtrLw + 0.5 : mtrLw;
            strokeFlatCoords(
              vecCtx, coords, toX, toZ,
              'rgba(10, 14, 20, 0.92)',
              lw + casingPad,
              isUgDash ? [6, 4] : null
            );
          } else {
            const g = Math.floor((sc - 10) / 3);
            const depth = (sc - 10) % 3;
            const st = CREATE_GAUGE_STYLE[g] || CREATE_GAUGE_STYLE[0];
            const isUgDash = layers.depth && depth === 1;
            const lw = createBaseLw * st.lwMul + ((layers.depth && depth === 2) ? 0.5 : 0);
            strokeFlatCoords(
              vecCtx, coords, toX, toZ,
              'rgba(10, 14, 20, 0.92)',
              lw + casingPad,
              isUgDash ? [6, 4] : null
            );
          }
        }
      }

      // Pass 2: Colored rail fill for all tracks at this elevation band (same-level junctions merge cleanly!)
      for (const [sc, coords] of bandMap.entries()) {
        if (sc < 10) {
          if (sc === 3) {
            strokeFlatCoords(vecCtx, coords, toX, toZ, '#f59e0b', Math.max(1.4, mtrLw * 0.72), [7, 5]);
          } else if (sc === 4) {
            strokeFlatCoords(vecCtx, coords, toX, toZ, '#2dd4bf', Math.max(1.5, mtrLw * 0.75), [3, 5]);
          } else if (sc === 5) {
            strokeFlatCoords(vecCtx, coords, toX, toZ, '#e879f9', Math.max(1.4, mtrLw * 0.72), [10, 6]);
          } else if (layers.depth) {
            if (sc === 1) strokeFlatCoords(vecCtx, coords, toX, toZ, 'rgba(56, 189, 248, 0.88)', mtrLw, [6, 4]);
            else if (sc === 2) strokeFlatCoords(vecCtx, coords, toX, toZ, '#facc15', mtrLw + 0.5);
            else strokeFlatCoords(vecCtx, coords, toX, toZ, '#38bdf8', mtrLw);
          } else {
            strokeFlatCoords(vecCtx, coords, toX, toZ, '#38bdf8', mtrLw);
          }
        } else {
          const g = Math.floor((sc - 10) / 3);
          const depth = (sc - 10) % 3;
          const st = CREATE_GAUGE_STYLE[g] || CREATE_GAUGE_STYLE[0];
          const lw = createBaseLw * st.lwMul;
          if (layers.depth && depth === 1) {
            strokeFlatCoords(vecCtx, coords, toX, toZ, st.color, lw, [6, 4]);
          } else if (layers.depth && depth === 2) {
            strokeFlatCoords(vecCtx, coords, toX, toZ, st.color, lw + 0.5);
          } else {
            strokeFlatCoords(vecCtx, coords, toX, toZ, st.color, lw);
          }
        }
      }
    }
  }

  // Optional MTR Route color overlay (follows exact curved tracks on top of base rail layer)
  if (layers.routes && overlay.routes.length > 0) {
    const rtLw = Math.max(2.0, Math.min(4.6, 6.2 * vecScale));
    const drawCase = vecScale >= 0.14;
    vecCtx.lineCap = 'round';
    vecCtx.lineJoin = 'round';
    for (const rt of overlay.routes) {
      const pts = rt.pts;
      if (!pts || pts.length < 2) continue;
      vecCtx.beginPath();
      for (let i = 0; i < pts.length; i++) {
        const sx = toX(pts[i][0]), sy = toZ(pts[i][1]);
        if (i === 0) vecCtx.moveTo(sx, sy); else vecCtx.lineTo(sx, sy);
      }
      if (drawCase) {
        vecCtx.strokeStyle = 'rgba(13, 17, 23, 0.72)';
        vecCtx.lineWidth = rtLw + 2.2;
        vecCtx.stroke();
      }
      vecCtx.strokeStyle = rt.color;
      vecCtx.lineWidth = rtLw;
      vecCtx.stroke();
    }
  }
}

function drawCachedVectorLayer() {
  if (!overlay) return;
  const needAny = layers.ftb || layers.routes || layers.create || layers.mtr;
  if (!needAny) return;

  const isInteracting = pointers.size > 0;
  const ratio = vecScale > 0 ? scale / vecScale : 0;

  // Check if current viewport still sits inside cached vector buffer
  const halfCachedW = (vecW * 0.5) * ratio;
  const halfCachedH = (vecH * 0.5) * ratio;
  const shiftX = (vecCamX - camX) * scale;
  const shiftY = (vecCamZ - camZ) * scale;
  const outOfBounds =
    Math.abs(shiftX) + viewW * 0.5 > halfCachedW ||
    Math.abs(shiftY) + viewH * 0.5 > halfCachedH;
  const zoomChanged = Math.abs(ratio - 1) > 0.001;

  if (!vecValid) {
    rebuildVectorLayer();
  } else if (outOfBounds) {
    if (isInteracting && ratio > 0.35 && ratio < 2.8) {
      scheduleVectorRefresh(80, false);
    } else {
      rebuildVectorLayer();
    }
  } else if (zoomChanged) {
    if (!isInteracting && (ratio >= 2.0 || ratio <= 0.5)) {
      rebuildVectorLayer();
    } else {
      scheduleVectorRefresh(isInteracting ? 90 : 110, false);
    }
  }

  // Blit cached vector layer in ONE single GPU drawImage call!
  const r = vecScale > 0 ? scale / vecScale : 1;
  const dstW = vecW * r;
  const dstH = vecH * r;
  const dstX = viewW * 0.5 + (vecCamX - camX) * scale - dstW * 0.5;
  const dstY = viewH * 0.5 + (vecCamZ - camZ) * scale - dstH * 0.5;
  ctx.imageSmoothingEnabled = r !== 1;
  ctx.drawImage(vecCanvas, dstX, dstY, dstW, dstH);
}

function frame() {
  rafId = 0;
  if (!dirty) return;
  dirty = false;
  if (view3d && view3d.active) return;

  const nowPerf = performance.now();
  // Compute live trains & smoothly track follow target BEFORE drawing terrain/rails (0-frame lag!)
  if (layers.trains && liveSnapshot?.ok) {
    liveTrainsCache = computeLiveTrains(nowPerf);
    if (followTrainUid) {
      const ftr = liveTrainsCache.find((t) => t.uid === followTrainUid);
      if (ftr) {
        const dtSec = lastFollowPerf ? Math.min(0.1, Math.max(0.001, (nowPerf - lastFollowPerf) / 1000)) : 1;
        lastFollowPerf = nowPerf;
        const distErr = Math.hypot(ftr.x - camX, ftr.z - camZ);
        if (distErr > 450 || dtSec >= 0.5) {
          camX = ftr.x;
          camZ = ftr.z;
        } else {
          const alpha = 1 - Math.exp(-dtSec * 14);
          camX += (ftr.x - camX) * alpha;
          camZ += (ftr.z - camZ) * alpha;
        }
        updateFollowBanner(ftr);
      } else {
        setFollowTrain(null);
      }
    } else {
      lastFollowPerf = 0;
      if (_lastFollowBannerSig) updateFollowBanner(null);
    }
  } else {
    liveTrainsCache = [];
    lastFollowPerf = 0;
    if (_lastFollowBannerSig) updateFollowBanner(null);
  }

  updateScaleBar(scale, false);
  updateCompass(0, false);

  ctx.fillStyle = '#0d1117';
  ctx.fillRect(0, 0, viewW, viewH);

  const vx0 = s2wX(0), vx1 = s2wX(viewW);
  const vz0 = s2wZ(0), vz1 = s2wZ(viewH);

  // 1. Terrain Tile Pyramid
  if (layers.terrain && manifest) {
    const z = pickZoomLevel();
    const tileBlocks = manifest.tileSize * (1 << z);
    const tx0 = Math.floor(vx0 / tileBlocks);
    const tx1 = Math.floor(vx1 / tileBlocks);
    const ty0 = Math.floor(vz0 / tileBlocks);
    const ty1 = Math.floor(vz1 / tileBlocks);
    const sizePx = tileBlocks * scale;

    ctx.imageSmoothingEnabled = scale < 1.25;
    for (let tx = tx0; tx <= tx1; tx++) {
      const sx = w2sX(tx * tileBlocks);
      for (let ty = ty0; ty <= ty1; ty++) {
        const sy = w2sZ(ty * tileBlocks);
        const entry = getTile(z, tx, ty);
        if (!entry) continue;
        if (entry.state === 'ready' && entry.bmp) {
          ctx.drawImage(entry.bmp, sx, sy, sizePx + 0.5, sizePx + 0.5);
        } else {
          drawParentFallback(z, tx, ty, sx, sy, sizePx + 0.5);
        }
      }
    }
  }

  // 2. Optional adaptive coordinate grid + ruler labels
  if (layers.grid) {
    let step = 512;
    let majorStep = 512;
    if (scale < 0.04) { step = 4096; majorStep = 4096; }
    else if (scale < 0.10) { step = 2048; majorStep = 2048; }
    else if (scale < 0.30) { step = 512; majorStep = 512; }
    else if (scale < 1.25) { step = 128; majorStep = 512; }
    else { step = 16; majorStep = 64; }

    const xStart = Math.floor(vx0 / step) * step;
    const zStart = Math.floor(vz0 / step) * step;

    // Minor lines
    ctx.lineWidth = 1;
    if (step < majorStep) {
      ctx.strokeStyle = 'rgba(255,255,255,0.08)';
      ctx.beginPath();
      for (let x = xStart; x <= vx1; x += step) {
        if (x % majorStep === 0) continue;
        const sx = w2sX(x); ctx.moveTo(sx, 0); ctx.lineTo(sx, viewH);
      }
      for (let z = zStart; z <= vz1; z += step) {
        if (z % majorStep === 0) continue;
        const sy = w2sZ(z); ctx.moveTo(0, sy); ctx.lineTo(viewW, sy);
      }
      ctx.stroke();
    }

    // Major lines (and 512-block region lines)
    ctx.strokeStyle = 'rgba(148,163,184,0.22)';
    ctx.beginPath();
    for (let x = Math.floor(vx0 / majorStep) * majorStep; x <= vx1; x += majorStep) {
      if (x === 0) continue;
      const sx = w2sX(x); ctx.moveTo(sx, 0); ctx.lineTo(sx, viewH);
    }
    for (let z = Math.floor(vz0 / majorStep) * majorStep; z <= vz1; z += majorStep) {
      if (z === 0) continue;
      const sy = w2sZ(z); ctx.moveTo(0, sy); ctx.lineTo(viewW, sy);
    }
    ctx.stroke();

    // Origin axes X=0, Z=0
    ctx.strokeStyle = 'rgba(56,189,248,0.42)';
    ctx.beginPath();
    if (vx0 <= 0 && vx1 >= 0) {
      const sx0 = w2sX(0); ctx.moveTo(sx0, 0); ctx.lineTo(sx0, viewH);
    }
    if (vz0 <= 0 && vz1 >= 0) {
      const sy0 = w2sZ(0); ctx.moveTo(0, sy0); ctx.lineTo(viewW, sy0);
    }
    ctx.stroke();

    // Region ID watermarks (r.X.Z) at region scale when cells are wide enough
    if (majorStep === 512 && 512 * scale >= 76) {
      ctx.font = '10px ui-monospace, monospace';
      ctx.fillStyle = 'rgba(148,163,184,0.42)';
      const rx0 = Math.floor(vx0 / 512);
      const rx1 = Math.floor(vx1 / 512);
      const rz0 = Math.floor(vz0 / 512);
      const rz1 = Math.floor(vz1 / 512);
      for (let rx = rx0; rx <= rx1; rx++) {
        const sx = w2sX(rx * 512) + 5;
        if (sx < -60 || sx > viewW) continue;
        for (let rz = rz0; rz <= rz1; rz++) {
          const sy = w2sZ(rz * 512) + 13;
          if (sy < topbarHeightPx + 18 || sy > viewH - 46) continue;
          ctx.fillText(`r.${rx}.${rz}`, sx, sy);
        }
      }
    }

    // Coordinate ruler badges along top (X) and left (Z) edges — no measureText!
    const labelStep = (majorStep * scale >= 66) ? majorStep : (majorStep * 2);
    const topY = topbarHeightPx + 4;
    const leftX = (sidePanel && !sidePanel.classList.contains('hidden') && viewW > 760) ? 356 : 8;
    ctx.font = 'bold 10px ui-monospace, monospace';

    let lastLabelX = -1e9;
    for (let x = Math.floor(vx0 / labelStep) * labelStep; x <= vx1; x += labelStep) {
      const sx = w2sX(x);
      if (sx < leftX + 48 || sx > viewW - 54) continue;
      const lbl = `X=${x}`;
      const lw = Math.ceil(lbl.length * 6.2) + 10;
      if (sx - lw * 0.5 < lastLabelX + 8) continue;
      lastLabelX = sx + lw * 0.5;
      const bx = Math.round(sx - lw * 0.5);
      ctx.fillStyle = x === 0 ? 'rgba(14, 72, 112, 0.90)' : 'rgba(13, 17, 23, 0.86)';
      ctx.fillRect(bx, topY, lw, 16);
      ctx.strokeStyle = x === 0 ? 'rgba(56, 189, 248, 0.72)' : 'rgba(148, 163, 184, 0.35)';
      ctx.lineWidth = 1;
      ctx.strokeRect(bx + 0.5, topY + 0.5, lw - 1, 15);
      ctx.fillStyle = x === 0 ? '#e0f2fe' : '#cbd5e1';
      ctx.fillText(lbl, bx + 5, topY + 11.5);
    }

    let lastLabelY = topY + 20;
    for (let z = Math.floor(vz0 / labelStep) * labelStep; z <= vz1; z += labelStep) {
      const sy = w2sZ(z);
      if (sy < lastLabelY + 10 || sy > viewH - 56) continue;
      const lbl = `Z=${z}`;
      const lw = Math.ceil(lbl.length * 6.2) + 10;
      const by = Math.round(sy - 8);
      lastLabelY = by + 16;
      ctx.fillStyle = z === 0 ? 'rgba(14, 72, 112, 0.90)' : 'rgba(13, 17, 23, 0.86)';
      ctx.fillRect(leftX, by, lw, 16);
      ctx.strokeStyle = z === 0 ? 'rgba(56, 189, 248, 0.72)' : 'rgba(148, 163, 184, 0.35)';
      ctx.lineWidth = 1;
      ctx.strokeRect(leftX + 0.5, by + 0.5, lw - 1, 15);
      ctx.fillStyle = z === 0 ? '#e0f2fe' : '#cbd5e1';
      ctx.fillText(lbl, leftX + 5, by + 11.5);
    }
  }

  if (!overlay) return;

  // 3-6. Cached Vector Layer (FTB + MTR Routes + Create Tracks + MTR Rails in 1 GPU drawImage!)
  drawCachedVectorLayer();

  // 7. Highlighted Route overlay
  if (highlightedRoute && highlightedRoute.pts.length >= 2) {
    ctx.save();
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    ctx.beginPath();
    highlightedRoute.pts.forEach(([x, z], i) => {
      const sx = w2sX(x), sy = w2sZ(z);
      if (i === 0) ctx.moveTo(sx, sy); else ctx.lineTo(sx, sy);
    });
    ctx.strokeStyle = 'rgba(13, 17, 23, 0.85)';
    ctx.lineWidth = 7;
    ctx.stroke();
    ctx.strokeStyle = highlightedRoute.color || '#38bdf8';
    ctx.lineWidth = 4;
    ctx.stroke();
    ctx.restore();
  }

  // 8. Distance measurement highlight (exact curved route/rail segments + start/transfer/waypoint/end markers!)
  if (measureHighlight) {
    for (const seg of measureHighlight.segments) {
      if (!seg.pts || seg.pts.length < 2) continue;
      ctx.save();
      ctx.lineCap = 'round';
      ctx.lineJoin = 'round';
      ctx.beginPath();
      for (let i = 0; i < seg.pts.length; i++) {
        const sx = w2sX(seg.pts[i][0]), sy = w2sZ(seg.pts[i][1]);
        if (i === 0) ctx.moveTo(sx, sy); else ctx.lineTo(sx, sy);
      }
      if (seg.dashed) {
        ctx.strokeStyle = 'rgba(13, 17, 23, 0.88)';
        ctx.lineWidth = 6;
        ctx.stroke();
        ctx.strokeStyle = seg.color || '#fbbf24';
        ctx.lineWidth = 3;
        ctx.setLineDash([8, 5]);
        ctx.stroke();
      } else {
        ctx.strokeStyle = 'rgba(255, 255, 255, 0.20)';
        ctx.lineWidth = 11.5;
        ctx.stroke();
        ctx.strokeStyle = 'rgba(13, 17, 23, 0.92)';
        ctx.lineWidth = 7.8;
        ctx.stroke();
        ctx.strokeStyle = seg.color || '#4ade80';
        ctx.lineWidth = 4.4;
        ctx.stroke();
      }
      ctx.restore();
    }
    if (measureHighlight.markers && measureHighlight.markers.length > 0) {
      ctx.save();
      ctx.font = 'bold 10.5px system-ui, sans-serif';
      for (const mk of measureHighlight.markers) {
        const sx = w2sX(mk.x), sy = w2sZ(mk.z);
        const col = mk.kind === 'start' ? '#22c55e'
          : (mk.kind === 'end' ? '#f43f5e'
            : (mk.kind === 'transfer' ? '#fbbf24'
              : (mk.kind === 'through' ? '#22d3ee' : '#38bdf8')));
        const r = (mk.kind === 'start' || mk.kind === 'end' || mk.kind === 'transfer' || mk.kind === 'through') ? 8.5 : 6.5;
        ctx.beginPath();
        ctx.arc(sx, sy, r, 0, Math.PI * 2);
        ctx.fillStyle = 'rgba(13, 17, 23, 0.78)';
        ctx.fill();
        ctx.lineWidth = 2.6;
        ctx.strokeStyle = col;
        ctx.stroke();
        if (mk.tag) {
          const pw = mk.tag.length >= 4 ? 54 : (mk.tag.length >= 2 ? 32 : 20);
          const ph = 15;
          const px = sx - pw * 0.5;
          const py = sy - r - ph - 3;
          ctx.fillStyle = col;
          ctx.fillRect(px, py, pw, ph);
          ctx.fillStyle = '#0f172a';
          ctx.fillText(mk.tag, px + 5, py + 11);
        }
      }
      ctx.restore();
    }
  }

  // 9. MTR & Create Stations + zero-measureText non-overlapping labels
  const placed = [];
  ctx.font = 'bold 11px system-ui, sans-serif';

  function tryDrawLabel(sx, sy, shortName, lw, bg, border, fg) {
    const lx = sx + 7, ly = sy - 8, lh = 16;
    for (let j = 0; j < placed.length; j += 4) {
      if (!(lx + lw < placed[j] || lx > placed[j + 2] || ly + lh < placed[j + 1] || ly > placed[j + 3])) return;
    }
    placed.push(lx, ly, lx + lw, ly + lh);
    ctx.fillStyle = bg;
    ctx.fillRect(lx, ly, lw, lh);
    ctx.strokeStyle = border;
    ctx.lineWidth = 0.8;
    ctx.strokeRect(lx, ly, lw, lh);
    ctx.fillStyle = fg;
    ctx.fillText(shortName, lx + 5, ly + 12);
  }

  // Draw MTR stations first (priority labels)
  for (let i = 0; i < mtrStations.length; i++) {
    const st = mtrStations[i];
    if (st.cx < vx0 - 200 || st.cx > vx1 + 200 || st.cz < vz0 - 200 || st.cz > vz1 + 200) continue;
    const sx = w2sX(st.cx), sy = w2sZ(st.cz);
    const isSel = selectedStation && selectedStation.key === st.key;

    if (scale >= 0.45) {
      const bx1 = w2sX(st.x1), bz1 = w2sZ(st.z1);
      const bx2 = w2sX(st.x2), bz2 = w2sZ(st.z2);
      ctx.fillStyle = 'rgba(250, 204, 21, 0.15)';
      ctx.strokeStyle = 'rgba(250, 204, 21, 0.78)';
      ctx.lineWidth = 1.2;
      ctx.fillRect(bx1, bz1, bx2 - bx1, bz2 - bz1);
      ctx.strokeRect(bx1, bz1, bx2 - bx1, bz2 - bz1);
    }

    ctx.beginPath();
    ctx.arc(sx, sy, isSel ? 6 : 4, 0, Math.PI * 2);
    ctx.fillStyle = isSel ? '#fde047' : '#ffffff';
    ctx.fill();
    ctx.lineWidth = isSel ? 2.4 : 1.8;
    ctx.strokeStyle = '#0f172a';
    ctx.stroke();

    if (layers.labels) {
      tryDrawLabel(
        sx, sy, st.shortName, st.labelW,
        isSel ? 'rgba(250,204,21,0.95)' : 'rgba(13,17,23,0.85)',
        isSel ? '#fde047' : 'rgba(255,255,255,0.22)',
        isSel ? '#0f172a' : '#f8fafc'
      );
    }
  }

  // Draw Create stations (gauge-colored diamonds: purple=standard, orange=monorail, green=narrow, rose=wide)
  if (layers.createSt) {
    for (let i = 0; i < createStations.length; i++) {
      const st = createStations[i];
      if (st.cx < vx0 - 200 || st.cx > vx1 + 200 || st.cz < vz0 - 200 || st.cz > vz1 + 200) continue;
      const sx = w2sX(st.cx), sy = w2sZ(st.cz);
      const isSel = selectedStation && selectedStation.key === st.key;
      const gs = CREATE_GAUGE_STYLE[st.gauge || 0] || CREATE_GAUGE_STYLE[0];
      const r = isSel ? 6.5 : 4.5;

      ctx.beginPath();
      ctx.moveTo(sx, sy - r);
      ctx.lineTo(sx + r, sy);
      ctx.lineTo(sx, sy + r);
      ctx.lineTo(sx - r, sy);
      ctx.closePath();
      ctx.fillStyle = isSel ? '#fde047' : gs.color;
      ctx.fill();
      ctx.lineWidth = isSel ? 2.2 : 1.5;
      ctx.strokeStyle = '#0f172a';
      ctx.stroke();

        if (layers.labels) {
          tryDrawLabel(
            sx, sy, st.shortName, st.labelW,
            isSel ? 'rgba(250,204,21,0.95)' : gs.bg,
            isSel ? '#fde047' : gs.border,
            isSel ? '#0f172a' : gs.fg
          );
        }
      }
    }

  // 10. Live MTR Trains (already computed at top of frame for zero-lag follow camera!)
  if (layers.trains && liveTrainsCache.length > 0) {
    const capLen = Math.max(5.5, Math.min(11, 8 * Math.sqrt(Math.max(0.15, scale))));
    const capW = Math.max(3.2, Math.min(5.5, capLen * 0.52));
    const carBodyW = Math.max(3.8, Math.min(10, 3.4 * scale));

    for (let i = 0; i < liveTrainsCache.length; i++) {
      const tr = liveTrainsCache[i];
      if (tr.x < vx0 - 260 || tr.x > vx1 + 260 || tr.z < vz0 - 260 || tr.z > vz1 + 260) continue;
      const isSelTr = selectedTrainUid && tr.uid === selectedTrainUid;

      const totalPx = tr.cars * tr.carLen * scale;
      if (layers.trainCars && tr.carSegs && tr.carSegs.length > 0 && totalPx >= 7) {
        // Draw each individual articulated car along the exact curved track!
        ctx.save();
        ctx.lineCap = 'butt';
        for (let ci = 0; ci < tr.carSegs.length; ci++) {
          const seg = tr.carSegs[ci];
          const sx1 = w2sX(seg.x1), sy1 = w2sZ(seg.z1);
          const sx2 = w2sX(seg.x2), sy2 = w2sZ(seg.z2);
          ctx.beginPath();
          ctx.moveTo(sx1, sy1);
          ctx.lineTo(sx2, sy2);
          if (isSelTr) {
            ctx.strokeStyle = 'rgba(250, 204, 21, 0.55)';
            ctx.lineWidth = carBodyW + 7.5;
            ctx.stroke();
          }
          ctx.strokeStyle = isSelTr ? '#fde047' : '#0f172a';
          ctx.lineWidth = carBodyW + 2.4;
          ctx.stroke();
          ctx.strokeStyle = tr.color;
          ctx.lineWidth = carBodyW;
          ctx.stroke();
          // Subtle inner window stripe on zoomed-in cars
          if (carBodyW >= 5.5) {
            ctx.strokeStyle = 'rgba(255, 255, 255, 0.28)';
            ctx.lineWidth = Math.max(1, carBodyW * 0.28);
            ctx.stroke();
          }
          if (ci === 0) {
            // Crisp white headlight on lead car nose (sx1, sy1)
            ctx.beginPath();
            ctx.arc(sx1, sy1, Math.max(1.4, carBodyW * 0.34), 0, Math.PI * 2);
            ctx.fillStyle = '#ffffff';
            ctx.fill();
            ctx.lineWidth = 0.9;
            ctx.strokeStyle = '#0f172a';
            ctx.stroke();
          }
        }
        ctx.restore();
      } else {
        // Compact directional capsule (scaled gently by car count when trainCars is ON!)
        const lenMul = layers.trainCars ? Math.max(0.85, Math.min(2.2, 0.65 + tr.cars * 0.14)) : 1.0;
        const cL = capLen * lenMul;
        const sx = w2sX(tr.x), sy = w2sZ(tr.z);
        ctx.save();
        ctx.translate(sx, sy);
        ctx.rotate(tr.angle);
        if (isSelTr) {
          ctx.beginPath();
          ctx.arc(0, 0, Math.max(13, cL + 5), 0, Math.PI * 2);
          ctx.fillStyle = 'rgba(250, 204, 21, 0.28)';
          ctx.fill();
          ctx.lineWidth = 2;
          ctx.strokeStyle = '#fde047';
          ctx.stroke();
        } else if (tr.stopped) {
          ctx.beginPath();
          ctx.arc(0, 0, capLen * 0.95, 0, Math.PI * 2);
          ctx.fillStyle = 'rgba(255, 255, 255, 0.22)';
          ctx.fill();
        }
        ctx.beginPath();
        ctx.moveTo(cL, 0);
        ctx.lineTo(cL * 0.45, -capW);
        ctx.lineTo(-cL * 0.85, -capW);
        ctx.lineTo(-cL * 0.85, capW);
        ctx.lineTo(cL * 0.45, capW);
        ctx.closePath();
        ctx.fillStyle = tr.color;
        ctx.fill();
        ctx.lineWidth = isSelTr ? 2.2 : 1.6;
        ctx.strokeStyle = isSelTr ? '#fde047' : '#0f172a';
        ctx.stroke();
        ctx.beginPath();
        ctx.arc(cL * 0.55, 0, Math.max(1.1, capW * 0.34), 0, Math.PI * 2);
        ctx.fillStyle = '#ffffff';
        ctx.fill();
        ctx.restore();
      }
    }
  } else {
    liveTrainsCache = [];
  }

  // 11. Online Players (pre-measured label widths — zero measureText in frame!)
  if (layers.players && livePlayersCache.length > 0) {
    ctx.font = 'bold 11px system-ui, sans-serif';
    for (let i = 0; i < livePlayersCache.length; i++) {
      const pl = livePlayersCache[i];
      if (pl.x < vx0 - 150 || pl.x > vx1 + 150 || pl.z < vz0 - 150 || pl.z > vz1 + 150) continue;
      const sx = w2sX(pl.x), sy = w2sZ(pl.z);
      ctx.beginPath();
      ctx.arc(sx, sy, 9, 0, Math.PI * 2);
      ctx.fillStyle = 'rgba(34, 197, 94, 0.24)';
      ctx.fill();
      ctx.beginPath();
      ctx.arc(sx, sy, 4.8, 0, Math.PI * 2);
      ctx.fillStyle = '#22c55e';
      ctx.fill();
      ctx.lineWidth = 1.8;
      ctx.strokeStyle = '#052e16';
      ctx.stroke();

      const lx = sx + 8, ly = sy - 8, lw = pl.labelW, lh = 16;
      ctx.fillStyle = 'rgba(5, 46, 22, 0.90)';
      ctx.fillRect(lx, ly, lw, lh);
      ctx.strokeStyle = 'rgba(74, 222, 128, 0.65)';
      ctx.lineWidth = 1;
      ctx.strokeRect(lx, ly, lw, lh);
      ctx.fillStyle = '#dcfce7';
      ctx.fillText(pl.name, lx + 6, ly + 12);
    }
  }

  // 12. Multi-Pin Markers & Straight-Line Distance Segments (zero measureText in frame!)
  if (coordPins.length > 0) {
    if (coordPins.length >= 2) {
      ctx.save();
      ctx.setLineDash([7, 5]);
      ctx.beginPath();
      for (let i = 0; i < coordPins.length; i++) {
        const px = w2sX(coordPins[i].x), py = w2sZ(coordPins[i].z);
        if (i === 0) ctx.moveTo(px, py); else ctx.lineTo(px, py);
      }
      ctx.strokeStyle = 'rgba(15, 23, 42, 0.85)';
      ctx.lineWidth = 4.6;
      ctx.stroke();
      ctx.strokeStyle = '#f87171';
      ctx.lineWidth = 2.4;
      ctx.stroke();
      ctx.restore();

      // Segment midpoint straight-line distance badges
      ctx.font = 'bold 10.5px ui-monospace, monospace';
      for (let i = 0; i < coordPins.length - 1; i++) {
        const a = coordPins[i], b = coordPins[i + 1];
        const ax = w2sX(a.x), ay = w2sZ(a.z);
        const bx = w2sX(b.x), by = w2sZ(b.z);
        const mx = (ax + bx) * 0.5, my = (ay + by) * 0.5;
        if (mx < -100 || mx > viewW + 100 || my < -40 || my > viewH + 40) continue;
        const d = Math.hypot(b.x - a.x, b.z - a.z);
        const dLbl = d >= 1000 ? `${(d / 1000).toFixed(2)} km` : `${Math.round(d)} m`;
        const lw = Math.ceil(dLbl.length * 6.4) + 10;
        const lx = Math.round(mx - lw * 0.5);
        const ly = Math.round(my - 9);
        ctx.fillStyle = 'rgba(69, 10, 10, 0.92)';
        ctx.fillRect(lx, ly, lw, 17);
        ctx.strokeStyle = 'rgba(248, 113, 113, 0.85)';
        ctx.lineWidth = 1;
        ctx.strokeRect(lx + 0.5, ly + 0.5, lw - 1, 16);
        ctx.fillStyle = '#fef2f2';
        ctx.fillText(dLbl, lx + 5, ly + 12);
      }
    }

    for (let i = 0; i < coordPins.length; i++) {
      const pin = coordPins[i];
      const px = w2sX(pin.x);
      const py = w2sZ(pin.z);
      if (px < -180 || px > viewW + 180 || py < -80 || py > viewH + 80) continue;

      ctx.beginPath();
      ctx.arc(px, py, 9, 0, Math.PI * 2);
      ctx.fillStyle = 'rgba(239, 68, 68, 0.24)';
      ctx.fill();
      ctx.beginPath();
      ctx.arc(px, py, 2.8, 0, Math.PI * 2);
      ctx.fillStyle = '#fef2f2';
      ctx.fill();

      ctx.save();
      ctx.translate(px, py);
      ctx.beginPath();
      ctx.moveTo(0, 0);
      ctx.bezierCurveTo(-10, -11, -12, -23, 0, -27);
      ctx.bezierCurveTo(12, -23, 10, -11, 0, 0);
      ctx.closePath();
      ctx.fillStyle = '#ef4444';
      ctx.fill();
      ctx.lineWidth = 1.8;
      ctx.strokeStyle = '#450a0a';
      ctx.stroke();
      ctx.font = 'bold 10px ui-monospace, monospace';
      ctx.fillStyle = '#ffffff';
      const nStr = String(i + 1);
      ctx.fillText(nStr, -nStr.length * 3, -13);
      ctx.restore();

      const lbl = pin.y !== null
        ? `#${i + 1} X=${pin.x}, Y=${pin.y}, Z=${pin.z}`
        : `#${i + 1} X=${pin.x}, Z=${pin.z}`;
      const lw = Math.ceil(lbl.length * 6.4) + 12;
      const lx = Math.round(px - lw * 0.5);
      const ly = Math.round(py - 48);
      ctx.font = 'bold 10.5px ui-monospace, monospace';
      ctx.fillStyle = 'rgba(69, 10, 10, 0.92)';
      ctx.fillRect(lx, ly, lw, 17);
      ctx.strokeStyle = 'rgba(248, 113, 113, 0.85)';
      ctx.lineWidth = 1;
      ctx.strokeRect(lx + 0.5, ly + 0.5, lw - 1, 16);
      ctx.fillStyle = '#fef2f2';
      ctx.fillText(lbl, lx + 6, ly + 12);
    }
  }

  // Native 60-120fps VSync loop while actively following a train!
  if (followTrainUid && !document.hidden) {
    dirty = true;
    rafId = requestAnimationFrame(frame);
  }
}

// --- Side Panel UI (Station Info, Inter-Station Distance, Routes) ---
function openPanel(tabName) {
  sidePanel.classList.remove('hidden');
  document.querySelectorAll('.sp-tab').forEach((b) => b.classList.toggle('active', b.dataset.tab === tabName));
  tabInfo.classList.toggle('hidden', tabName !== 'info');
  if (tabTrains) tabTrains.classList.toggle('hidden', tabName !== 'trains');
  tabMeasure.classList.toggle('hidden', tabName !== 'measure');
  tabRoutes.classList.toggle('hidden', tabName !== 'routes');
  if (tabName === 'trains') {
    renderTrainTab();
    ensureTrainUiTimer();
  }
}

function inferTrainServiceType(rt) {
  const s = `${rt.name || ''} ${rt.number || ''}`;
  if (rt.mode === 1) return { label: 'ロープウェイ', bg: '#f59e0b' };
  if (rt.mode === 2) return { label: '航路', bg: '#2dd4bf' };
  if (/新幹線|express|astral/i.test(s)) return { label: '新幹線 / 特急', bg: '#f43f5e' };
  if (/特急|limited/i.test(s)) return { label: '特急', bg: '#ef4444' };
  if (/急行/.test(s)) return { label: '急行', bg: '#f97316' };
  if (/快速|rapid/i.test(s)) return { label: '快速', bg: '#3b82f6' };
  if (/普通|各停|local/i.test(s)) return { label: '普通', bg: '#22c55e' };
  return { label: '列車', bg: rt.color || '#38bdf8' };
}

function selectLiveTrain(tr, panTo = false) {
  if (!tr) return;
  selectedTrainUid = tr.uid;
  highlightedRoute = tr.route || null;
  measureHighlight = null;
  if (panTo) {
    focusWorld(tr.x, tr.z, { y: tr.y, minScale: 1.05, dist3d: 220 });
  }
  openPanel('trains');
  scheduleRender();
}

function ensureTrainUiTimer() {
  if (trainUiTimer) return;
  trainUiTimer = setInterval(() => {
    if (document.hidden || sidePanel.classList.contains('hidden') || tabTrains?.classList.contains('hidden')) return;
    // Don't rebuild DOM while user is typing in train list search input
    if (document.activeElement?.id === 'train-filter') return;
    renderTrainTab();
  }, 500);
}

function renderTrainTab() {
  if (!trainViewEl) return;
  const trains = liveSnapshot?.ok ? computeLiveTrains(performance.now()) : [];
  liveTrainsCache = trains;

  if (selectedTrainUid) {
    const tr = trains.find((t) => t.uid === selectedTrainUid);
    if (tr) {
      const rt = tr.route;
      const { title, sub } = routeTitleAndSub(rt);
      const svc = inferTrainServiceType(rt);
      const isFollowing = followTrainUid === tr.uid;
      const delayCls = tr.devSec >= 10 ? 'late' : 'ontime';
      const delayTxt = tr.devSec >= 60
        ? `約+${Math.round(tr.devSec / 60)}分遅れ`
        : (tr.devSec >= 10 ? `+${tr.devSec}秒遅れ` : 'ほぼ定刻');
      const phaseJa = tr.stopped
        ? `${tr.atStopName} 停車中（発車まで ${tr.etaSec}秒）`
        : `${tr.speedKmh} km/h・${tr.phase === 'accel' ? '加速中' : (tr.phase === 'brake' ? '減速中' : '巡航中')}`;

      // JR East-style car consist diagram (Car 1 on left = lead car)
      let carsHtml = '';
      for (let c = 1; c <= tr.cars; c++) {
        const cls = c === 1 ? 'lead' : (c === tr.cars ? 'tail' : '');
        carsHtml += `<div class="jr-car ${cls}" style="--car-col:${tr.color}"><span>${c}</span></div>`;
      }

      // JR East-style vertical station-to-station running timeline
      const stops = rt.stops || [];
      let tlHtml = '';
      for (let i = 0; i < stops.length; i++) {
        const sp = stops[i];
        const stName = sp.name.split('|')[0];
        const isPassed = tr.stopped ? i < tr.curStopIdx : i <= tr.curStopIdx;
        const isHere = tr.stopped && i === tr.curStopIdx;
        let etaHtml = '';
        if (isHere) {
          etaHtml = `<span class="jr-stop-eta here">停車中 · 発車${tr.etaSec}秒</span>`;
        } else if (isPassed) {
          etaHtml = `<span class="jr-stop-eta" style="color:#64748b">通過済</span>`;
        } else {
          const arrInMs = (tr.stopArrOff[i] || 0) - tr.elapsed;
          etaHtml = `<span class="jr-stop-eta">${arrInMs > 1000 ? `あと ${fmtDur(arrInMs)}` : 'まもなく'}</span>`;
        }
        tlHtml += `<div class="jr-stop-block">
          <div class="jr-stop-item ${isPassed ? 'passed' : ''} ${isHere ? 'current' : ''}" data-tx="${sp.x}" data-tz="${sp.z}">
            <div class="jr-node-col"><span class="jr-node" style="--rt-col:${tr.color}"></span></div>
            <span class="jr-stop-name">${escHtml(stName)}${pfBadgeHtml(sp.pf)}</span>
            ${etaHtml}
          </div>`;

        if (i < stops.length - 1) {
          const segPassed = i < tr.curStopIdx;
          const segActive = !tr.stopped && i === tr.curStopIdx;
          const nextSp = stops[i + 1];
          const rtTm = getRouteTiming(rt);
          const hopMs = rtTm?.d ? Number(rtTm.d[i] || 0) : 0;
          const topPct = Math.round(14 + tr.hopFrac * 72);
          tlHtml += `<div class="jr-seg-track ${segPassed ? 'passed' : ''} ${segActive ? 'active' : ''}" style="--rt-col:${tr.color}">
            <div class="jr-seg-info">${fmtDistShort(nextSp.trackDist)}${hopMs > 0 ? ` · ${fmtDur(hopMs)}` : ''}</div>
            ${segActive ? `<div class="jr-running-pill" style="top:${topPct}%;--rt-col:${tr.color}"><span class="jr-running-dot"></span><span>🚆 走行中 ${tr.speedKmh}km/h</span></div>` : ''}
          </div>`;
        }
        tlHtml += `</div>`;
      }

      const rIdx = overlay.routes.indexOf(rt);
      trainViewEl.innerHTML = `
        <div class="jr-top-bar">
          <button class="icon-btn" id="btn-back-trains">← 運行中列車 (${trains.length})</button>
          <button class="icon-btn ${isFollowing ? 'primary' : ''}" id="btn-follow-train">${isFollowing ? '📍 追尾中' : '📍 追尾'}</button>
        </div>
        <div class="jr-card">
          <div class="jr-card-band" style="background:${tr.color}"></div>
          <div class="jr-card-head">
            <div class="jr-badges">
              <span class="jr-type" style="background:${svc.bg}">${escHtml(svc.label)}</span>
              <span class="jr-delay ${delayCls}">${delayTxt}</span>
              <span class="dist-val">${tr.cars}両編成 (${Math.round(tr.cars * tr.carLen)}m)</span>
            </div>
            <div class="jr-dest-row">
              <div class="jr-dest">${escHtml(tr.destName)}<small>行き</small></div>
            </div>
            <div class="jr-route-sub">${escHtml(title)}${sub ? ` / ${escHtml(sub)}` : ''}</div>
          </div>
          <div class="jr-consist-box">
            <div class="jr-consist-meta">
              <span class="jr-speed ${tr.stopped ? 'stopped' : ''}">${phaseJa}</span>
            </div>
            <div class="jr-cars-strip">${carsHtml}</div>
            <div class="jr-dir-hint"><span>◀ 進行方向 (1号車)</span><span>最後尾 (${tr.cars}号車)</span></div>
          </div>
          <div class="jr-actions">
            <button class="icon-btn" id="btn-center-train">地図中央へ</button>
            <button class="icon-btn" id="btn-open-rt" data-ridx="${rIdx}">路線詳細を見る →</button>
          </div>
        </div>
        <div class="sp-sec-h">列車走行位置（クリックで駅へ移動）</div>
        <div class="jr-timeline">${tlHtml}</div>
      `;

      document.getElementById('btn-back-trains').onclick = () => {
        selectedTrainUid = null;
        setFollowTrain(null);
        highlightedRoute = null;
        renderTrainTab();
        scheduleRender();
      };
      document.getElementById('btn-follow-train').onclick = () => {
        if (followTrainUid === tr.uid) {
          setFollowTrain(null);
        } else {
          setFollowTrain(tr.uid, tr);
          focusWorld(tr.x, tr.z, { y: tr.y, minScale: 1.05, dist3d: 200 });
        }
        renderTrainTab();
        scheduleRender();
      };
      document.getElementById('btn-center-train').onclick = () => {
        focusWorld(tr.x, tr.z, { y: tr.y, minScale: 1.05, dist3d: 200 });
        scheduleRender();
      };
      const btnOpenRt = document.getElementById('btn-open-rt');
      if (btnOpenRt) btnOpenRt.onclick = () => { setFollowTrain(null); showRouteDetail(Number(btnOpenRt.dataset.ridx)); };
      trainViewEl.querySelectorAll('.jr-stop-item').forEach((el) => {
        el.onclick = () => {
          setFollowTrain(null);
          focusWorld(Number(el.dataset.tx), Number(el.dataset.tz), { minScale: 0.95, dist3d: 260 });
          renderTrainTab();
          scheduleRender();
        };
      });
      return;
    } else {
      // Train reached terminus
      selectedTrainUid = null;
      setFollowTrain(null);
    }
  }

  // Running trains list view (preserve #train-filter focus while typing!)
  const q = trainFilterText.trim().toLowerCase();
  const filtered = trains.filter((t) => !q || t.name.toLowerCase().includes(q) || t.destName.toLowerCase().includes(q));
  const listHtml = filtered.length === 0
    ? `<div class="sp-empty">${liveSnapshot?.ok ? '該当する運行中列車がありません。' : 'リアルタイム列車データ未接続です。'}</div>`
    : filtered
      .map((t) => {
        const status = t.stopped
          ? `${t.atStopName} 停車中`
          : `${t.speedKmh}km/h → ${t.nextStopName}`;
        return `<div class="jr-list-card" style="border-left-color:${t.color}" data-tuid="${escHtml(t.uid)}">
          <div class="route-main">
            <div class="route-name">${escHtml(t.name)} <span style="color:#9ca3af;font-weight:500">→ ${escHtml(t.destName)}行</span></div>
            <div class="route-sub">${t.cars}両 · ${escHtml(status)}</div>
          </div>
          <span class="dist-val">${t.stopped ? `発${t.etaSec}s` : `着${t.etaSec}s`}</span>
        </div>`;
      })
      .join('');

  let listBody = document.getElementById('train-list-body');
  if (!listBody) {
    trainViewEl.innerHTML = `
      <input id="train-filter" type="search" class="sp-input" value="${escHtml(trainFilterText)}" placeholder="運行中列車 (${trains.length}本) を絞り込み...">
      <div id="train-list-body" style="margin-top:8px"></div>
    `;
    listBody = document.getElementById('train-list-body');
    const tf = document.getElementById('train-filter');
    if (tf) {
      tf.addEventListener('input', (e) => {
        trainFilterText = e.target.value;
        renderTrainTab();
      });
    }
  } else {
    const tf = document.getElementById('train-filter');
    if (tf) tf.placeholder = `運行中列車 (${trains.length}本) を絞り込み...`;
  }
  listBody.innerHTML = listHtml;
  listBody.querySelectorAll('[data-tuid]').forEach((el) => {
    el.onclick = () => {
      const target = trains.find((t) => t.uid === el.dataset.tuid);
      if (target) selectLiveTrain(target, true);
    };
  });
}

function selectStation(st, panTo = false) {
  selectedStation = st;
  if (panTo) {
    focusWorld(st.cx, st.cz, { y: st.cy, minScale: 1.1, dist3d: 260 });
  }
  renderStationInfo(st);
  openPanel('info');
  scheduleRender();
}

function routeTitleAndSub(rt) {
  const parts = String(rt.name || '').split('|').map((s) => s.trim()).filter(Boolean);
  const title = parts[0] || rt.name || '路線';
  const rest = parts.slice(1);
  if (rt.number) {
    const numMain = String(rt.number).split('|')[0].trim();
    if (numMain && !rest.includes(numMain)) rest.push(numMain);
  }
  return { title, sub: rest.join(' / ') };
}

function routeModeBadgeHtml(rt) {
  const meta = MTR_MODE_META[rt?.mode || 0];
  return meta ? `<span class="${meta.tagCls}">${meta.label}</span> ` : '';
}

function routeModePrefix(rt) {
  const meta = MTR_MODE_META[rt?.mode || 0];
  return meta ? `[${meta.label}] ` : '';
}

function stationTagHtml(st) {
  if (st.kind === 'mtr') return '<span class="tag-mtr">MTR</span>';
  const gs = CREATE_GAUGE_STYLE[st.gauge || 0] || CREATE_GAUGE_STYLE[0];
  return `<span class="${gs.tagCls}">${gs.tagLabel}</span>`;
}

function renderStationInfo(st) {
  const isMtr = st.kind === 'mtr';
  const tag = stationTagHtml(st);
  const adjMap = isMtr ? mtrAdj : createAdj;
  const stList = isMtr ? mtrStations : createStations;
  const neighbors = (adjMap.get(st.id) || [])
    .map(([nid, d]) => ({ st: stList[nid], dist: d }))
    .filter((x) => x.st)
    .sort((a, b) => a.dist - b.dist);

  let html = `
    <div class="sp-title">${tag}<span>${escHtml(st.shortName)}</span></div>
    <div class="sp-sub">${escHtml(st.name)}<br>X=${st.cx}, Z=${st.cz}</div>
    <div class="sp-btn-row">
      <button class="icon-btn primary" id="btn-set-from">出発にセット</button>
      <button class="icon-btn" id="btn-add-via-st">経由に追加</button>
      <button class="icon-btn" id="btn-set-to">到着にセット</button>
      <button class="icon-btn" id="btn-copy-tp">/tp コピー</button>
    </div>
  `;

  // Live MTR arrivals board (when /api/live is active!)
  if (isMtr && liveSnapshot?.ok) {
    const arrs = getStationLiveArrivals(st.id, 6);
    if (arrs.length > 0) {
      html += `<div class="sp-sec"><div class="sp-sec-h">● リアルタイム発車案内 (${arrs.length})</div>`;
      html += arrs
        .map((a) => {
          const eta = a.arrSec <= 2 ? '停車中' : (a.arrSec >= 60 ? `${Math.floor(a.arrSec / 60)}分${a.arrSec % 60}秒` : `あと${a.arrSec}秒`);
          const dev = a.devSec > 1 ? ` (+${a.devSec}s)` : '';
          return `<div class="route-pill" style="border-left-color:${a.route.color}" data-ridx="${a.rIdx}">
            <div class="route-main">
              <div class="route-name">${routeModeBadgeHtml(a.route)}${escHtml(a.title)}${pfBadgeHtml(a.pf)}</div>
              <div class="route-sub">→ ${escHtml(a.dest)} 方面${escHtml(dev)}</div>
            </div>
            <span class="dist-val">${eta}</span>
          </div>`;
        })
        .join('');
      html += `</div>`;
    }
  }

  // Neighboring stations along actual rail network
  html += `<div class="sp-sec"><div class="sp-sec-h">線路で隣接する駅 (${neighbors.length})</div>`;
  if (neighbors.length === 0) {
    html += `<div class="sp-empty">接続された隣接駅データなし</div>`;
  } else {
    html += neighbors
      .map(
        (n) => `<div class="dist-row" data-jump="${n.st.key}"><span>${escHtml(n.st.shortName)}</span><span class="dist-val">${fmtDistShort(n.dist)}</span></div>`
      )
      .join('');
  }
  html += `</div>`;

  // Routes serving this MTR station
  if (isMtr && overlay.routes) {
    const serving = overlay.routes.filter((rt) => (rt.stops || []).some((sp) => sp.sid === st.id));
    html += `<div class="sp-sec"><div class="sp-sec-h">発着路線 (${serving.length})</div>`;
    if (serving.length === 0) {
      html += `<div class="sp-empty">該当路線なし</div>`;
    } else {
      html += serving
        .map((rt) => {
          const rIdx = overlay.routes.indexOf(rt);
          const { title, sub } = routeTitleAndSub(rt);
          return `<div class="route-pill" style="border-left-color:${rt.color}" data-ridx="${rIdx}">
            <div class="route-main">
              <div class="route-name">${routeModeBadgeHtml(rt)}${escHtml(title)}</div>
              ${sub ? `<div class="route-sub">${escHtml(sub)} (${rt.stops.length}駅)</div>` : `<div class="route-sub">${rt.stops.length}駅</div>`}
            </div>
            <span class="dist-val">${fmtDistShort(rt.totalDist)}</span>
          </div>`;
        })
        .join('');
    }
    html += `</div>`;
  }

  tabInfo.innerHTML = html;

  document.getElementById('btn-set-from').onclick = () => {
    measureFromKey = st.key;
    measureDirectIdx = 0;
    renderMeasurePickers();
    openPanel('measure');
    recalcMeasure();
  };
  document.getElementById('btn-add-via-st').onclick = () => {
    if (!measureVias.includes(st.key)) measureVias.push(st.key);
    measureDirectIdx = 0;
    renderMeasurePickers();
    openPanel('measure');
    recalcMeasure();
  };
  document.getElementById('btn-set-to').onclick = () => {
    measureToKey = st.key;
    measureDirectIdx = 0;
    renderMeasurePickers();
    openPanel('measure');
    recalcMeasure();
  };
  document.getElementById('btn-copy-tp').onclick = () => {
    const cmd = `/tp @s ${st.cx} ~ ${st.cz}`;
    navigator.clipboard?.writeText(cmd).then(() => showToast(`コピー: ${cmd}`)).catch(() => {});
  };
  tabInfo.querySelectorAll('[data-jump]').forEach((el) => {
    el.onclick = () => {
      const target = stationByKey.get(el.dataset.jump);
      if (target) selectStation(target, true);
    };
  });
  tabInfo.querySelectorAll('[data-ridx]').forEach((el) => {
    el.onclick = () => showRouteDetail(Number(el.dataset.ridx));
  });
}

function showRouteDetail(rIdx) {
  const rt = overlay.routes[rIdx];
  if (!rt) return;
  highlightedRoute = rt;
  measureHighlight = null;
  openPanel('routes');

  const totalTimeMs = getRouteSpanTimeMs(rt, 0, rt.stops.length - 1);
  const rtTiming = getRouteTiming(rt);
  const inThroughs = throughInByRouteIdx.get(rIdx) || [];
  const outThroughs = throughOutByRouteIdx.get(rIdx) || [];
  let inThroughHtml = '';
  if (inThroughs.length > 0) {
    const jName = rt.stops[0] ? rt.stops[0].name.split('|')[0] : '';
    inThroughHtml = `<div class="route-through-box">
      <div class="sp-sec-h" style="color:#67e8f9">⇄ ${escHtml(jName)}まで直通（前区間から種別変更）</div>
      ${inThroughs.map((lk) => {
        const fr = overlay.routes[lk.fromRIdx];
        const ft = routeTitleAndSub(fr).title;
        const dw = getThroughDwellMs(fr, lk);
        return `<button class="route-through-btn" style="border-left-color:${fr.color}" data-through-ridx="${lk.fromRIdx}">
          <span>${escHtml(ft)}</span><span style="color:#67e8f9;font-size:10.5px">停車 ${fmtDur(dw)}</span>
        </button>`;
      }).join('')}
    </div>`;
  }
  let outThroughHtml = '';
  if (outThroughs.length > 0) {
    const jName = rt.stops[rt.stops.length - 1] ? rt.stops[rt.stops.length - 1].name.split('|')[0] : '';
    outThroughHtml = `<div class="route-through-box">
      <div class="sp-sec-h" style="color:#67e8f9">⇄ ${escHtml(jName)}から種別変更・直通（乗換不要）</div>
      ${outThroughs.map((lk) => {
        const tr = overlay.routes[lk.toRIdx];
        const tt = routeTitleAndSub(tr).title;
        const dw = getThroughDwellMs(rt, lk);
        return `<button class="route-through-btn" style="border-left-color:${tr.color}" data-through-ridx="${lk.toRIdx}">
          <span>${escHtml(tt)}</span><span style="color:#67e8f9;font-size:10.5px">停車 ${fmtDur(dw)}</span>
        </button>`;
      }).join('')}
    </div>`;
  }

  let html = `
    <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:8px">
      <button class="icon-btn" id="btn-back-routes">← 路線一覧</button>
      <button class="icon-btn" id="btn-clear-route">ハイライト解除</button>
    </div>
    <div class="route-pill selected" style="border-left-color:${rt.color}">
      <div>
        <div style="font-weight:700">${routeModeBadgeHtml(rt)}${escHtml(rt.name)}</div>
        <div style="font-size:11px;color:#9ca3af">${escHtml(rt.number || '')} / ${rt.stops.length}駅${rt.cars ? ` / ${rt.cars}両(${Math.round(rt.cars * (rt.carLen || 20))}m)` : ''}${totalTimeMs ? ` / 所要 ${fmtDur(totalTimeMs)}${rtTiming?.source === 'est' ? ' (推定)' : ''}` : ''}</div>
      </div>
      <span class="dist-val">${fmtDistShort(rt.totalDist)}</span>
    </div>
    ${inThroughHtml}
    <div class="sp-sec-h" style="margin-top:10px">停車駅・駅間距離${rtTiming ? ' / 所要時間' : ''}</div>
  `;
  rt.stops.forEach((sp, i) => {
    const hopMs = (i > 0 && rtTiming?.d) ? Number(rtTiming.d[i - 1] || 0) : 0;
    const hop = i === 0
      ? '起点'
      : `+${fmtDistShort(sp.trackDist)}${hopMs > 0 ? ` · ${fmtDur(hopMs)}` : ''} / 計${fmtDistShort(sp.cumDist)}`;
    html += `<div class="stop-row" data-x="${sp.x}" data-z="${sp.z}" data-sid="${sp.sid ?? ''}">
      <span class="stop-dot" style="background:${rt.color}"></span>
      <span>${escHtml(sp.name.split('|')[0])}${pfBadgeHtml(sp.pf)}</span>
      <span class="stop-hop">${hop}</span>
    </div>`;
  });
  html += outThroughHtml;
  routeList.innerHTML = html;

  document.getElementById('btn-back-routes').onclick = () => renderRouteList();
  document.getElementById('btn-clear-route').onclick = () => { highlightedRoute = null; scheduleRender(); };
  routeList.querySelectorAll('[data-through-ridx]').forEach((el) => {
    el.onclick = () => showRouteDetail(Number(el.dataset.throughRidx));
  });
  routeList.querySelectorAll('.stop-row').forEach((el) => {
    el.onclick = () => {
      const sid = el.dataset.sid !== '' ? Number(el.dataset.sid) : null;
      const stObj = sid !== null ? mtrStations[sid] : null;
      focusWorld(Number(el.dataset.x), Number(el.dataset.z), { y: stObj?.cy, minScale: 0.9, dist3d: 260 });
      scheduleRender();
    };
  });

  // Fit route into viewport
  if (rt.pts.length >= 2) {
    let x0 = Infinity, x1 = -Infinity, z0 = Infinity, z1 = -Infinity;
    for (const [x, z] of rt.pts) {
      if (x < x0) x0 = x; if (x > x1) x1 = x;
      if (z < z0) z0 = z; if (z > z1) z1 = z;
    }
    camX = (x0 + x1) * 0.5;
    camZ = (z0 + z1) * 0.5;
    scale = Math.max(0.02, Math.min(1.2, Math.min((viewW * 0.65) / Math.max(300, x1 - x0), (viewH * 0.75) / Math.max(300, z1 - z0))));
    if (view3d && view3d.active) view3d.fitBounds(x0, z0, x1, z1);
    updateHash();
  }
  scheduleRender();
}

function renderRouteList() {
  const q = routeFilter.value.trim().toLowerCase();
  const list = (overlay?.routes || []).filter((rt) => !q || rt.name.toLowerCase().includes(q) || (rt.number || '').toLowerCase().includes(q));
  if (list.length === 0) {
    routeList.innerHTML = '<div class="sp-empty">該当する路線がありません</div>';
    return;
  }
  routeList.innerHTML = list
    .map((rt) => {
      const rIdx = overlay.routes.indexOf(rt);
      const isSel = highlightedRoute === rt;
      const { title, sub } = routeTitleAndSub(rt);
      const tMs = getRouteSpanTimeMs(rt, 0, rt.stops.length - 1);
      return `<div class="route-pill ${isSel ? 'selected' : ''}" style="border-left-color:${rt.color}" data-ridx="${rIdx}">
        <div class="route-main">
          <div class="route-name">${routeModeBadgeHtml(rt)}${escHtml(title)}</div>
          <div class="route-sub">${sub ? escHtml(sub) + ' / ' : ''}${rt.stops.length}駅${tMs ? ` / ${fmtDur(tMs)}` : ''}</div>
        </div>
        <span class="dist-val">${fmtDistShort(rt.totalDist)}</span>
      </div>`;
    })
    .join('');
  routeList.querySelectorAll('[data-ridx]').forEach((el) => {
    el.onclick = () => showRouteDetail(Number(el.dataset.ridx));
  });
}

function mountStationPicker(container, { value, placeholder, onSelect, onMapPick, isPicking }) {
  if (!container) return;
  const curSt = value ? stationByKey.get(value) : null;
  container.classList.toggle('has-val', Boolean(curSt));
  const displayVal = curSt ? curSt.shortName : '';

  container.innerHTML = `
    <div class="st-picker-input-wrap">
      <input type="text" class="st-picker-input" value="${escHtml(displayVal)}" placeholder="${escHtml(placeholder)}" autocomplete="off">
      ${curSt ? '<button type="button" class="st-picker-clr" title="クリア">×</button>' : ''}
    </div>
    <button type="button" class="st-picker-map ${isPicking ? 'picking' : ''}" title="地図上の駅をクリックして選択">📍地図</button>
    <div class="st-picker-dd hidden"></div>
  `;

  const input = container.querySelector('.st-picker-input');
  const dd = container.querySelector('.st-picker-dd');
  const btnClr = container.querySelector('.st-picker-clr');
  const btnMap = container.querySelector('.st-picker-map');

  let currentMatches = [];
  const renderDropdown = (query) => {
    const q = String(query || '').trim().toLowerCase();
    currentMatches = (q
      ? allStations.filter((s) => s.name.toLowerCase().includes(q) || s.shortName.toLowerCase().includes(q))
      : allStations
    ).slice(0, 32);

    if (currentMatches.length === 0) {
      dd.innerHTML = '<div class="dd-item">該当する駅がありません</div>';
    } else {
      dd.innerHTML = currentMatches
        .map((s) => `<div class="dd-item" data-key="${s.key}">
          <span class="dd-left">${stationTagHtml(s)}<span class="dd-name">${escHtml(s.shortName)}</span></span>
          <span class="dd-coord">${s.cx},${s.cz}</span>
        </div>`)
        .join('');
      dd.querySelectorAll('[data-key]').forEach((el) => {
        el.onmousedown = (e) => {
          e.preventDefault(); // prevent blur before click fires
          dd.classList.add('hidden');
          onSelect(el.dataset.key);
        };
      });
    }
    dd.classList.remove('hidden');
  };

  input.addEventListener('focus', () => {
    input.select();
    renderDropdown('');
  });
  input.addEventListener('input', () => renderDropdown(input.value));
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      if (currentMatches.length > 0) {
        dd.classList.add('hidden');
        onSelect(currentMatches[0].key);
      }
    } else if (e.key === 'Escape') {
      dd.classList.add('hidden');
      input.value = displayVal;
      input.blur();
    }
  });
  input.addEventListener('blur', () => {
    setTimeout(() => {
      dd.classList.add('hidden');
      const latest = value ? stationByKey.get(value) : null;
      input.value = latest ? latest.shortName : '';
    }, 120);
  });

  if (btnClr) {
    btnClr.onclick = () => onSelect('');
  }
  btnMap.onclick = () => onMapPick();
}

function startMapPick(target) {
  const same = mapPickTarget && mapPickTarget.kind === target.kind && mapPickTarget.idx === target.idx;
  if (same) {
    cancelMapPick(false);
    return;
  }
  const shouldHidePanel = window.innerWidth <= 760;
  mapPickTarget = { ...target, reopenPanel: shouldHidePanel };
  if (shouldHidePanel) sidePanel.classList.add('hidden');
  canvas.classList.add('pick-mode');
  view3d?.setPickMode(true);
  if (pickBannerText) pickBannerText.textContent = `📍 「${target.label}」を地図上でクリックしてください`;
  if (pickBanner) pickBanner.classList.remove('hidden');
  renderMeasurePickers();
}

function cancelMapPick(reopen = true) {
  const wasReopen = mapPickTarget?.reopenPanel;
  mapPickTarget = null;
  canvas.classList.remove('pick-mode');
  view3d?.setPickMode(false);
  if (pickBanner) pickBanner.classList.add('hidden');
  if (reopen && wasReopen) openPanel('measure');
  renderMeasurePickers();
}

function applyMapPickStation(st) {
  if (!mapPickTarget || !st) return false;
  const tgt = mapPickTarget;
  if (tgt.kind === 'from') measureFromKey = st.key;
  else if (tgt.kind === 'to') measureToKey = st.key;
  else if (tgt.kind === 'via' && tgt.idx !== undefined) measureVias[tgt.idx] = st.key;
  measureDirectIdx = 0;
  cancelMapPick(true);
  openPanel('measure');
  recalcMeasure();
  showToast(`${tgt.label}: ${st.shortName}`);
  return true;
}

function renderMeasurePickers() {
  mountStationPicker(pickerFromEl, {
    value: measureFromKey,
    placeholder: '駅名で検索 / 選択...',
    isPicking: mapPickTarget?.kind === 'from',
    onSelect: (key) => {
      measureFromKey = key;
      measureDirectIdx = 0;
      renderMeasurePickers();
      recalcMeasure();
    },
    onMapPick: () => startMapPick({ kind: 'from', label: '出発駅' }),
  });

  mountStationPicker(pickerToEl, {
    value: measureToKey,
    placeholder: '駅名で検索 / 選択...',
    isPicking: mapPickTarget?.kind === 'to',
    onSelect: (key) => {
      measureToKey = key;
      measureDirectIdx = 0;
      renderMeasurePickers();
      recalcMeasure();
    },
    onMapPick: () => startMapPick({ kind: 'to', label: '到着駅' }),
  });

  renderMeasureVias();
}

function populateMeasureSelects() {
  renderMeasurePickers();
  populateMeasureRouteSelect();
}

function renderMeasureVias() {
  if (!mViasEl) return;
  if (measureVias.length === 0) {
    mViasEl.innerHTML = '';
    return;
  }
  mViasEl.innerHTML = measureVias
    .map(
      (_, idx) => `<div class="m-via-row">
        <span class="m-via-tag">経由${idx + 1}</span>
        <div class="st-picker" data-via-picker="${idx}"></div>
        <button type="button" class="m-via-del" data-del-via="${idx}" title="経由駅を削除">×</button>
      </div>`
    )
    .join('');

  mViasEl.querySelectorAll('[data-via-picker]').forEach((el) => {
    const idx = Number(el.dataset.viaPicker);
    mountStationPicker(el, {
      value: measureVias[idx] || '',
      placeholder: '経由駅を検索...',
      isPicking: mapPickTarget?.kind === 'via' && mapPickTarget?.idx === idx,
      onSelect: (key) => {
        measureVias[idx] = key;
        measureDirectIdx = 0;
        renderMeasurePickers();
        recalcMeasure();
      },
      onMapPick: () => startMapPick({ kind: 'via', idx, label: `経由駅 ${idx + 1}` }),
    });
  });

  mViasEl.querySelectorAll('button[data-del-via]').forEach((el) => {
    el.onclick = () => {
      const idx = Number(el.dataset.delVia);
      if (mapPickTarget?.kind === 'via' && mapPickTarget?.idx === idx) cancelMapPick(false);
      measureVias.splice(idx, 1);
      measureDirectIdx = 0;
      renderMeasurePickers();
      recalcMeasure();
    };
  });
}

function populateMeasureRouteSelect(seqMtrIds = null) {
  if (!selRoute) return;
  const prevVal = selRoute.value;
  const rts = overlay?.routes || [];
  const items = rts.map((rt, idx) => {
    const { title } = routeTitleAndSub(rt);
    let matches = false;
    if (seqMtrIds && seqMtrIds.length >= 2) {
      matches = Boolean(matchRouteSubsequence(rt, idx, seqMtrIds));
    }
    return { idx, title, matches, stopsLen: (rt.stops || []).length };
  });
  items.sort((a, b) => (b.matches ? 1 : 0) - (a.matches ? 1 : 0) || a.title.localeCompare(b.title, 'ja'));
  const opts = ['<option value="">路線を選択...</option>'];
  for (const it of items) {
    const prefix = (it.matches ? '★ ' : '') + routeModePrefix(rts[it.idx]);
    opts.push(`<option value="${it.idx}">${prefix}${escHtml(it.title)} (${it.stopsLen}駅)</option>`);
  }
  selRoute.innerHTML = opts.join('');
  if (prevVal !== '' && Number(prevVal) >= 0 && Number(prevVal) < rts.length) {
    selRoute.value = prevVal;
  } else if (seqMtrIds && items.length > 0 && items[0].matches) {
    selRoute.value = String(items[0].idx);
  }
}

function sliceRoutePts(rt, i0, i1) {
  const s0 = rt.stops[i0], s1 = rt.stops[i1];
  if (s0 && s1 && Number.isFinite(s0.pi) && Number.isFinite(s1.pi) && s1.pi > s0.pi && rt.pts && rt.pts.length > s1.pi) {
    return rt.pts.slice(s0.pi, s1.pi + 1);
  }
  return rt.stops.slice(i0, i1 + 1).map((s) => [s.x, s.z]);
}

// Find shortest ordered subsequence [s0, s1, ..., sm] on a single MTR route
function matchRouteSubsequence(rt, routeIdx, stationIds) {
  const stops = rt.stops || [];
  if (stops.length < 2 || stationIds.length < 2) return null;
  let best = null;
  for (let i0 = 0; i0 < stops.length; i0++) {
    if (stops[i0].sid !== stationIds[0]) continue;
    let cur = i0;
    let ok = true;
    const hitIdxs = [i0];
    for (let k = 1; k < stationIds.length; k++) {
      let found = -1;
      for (let j = cur + 1; j < stops.length; j++) {
        if (stops[j].sid === stationIds[k]) { found = j; break; }
      }
      if (found < 0) { ok = false; break; }
      cur = found;
      hitIdxs.push(cur);
    }
    if (!ok) continue;
    const dist = Math.max(0, (stops[cur].cumDist || 0) - (stops[i0].cumDist || 0));
    if (!best || dist < best.dist) {
      best = {
        routeIdx,
        route: rt,
        startIdx: i0,
        endIdx: cur,
        hitIdxs,
        dist,
        pts: sliceRoutePts(rt, i0, cur),
        stops: stops.slice(i0, cur + 1),
      };
    }
  }
  return best;
}

function findDirectRoutes(stationIds) {
  const out = [];
  const seenSig = new Set();
  const rts = overlay?.routes || [];
  if (rts.length === 0 || stationIds.length < 2) return out;
  const targetLen = stationIds.length;

  function pushCand(legs, throughList) {
    const sig = legs.map((l) => `${l.routeIdx}:${l.startIdx}-${l.endIdx}`).join('|');
    if (seenSig.has(sig)) return;
    seenSig.add(sig);
    let dist = 0;
    let timeMs = 0;
    let hasAllTimes = true;
    let allLive = true;
    for (const lg of legs) {
      dist += lg.dist;
      const tm = getRouteTiming(lg.route);
      if (!tm || tm.source !== 'live') allLive = false;
      const lt = getRouteSpanTimeMs(lg.route, lg.startIdx, lg.endIdx);
      if (lt !== null) timeMs += lt;
      else hasAllTimes = false;
    }
    for (const th of throughList) {
      timeMs += th.dwellMs || 0;
    }
    out.push({
      legs,
      throughList,
      routeIdx: legs[0].routeIdx,
      route: legs[0].route,
      dist,
      timeMs: hasAllTimes ? timeMs : null,
      timingSource: allLive ? 'live' : 'est',
      isThroughChange: legs.length > 1,
    });
  }

  // DFS across single routes and same-train through-service chains (種別変更, up to 3 legs)
  function dfs(rIdx, startIdx, wpIdx, legsAcc, throughAcc, usedRoutes) {
    const rt = rts[rIdx];
    const stops = rt.stops || [];
    if (stops.length < 2 || startIdx >= stops.length - 1) return;

    // Advance waypoints along current route from startIdx + 1 onward
    let curStop = startIdx;
    let curWp = wpIdx;
    for (let j = startIdx + 1; j < stops.length; j++) {
      if (stops[j].sid === stationIds[curWp + 1]) {
        curWp++;
        curStop = j;
        if (curWp === targetLen - 1) {
          const dist = Math.max(0, (stops[j].cumDist || 0) - (stops[startIdx].cumDist || 0));
          const leg = {
            routeIdx: rIdx,
            route: rt,
            startIdx,
            endIdx: j,
            dist,
            pts: sliceRoutePts(rt, startIdx, j),
            stops: stops.slice(startIdx, j + 1),
          };
          pushCand([...legsAcc, leg], throughAcc);
          return;
        }
      }
    }

    // If not finished yet and this route continues via same-train through-service at its terminus, follow chain!
    if (legsAcc.length < 2) {
      const links = throughOutByRouteIdx.get(rIdx) || [];
      if (links.length > 0) {
        const lastIdx = stops.length - 1;
        const dist = Math.max(0, (stops[lastIdx].cumDist || 0) - (stops[startIdx].cumDist || 0));
        const leg = {
          routeIdx: rIdx,
          route: rt,
          startIdx,
          endIdx: lastIdx,
          dist,
          pts: sliceRoutePts(rt, startIdx, lastIdx),
          stops: stops.slice(startIdx, lastIdx + 1),
        };
        const lastStop = stops[lastIdx];
        for (const lk of links) {
          if (usedRoutes.has(lk.toRIdx)) continue;
          const nextRt = rts[lk.toRIdx];
          if (!nextRt?.stops?.length) continue;
          const dwellMs = getThroughDwellMs(rt, lk);
          const nextUsed = new Set(usedRoutes);
          nextUsed.add(lk.toRIdx);
          dfs(
            lk.toRIdx,
            0,
            curWp,
            [...legsAcc, leg],
            [...throughAcc, {
              kind: 'through',
              sid: lk.stationId,
              station: mtrStations[lk.stationId],
              fromRoute: rt,
              toRoute: nextRt,
              pt: [lastStop.x, lastStop.z],
              dwellMs,
            }],
            nextUsed
          );
        }
      }
    }
  }

  for (let rIdx = 0; rIdx < rts.length; rIdx++) {
    const stops = rts[rIdx].stops || [];
    for (let i0 = 0; i0 < stops.length - 1; i0++) {
      if (stops[i0].sid !== stationIds[0]) continue;
      dfs(rIdx, i0, 0, [], [], new Set([rIdx]));
    }
  }

  // Sort direct candidates: fastest first (fallback to shortest distance), slight tiebreak for single route
  out.sort((a, b) => {
    const ta = a.timeMs ?? Infinity;
    const tb = b.timeMs ?? Infinity;
    if (ta !== tb) return ta - tb;
    if (Math.abs(a.dist - b.dist) > 1) return a.dist - b.dist;
    return a.legs.length - b.legs.length;
  });
  return out;
}

// Route-aware multi-waypoint Dijkstra over MTR routes.
// Supports optimize = 'dist' (shortest distance) | 'time' (fastest travel time)
// and treats depot-chained same-train service-type changes (種別変更) as 0-transfer continuous rides!
function findRouteTransferPath(stationIds, optsOrOptimize = 'dist') {
  const opts = typeof optsOrOptimize === 'string' ? { optimize: optsOrOptimize } : (optsOrOptimize || {});
  const {
    optimize = 'dist',
    transferPenaltyMs = 60_000,
    transferPenaltyDist = 120,
    routePenaltyMap = null,
    bannedRoutes = null,
  } = opts;
  const rts = overlay?.routes || [];
  if (rts.length === 0 || stationIds.length < 2) return null;
  const m = stationIds.length - 1;
  const isTime = optimize === 'time';

  // Map stationId -> list of { rIdx, sIdx }
  const stOcc = new Map();
  const routeTimings = new Array(rts.length);
  for (let rIdx = 0; rIdx < rts.length; rIdx++) {
    routeTimings[rIdx] = getRouteTiming(rts[rIdx]);
    if (bannedRoutes && bannedRoutes.has(rIdx)) continue;
    const stops = rts[rIdx].stops || [];
    for (let sIdx = 0; sIdx < stops.length; sIdx++) {
      const sid = stops[sIdx].sid;
      if (sid === null || sid === undefined) continue;
      if (!stOcc.has(sid)) stOcc.set(sid, []);
      stOcc.get(sid).push({ rIdx, sIdx });
    }
  }

  const WALK_SPEED_MPS = 4.3;

  const distCost = new Map();
  const prev = new Map();
  const visited = new Set();
  // pq item: [cost, railDist, timeMs, transfers, throughCount, walkDist, wpIdx, rIdx, sIdx, onBoard]
  const pq = [];
  const stateKey = (wp, r, s, ob) => `${wp}:${r}:${s}:${ob}`;

  for (const occ of (stOcc.get(stationIds[0]) || [])) {
    if (occ.sIdx >= (rts[occ.rIdx].stops?.length || 0) - 1) continue;
    const k = stateKey(0, occ.rIdx, occ.sIdx, 0);
    distCost.set(k, 0);
    pq.push([0, 0, 0, 0, 0, 0, 0, occ.rIdx, occ.sIdx, 0]);
  }

  let goalItem = null;
  while (pq.length > 0) {
    let bi = 0;
    for (let i = 1; i < pq.length; i++) {
      if (pq[i][0] < pq[bi][0]) bi = i;
    }
    const item = pq.splice(bi, 1)[0];
    const [cost, railDist, timeMs, transfers, throughCount, walkDist, wpIdx, rIdx, sIdx, onBoard] = item;
    const k = stateKey(wpIdx, rIdx, sIdx, onBoard);
    if (visited.has(k)) continue;
    visited.add(k);

    if (wpIdx === m && onBoard === 1) {
      goalItem = item;
      break;
    }

    const rt = rts[rIdx];
    const curStop = rt.stops[sIdx];
    const tm = routeTimings[rIdx];
    const rMul = routePenaltyMap?.get(rIdx) || 1.0;

    // 1. Advance along the same route (0 transfers, exact trackDist + hop time + intermediate stop dwell)
    if (sIdx + 1 < rt.stops.length) {
      const nextStop = rt.stops[sIdx + 1];
      const hopD = nextStop.trackDist || 0;
      const hopMs = (tm && Array.isArray(tm.d) && tm.d[sIdx] > 0)
        ? Number(tm.d[sIdx])
        : Math.round((hopD / 18.0) * 1000);
      const dwellMs = (onBoard === 1 && tm && Array.isArray(tm.w))
        ? Number(tm.w[sIdx] || 0)
        : 0;
      const stepMs = hopMs + dwellMs;
      const nextWp = (wpIdx < m && nextStop.sid === stationIds[wpIdx + 1]) ? wpIdx + 1 : wpIdx;
      const nk = stateKey(nextWp, rIdx, sIdx + 1, 1);
      const nCost = cost + (isTime ? stepMs * rMul : (hopD * rMul + stepMs * 1e-5));
      if (nCost < (distCost.get(nk) ?? Infinity)) {
        distCost.set(nk, nCost);
        prev.set(nk, { prevKey: k, type: 'ride', rIdx, fromStop: sIdx, toStop: sIdx + 1, hopD, hopMs, dwellMs });
        pq.push([nCost, railDist + hopD, timeMs + stepMs, transfers, throughCount, walkDist, nextWp, rIdx, sIdx + 1, 1]);
      }
    }

    // 2. Same-train through-service / service-type change (種別変更) at terminus platform -> 0 transfers, 0 walk!
    const throughTargetSet = new Set();
    if (onBoard === 1 && sIdx === rt.stops.length - 1) {
      for (const lk of (throughOutByRouteIdx.get(rIdx) || [])) {
        if (bannedRoutes && bannedRoutes.has(lk.toRIdx)) continue;
        throughTargetSet.add(lk.toRIdx);
        const dwellMs = getThroughDwellMs(rt, lk);
        const nk = stateKey(wpIdx, lk.toRIdx, 0, 0);
        // Tiny tiebreak in dist mode so single-route & faster service win on identical track lengths
        const nCost = cost + (isTime ? dwellMs : (0.01 + dwellMs * 1e-5));
        if (nCost < (distCost.get(nk) ?? Infinity)) {
          distCost.set(nk, nCost);
          prev.set(nk, {
            prevKey: k,
            type: 'through',
            sid: lk.stationId,
            fromRIdx: rIdx,
            toRIdx: lk.toRIdx,
            pt: [curStop.x, curStop.z],
            dwellMs,
          });
          pq.push([nCost, railDist, timeMs + dwellMs, transfers, throughCount + 1, walkDist, wpIdx, lk.toRIdx, 0, 0]);
        }
      }
    }

    // 3. Transfer to another route serving the same station (only after arriving on a train)
    if (onBoard === 1 && curStop.sid !== null && curStop.sid !== undefined) {
      for (const occ of (stOcc.get(curStop.sid) || [])) {
        if (occ.rIdx === rIdx) continue;
        if (occ.sIdx >= (rts[occ.rIdx].stops?.length || 0) - 1) continue;
        // Skip duplicate transfer when exact same platform continues as same-train through-service
        if (occ.sIdx === 0 && throughTargetSet.has(occ.rIdx)) continue;
        const targetStop = rts[occ.rIdx].stops[occ.sIdx];
        const walk = Math.hypot(targetStop.x - curStop.x, targetStop.z - curStop.z);
        const walkTimeMs = Math.round((walk / WALK_SPEED_MPS) * 1000);
        const nk = stateKey(wpIdx, occ.rIdx, occ.sIdx, 0);
        const nCost = cost + (isTime ? (walkTimeMs + transferPenaltyMs) : (walk + transferPenaltyDist));
        if (nCost < (distCost.get(nk) ?? Infinity)) {
          distCost.set(nk, nCost);
          prev.set(nk, {
            prevKey: k,
            type: 'transfer',
            sid: curStop.sid,
            fromRIdx: rIdx,
            toRIdx: occ.rIdx,
            fromPt: [curStop.x, curStop.z],
            toPt: [targetStop.x, targetStop.z],
            walk,
            walkTimeMs,
          });
          pq.push([nCost, railDist, timeMs, transfers + 1, throughCount, walkDist + walk, wpIdx, occ.rIdx, occ.sIdx, 0]);
        }
      }
    }
  }

  if (!goalItem) return null;
  const [, totalRailDist, totalRideTimeMs, transfers, throughCount, totalWalkDist, gWp, gR, gS, gOb] = goalItem;

  // Reconstruct step sequence
  const steps = [];
  let curK = stateKey(gWp, gR, gS, gOb);
  while (prev.has(curK)) {
    const p = prev.get(curK);
    steps.push(p);
    curK = p.prevKey;
  }
  steps.reverse();

  // Group consecutive 'ride' steps into route legs & collect ordered connectors ('through' | 'transfer')
  const legs = [];
  const connectors = [];
  let allLive = true;
  for (const st of steps) {
    if (st.type === 'ride') {
      const last = legs[legs.length - 1];
      if (last && last.routeIdx === st.rIdx && last.endIdx === st.fromStop) {
        last.endIdx = st.toStop;
        last.dist += st.hopD;
      } else {
        const tm = routeTimings[st.rIdx];
        if (!tm || tm.source !== 'live') allLive = false;
        legs.push({
          routeIdx: st.rIdx,
          route: rts[st.rIdx],
          startIdx: st.fromStop,
          endIdx: st.toStop,
          dist: st.hopD,
        });
      }
    } else if (st.type === 'through') {
      connectors.push({
        kind: 'through',
        sid: st.sid,
        station: mtrStations[st.sid],
        fromRoute: rts[st.fromRIdx],
        toRoute: rts[st.toRIdx],
        pt: st.pt,
        dwellMs: st.dwellMs,
      });
    } else if (st.type === 'transfer') {
      connectors.push({
        kind: 'transfer',
        sid: st.sid,
        station: mtrStations[st.sid],
        fromRoute: rts[st.fromRIdx],
        toRoute: rts[st.toRIdx],
        fromPt: st.fromPt,
        toPt: st.toPt,
        walk: st.walk,
        walkTimeMs: st.walkTimeMs,
      });
    }
  }
  // Reject nonsensical zigzag that boards the exact same route twice
  const seenR = new Set();
  for (const leg of legs) {
    if (seenR.has(leg.routeIdx)) return null;
    seenR.add(leg.routeIdx);
    leg.pts = sliceRoutePts(leg.route, leg.startIdx, leg.endIdx);
    leg.stops = leg.route.stops.slice(leg.startIdx, leg.endIdx + 1);
  }
  const routeSig = legs.map((l) => `${l.routeIdx}:${l.startIdx}-${l.endIdx}`).join('|');
  const stopSeqSig = legs.map((l) => l.stops.map((s) => s.sid).join(',')).join('|');
  const walkTotalMs = Math.round((totalWalkDist / WALK_SPEED_MPS) * 1000);
  const estTotalMs = totalRideTimeMs + walkTotalMs + transfers * 60_000;
  return {
    totalRailDist,
    totalRideTimeMs,
    estTotalMs,
    timingSource: allLive ? 'live' : 'est',
    transfers,
    throughCount,
    totalWalkDist,
    legs,
    connectors,
    routeSig,
    stopSeqSig,
  };
}

// Transit-app style multi-route candidate planner:
// Generates diverse, non-dominated alternatives (fastest, fewest transfers / through-service, shortest, alt lines).
function findMultiRouteCandidates(stationIds, sortMode = 'fastest', maxCands = 5) {
  const byKey = new Map();
  function add(res) {
    if (!res || !res.legs || res.legs.length === 0) return;
    const key = `${res.transfers}|${res.throughCount}|${res.stopSeqSig}`;
    const ex = byKey.get(key);
    if (!ex || res.estTotalMs < ex.estTotalMs || (res.estTotalMs === ex.estTotalMs && res.totalRailDist < ex.totalRailDist)) {
      byKey.set(key, res);
    }
  }

  // 1. Core portfolio across optimization trade-offs
  add(findRouteTransferPath(stationIds, { optimize: 'time', transferPenaltyMs: 60_000 }));
  add(findRouteTransferPath(stationIds, { optimize: 'time', transferPenaltyMs: 240_000 }));
  add(findRouteTransferPath(stationIds, { optimize: 'time', transferPenaltyMs: 900_000 }));
  add(findRouteTransferPath(stationIds, { optimize: 'dist', transferPenaltyDist: 120 }));
  add(findRouteTransferPath(stationIds, { optimize: 'dist', transferPenaltyDist: 1200 }));

  // 2. Diversify by excluding each leg of top core candidates (reveals Rapid, Semi-Rapid+Local, Airport Exp, Shinkansen alts)
  const seeds = [...byKey.values()];
  for (const seed of seeds) {
    for (const lg of seed.legs) {
      const ban = new Set([lg.routeIdx]);
      add(findRouteTransferPath(stationIds, { optimize: 'time', transferPenaltyMs: 60_000, bannedRoutes: ban }));
      add(findRouteTransferPath(stationIds, { optimize: 'time', transferPenaltyMs: 900_000, bannedRoutes: ban }));
    }
  }

  // 3. Soft penalty rounds for additional distinct corridors
  const pen = new Map();
  for (let round = 0; round < 3; round++) {
    for (const c of byKey.values()) {
      for (const lg of c.legs) pen.set(lg.routeIdx, (pen.get(lg.routeIdx) || 1.0) * 1.45);
    }
    add(findRouteTransferPath(stationIds, { optimize: 'time', transferPenaltyMs: 60_000, routePenaltyMap: pen }));
  }

  let list = [...byKey.values()];
  if (list.length === 0) return [];

  const minEst = Math.min(...list.map((c) => c.estTotalMs));
  const minDist = Math.min(...list.map((c) => c.totalRailDist));
  const minTr = Math.min(...list.map((c) => c.transfers));

  // Prune strictly dominated or extreme detour routes
  list = list.filter((c) => {
    if (c.transfers > minTr && c.estTotalMs > minEst * 1.85 && c.totalRailDist > minDist + 100) return false;
    for (const o of list) {
      if (o === c) continue;
      if (o.transfers < c.transfers && o.estTotalMs <= c.estTotalMs && o.totalRailDist <= c.totalRailDist + 120) {
        return false;
      }
    }
    return true;
  });

  // Always preserve key champions (fastest, fewest transfers, meaningfully shorter) inside top maxCands
  const cmpFast = (a, b) => a.estTotalMs - b.estTotalMs || a.transfers - b.transfers || a.totalRailDist - b.totalRailDist;
  const cmpEasy = (a, b) => a.transfers - b.transfers || a.estTotalMs - b.estTotalMs || a.totalRailDist - b.totalRailDist;
  const cmpShort = (a, b) => a.totalRailDist - b.totalRailDist || a.estTotalMs - b.estTotalMs || a.transfers - b.transfers;

  const byFast = [...list].sort(cmpFast);
  const byEasy = [...list].sort(cmpEasy);
  const byShort = [...list].sort(cmpShort);

  const picked = [];
  const pickedSet = new Set();
  const pickOne = (cand) => {
    if (cand && !pickedSet.has(cand)) {
      pickedSet.add(cand);
      picked.push(cand);
    }
  };
  pickOne(byFast[0]);
  pickOne(byEasy[0]);
  if (byShort[0] && byShort[0].totalRailDist + 120 < byFast[0].totalRailDist) pickOne(byShort[0]);

  const primaryList = sortMode === 'fewest' ? byEasy : (sortMode === 'auto' ? byShort : byFast);
  for (const c of primaryList) {
    if (picked.length >= maxCands) break;
    pickOne(c);
  }

  const finalCmp = sortMode === 'fewest' ? cmpEasy : (sortMode === 'auto' ? cmpShort : cmpFast);
  picked.sort(finalCmp);

  // Assign transit-app badges: 早 (fastest), 楽 (fewest transfers), 短 (shortest when dist varies meaningfully), 種別変更 (through)
  const pMinEst = Math.min(...picked.map((c) => c.estTotalMs));
  const pMinTr = Math.min(...picked.map((c) => c.transfers));
  const pMinDist = Math.min(...picked.map((c) => c.totalRailDist));
  const pMaxDist = Math.max(...picked.map((c) => c.totalRailDist));
  const hasDistSpread = (pMaxDist - pMinDist) >= 100;
  const easiestBestEst = Math.min(...picked.filter((c) => c.transfers === pMinTr).map((c) => c.estTotalMs));

  for (const c of picked) {
    c.badges = [];
    if (c.estTotalMs <= pMinEst + 5000) c.badges.push({ cls: 'm-pill-fast', label: '早' });
    if (c.transfers === pMinTr && (pMinTr === 0 || c.estTotalMs <= easiestBestEst + 15000)) {
      c.badges.push({ cls: 'm-pill-easy', label: '楽' });
    }
    if (hasDistSpread && c.totalRailDist <= pMinDist + 40) {
      c.badges.push({ cls: 'm-pill-short', label: '短' });
    }
    if (c.transfers === 0 && c.throughCount > 0) {
      c.badges.push({ cls: 'm-pill-through', label: '種別変更' });
    }
  }
  return picked;
}

// Evaluate an existing static/direct candidate against real-time MTR4 departure schedules!
// Properly matches same-vehicle service-type change (種別変更) blocks so A-line vs B-line variants never mismatch.
function evaluateCandidateRealtime(cand, nowEpochMs, dtSinceFetch, minStartRelMs = 0) {
  if (!cand?.legs?.length || !liveSnapshot?.routes) return null;
  const WALK_SPEED_MPS = 4.3;
  const TRANSFER_MIN_BUFFER_MS = 10_000;
  const legs = cand.legs;
  const conns = cand.connectors || cand.throughList || [];

  // Group legs into continuous same-train blocks separated by 'transfer'
  const blocks = [];
  let curBlock = { legIdxs: [0], throughConns: [] };
  for (let i = 0; i < conns.length; i++) {
    if (conns[i].kind === 'through') {
      curBlock.legIdxs.push(i + 1);
      curBlock.throughConns.push(conns[i]);
    } else {
      blocks.push({ ...curBlock, exitTransfer: conns[i] });
      curBlock = { legIdxs: [i + 1], throughConns: [] };
    }
  }
  blocks.push({ ...curBlock, exitTransfer: null });

  const liveLegs = new Array(legs.length);
  const liveConns = new Array(conns.length);
  let tReady = minStartRelMs;
  let totalWaitMs = 0;
  let totalRideMs = 0;
  let totalThroughDwellMs = 0;
  let firstDepMs = null;
  let lastArrMs = null;

  for (let bi = 0; bi < blocks.length; bi++) {
    const blk = blocks[bi];
    const firstLegIdx = blk.legIdxs[0];
    const firstLeg = legs[firstLegIdx];
    const firstRLive = liveSnapshot.routes[firstLeg.route.id];
    if (!firstRLive?._depList?.length || !firstRLive._stopArrOff) return null;

    // Scan up to 8 upcoming departures on the first leg of this block until all chained through-links match same train
    const maxTry = blk.legIdxs.length > 1 ? 8 : 1;
    const depCands = findNextLiveDeps(firstRLive, firstLeg.startIdx, tReady, dtSinceFetch, maxTry);
    if (depCands.length === 0) return null;

    let matchedBlock = null;
    for (const d0 of depCands) {
      const blkLegRes = [];
      const blkThRes = [];
      let curDep = d0;
      let ok = true;

      for (let k = 0; k < blk.legIdxs.length; k++) {
        const li = blk.legIdxs[k];
        const lg = legs[li];
        const rLive = liveSnapshot.routes[lg.route.id];
        if (!rLive?._stopArrOff || !rLive._stopDepOff) { ok = false; break; }
        const depOff = rLive._stopDepOff[lg.startIdx];
        const arrOff = rLive._stopArrOff[lg.endIdx];
        if (!Number.isFinite(depOff) || !Number.isFinite(arrOff)) { ok = false; break; }
        const depMs = curDep.depMs;
        const arrMs = depMs + (arrOff - depOff);
        const stopClocksMs = [];
        for (let s = lg.startIdx; s <= lg.endIdx; s++) {
          const off = (s === lg.startIdx) ? rLive._stopDepOff[s] : rLive._stopArrOff[s];
          stopClocksMs.push(nowEpochMs + depMs + (off - depOff));
        }
        blkLegRes.push({
          li,
          depMs,
          arrMs,
          depEpoch: nowEpochMs + depMs,
          arrEpoch: nowEpochMs + arrMs,
          devSec: Math.round((curDep.dev || 0) / 1000),
          stopClocksMs,
          t0: curDep.t0,
        });

        if (k < blk.throughConns.length) {
          const thConn = blk.throughConns[k];
          const nextLg = legs[blk.legIdxs[k + 1]];
          const nextRLive = liveSnapshot.routes[nextLg.route.id];
          if (!nextRLive?._depList?.length) { ok = false; break; }
          const endIdx = lg.route.stops.length - 1;
          const expectedNextDepMs = depMs + (rLive._stopDepOff[endIdx] - depOff);
          const nextDep = matchThroughLiveDep(nextRLive, expectedNextDepMs, dtSinceFetch, 25_000);
          if (!nextDep) { ok = false; break; }
          blkThRes.push({
            connIdx: li,
            arrMs,
            depMs: nextDep.depMs,
            dwellMs: Math.max(0, nextDep.depMs - arrMs),
            arrEpoch: nowEpochMs + arrMs,
            depEpoch: nowEpochMs + nextDep.depMs,
          });
          curDep = nextDep;
        }
      }

      if (ok) {
        matchedBlock = { blkLegRes, blkThRes };
        break;
      }
    }

    if (!matchedBlock) return null;

    if (bi === 0) {
      firstDepMs = matchedBlock.blkLegRes[0].depMs;
    } else {
      const prevBlk = blocks[bi - 1];
      const tr = prevBlk.exitTransfer;
      const trIdx = prevBlk.legIdxs[prevBlk.legIdxs.length - 1];
      const prevArr = liveLegs[trIdx].live.arrMs;
      const walkMs = Math.round(((tr.walk || 0) / WALK_SPEED_MPS) * 1000);
      const nextDep = matchedBlock.blkLegRes[0].depMs;
      const waitMs = Math.max(0, nextDep - prevArr - walkMs);
      totalWaitMs += waitMs;
      liveConns[trIdx] = {
        ...tr,
        live: {
          arrMs: prevArr,
          depMs: nextDep,
          walkMs,
          waitMs,
          arrEpoch: nowEpochMs + prevArr,
          depEpoch: nowEpochMs + nextDep,
        },
      };
    }

    for (const lr of matchedBlock.blkLegRes) {
      totalRideMs += Math.max(0, lr.arrMs - lr.depMs);
      liveLegs[lr.li] = { ...legs[lr.li], live: lr };
      lastArrMs = lr.arrMs;
    }
    for (const th of matchedBlock.blkThRes) {
      totalThroughDwellMs += th.dwellMs;
      liveConns[th.connIdx] = { ...conns[th.connIdx], dwellMs: th.dwellMs, live: th };
    }

    if (blk.exitTransfer) {
      const walkMs = Math.round(((blk.exitTransfer.walk || 0) / WALK_SPEED_MPS) * 1000);
      tReady = lastArrMs + walkMs + TRANSFER_MIN_BUFFER_MS;
    }
  }

  const initialWaitMs = Math.max(0, firstDepMs || 0);
  const doorToDoorMs = Math.max(0, (lastArrMs || 0) - (firstDepMs || 0));
  const totalFromNowMs = Math.max(0, lastArrMs || 0);
  const depSig = liveLegs.map((l) => `${l.routeIdx}:${Math.round((l.live.depMs || 0) / 15000)}`).join('|');

  return {
    ...cand,
    legs: liveLegs,
    connectors: liveConns,
    throughList: liveConns,
    totalRideTimeMs: totalRideMs + totalThroughDwellMs,
    estTotalMs: totalFromNowMs,
    timingSource: 'live',
    live: {
      nowEpochMs,
      firstDepMs,
      lastArrMs,
      firstDepEpoch: nowEpochMs + firstDepMs,
      lastArrEpoch: nowEpochMs + lastArrMs,
      initialWaitMs,
      transferWaitMs: totalWaitMs,
      doorToDoorMs,
      totalFromNowMs,
      depSig,
    },
  };
}

// Time-dependent real-time Dijkstra over actual MTR4 departures!
// Finds earliest-arriving routes right now, including real A/B-line through-service matching (種別変更).
function findRealtimeTransferPath(stationIds, opts = {}) {
  const rts = overlay?.routes || [];
  if (rts.length === 0 || stationIds.length < 2 || !liveSnapshot?.routes) return null;
  const {
    nowEpochMs = Date.now(),
    dtSinceFetch = 0,
    transferSoftPenaltyMs = 0,
    bannedRoutes = null,
    minStartRelMs = 0,
  } = opts;

  const WALK_SPEED_MPS = 4.3;
  const TRANSFER_MIN_BUFFER_MS = 10_000;
  const m = stationIds.length - 1;

  // Map stationId -> list of { rIdx, sIdx } for routes with active live schedules
  const stOcc = new Map();
  for (let rIdx = 0; rIdx < rts.length; rIdx++) {
    if (bannedRoutes && bannedRoutes.has(rIdx)) continue;
    const rt = rts[rIdx];
    const rLive = liveSnapshot.routes[rt.id];
    if (!rLive?._depList?.length || !rLive._stopArrOff) continue;
    const stops = rt.stops || [];
    for (let sIdx = 0; sIdx < stops.length - 1; sIdx++) {
      const sid = stops[sIdx].sid;
      if (sid === null || sid === undefined) continue;
      if (!stOcc.has(sid)) stOcc.set(sid, []);
      stOcc.get(sid).push({ rIdx, sIdx });
    }
  }

  // Station-level time-dependent Dijkstra: state = (wpIdx, stationId)
  const bestCost = new Map();
  const prev = new Map();
  const visited = new Set();
  const stateKey = (wp, sid) => `${wp}:${sid}`;
  // pq item: [cost, curTimeMs, transfers, throughCount, railDist, walkDist, wpIdx, sid, lastPt]
  const pq = [];
  const startSt = mtrStations[stationIds[0]];
  const startK = stateKey(0, stationIds[0]);
  bestCost.set(startK, minStartRelMs);
  pq.push([minStartRelMs, minStartRelMs, 0, 0, 0, 0, 0, stationIds[0], startSt ? [startSt.cx, startSt.cz] : null]);

  let goalItem = null;
  while (pq.length > 0) {
    let bi = 0;
    for (let i = 1; i < pq.length; i++) {
      if (pq[i][0] < pq[bi][0]) bi = i;
    }
    const item = pq.splice(bi, 1)[0];
    const [cost, curTimeMs, transfers, throughCount, railDist, walkDist, wpIdx, sid, lastPt] = item;
    const k = stateKey(wpIdx, sid);
    if (visited.has(k)) continue;
    visited.add(k);

    if (wpIdx === m) {
      goalItem = item;
      break;
    }

    const isStart = (k === startK);
    const occs = stOcc.get(sid) || [];
    for (const occ of occs) {
      const rt = rts[occ.rIdx];
      const rLive = liveSnapshot.routes[rt.id];
      const boardStop = rt.stops[occ.sIdx];
      const walk = (!isStart && lastPt) ? Math.hypot(boardStop.x - lastPt[0], boardStop.z - lastPt[1]) : 0;
      const walkMs = isStart ? 0 : Math.round((walk / WALK_SPEED_MPS) * 1000);
      const tReady = isStart ? curTimeMs : (curTimeMs + walkMs + TRANSFER_MIN_BUFFER_MS);
      const newTr = isStart ? 0 : (transfers + 1);

      // 1. Single-route ride edge from occ.sIdx to any downstream stop s1
      const nextDeps = findNextLiveDeps(rLive, occ.sIdx, tReady, dtSinceFetch, 1);
      if (nextDeps.length === 0) continue;
      const dep = nextDeps[0];
      const depOff = rLive._stopDepOff[occ.sIdx];
      let runWp = wpIdx;
      for (let s1 = occ.sIdx + 1; s1 < rt.stops.length; s1++) {
        const dst = rt.stops[s1];
        if (runWp < m && dst.sid === stationIds[runWp + 1]) runWp++;
        if (dst.sid === null || dst.sid === undefined) continue;
        const arrOff = rLive._stopArrOff[s1];
        if (!Number.isFinite(arrOff)) continue;
        const arrMs = dep.depMs + (arrOff - depOff);
        const legDist = Math.max(0, (dst.cumDist || 0) - (boardStop.cumDist || 0));
        const nk = stateKey(runWp, dst.sid);
        const nCost = arrMs + newTr * transferSoftPenaltyMs + (isStart ? 0 : 1);
        if (nCost < (bestCost.get(nk) ?? Infinity)) {
          bestCost.set(nk, nCost);
          prev.set(nk, {
            prevKey: k,
            isStart,
            walk,
            walkMs,
            fromPt: lastPt,
            toPt: [boardStop.x, boardStop.z],
            boardSid: sid,
            legsSpec: [{ routeIdx: occ.rIdx, startIdx: occ.sIdx, endIdx: s1, dist: legDist }],
            throughSpecs: [],
          });
          pq.push([nCost, arrMs, newTr, throughCount, railDist + legDist, walkDist + walk, runWp, dst.sid, [dst.x, dst.z]]);
        }
      }

      // 2. Same-train through-service edge (種別変更): ride to terminus + match exact continuing vehicle on toRoute!
      const thLinks = throughOutByRouteIdx.get(occ.rIdx) || [];
      if (thLinks.length > 0) {
        const lastIdx = rt.stops.length - 1;
        const leg1Dist = Math.max(0, (rt.stops[lastIdx].cumDist || 0) - (boardStop.cumDist || 0));
        const endDepOff = rLive._stopDepOff[lastIdx];
        const candDeps = findNextLiveDeps(rLive, occ.sIdx, tReady, dtSinceFetch, 6);
        // Track waypoint progress through leg1
        let wpAfterLeg1 = wpIdx;
        for (let s = occ.sIdx + 1; s <= lastIdx; s++) {
          if (wpAfterLeg1 < m && rt.stops[s].sid === stationIds[wpAfterLeg1 + 1]) wpAfterLeg1++;
        }
        for (const lk of thLinks) {
          if (bannedRoutes && bannedRoutes.has(lk.toRIdx)) continue;
          const nextRt = rts[lk.toRIdx];
          const nextLive = liveSnapshot.routes[nextRt.id];
          if (!nextLive?._depList?.length || !nextLive._stopArrOff) continue;
          let matched = null;
          for (const cd of candDeps) {
            const expectedNextDep = cd.depMs + (endDepOff - depOff);
            const nd = matchThroughLiveDep(nextLive, expectedNextDep, dtSinceFetch, 25_000);
            if (nd) { matched = { cd, nd }; break; }
          }
          if (!matched) continue;
          let runWp2 = wpAfterLeg1;
          for (let s2 = 1; s2 < nextRt.stops.length; s2++) {
            const dst2 = nextRt.stops[s2];
            if (runWp2 < m && dst2.sid === stationIds[runWp2 + 1]) runWp2++;
            if (dst2.sid === null || dst2.sid === undefined) continue;
            const arrOff2 = nextLive._stopArrOff[s2];
            if (!Number.isFinite(arrOff2)) continue;
            const arrMs2 = matched.nd.depMs + (arrOff2 - nextLive._stopDepOff[0]);
            const leg2Dist = Math.max(0, (dst2.cumDist || 0) - (nextRt.stops[0].cumDist || 0));
            const nk = stateKey(runWp2, dst2.sid);
            const nCost = arrMs2 + newTr * transferSoftPenaltyMs + (isStart ? 0 : 1);
            if (nCost < (bestCost.get(nk) ?? Infinity)) {
              bestCost.set(nk, nCost);
              const lastStop = rt.stops[lastIdx];
              prev.set(nk, {
                prevKey: k,
                isStart,
                walk,
                walkMs,
                fromPt: lastPt,
                toPt: [boardStop.x, boardStop.z],
                boardSid: sid,
                legsSpec: [
                  { routeIdx: occ.rIdx, startIdx: occ.sIdx, endIdx: lastIdx, dist: leg1Dist },
                  { routeIdx: lk.toRIdx, startIdx: 0, endIdx: s2, dist: leg2Dist },
                ],
                throughSpecs: [{
                  kind: 'through',
                  sid: lk.stationId,
                  station: mtrStations[lk.stationId],
                  fromRoute: rt,
                  toRoute: nextRt,
                  pt: [lastStop.x, lastStop.z],
                  dwellMs: Math.max(0, matched.nd.depMs - (matched.cd.depMs + (rLive._stopArrOff[lastIdx] - depOff))),
                }],
              });
              pq.push([nCost, arrMs2, newTr, throughCount + 1, railDist + leg1Dist + leg2Dist, walkDist + walk, runWp2, dst2.sid, [dst2.x, dst2.z]]);
            }
          }
        }
      }
    }
  }

  if (!goalItem) return null;
  const [, , transfers, throughCount, totalRailDist, totalWalkDist, gWp, gSid] = goalItem;

  // Reconstruct blocks into standard candidate structure & attach exact live clocks
  const hopBlocks = [];
  let ck = stateKey(gWp, gSid);
  while (prev.has(ck)) {
    const p = prev.get(ck);
    hopBlocks.push(p);
    ck = p.prevKey;
  }
  hopBlocks.reverse();

  const legs = [];
  const connectors = [];
  const seenRoute = new Set();
  for (let bi = 0; bi < hopBlocks.length; bi++) {
    const hb = hopBlocks[bi];
    if (bi > 0) {
      const prevLeg = legs[legs.length - 1];
      const nextRt = rts[hb.legsSpec[0].routeIdx];
      connectors.push({
        kind: 'transfer',
        sid: hb.boardSid,
        station: mtrStations[hb.boardSid],
        fromRoute: prevLeg.route,
        toRoute: nextRt,
        fromPt: hb.fromPt,
        toPt: hb.toPt,
        walk: hb.walk,
        walkTimeMs: hb.walkMs,
      });
    }
    for (let li = 0; li < hb.legsSpec.length; li++) {
      const ls = hb.legsSpec[li];
      if (seenRoute.has(ls.routeIdx)) return null;
      seenRoute.add(ls.routeIdx);
      const rt = rts[ls.routeIdx];
      legs.push({
        routeIdx: ls.routeIdx,
        route: rt,
        startIdx: ls.startIdx,
        endIdx: ls.endIdx,
        dist: ls.dist,
        pts: sliceRoutePts(rt, ls.startIdx, ls.endIdx),
        stops: rt.stops.slice(ls.startIdx, ls.endIdx + 1),
      });
      if (li < hb.throughSpecs.length) {
        connectors.push(hb.throughSpecs[li]);
      }
    }
  }

  const baseCand = {
    totalRailDist,
    transfers,
    throughCount,
    totalWalkDist,
    legs,
    connectors,
    routeSig: legs.map((l) => `${l.routeIdx}:${l.startIdx}-${l.endIdx}`).join('|'),
    stopSeqSig: legs.map((l) => l.stops.map((s) => s.sid).join(',')).join('|'),
  };
  return evaluateCandidateRealtime(baseCand, nowEpochMs, dtSinceFetch, minStartRelMs);
}

// Combined real-time multi-route candidate planner:
// Blends live time-dependent Dijkstra (finds immediate fastest arrivals right now)
// with real-schedule evaluation of diverse static corridors (e.g. upcoming Express / Direct / Through trains).
function findMultiRealtimeCandidates(stationIds, sortMode = 'fastest', maxCands = 5) {
  if (!hasLiveDepartures()) return [];
  const nowEpochMs = Date.now();
  const dtSinceFetch = liveBaseOffsetMs + Math.max(0, performance.now() - liveFetchedPerf);

  const byKey = new Map();
  function add(rtCand) {
    if (!rtCand?.live || !rtCand.legs?.length) return;
    const key = `${rtCand.transfers}|${rtCand.throughCount}|${rtCand.stopSeqSig}|${Math.round(rtCand.live.firstDepMs / 20000)}`;
    const ex = byKey.get(key);
    if (!ex || rtCand.live.totalFromNowMs < ex.live.totalFromNowMs) {
      byKey.set(key, rtCand);
    }
  }

  // 1. Live Time-Dependent Dijkstra across trade-offs
  const rtFast = findRealtimeTransferPath(stationIds, { nowEpochMs, dtSinceFetch, transferSoftPenaltyMs: 0 });
  add(rtFast);
  add(findRealtimeTransferPath(stationIds, { nowEpochMs, dtSinceFetch, transferSoftPenaltyMs: 120_000 }));
  add(findRealtimeTransferPath(stationIds, { nowEpochMs, dtSinceFetch, transferSoftPenaltyMs: 1_800_000 }));

  // Diversify by excluding each leg of top real-time winners
  const rtSeeds = [...byKey.values()];
  for (const seed of rtSeeds) {
    for (const lg of seed.legs) {
      const ban = new Set([lg.routeIdx]);
      add(findRealtimeTransferPath(stationIds, { nowEpochMs, dtSinceFetch, transferSoftPenaltyMs: 0, bannedRoutes: ban }));
      add(findRealtimeTransferPath(stationIds, { nowEpochMs, dtSinceFetch, transferSoftPenaltyMs: 1_800_000, bannedRoutes: ban }));
    }
  }

  // 2. Also evaluate top static corridors + direct chains on real schedules so upcoming Express/Direct trains show up!
  const staticCands = findMultiRouteCandidates(stationIds, sortMode, 8);
  for (const sc of staticCands) {
    add(evaluateCandidateRealtime(sc, nowEpochMs, dtSinceFetch, 0));
  }
  const directCands = findDirectRoutes(stationIds).slice(0, 4);
  for (const dc of directCands) {
    const wrapped = {
      totalRailDist: dc.dist,
      transfers: 0,
      throughCount: dc.throughList.length,
      totalWalkDist: 0,
      legs: dc.legs,
      connectors: dc.throughList,
      routeSig: dc.legs.map((l) => `${l.routeIdx}:${l.startIdx}-${l.endIdx}`).join('|'),
      stopSeqSig: dc.legs.map((l) => l.stops.map((s) => s.sid).join(',')).join('|'),
    };
    add(evaluateCandidateRealtime(wrapped, nowEpochMs, dtSinceFetch, 0));
  }

  // Collapse identical stop-sequence routes keeping earliest arrival
  const byStopSeq = new Map();
  for (const c of byKey.values()) {
    const sk = `${c.transfers}|${c.throughCount}|${c.stopSeqSig}`;
    const ex = byStopSeq.get(sk);
    if (!ex || c.live.totalFromNowMs < ex.live.totalFromNowMs) {
      byStopSeq.set(sk, c);
    }
  }

  let list = [...byStopSeq.values()];
  if (list.length === 0) return [];

  const minArr = Math.min(...list.map((c) => c.live.totalFromNowMs));
  const minDist = Math.min(...list.map((c) => c.totalRailDist));
  const minTr = Math.min(...list.map((c) => c.transfers));

  // Prune dominated real-time candidates (more transfers AND arrives later AND not shorter)
  list = list.filter((c) => {
    if (c.transfers > minTr && c.live.totalFromNowMs > minArr + 1_200_000 && c.totalRailDist > minDist + 120) return false;
    for (const o of list) {
      if (o === c) continue;
      if (o.transfers < c.transfers && o.live.totalFromNowMs <= c.live.totalFromNowMs && o.live.doorToDoorMs <= c.live.doorToDoorMs + 30_000 && o.totalRailDist <= c.totalRailDist + 120) {
        return false;
      }
    }
    return true;
  });

  const cmpFast = (a, b) => a.live.totalFromNowMs - b.live.totalFromNowMs || a.transfers - b.transfers || a.live.doorToDoorMs - b.live.doorToDoorMs;
  const cmpEasy = (a, b) => a.transfers - b.transfers || a.live.totalFromNowMs - b.live.totalFromNowMs || a.totalRailDist - b.totalRailDist;
  const cmpShort = (a, b) => a.totalRailDist - b.totalRailDist || a.live.totalFromNowMs - b.live.totalFromNowMs || a.transfers - b.transfers;

  const byFast = [...list].sort(cmpFast);
  const byEasy = [...list].sort(cmpEasy);
  const byShort = [...list].sort(cmpShort);

  const picked = [];
  const pickedSet = new Set();
  const pickOne = (cand) => {
    if (cand && !pickedSet.has(cand)) {
      pickedSet.add(cand);
      picked.push(cand);
    }
  };
  pickOne(byFast[0]);
  pickOne(byEasy[0]);
  if (byShort[0] && byShort[0].totalRailDist + 120 < byFast[0].totalRailDist) pickOne(byShort[0]);

  const primary = sortMode === 'fewest' ? byEasy : (sortMode === 'auto' ? byShort : byFast);
  for (const c of primary) {
    if (picked.length >= maxCands) break;
    pickOne(c);
  }

  const finalCmp = sortMode === 'fewest' ? cmpEasy : (sortMode === 'auto' ? cmpShort : cmpFast);
  picked.sort(finalCmp);

  // Assign real-time transit badges: 早着, 楽, 短, 種別変更
  const pMinArr = Math.min(...picked.map((c) => c.live.totalFromNowMs));
  const pMinTr = Math.min(...picked.map((c) => c.transfers));
  const pMinDist = Math.min(...picked.map((c) => c.totalRailDist));
  const pMaxDist = Math.max(...picked.map((c) => c.totalRailDist));
  const hasDistSpread = (pMaxDist - pMinDist) >= 100;
  const easyBestArr = Math.min(...picked.filter((c) => c.transfers === pMinTr).map((c) => c.live.totalFromNowMs));

  for (const c of picked) {
    c.badges = [];
    if (c.live.totalFromNowMs <= pMinArr + 5000) c.badges.push({ cls: 'm-pill-fast', label: '早着' });
    if (c.transfers === pMinTr && (pMinTr === 0 || c.live.totalFromNowMs <= easyBestArr + 20_000)) {
      c.badges.push({ cls: 'm-pill-easy', label: '楽' });
    }
    if (hasDistSpread && c.totalRailDist <= pMinDist + 40) {
      c.badges.push({ cls: 'm-pill-short', label: '短' });
    }
    if (c.transfers === 0 && c.throughCount > 0) {
      c.badges.push({ cls: 'm-pill-through', label: '種別変更' });
    }
  }
  return picked;
}

function renderMultiLegCardsAndHighlight(legs, connectors, viaObjs) {
  const segs = [];
  const markers = [];
  const firstStop = legs[0].stops[0];
  const lastLeg = legs[legs.length - 1];
  const lastStop = lastLeg.stops[lastLeg.stops.length - 1];
  markers.push({ x: firstStop.x, z: firstStop.z, kind: 'start', tag: '発' });
  for (const v of viaObjs) markers.push({ x: v.cx, z: v.cz, kind: 'via', tag: '経由' });
  markers.push({ x: lastStop.x, z: lastStop.z, kind: 'end', tag: '着' });

  let legsHtml = '';
  let totalRideTimeMs = 0;
  let totalThroughDwellMs = 0;
  let hasAllTimes = true;
  let allLive = true;

  for (let i = 0; i < legs.length; i++) {
    const leg = legs[i];
    const lt = routeTitleAndSub(leg.route).title;
    const lgLive = leg.live || null;
    const legTimeMs = lgLive ? Math.max(0, lgLive.arrMs - lgLive.depMs) : getRouteSpanTimeMs(leg.route, leg.startIdx, leg.endIdx);
    const legTm = getRouteTiming(leg.route);
    if (!lgLive && (!legTm || legTm.source !== 'live')) allLive = false;
    if (legTimeMs !== null) totalRideTimeMs += legTimeMs;
    else hasAllTimes = false;
    segs.push({ pts: leg.pts, color: leg.route.color || '#38bdf8', dashed: false });

    const prevConn = i > 0 ? connectors[i - 1] : null;
    const firstTag = prevConn?.kind === 'through' ? '種別変更発' : (i === 0 ? '乗車' : '乗換発');
    const depPf = leg.stops[0]?.pf || '';
    const arrPf = leg.stops[leg.stops.length - 1]?.pf || '';
    const stopRows = leg.stops.map((sp, si) => {
      const isFirst = si === 0;
      const isLast = si === leg.stops.length - 1;
      const hopMs = (si > 0 && legTm?.d) ? Number(legTm.d[leg.startIdx + si - 1] || 0) : 0;
      const clkEpoch = lgLive?.stopClocksMs?.[si];
      const clkHtml = Number.isFinite(clkEpoch)
        ? `<span class="stop-clock">${fmtClock(clkEpoch)}${isFirst ? '発' : (isLast ? '着' : '')}</span>`
        : '';
      const pfHtml = isFirst
        ? pfBadgeHtml(sp.pf, '発', 'pf-dep')
        : (isLast ? pfBadgeHtml(sp.pf, '着', 'pf-arr') : pfBadgeHtml(sp.pf));
      const devNote = (isFirst && lgLive && lgLive.devSec > 1) ? ` (+${lgLive.devSec}秒)` : '';
      const hop = isFirst
        ? `${firstTag}${devNote}`
        : `+${fmtDistShort(sp.trackDist)}${hopMs > 0 ? ` · ${fmtDur(hopMs)}` : ''}`;
      return `<div class="stop-row" data-jump-xy="${sp.x},${sp.z}">
        <span class="stop-dot" style="background:${leg.route.color}"></span>
        <span>${clkHtml}${escHtml(sp.name.split('|')[0])}${pfHtml}</span>
        <span class="stop-hop">${hop}</span>
      </div>`;
    }).join('');
    const headRight = lgLive
      ? `${fmtClock(lgLive.depEpoch)}→${fmtClock(lgLive.arrEpoch)} · ${fmtDistShort(leg.dist)}`
      : `${fmtDistShort(leg.dist)}${legTimeMs ? ` · ${fmtDur(legTimeMs)}` : ''}`;
    const legPfBar = (depPf || arrPf)
      ? `<div class="m-leg-pf">${depPf ? `<span>発: <b>${escHtml(fmtPlatform(depPf))}</b></span>` : ''}${depPf && arrPf ? '<span>→</span>' : ''}${arrPf ? `<span>着: <b>${escHtml(fmtPlatform(arrPf))}</b></span>` : ''}</div>`
      : '';
    legsHtml += `<div class="m-leg-card" style="border-left-color:${leg.route.color}">
      <div class="m-leg-head"><span>${routeModeBadgeHtml(leg.route)}${escHtml(lt)}</span><span class="dist-val">${headRight}</span></div>
      ${legPfBar}
      ${stopRows}
    </div>`;

    if (i < connectors.length) {
      const conn = connectors[i];
      const nextLeg = legs[i + 1];
      const fromPf = arrPf;
      const toPf = nextLeg?.stops?.[0]?.pf || '';
      if (conn.kind === 'through') {
        const jName = conn.station ? conn.station.shortName : '直通駅';
        const dw = conn.live ? conn.live.dwellMs : (conn.dwellMs || 0);
        totalThroughDwellMs += dw;
        markers.push({
          x: conn.pt[0],
          z: conn.pt[1],
          kind: 'through',
          tag: '種別変更',
        });
        const pfNote = fromPf ? `（${fmtPlatform(fromPf)}・同一ホーム）` : '';
        const thRight = conn.live
          ? `${fmtClock(conn.live.arrEpoch)}着→${fmtClock(conn.live.depEpoch)}発（停車 ${fmtDur(dw)}）`
          : `停車 ${fmtDur(dw)}`;
        legsHtml += `<div class="m-through-sep" data-jump-xy="${conn.pt[0]},${conn.pt[1]}">
          <span>⇄ 種別変更: ${escHtml(jName)}${escHtml(pfNote)}</span>
          <span>${thRight}</span>
        </div>`;
      } else {
        const trName = conn.station ? conn.station.shortName : '乗換駅';
        if (Math.hypot(conn.toPt[0] - conn.fromPt[0], conn.toPt[1] - conn.fromPt[1]) >= 1) {
          segs.push({ pts: [conn.fromPt, conn.toPt], color: '#fbbf24', dashed: true });
        }
        markers.push({
          x: (conn.fromPt[0] + conn.toPt[0]) * 0.5,
          z: (conn.fromPt[1] + conn.toPt[1]) * 0.5,
          kind: 'transfer',
          tag: '乗換',
        });
        const pfMove = (fromPf || toPf)
          ? ` (${fromPf ? `${fmtPlatform(fromPf)}着` : '?'}→${toPf ? `${fmtPlatform(toPf)}発` : '?'})`
          : '';
        const trRight = conn.live
          ? `徒歩 ${Math.round(conn.walk)}m · 待ち ${fmtDur(conn.live.waitMs) || '0秒'}`
          : `ホーム間 ${Math.round(conn.walk)} m`;
        legsHtml += `<div class="m-transfer-sep" data-jump-xy="${conn.fromPt[0]},${conn.fromPt[1]}">
          <span>⇅ 乗換: ${escHtml(trName)}${escHtml(pfMove)}</span>
          <span>${trRight}</span>
        </div>`;
      }
    }
  }

  return {
    highlight: { segments: segs, markers },
    legsHtml,
    totalTimeMs: hasAllTimes ? (totalRideTimeMs + totalThroughDwellMs) : null,
    totalThroughDwellMs,
    timingSource: allLive ? 'live' : 'est',
  };
}

function findWaypointedRailPath(adjMap, stList, stationIds) {
  let totalDist = 0;
  const fullPath = [];
  const fullLegs = [];
  const fullPts = [];
  for (let i = 0; i < stationIds.length - 1; i++) {
    const sp = shortestStationPath(adjMap, stationIds[i], stationIds[i + 1]);
    if (!sp) return null;
    totalDist += sp.dist;
    for (let k = 0; k < sp.path.length; k++) {
      if (fullPath.length > 0 && k === 0) continue;
      fullPath.push(sp.path[k]);
    }
    fullLegs.push(...sp.legs);
    const segPts = (sp.pts && sp.pts.length >= 2) ? sp.pts : sp.path.map((id) => [stList[id].cx, stList[id].cz]);
    for (let k = 0; k < segPts.length; k++) {
      if (fullPts.length > 0 && fullPts[fullPts.length - 1][0] === segPts[k][0] && fullPts[fullPts.length - 1][1] === segPts[k][1]) continue;
      fullPts.push(segPts[k]);
    }
  }
  return { dist: totalDist, path: fullPath, legs: fullLegs, pts: fullPts };
}

function fitViewportToHighlight(a, b, highlight) {
  let x0 = Math.min(a.cx, b.cx), x1 = Math.max(a.cx, b.cx);
  let z0 = Math.min(a.cz, b.cz), z1 = Math.max(a.cz, b.cz);
  if (highlight) {
    for (const seg of highlight.segments) {
      for (const [x, z] of (seg.pts || [])) {
        if (x < x0) x0 = x; if (x > x1) x1 = x;
        if (z < z0) z0 = z; if (z > z1) z1 = z;
      }
    }
  }
  camX = (x0 + x1) * 0.5;
  camZ = (z0 + z1) * 0.5;
  scale = Math.max(0.02, Math.min(1.1, Math.min((viewW * 0.62) / Math.max(350, x1 - x0), (viewH * 0.72) / Math.max(350, z1 - z0))));
  if (view3d && view3d.active) view3d.fitBounds(x0, z0, x1, z1);
  updateHash();
}

function recalcMeasure(opts = {}) {
  const shouldFit = opts.fit !== false;
  const mode = selMode ? selMode.value : 'fastest';
  if (selRouteWrap) selRouteWrap.classList.toggle('hidden', mode !== 'route');
  if (mLiveBar) mLiveBar.classList.toggle('hidden', mode === 'rail');
  syncMeasureLiveToggleUi();

  const a = stationByKey.get(measureFromKey);
  const b = stationByKey.get(measureToKey);
  const viaObjs = measureVias.map((k) => stationByKey.get(k)).filter(Boolean);
  const wantLive = hasLiveDepartures() && measureUseLive;

  if (!a || !b) {
    measureHighlight = null;
    mResult.innerHTML = '<div class="sp-empty">出発駅と到着駅を選ぶと、最速・乗換最少・最短距離・直通（種別変更対応）・路線指定に沿って複数ルート候補の所要時間と距離を検索し、経路をマップ上にハイライトします。</div>';
    scheduleRender();
    return;
  }

  highlightedRoute = null;
  const seqObjs = [a, ...viaObjs, b];
  const allSameKind = seqObjs.every((s) => s.kind === a.kind);
  const straight = Math.hypot(b.cx - a.cx, b.cz - a.cz);

  if (allSameKind && a.kind === 'mtr') {
    populateMeasureRouteSelect(seqObjs.map((s) => s.id));
  }

  let railHtml = '';
  let highlight = null;

  if (!allSameKind) {
    highlight = {
      segments: [{ pts: seqObjs.map((s) => [s.cx, s.cz]), color: '#94a3b8', dashed: true }],
      markers: [
        { x: a.cx, z: a.cz, kind: 'start', tag: '発' },
        ...viaObjs.map((v) => ({ x: v.cx, z: v.cz, kind: 'via', tag: '経由' })),
        { x: b.cx, z: b.cz, kind: 'end', tag: '着' },
      ],
    };
    railHtml = `<div class="m-box">
      <div class="m-head-row"><span class="sp-sec-h">線路経由</span><span class="m-badge m-badge-approx">異種路線（接続なし）</span></div>
      <div class="sp-empty">MTR と Create が混在しているため直線距離のみ表示しています。</div>
    </div>`;
  } else if (a.kind === 'mtr' && (mode === 'direct' || mode === 'route')) {
    const seqIds = seqObjs.map((s) => s.id);
    if (mode === 'direct') {
      let cands = findDirectRoutes(seqIds);
      let directLiveUsed = false;
      if (wantLive && cands.length > 0) {
        const nowEpochMs = Date.now();
        const dtSinceFetch = liveBaseOffsetMs + Math.max(0, performance.now() - liveFetchedPerf);
        const liveDirects = [];
        for (const dc of cands) {
          const wrapped = {
            ...dc,
            totalRailDist: dc.dist,
            transfers: 0,
            throughCount: dc.throughList.length,
            totalWalkDist: 0,
            connectors: dc.throughList,
          };
          const ev = evaluateCandidateRealtime(wrapped, nowEpochMs, dtSinceFetch, 0);
          if (ev) liveDirects.push({ ...dc, ...ev, dist: dc.dist, isThroughChange: dc.isThroughChange });
        }
        if (liveDirects.length > 0) {
          liveDirects.sort((x, y) => x.live.totalFromNowMs - y.live.totalFromNowMs || x.dist - y.dist);
          cands = liveDirects;
          directLiveUsed = true;
        }
      }
      if (cands.length > 0) {
        if (measureDirectIdx >= cands.length) measureDirectIdx = 0;
        const pick = cands[measureDirectIdx];
        const rendered = renderMultiLegCardsAndHighlight(pick.legs, pick.throughList, viaObjs);
        highlight = rendered.highlight;
        const pickTimeMs = rendered.totalTimeMs ?? pick.timeMs;
        const estSuffix = rendered.timingSource === 'est' ? '・推定' : '';
        const badgeHtml = pick.isThroughChange
          ? '<span class="m-badge m-badge-through">⇄ 直通（種別変更あり・乗換不要）</span>'
          : '<span class="m-badge m-badge-exact">✓ 同一路線・厳密</span>';
        const candHtml = cands.length > 1
          ? `<div class="sp-sec-h" style="margin-top:8px">該当する直通系統 (${cands.length}件・${directLiveUsed ? '早着順' : '速い順'} / クリックで切替)</div>
             <div class="m-cand-list">${cands.map((c, idx) => {
               const label = c.isThroughChange
                 ? `${c.legs.map((l) => routeTitleAndSub(l.route).title).join(' → ')}（${c.throughList.map((t) => t.station ? t.station.shortName : '').filter(Boolean).join('・')}で種別変更）`
                 : routeTitleAndSub(c.route).title;
               const rightTxt = c.live
                 ? `${fmtClock(c.live.firstDepEpoch)}→${fmtClock(c.live.lastArrEpoch)} · ${fmtDistShort(c.dist)}`
                 : `${c.timeMs ? `${fmtDur(c.timeMs)} · ` : ''}${fmtDistShort(c.dist)}`;
               return `<button class="m-cand-btn ${idx === measureDirectIdx ? 'active' : ''}" style="border-left-color:${c.route.color}" data-cand="${idx}">
                 <span>${escHtml(label)}</span><span class="dist-val">${rightTxt}</span>
               </button>`;
             }).join('')}</div>`
          : '';
        const headSummaryHtml = pick.live
          ? `<div class="m-big" style="color:#34d399">${fmtClock(pick.live.firstDepEpoch)}発 → ${fmtClock(pick.live.lastArrEpoch)}着</div>
             <div class="sp-sub" style="margin:2px 0 4px;color:#cbd5e1;font-weight:700"><span class="m-rcand-dep">${fmtCountdown(pick.live.initialWaitMs)}</span> · 所要 ${fmtDur(pick.live.doorToDoorMs)} · 乗車距離 ${fmtDist(pick.dist)}</div>`
          : `<div class="m-big">${fmtDist(pick.dist)}</div>
             ${pickTimeMs ? `<div class="sp-sub" style="margin:2px 0 4px;color:#7dd3fc;font-weight:700">所要時間: 約 ${fmtDur(pickTimeMs)}（${pick.isThroughChange ? '途中停車・種別変更停車含む' : '途中停車含む'}${estSuffix}）</div>` : ''}`;
        railHtml = `<div class="m-box">
          <div class="m-head-row">
            <span class="sp-sec-h">${pick.isThroughChange ? '直通（種別変更一体運行）' : '直通ルート (MTR)'}${directLiveUsed ? ' · LIVE' : ''}</span>
            ${badgeHtml}
          </div>
          ${headSummaryHtml}
          ${rendered.legsHtml}
          ${candHtml}
        </div>`;
      } else {
        highlight = {
          segments: [{ pts: seqObjs.map((s) => [s.cx, s.cz]), color: '#fbbf24', dashed: true }],
          markers: [
            { x: a.cx, z: a.cz, kind: 'start', tag: '発' },
            ...viaObjs.map((v) => ({ x: v.cx, z: v.cz, kind: 'via', tag: '経由' })),
            { x: b.cx, z: b.cz, kind: 'end', tag: '着' },
          ],
        };
        railHtml = `<div class="m-box">
          <div class="m-head-row">
            <span class="sp-sec-h">直通のみ（種別変更含む）</span>
            <span class="m-badge m-badge-transfer">直通なし（要乗換）</span>
          </div>
          <div class="sp-empty">指定した駅順を直通（種別変更含む）で結ぶ MTR 系統が見つかりません（逆方向のみ運行、または乗換が必要です）。</div>
          <div class="sp-btn-row" style="margin-top:8px">
            <button class="icon-btn primary" id="btn-switch-fastest">最速（乗換あり）で探索</button>
            <button class="icon-btn" id="btn-inline-swap">発着を入替</button>
          </div>
        </div>`;
      }
    } else {
      // mode === 'route'
      const rIdx = selRoute && selRoute.value !== '' ? Number(selRoute.value) : -1;
      const rt = rIdx >= 0 ? overlay.routes[rIdx] : null;
      if (!rt) {
        railHtml = `<div class="m-box"><div class="sp-empty">上の「対象路線」ドロップダウンから MTR 路線を選択してください。</div></div>`;
      } else {
        const m = matchRouteSubsequence(rt, rIdx, seqIds);
        const { title } = routeTitleAndSub(rt);
        if (m) {
          highlight = {
            segments: [{ pts: m.pts, color: rt.color || '#38bdf8', dashed: false }],
            markers: [
              { x: m.stops[0].x, z: m.stops[0].z, kind: 'start', tag: '発' },
              ...viaObjs.map((v) => ({ x: v.cx, z: v.cz, kind: 'via', tag: '経由' })),
              { x: m.stops[m.stops.length - 1].x, z: m.stops[m.stops.length - 1].z, kind: 'end', tag: '着' },
            ],
          };
          const mTimeMs = getRouteSpanTimeMs(rt, m.startIdx, m.endIdx);
          const mTm = getRouteTiming(rt);
          const stopRows = m.stops.map((sp, i) => {
            const isFirst = i === 0;
            const isLast = i === m.stops.length - 1;
            const hopMs = (i > 0 && mTm?.d) ? Number(mTm.d[m.startIdx + i - 1] || 0) : 0;
            const pfHtml = isFirst
              ? pfBadgeHtml(sp.pf, '発', 'pf-dep')
              : (isLast ? pfBadgeHtml(sp.pf, '着', 'pf-arr') : pfBadgeHtml(sp.pf));
            const hop = isFirst
              ? '起点'
              : `+${fmtDistShort(sp.trackDist)}${hopMs > 0 ? ` · ${fmtDur(hopMs)}` : ''} / 計${fmtDistShort((sp.cumDist || 0) - (m.stops[0].cumDist || 0))}`;
            return `<div class="stop-row" data-jump-xy="${sp.x},${sp.z}">
              <span class="stop-dot" style="background:${rt.color}"></span>
              <span>${escHtml(sp.name.split('|')[0])}${pfHtml}</span>
              <span class="stop-hop">${hop}</span>
            </div>`;
          }).join('');
          railHtml = `<div class="m-box">
            <div class="m-head-row">
              <span class="sp-sec-h">指定路線ルート</span>
              <span class="m-badge m-badge-exact">✓ 指定路線・厳密</span>
            </div>
            <div class="m-big">${fmtDist(m.dist)}</div>
            ${mTimeMs ? `<div class="sp-sub" style="margin:2px 0 4px;color:#7dd3fc;font-weight:700">所要時間: 約 ${fmtDur(mTimeMs)}（途中停車含む）</div>` : ''}
            <div class="m-leg-card" style="border-left-color:${rt.color}">
              <div class="m-leg-head"><span>${escHtml(title)}</span><span>${m.stops.length}駅</span></div>
              ${stopRows}
            </div>
          </div>`;
        } else {
          const revMatch = matchRouteSubsequence(rt, rIdx, seqIds.slice().reverse());
          highlight = {
            segments: [{ pts: rt.pts, color: rt.color || '#38bdf8', dashed: true }],
            markers: [
              { x: a.cx, z: a.cz, kind: 'start', tag: '発' },
              { x: b.cx, z: b.cz, kind: 'end', tag: '着' },
            ],
          };
          railHtml = `<div class="m-box">
            <div class="m-head-row">
              <span class="sp-sec-h">指定路線: ${escHtml(title)}</span>
              <span class="m-badge m-badge-approx">経路不一致</span>
            </div>
            <div class="sp-empty">${revMatch ? 'この路線は逆方向（到着→出発）の運行です。発着を入れ替えると検索できます。' : '指定路線は選択した全駅をこの順序で経由しません。'}</div>
            ${revMatch ? '<div class="sp-btn-row" style="margin-top:8px"><button class="icon-btn primary" id="btn-inline-swap">発着を入替</button></div>' : ''}
          </div>`;
        }
      }
    }
  } else if (a.kind === 'mtr' && (mode === 'fastest' || mode === 'fewest' || mode === 'auto')) {
    // Transit-app style multi-route candidate search: real-time LIVE schedules when online, static fallback when offline!
    const seqIds = seqObjs.map((s) => s.id);
    let cands = [];
    let isRealtimeMode = false;
    let liveFallbackNote = '';
    if (wantLive) {
      cands = findMultiRealtimeCandidates(seqIds, mode, 5);
      if (cands.length > 0) {
        isRealtimeMode = true;
      } else {
        cands = findMultiRouteCandidates(seqIds, mode, 5);
        if (cands.length > 0) {
          liveFallbackNote = '<div class="m-live-note">※ この区間に今後60分以内のライブ発車便がないため、標準所要時間で表示しています。</div>';
        }
      }
    } else {
      cands = findMultiRouteCandidates(seqIds, mode, 5);
    }

    if (cands.length > 0) {
      if (measureDirectIdx >= cands.length) measureDirectIdx = 0;
      const rp = cands[measureDirectIdx];
      const rendered = renderMultiLegCardsAndHighlight(rp.legs, rp.connectors, viaObjs);
      highlight = rendered.highlight;
      const totalTimeMs = rendered.totalTimeMs ?? rp.totalRideTimeMs;
      const isDirect = rp.transfers === 0;
      const hasThrough = rp.throughCount > 0;
      const estSuffix = rendered.timingSource === 'est' ? '・推定' : '';
      const isDistMode = mode === 'auto';

      const badgeHtml = isDirect
        ? (hasThrough
          ? '<span class="m-badge m-badge-through">⇄ 直通（種別変更あり・乗換不要）</span>'
          : '<span class="m-badge m-badge-exact">✓ 同一路線・厳密</span>')
        : `<span class="m-badge m-badge-transfer">⚠ 乗換 ${rp.transfers}回${hasThrough ? ` / 種別変更 ${rp.throughCount}回` : ''}</span>`;

      const warnHtml = isDirect
        ? ''
        : (rp.live
          ? `<div class="m-warn">実ダイヤ乗換 ${rp.transfers} 回（ホーム間徒歩 計${Math.round(rp.totalWalkDist)} m · 実乗換待ち 計${fmtDur(rp.live.transferWaitMs) || '0秒'}）。</div>`
          : `<div class="m-warn">路線乗換を ${rp.transfers} 回含みます（ホーム間移動 計${Math.round(rp.totalWalkDist)} m・目安時間には乗換待ち各60秒を加味）。</div>`);

      let mainBigHtml = '';
      if (rp.live) {
        mainBigHtml = `<div class="m-big" style="color:#34d399">${fmtClock(rp.live.firstDepEpoch)}発 → ${fmtClock(rp.live.lastArrEpoch)}着</div>
          <div class="sp-sub" style="margin:2px 0 4px;color:#cbd5e1;font-weight:700"><span class="m-rcand-dep">${fmtCountdown(rp.live.initialWaitMs)}</span> · 所要 ${fmtDur(rp.live.doorToDoorMs)}（乗車 ${fmtDur(totalTimeMs)}${rp.transfers > 0 ? ` / 待ち ${fmtDur(rp.live.transferWaitMs) || '0秒'}` : ''}）· ${fmtDist(rp.totalRailDist)}</div>`;
      } else if (isDistMode) {
        mainBigHtml = `<div class="m-big">${fmtDist(rp.totalRailDist)}</div>
          ${totalTimeMs > 0 ? `<div class="sp-sub" style="margin:2px 0 4px;color:#7dd3fc;font-weight:700">${isDirect ? `所要時間: 約 ${fmtDur(totalTimeMs)}（${hasThrough ? '途中停車・種別変更停車含む' : '途中停車含む'}${estSuffix}）` : `乗車時間計: 約 ${fmtDur(totalTimeMs)} / 乗換込目安: 約 ${fmtDur(rp.estTotalMs)}${estSuffix ? '（推定）' : ''}`}</div>` : ''}`;
      } else {
        mainBigHtml = `<div class="m-big" style="color:#38bdf8">${isDirect ? `約 ${fmtDur(totalTimeMs)}` : `目安 約 ${fmtDur(rp.estTotalMs)}`}</div>
          <div class="sp-sub" style="margin:2px 0 4px;color:#cbd5e1;font-weight:700">${isDirect
            ? `乗車距離: ${fmtDist(rp.totalRailDist)}（${hasThrough ? '途中停車・種別変更停車含む' : '途中停車含む'}${estSuffix}）`
            : `乗車計 ${fmtDur(totalTimeMs)} · 乗車距離 ${fmtDist(rp.totalRailDist)}（乗換${rp.transfers}回${estSuffix}）`}</div>`;
      }

      // Multi-route candidate selector cards (Yahoo/Jorudan style)
      let candsHtml = '';
      if (cands.length > 1) {
        const cards = cands.map((c, idx) => {
          const pills = (c.badges || []).map((b) => `<span class="m-pill ${b.cls}">${b.label}</span>`).join('');
          const timeLabel = c.live
            ? `${fmtClock(c.live.firstDepEpoch)}→${fmtClock(c.live.lastArrEpoch)}`
            : (c.transfers === 0 ? `約 ${fmtDur(c.totalRideTimeMs)}` : `約 ${fmtDur(c.estTotalMs)}`);
          const trLabel = c.live
            ? `<span class="m-rcand-dep">${fmtCountdown(c.live.initialWaitMs)}</span> · 所要${fmtDur(c.live.doorToDoorMs)} · ${c.transfers === 0 ? (c.throughCount > 0 ? '種別変更直通' : '直通') : `乗換${c.transfers}回(待${fmtDur(c.live.transferWaitMs) || '0秒'})`}`
            : (c.transfers === 0
              ? (c.throughCount > 0 ? '乗換0回（種別変更）' : '乗換0回（直通）')
              : `乗換 ${c.transfers}回${c.throughCount > 0 ? ` · 種別変更${c.throughCount}` : ''}`);
          const pathParts = c.legs.map((lg, li) => {
            const t = routeTitleAndSub(lg.route).title;
            const segHtml = `<span><i class="m-rcand-dot" style="background:${lg.route.color}"></i>${escHtml(t)}</span>`;
            if (li === 0) return segHtml;
            const conn = c.connectors[li - 1];
            const jn = conn?.station ? conn.station.shortName : '';
            const sep = conn?.kind === 'through'
              ? `<span class="m-rcand-through-arrow">⇄${escHtml(jn)}⇄</span>`
              : `<span class="m-rcand-arrow">→ ${escHtml(jn)}${conn?.live ? `(待${fmtDur(conn.live.waitMs) || '0秒'})` : ''} →</span>`;
            return sep + segHtml;
          }).join('');
          const firstPf = c.legs[0]?.stops?.[0]?.pf || '';
          const lastLg = c.legs[c.legs.length - 1];
          const lastPf = lastLg?.stops?.[lastLg.stops.length - 1]?.pf || '';
          const pfPairTxt = (firstPf || lastPf)
            ? ` · ${firstPf ? `${fmtPlatform(firstPf)}発` : ''}→${lastPf ? `${fmtPlatform(lastPf)}着` : ''}`
            : '';
          return `<button class="m-rcand ${idx === measureDirectIdx ? 'active' : ''}" data-cand="${idx}">
            <div class="m-rcand-top">
              <div class="m-rcand-left"><span class="m-rcand-num">ルート${idx + 1}</span>${pills}</div>
              <span class="m-rcand-time">${timeLabel}</span>
            </div>
            <div class="m-rcand-meta">
              <span>${trLabel}</span>
              <span>${fmtDistShort(c.totalRailDist)}${escHtml(pfPairTxt)}</span>
            </div>
            <div class="m-rcand-path">${pathParts}</div>
          </button>`;
        }).join('');
        candsHtml = `<div class="sp-sec-h" style="margin-bottom:4px">ルート候補（${cands.length}件${isRealtimeMode ? ' · ● LIVE 実ダイヤ' : ''} / クリックで切替）</div>
          <div class="m-route-cands">${cards}</div>`;
      }

      railHtml = `<div class="m-box">
        ${liveFallbackNote}
        ${candsHtml}
        <div class="m-head-row" style="${cands.length > 1 ? 'margin-top:8px;padding-top:8px;border-top:1px solid rgba(255,255,255,0.08)' : ''}">
          <span class="sp-sec-h">${cands.length > 1 ? `ルート${measureDirectIdx + 1} 詳細` : '経路詳細 (MTR)'}${isRealtimeMode ? ' · ● LIVE' : ''}</span>
          ${badgeHtml}
        </div>
        ${mainBigHtml}
        ${warnHtml}
        ${rendered.legsHtml}
      </div>`;
    } else {
      // Fallback to physical rail graph when stations are connected by rails without an MTR route
      const sp = findWaypointedRailPath(mtrAdj, mtrStations, seqIds);
      if (sp) {
        highlight = {
          segments: [{ pts: sp.pts, color: '#fb923c', dashed: false }],
          markers: [
            { x: a.cx, z: a.cz, kind: 'start', tag: '発' },
            ...viaObjs.map((v) => ({ x: v.cx, z: v.cz, kind: 'via', tag: '経由' })),
            { x: b.cx, z: b.cz, kind: 'end', tag: '着' },
          ],
        };
        let cum = 0;
        const rows = sp.path.map((id, i) => {
          const st = mtrStations[id];
          const dotCol = i === 0 ? '#22c55e' : (i === sp.path.length - 1 ? '#f43f5e' : '#fb923c');
          let hopText = '起点';
          if (i > 0) {
            const ld = sp.legs[i - 1]?.dist || 0;
            cum += ld;
            hopText = `+${fmtDistShort(ld)} / 計${fmtDistShort(cum)}`;
          }
          return `<div class="stop-row" data-jump-key="${st.key}">
            <span class="stop-dot" style="background:${dotCol}"></span>
            <span>${escHtml(st.shortName)}</span>
            <span class="stop-hop">${hopText}</span>
          </div>`;
        }).join('');
        railHtml = `<div class="m-box">
          <div class="m-head-row">
            <span class="sp-sec-h">線路グラフ最短 (MTR)</span>
            <span class="m-badge m-badge-approx">⚠ 路線未設定・概算</span>
          </div>
          <div class="m-big">${fmtDist(sp.dist)}</div>
          <div class="m-warn">MTR 路線では結ばれていないため、物理線路グラフ（駅中心基準の概算）で計測しました。</div>
          <div>${rows}</div>
        </div>`;
      } else {
        highlight = {
          segments: [{ pts: seqObjs.map((s) => [s.cx, s.cz]), color: '#94a3b8', dashed: true }],
          markers: [
            { x: a.cx, z: a.cz, kind: 'start', tag: '発' },
            { x: b.cx, z: b.cz, kind: 'end', tag: '着' },
          ],
        };
        railHtml = `<div class="m-box"><div class="sp-sec-h">線路経由</div><div class="sp-empty">同一線路網では接続されていません（直線のみ表示）</div></div>`;
      }
    }
  } else {
    // Physical rail graph mode (mode === 'rail' OR Create stations)
    const adjMap = a.kind === 'mtr' ? mtrAdj : createAdj;
    const stList = a.kind === 'mtr' ? mtrStations : createStations;
    const seqIds = seqObjs.map((s) => s.id);
    const sp = findWaypointedRailPath(adjMap, stList, seqIds);
    if (sp) {
      const col = a.kind === 'create' ? '#c084fc' : '#4ade80';
      highlight = {
        segments: [{ pts: sp.pts, color: col, dashed: false }],
        markers: [
          { x: a.cx, z: a.cz, kind: 'start', tag: '発' },
          ...viaObjs.map((v) => ({ x: v.cx, z: v.cz, kind: 'via', tag: '経由' })),
          { x: b.cx, z: b.cz, kind: 'end', tag: '着' },
        ],
      };
      let cum = 0;
      const rows = sp.path.map((id, i) => {
        const st = stList[id];
        const dotCol = i === 0 ? '#22c55e' : (i === sp.path.length - 1 ? '#f43f5e' : '#facc15');
        let hopText = '起点';
        if (i > 0) {
          const ld = sp.legs[i - 1]?.dist || 0;
          cum += ld;
          hopText = `+${fmtDistShort(ld)} / 計${fmtDistShort(cum)}`;
        }
        return `<div class="stop-row" data-jump-key="${st.key}">
          <span class="stop-dot" style="background:${dotCol}"></span>
          <span>${escHtml(st.shortName)}</span>
          <span class="stop-hop">${hopText}</span>
        </div>`;
      }).join('');
      const hasMid = sp.path.length > 2;
      railHtml = `<div class="m-box">
        <div class="m-head-row">
          <span class="sp-sec-h">線路グラフ最短 (${a.kind.toUpperCase()})</span>
          <span class="m-badge m-badge-approx">${hasMid ? '⚠ 駅経由・概算' : '線路グラフ計測'}</span>
        </div>
        <div class="m-big ${a.kind === 'create' ? 'purple' : ''}">${fmtDist(sp.dist)}</div>
        ${hasMid ? '<div class="m-warn">途中駅構内を通過する物理線路グラフ計測のため、駅中心基準の概算値です。</div>' : ''}
        <div>${rows}</div>
      </div>`;
    } else {
      highlight = {
        segments: [{ pts: seqObjs.map((s) => [s.cx, s.cz]), color: '#94a3b8', dashed: true }],
        markers: [
          { x: a.cx, z: a.cz, kind: 'start', tag: '発' },
          { x: b.cx, z: b.cz, kind: 'end', tag: '着' },
        ],
      };
      railHtml = `<div class="m-box"><div class="sp-sec-h">線路経由</div><div class="sp-empty">同一線路網では接続されていません（直線のみ表示）</div></div>`;
    }
  }

  measureHighlight = highlight;

  mResult.innerHTML = `
    ${railHtml}
    <div class="m-box">
      <div class="sp-sec-h">直線距離 (A → B)</div>
      <div class="m-big" style="color:#e6edf3;font-size:15px">${fmtDist(straight)}</div>
      <div class="sp-sub" style="margin:4px 0 0">ΔX=${b.cx - a.cx}, ΔZ=${b.cz - a.cz}</div>
    </div>
  `;

  mResult.querySelectorAll('[data-jump-key]').forEach((el) => {
    el.onclick = () => {
      const st = stationByKey.get(el.dataset.jumpKey);
      if (st) {
        focusWorld(st.cx, st.cz, { y: st.cy, minScale: 0.9, dist3d: 260 });
        scheduleRender();
      }
    };
  });
  mResult.querySelectorAll('[data-jump-xy]').forEach((el) => {
    el.onclick = () => {
      const [x, z] = el.dataset.jumpXy.split(',').map(Number);
      if (Number.isFinite(x) && Number.isFinite(z)) {
        focusWorld(x, z, { minScale: 0.9, dist3d: 260 });
        scheduleRender();
      }
    };
  });
  mResult.querySelectorAll('[data-cand]').forEach((el) => {
    el.onclick = () => {
      measureDirectIdx = Number(el.dataset.cand);
      recalcMeasure({ fit: false });
    };
  });
  mResult.querySelectorAll('[data-switch-mode]').forEach((el) => {
    el.onclick = () => {
      if (selMode) selMode.value = el.dataset.switchMode;
      measureDirectIdx = 0;
      recalcMeasure({ fit: false });
    };
  });
  const btnSwFastest = document.getElementById('btn-switch-fastest');
  if (btnSwFastest) btnSwFastest.onclick = () => { if (selMode) selMode.value = 'fastest'; measureDirectIdx = 0; recalcMeasure(); };
  const btnSwAuto = document.getElementById('btn-switch-auto');
  if (btnSwAuto) btnSwAuto.onclick = () => { if (selMode) selMode.value = 'auto'; measureDirectIdx = 0; recalcMeasure(); };
  const btnInSwap = document.getElementById('btn-inline-swap');
  if (btnInSwap) btnInSwap.onclick = swapMeasureEndpoints;

  if (shouldFit) fitViewportToHighlight(a, b, highlight);
  scheduleRender();
}

function swapMeasureEndpoints() {
  const tmp = measureFromKey;
  measureFromKey = measureToKey;
  measureToKey = tmp;
  measureVias.reverse();
  measureDirectIdx = 0;
  renderMeasurePickers();
  recalcMeasure();
}

function findStationAtScreen(mx, my) {
  let bestSt = null;
  let bestD = mapPickTarget ? 22 : 16;
  for (let i = 0; i < mtrStations.length; i++) {
    const st = mtrStations[i];
    const d = Math.hypot(w2sX(st.cx) - mx, w2sZ(st.cz) - my);
    if (d < bestD) { bestD = d; bestSt = st; }
  }
  if (layers.createSt) {
    for (let i = 0; i < createStations.length; i++) {
      const st = createStations[i];
      const d = Math.hypot(w2sX(st.cx) - mx, w2sZ(st.cz) - my);
      if (d < bestD) { bestD = d; bestSt = st; }
    }
  }
  return bestSt;
}

function updateFollowBanner(tr) {
  if (!followBannerEl || !followBannerTextEl) return;
  if (!followTrainUid || !tr) {
    if (_lastFollowBannerSig !== '') {
      _lastFollowBannerSig = '';
      followBannerEl.classList.add('hidden');
    }
    return;
  }
  const destPart = tr.destName ? `${tr.destName}行き` : '';
  const statePart = tr.stopped
    ? `${tr.atStopName || ''}停車中`
    : `${tr.speedKmh}km/h`;
  const detail = [destPart, statePart].filter(Boolean).join('・');
  const txt = `追尾中: 🚆 ${tr.name}${detail ? `（${detail}）` : ''}`;
  if (txt !== _lastFollowBannerSig) {
    _lastFollowBannerSig = txt;
    followBannerTextEl.textContent = txt;
    followBannerEl.classList.remove('hidden');
  }
}

function setFollowTrain(uid, trObj = null, notify = false) {
  const prev = followTrainUid;
  followTrainUid = uid || null;
  if (followTrainUid) {
    lastFollowPerf = 0;
    const tr = trObj || liveTrainsCache.find((t) => t.uid === followTrainUid) || null;
    updateFollowBanner(tr);
  } else {
    lastFollowPerf = 0;
    updateFollowBanner(null);
    if (prev && notify) showToast('追尾を解除しました');
    if (prev && sidePanel && !sidePanel.classList.contains('hidden') && !tabTrains?.classList.contains('hidden')) {
      renderTrainTab();
    }
  }
}

function totalPinDist() {
  let sum = 0;
  for (let i = 0; i < coordPins.length - 1; i++) {
    sum += Math.hypot(coordPins[i + 1].x - coordPins[i].x, coordPins[i + 1].z - coordPins[i].z);
  }
  return sum;
}

function updatePinChip() {
  if (!pinChipEl || !btnPinJump) return;
  if (coordPins.length === 0) {
    pinChipEl.classList.add('hidden');
    return;
  }
  if (coordPins.length === 1) {
    const p = coordPins[0];
    btnPinJump.textContent = p.y !== null
      ? `📍 #1 (${p.x}, ${p.y}, ${p.z})`
      : `📍 #1 (${p.x}, ${p.z})`;
    btnPinUndo?.classList.add('hidden');
  } else {
    btnPinJump.textContent = `📍 ピン${coordPins.length}個 | 直線 ${fmtDistShort(totalPinDist())}`;
    btnPinUndo?.classList.remove('hidden');
  }
  pinChipEl.classList.remove('hidden');
}

function addCoordPin(pin) {
  if (!pin || !Number.isFinite(pin.x) || !Number.isFinite(pin.z)) return;
  const x = Math.round(pin.x), z = Math.round(pin.z);
  const y = Number.isFinite(pin.y) ? Math.round(pin.y) : null;
  if (coordPins.length >= 24) coordPins.shift();
  const last = coordPins[coordPins.length - 1];
  if (last && last.x === x && last.z === z && last.y === y) return;
  coordPins.push({ x, z, y });
  updatePinChip();
  scheduleRender();
}

function removeCoordPin(idx) {
  if (idx < 0 || idx >= coordPins.length) return;
  coordPins.splice(idx, 1);
  updatePinChip();
  scheduleRender();
}

function clearCoordPins() {
  coordPins = [];
  updatePinChip();
  scheduleRender();
}

function copyText(text, okMsg) {
  const done = () => showToast(okMsg);
  if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
    navigator.clipboard.writeText(text).then(done).catch(() => {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      try { document.execCommand('copy'); } catch {}
      ta.remove();
      done();
    });
  } else {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    try { document.execCommand('copy'); } catch {}
    ta.remove();
    done();
  }
}

function encodePinsParam(pins) {
  return pins.map((p) => (p.y !== null ? `${p.x},${p.z},${p.y}` : `${p.x},${p.z}`)).join(';');
}

function decodePinsParam(str) {
  if (!str) return [];
  const out = [];
  for (const part of str.split(';').slice(0, 24)) {
    const nums = part.split(',').map(Number);
    if (nums.length >= 2 && Number.isFinite(nums[0]) && Number.isFinite(nums[1])) {
      const y = (nums.length >= 3 && Number.isFinite(nums[2])) ? Math.round(nums[2]) : null;
      out.push({ x: Math.round(nums[0]), z: Math.round(nums[1]), y });
    }
  }
  return out;
}

function buildShareUrl(overrideSpot = null) {
  const p = new URLSearchParams();
  if (overrideSpot) {
    p.set('x', String(Math.round(overrideSpot.x)));
    p.set('z', String(Math.round(overrideSpot.z)));
    p.set('s', Math.max(0.8, scale).toFixed(3));
    const sp = { x: Math.round(overrideSpot.x), z: Math.round(overrideSpot.z), y: Number.isFinite(overrideSpot.y) ? Math.round(overrideSpot.y) : null };
    p.set('pins', encodePinsParam([sp]));
  } else if (view3d && view3d.active) {
    const st = view3d.getCameraState();
    p.set('v', '3d');
    p.set('x', String(Math.round(st.x)));
    p.set('y', String(Math.round(st.y)));
    p.set('z', String(Math.round(st.z)));
    p.set('d', String(Math.round(st.dist)));
    p.set('yaw', st.yaw.toFixed(3));
    p.set('pitch', st.pitch.toFixed(3));
    p.set('exag', String(Math.round(st.yExag)));
    p.set('ta', String(Math.round(st.terrainAlpha * 100)));
    if (!layers.buildings) p.set('bldg', '0');
    if (!layers.terrain) p.set('terrain', '0');
    if (layers.routes) p.set('routes', '1');
    if (layers.grid) p.set('grid', '1');
    if (coordPins.length > 0) p.set('pins', encodePinsParam(coordPins));
  } else {
    p.set('x', String(Math.round(camX)));
    p.set('z', String(Math.round(camZ)));
    p.set('s', scale.toFixed(3));
    if (layers.routes) p.set('routes', '1');
    if (layers.grid) p.set('grid', '1');
    if (!layers.terrain) p.set('terrain', '0');
    if (coordPins.length > 0) p.set('pins', encodePinsParam(coordPins));
  }
  return `${location.origin}${location.pathname}#${p.toString()}`;
}

function closeContextMenu() {
  ctxTarget = null;
  ctxMenuEl?.classList.add('hidden');
}

function openContextMenu({ x, y = null, z, clientX, clientY }) {
  if (!ctxMenuEl || !ctxHeadEl) return;
  let nearPinIdx = -1;
  if (!(view3d && view3d.active)) {
    let bestD = 24;
    for (let i = 0; i < coordPins.length; i++) {
      const d = Math.hypot(w2sX(coordPins[i].x) - clientX, w2sZ(coordPins[i].z) - clientY);
      if (d < bestD) { bestD = d; nearPinIdx = i; }
    }
  } else {
    let bestD = 20;
    for (let i = 0; i < coordPins.length; i++) {
      const d = Math.hypot(coordPins[i].x - x, coordPins[i].z - z);
      if (d < bestD) { bestD = d; nearPinIdx = i; }
    }
  }
  ctxTarget = { x: Math.round(x), y: Number.isFinite(y) ? Math.round(y) : null, z: Math.round(z), nearPinIdx };
  const coordStr = ctxTarget.y !== null
    ? `X=${ctxTarget.x}, Y=${ctxTarget.y}, Z=${ctxTarget.z}`
    : `X=${ctxTarget.x}, Z=${ctxTarget.z}`;
  ctxHeadEl.textContent = `${coordStr} (r.${ctxTarget.x >> 9}.${ctxTarget.z >> 9})`;
  if (ctxCopyTpBtn) {
    const tpY = ctxTarget.y !== null ? ctxTarget.y + 2 : '~';
    ctxCopyTpBtn.textContent = `⚡ /tp @s ${ctxTarget.x} ${tpY} ${ctxTarget.z}`;
  }
  if (ctxDelPinBtn) {
    if (nearPinIdx >= 0) {
      ctxDelPinBtn.textContent = `🗑️ ピン #${nearPinIdx + 1} を削除`;
      ctxDelPinBtn.classList.remove('hidden');
    } else {
      ctxDelPinBtn.classList.add('hidden');
    }
  }
  ctxMenuEl.classList.remove('hidden');
  const mw = ctxMenuEl.offsetWidth || 220;
  const mh = ctxMenuEl.offsetHeight || 180;
  const left = Math.max(8, Math.min(window.innerWidth - mw - 8, clientX));
  const top = Math.max(8, Math.min(window.innerHeight - mh - 8, clientY));
  ctxMenuEl.style.left = `${left}px`;
  ctxMenuEl.style.top = `${top}px`;
}

function syncTopbarHeight() {
  const tb = document.getElementById('topbar');
  if (tb) {
    topbarHeightPx = Math.ceil(tb.getBoundingClientRect().height) + 18;
    document.documentElement.style.setProperty('--topbar-h', `${topbarHeightPx}px`);
  }
}

function resize() {
  dpr = Math.min(window.devicePixelRatio || 1, 2);
  viewW = window.innerWidth;
  viewH = window.innerHeight;
  canvas.width = Math.round(viewW * dpr);
  canvas.height = Math.round(viewH * dpr);
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  syncTopbarHeight();
  invalidateVectorLayer();
  view3d?.resize();
}

function fitWorld() {
  if (!manifest) return;
  if (followTrainUid) setFollowTrain(null);
  const b = manifest.bounds;
  camX = (b.minX + b.maxX) * 0.5;
  camZ = (b.minZ + b.maxZ) * 0.5;
  scale = Math.min((viewW * 0.88) / Math.max(512, b.maxX - b.minX), (viewH * 0.88) / Math.max(512, b.maxZ - b.minZ));
  scale = Math.max(0.015, Math.min(2, scale));
  updateHash();
  scheduleRender();
}

let hashTimer = 0;
function updateHash() {
  clearTimeout(hashTimer);
  hashTimer = setTimeout(() => {
    history.replaceState(null, '', `#x=${Math.round(camX)}&z=${Math.round(camZ)}&s=${scale.toFixed(3)}`);
  }, 250);
}

function applyHash() {
  const h = location.hash.replace(/^#/, '');
  if (!h) return false;
  const p = new URLSearchParams(h);

  // Restore optional layers & pins from shared URL
  const setLayerFlag = (key, elId, val) => {
    layers[key] = val;
    const el = document.getElementById(elId);
    if (el) el.checked = val;
  };
  if (p.has('routes')) setLayerFlag('routes', 't-routes', p.get('routes') === '1');
  if (p.has('grid')) setLayerFlag('grid', 't-grid', p.get('grid') === '1');
  if (p.has('bldg')) setLayerFlag('buildings', 't-buildings', p.get('bldg') !== '0');
  if (p.has('terrain')) setLayerFlag('terrain', 't-terrain', p.get('terrain') !== '0');
  if (p.has('pins')) {
    coordPins = decodePinsParam(p.get('pins'));
    updatePinChip();
  }

  const x = Number(p.get('x')), z = Number(p.get('z'));
  if (p.get('v') === '3d' && Number.isFinite(x) && Number.isFinite(z)) {
    camX = x; camZ = z; scale = 0.5;
    const exag = Number(p.get('exag'));
    const ta = Number(p.get('ta'));
    if (Number.isFinite(ta) && rngTerrainAlpha) {
      rngTerrainAlpha.value = String(Math.max(0, Math.min(100, Math.round(ta))));
    }
    if (Number.isFinite(exag)) {
      document.querySelectorAll('.exag-btn').forEach((b) => {
        b.classList.toggle('active', Number(b.dataset.exag) === Math.round(exag));
      });
    }
    open3dView();
    view3d?.setCameraState({
      x,
      y: p.has('y') ? Number(p.get('y')) : undefined,
      z,
      dist: p.has('d') ? Number(p.get('d')) : undefined,
      yaw: p.has('yaw') ? Number(p.get('yaw')) : undefined,
      pitch: p.has('pitch') ? Number(p.get('pitch')) : undefined,
      yExag: Number.isFinite(exag) ? Math.round(exag) : undefined,
      terrainAlpha: Number.isFinite(ta) ? ta / 100 : undefined,
    });
    return true;
  }

  const s = Number(p.get('s'));
  if (Number.isFinite(x) && Number.isFinite(z) && Number.isFinite(s) && s > 0) {
    camX = x; camZ = z; scale = Math.max(0.008, Math.min(8, s));
    invalidateVectorLayer();
    return true;
  }
  return false;
}

// Pointer Events (drag, pinch zoom, click station)
const pointers = new Map();
let downPos = null;
let dragMoved = false;
let prevPinchDist = 0;
let lastHoverTs = 0;

canvas.addEventListener('contextmenu', (e) => {
  e.preventDefault();
  if (dragMoved) return;
  const rect = canvas.getBoundingClientRect();
  const wx = Math.round(s2wX(e.clientX - rect.left));
  const wz = Math.round(s2wZ(e.clientY - rect.top));
  openContextMenu({ x: wx, y: null, z: wz, clientX: e.clientX, clientY: e.clientY });
});

canvas.addEventListener('pointerdown', (e) => {
  if (ctxMenuEl && !ctxMenuEl.classList.contains('hidden')) closeContextMenu();
  if (e.button === 2) return; // right-click handled by contextmenu without starting 2D drag
  canvas.setPointerCapture(e.pointerId);
  pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
  if (pointers.size === 1) {
    downPos = { x: e.clientX, y: e.clientY };
    dragMoved = false;
    canvas.classList.add('dragging');
  }
  if (pointers.size === 2) {
    dragMoved = true;
    const [a, b] = Array.from(pointers.values());
    prevPinchDist = Math.hypot(a.x - b.x, a.y - b.y);
  }
});

canvas.addEventListener('pointermove', (e) => {
  if (pointers.has(e.pointerId)) {
    const prev = pointers.get(e.pointerId);
    const cur = { x: e.clientX, y: e.clientY };
    pointers.set(e.pointerId, cur);

    if (pointers.size === 1) {
      const dx = cur.x - prev.x;
      const dy = cur.y - prev.y;
      if (downPos && Math.hypot(cur.x - downPos.x, cur.y - downPos.y) > 4) {
        dragMoved = true;
        if (followTrainUid) setFollowTrain(null);
      }
      camX -= dx / scale;
      camZ -= dy / scale;
      scheduleRender();
    } else if (pointers.size === 2) {
      const [a, b] = Array.from(pointers.values());
      const dist = Math.hypot(a.x - b.x, a.y - b.y);
      const midX = (a.x + b.x) * 0.5, midY = (a.y + b.y) * 0.5;
      if (prevPinchDist > 0) {
        const wx = s2wX(midX), wz = s2wZ(midY);
        scale = Math.max(0.008, Math.min(8, scale * (dist / prevPinchDist)));
        camX = wx - (midX - viewW * 0.5) / scale;
        camZ = wz - (midY - viewH * 0.5) / scale;
        scheduleRender();
      }
      prevPinchDist = dist;
    }
    return;
  }

  const now = performance.now();
  if (now - lastHoverTs < 50) return;
  lastHoverTs = now;
  const bx = Math.round(s2wX(e.clientX));
  const bz = Math.round(s2wZ(e.clientY));
  const st = findStationAtScreen(e.clientX, e.clientY);
  const tr = (!st && !mapPickTarget) ? findLiveTrainAtScreen(e.clientX, e.clientY) : null;
  let near = '';
  if (st) {
    near = ` | [${st.kind.toUpperCase()}] ${st.name} (${mapPickTarget ? 'クリックで選択' : 'クリックで詳細・乗換'})`;
  } else if (tr) {
    const phaseJa = tr.phase === 'accel' ? '加速' : (tr.phase === 'brake' ? '減速' : '巡航');
    const stateTxt = tr.stopped
      ? `${tr.atStopName} 停車中 (発車まで${tr.etaSec}秒)`
      : `${tr.speedKmh}km/h(${phaseJa}) 次:${tr.nextStopName} (あと${tr.etaSec}秒)`;
    const devTxt = tr.devSec > 1 ? ` / +${tr.devSec}秒` : '';
    near = ` | 🚆 ${tr.name} (${tr.cars}両・${Math.round(tr.cars * tr.carLen)}m) | ${stateTxt}${devTxt}`;
  }
  canvas.style.cursor = (st || tr) ? 'pointer' : (mapPickTarget ? 'crosshair' : 'grab');
  hudCoords.textContent = `X=${bx}, Z=${bz} (r.${bx >> 9}.${bz >> 9}, z${pickZoomLevel()})${near}`;
});

function endPointer(e) {
  if (!pointers.has(e.pointerId)) return;
  pointers.delete(e.pointerId);
  if (pointers.size === 0) {
    canvas.classList.remove('dragging');
    if (!dragMoved) {
      const st = findStationAtScreen(e.clientX, e.clientY);
      if (mapPickTarget) {
        if (st) {
          applyMapPickStation(st);
        } else {
          showToast('地図上の駅（白丸・ひし形）をクリックしてください');
        }
      } else if (st) {
        selectStation(st, false);
      } else {
        const tr = findLiveTrainAtScreen(e.clientX, e.clientY);
        if (tr) {
          selectLiveTrain(tr, false);
        }
      }
    } else {
      updateHash();
      scheduleVectorRefresh(50);
    }
  }
}
canvas.addEventListener('pointerup', endPointer);
canvas.addEventListener('pointercancel', endPointer);

canvas.addEventListener('dblclick', (e) => {
  if (findStationAtScreen(e.clientX, e.clientY)) return;
  const bx = Math.round(s2wX(e.clientX)), bz = Math.round(s2wZ(e.clientY));
  const cmd = `/tp @s ${bx} ~ ${bz}`;
  navigator.clipboard?.writeText(cmd).then(() => showToast(`コピー: ${cmd}`)).catch(() => {});
});

canvas.addEventListener('wheel', (e) => {
  e.preventDefault();
  const wx = s2wX(e.clientX), wz = s2wZ(e.clientY);
  const factor = Math.pow(1.0018, -e.deltaY);
  scale = Math.max(0.008, Math.min(8, scale * factor));
  camX = wx - (e.clientX - viewW * 0.5) / scale;
  camZ = wz - (e.clientY - viewH * 0.5) / scale;
  updateHash();
  scheduleRender();
}, { passive: false });

// Toolbar & Panel Controls
const layersBar = document.getElementById('layers-bar');
const btnLayersMobile = document.getElementById('btn-layers-mobile');
if (btnLayersMobile && layersBar) {
  btnLayersMobile.onclick = (e) => {
    e.stopPropagation();
    const isOpen = layersBar.classList.toggle('open');
    btnLayersMobile.classList.toggle('active', isOpen);
  };
  document.addEventListener('click', (e) => {
    if (!e.target.closest('#layers-bar') && !e.target.closest('#btn-layers-mobile')) {
      layersBar.classList.remove('open');
      btnLayersMobile.classList.remove('active');
    }
  });
}
const btnFitM = document.getElementById('btn-fit-m');
if (btnFitM) btnFitM.onclick = () => { layersBar?.classList.remove('open'); btnLayersMobile?.classList.remove('active'); fitWorld(); };

document.getElementById('btn-zin').onclick = () => {
  if (view3d && view3d.active) { view3d.zoomBy(1.38); return; }
  scale = Math.min(8, scale * 1.45); updateHash(); scheduleRender();
};
document.getElementById('btn-zout').onclick = () => {
  if (view3d && view3d.active) { view3d.zoomBy(1 / 1.38); return; }
  scale = Math.max(0.008, scale / 1.45); updateHash(); scheduleRender();
};
document.getElementById('btn-fit').onclick = fitWorld;
if (compassBtn) {
  compassBtn.onclick = () => {
    if (view3d && view3d.active) {
      view3d.setNorthUp();
      showToast('方角を北 (N) 上に合わせました');
    } else {
      showToast('2Dマップは常に北 (N / -Z) が上です');
    }
  };
}

// 3D WebGL Orbit View wiring (unified topbar, side panel, search & click interactions!)
function ensureView3d() {
  if (view3d) return view3d;
  try {
    view3d = new RailMap3D(document.getElementById('view3d-overlay'), {
      hasLiveMotion: () => isLiveFresh() && layers.trains && Object.keys(liveSnapshot?.routes || {}).length > 0,
      onCameraChange: ({ yaw, pxPerBlock }) => {
        updateCompass(yaw, true);
        updateScaleBar(pxPerBlock, true);
      },
      onClickStation: (st) => {
        if (mapPickTarget) {
          applyMapPickStation(st);
        } else {
          selectStation(st, false);
        }
      },
      onClickTrain: (tr) => {
        selectLiveTrain(tr, false);
      },
      onContextMenu: (info) => {
        openContextMenu(info);
      },
      onUserPan: () => {
        if (followTrainUid) {
          setFollowTrain(null);
        }
      },
      onHover: ({ st, tr }) => {
        if (st) {
          hudCoords.textContent = `[${st.kind.toUpperCase()}] ${st.name} (X=${st.cx}, Y=${st.cy ?? '?'}, Z=${st.cz}) | ${mapPickTarget ? 'クリックで選択' : 'クリックで詳細・乗換'}`;
        } else if (tr) {
          const phaseJa = tr.phase === 'accel' ? '加速' : (tr.phase === 'brake' ? '減速' : '巡航');
          const stateTxt = tr.stopped
            ? `${tr.atStopName} 停車中 (発車まで${tr.etaSec}秒)`
            : `${tr.speedKmh}km/h(${phaseJa}) 次:${tr.nextStopName} (あと${tr.etaSec}秒)`;
          hudCoords.textContent = `🚆 ${tr.name} (${tr.cars}両) | ${stateTxt}`;
        } else {
          hudCoords.textContent = HUD_3D_HINT;
        }
      },
    });
    if (manifest && overlay) {
      view3d.setData(manifest, overlay, mtrStations, createStations, tileExt);
    }
    view3d.setLiveProvider(() => {
      const fresh = isLiveFresh(performance.now());
      const trains = (layers.trains && fresh) ? computeLiveTrains(performance.now()) : [];
      liveTrainsCache = trains;
      const followTrain = followTrainUid ? (trains.find((t) => t.uid === followTrainUid) || null) : null;
      if (followTrainUid) {
        if (followTrain) updateFollowBanner(followTrain);
        else setFollowTrain(null);
      } else if (_lastFollowBannerSig) {
        updateFollowBanner(null);
      }
      return {
        trains,
        players: (layers.players && fresh) ? livePlayersCache : [],
        followTrain,
        coordPins,
      };
    });
    view3d.setLayers(layers);
    return view3d;
  } catch (err) {
    showToast(`3D初期化エラー: ${err.message}`);
    return null;
  }
}

const btn3d = document.getElementById('btn-3d');

function open3dView() {
  if (!manifest || !overlay) return;
  layersBar?.classList.remove('open');
  btnLayersMobile?.classList.remove('active');
  const v3 = ensureView3d();
  if (!v3) return;
  v3.setLayers(layers);
  v3.setPickMode(Boolean(mapPickTarget));
  if (rngTerrainAlpha) v3.setTerrainAlpha(Number(rngTerrainAlpha.value) / 100);
  appEl?.classList.add('mode-3d');
  if (btn3d) { btn3d.textContent = '2D'; btn3d.title = '2D表示へ切替 (Esc)'; }
  hudCoords.textContent = HUD_3D_HINT;
  syncTopbarHeight();
  v3.open(camX, camZ, scale);
  sync3dHighlight(true);
}

function close3dView() {
  if (!view3d || !view3d.active) return;
  const pos = view3d.close();
  appEl?.classList.remove('mode-3d');
  if (btn3d) { btn3d.textContent = '3D'; btn3d.title = '3Dオービット表示へ切替'; }
  syncTopbarHeight();
  camX = pos.x;
  camZ = pos.z;
  updateHash();
  invalidateVectorLayer();
}

if (btn3d) {
  btn3d.onclick = () => {
    if (view3d && view3d.active) close3dView();
    else open3dView();
  };
}

const rngTerrainAlpha = document.getElementById('rng-terrain-alpha');
if (rngTerrainAlpha) {
  rngTerrainAlpha.addEventListener('input', (e) => {
    const val = Number(e.target.value) / 100;
    if (val > 0 && !layers.terrain) {
      layers.terrain = true;
      const tEl = document.getElementById('t-terrain');
      if (tEl) tEl.checked = true;
      view3d?.setLayers(layers);
    }
    view3d?.setTerrainAlpha(val);
  });
}
document.querySelectorAll('.exag-btn').forEach((btn) => {
  btn.onclick = () => {
    document.querySelectorAll('.exag-btn').forEach((b) => b.classList.toggle('active', b === btn));
    view3d?.setYExag(Number(btn.dataset.exag));
  };
});
const btn3dReset = document.getElementById('btn-3d-reset');
if (btn3dReset) btn3dReset.onclick = () => view3d?.resetAngle();
const btn3dResetM = document.getElementById('btn-3d-reset-m');
if (btn3dResetM) btn3dResetM.onclick = () => {
  layersBar?.classList.remove('open');
  btnLayersMobile?.classList.remove('active');
  view3d?.resetAngle();
};

const btnShare = document.getElementById('btn-share');
const doShareView = () => {
  const url = buildShareUrl();
  history.replaceState(null, '', url);
  copyText(url, '🔗 現在の表示の共有リンクをコピーしました');
};
if (btnShare) btnShare.onclick = doShareView;
const btnShareM = document.getElementById('btn-share-m');
if (btnShareM) btnShareM.onclick = () => {
  layersBar?.classList.remove('open');
  btnLayersMobile?.classList.remove('active');
  doShareView();
};

const helpModal = document.getElementById('help-modal');
function openHelpModal() {
  closeContextMenu();
  layersBar?.classList.remove('open');
  btnLayersMobile?.classList.remove('active');
  licenseModal?.classList.add('hidden');
  helpModal?.classList.remove('hidden');
}
function closeHelpModal() {
  helpModal?.classList.add('hidden');
}
const btnHelp = document.getElementById('btn-help');
if (btnHelp) btnHelp.onclick = openHelpModal;
const btnHelpM = document.getElementById('btn-help-m');
if (btnHelpM) btnHelpM.onclick = openHelpModal;
const btnCloseHelp = document.getElementById('btn-close-help');
if (btnCloseHelp) btnCloseHelp.onclick = closeHelpModal;
if (helpModal) {
  helpModal.addEventListener('click', (e) => {
    if (e.target === helpModal) closeHelpModal();
  });
}

const licenseModal = document.getElementById('license-modal');
function openLicenseModal() {
  layersBar?.classList.remove('open');
  btnLayersMobile?.classList.remove('active');
  licenseModal?.classList.remove('hidden');
}
function closeLicenseModal() {
  licenseModal?.classList.add('hidden');
}
const btnLicenses = document.getElementById('btn-licenses');
if (btnLicenses) btnLicenses.onclick = openLicenseModal;
const btnLicensesM = document.getElementById('btn-licenses-m');
if (btnLicensesM) btnLicensesM.onclick = openLicenseModal;
const btnCloseLicense = document.getElementById('btn-close-license');
if (btnCloseLicense) btnCloseLicense.onclick = closeLicenseModal;
if (licenseModal) {
  licenseModal.addEventListener('click', (e) => {
    if (e.target === licenseModal) closeLicenseModal();
  });
}
document.getElementById('btn-panel').onclick = () => {
  layersBar?.classList.remove('open');
  btnLayersMobile?.classList.remove('active');
  if (sidePanel.classList.contains('hidden')) openPanel(selectedStation ? 'info' : 'measure');
  else sidePanel.classList.add('hidden');
  if (layers.grid) scheduleRender();
};
document.getElementById('btn-close-panel').onclick = () => {
  sidePanel.classList.add('hidden');
  if (layers.grid) scheduleRender();
};
if (btnUnfollow) {
  btnUnfollow.onclick = () => {
    setFollowTrain(null, null, true);
    scheduleRender();
  };
}
if (followBannerInfoBtn) {
  followBannerInfoBtn.onclick = () => {
    if (followTrainUid) {
      selectedTrainUid = followTrainUid;
      openPanel('trains');
    }
  };
}
if (btnPinJump) {
  btnPinJump.onclick = () => {
    if (coordPins.length === 0) return;
    setFollowTrain(null);
    if (coordPins.length === 1) {
      const p = coordPins[0];
      focusWorld(p.x, p.z, { y: p.y ?? undefined, minScale: 1.0, dist3d: 260 });
    } else {
      let x0 = Infinity, x1 = -Infinity, z0 = Infinity, z1 = -Infinity;
      for (const p of coordPins) {
        if (p.x < x0) x0 = p.x; if (p.x > x1) x1 = p.x;
        if (p.z < z0) z0 = p.z; if (p.z > z1) z1 = p.z;
      }
      if (view3d && view3d.active) {
        view3d.fitBounds(x0, z0, x1, z1);
      } else {
        camX = (x0 + x1) * 0.5;
        camZ = (z0 + z1) * 0.5;
        const pad = 160;
        scale = Math.max(0.015, Math.min(2.0, Math.min((viewW * 0.72) / Math.max(200, x1 - x0 + pad), (viewH * 0.72) / Math.max(200, z1 - z0 + pad))));
        updateHash();
      }
    }
    scheduleRender();
  };
}
if (btnPinUndo) {
  btnPinUndo.onclick = () => {
    if (coordPins.length > 0) {
      removeCoordPin(coordPins.length - 1);
      showToast('最後のピンを消去しました');
    }
  };
}
if (btnPinClear) {
  btnPinClear.onclick = () => {
    clearCoordPins();
    showToast('座標ピンをすべて消去しました');
  };
}
if (ctxPinBtn) {
  ctxPinBtn.onclick = () => {
    if (!ctxTarget) return;
    const t = ctxTarget;
    closeContextMenu();
    addCoordPin(t);
    const msg = coordPins.length >= 2
      ? `📍 ピン #${coordPins.length} 設置（直線計 ${fmtDistShort(totalPinDist())}）`
      : `📍 ピン #1 設置: X=${t.x}, Z=${t.z}`;
    showToast(msg);
  };
}
if (ctxDelPinBtn) {
  ctxDelPinBtn.onclick = () => {
    if (!ctxTarget || ctxTarget.nearPinIdx < 0) return;
    const idx = ctxTarget.nearPinIdx;
    closeContextMenu();
    removeCoordPin(idx);
    showToast(`ピン #${idx + 1} を削除しました`);
  };
}
if (ctxCopyCoordBtn) {
  ctxCopyCoordBtn.onclick = () => {
    if (!ctxTarget) return;
    const t = ctxTarget;
    closeContextMenu();
    const txt = t.y !== null ? `${t.x} ${t.y} ${t.z}` : `${t.x} ${t.z}`;
    copyText(txt, `📋 座標をコピー: ${txt}`);
  };
}
if (ctxCopyTpBtn) {
  ctxCopyTpBtn.onclick = () => {
    if (!ctxTarget) return;
    const t = ctxTarget;
    closeContextMenu();
    const tpY = t.y !== null ? t.y + 2 : '~';
    const cmd = `/tp @s ${t.x} ${tpY} ${t.z}`;
    copyText(cmd, `⚡ コピー: ${cmd}`);
  };
}
if (ctxShareSpotBtn) {
  ctxShareSpotBtn.onclick = () => {
    if (!ctxTarget) return;
    const t = ctxTarget;
    closeContextMenu();
    copyText(buildShareUrl(t), `🔗 X=${t.x}, Z=${t.z} の共有リンクをコピーしました`);
  };
}
document.addEventListener('pointerdown', (e) => {
  if (ctxMenuEl && !ctxMenuEl.classList.contains('hidden') && !e.target.closest('#ctx-menu')) {
    closeContextMenu();
  }
});
document.querySelectorAll('.js-logout').forEach((el) => {
  el.addEventListener('click', (e) => {
    if (!window.confirm('マップからログアウトしますか？')) {
      e.preventDefault();
    }
  });
});
if (liveBadge) {
  liveBadge.style.cursor = 'pointer';
  liveBadge.title = '運行中列車一覧を開く';
  liveBadge.onclick = () => openPanel('trains');
}
document.querySelectorAll('.sp-tab').forEach((b) => {
  b.onclick = () => openPanel(b.dataset.tab);
});
if (selMode) selMode.onchange = () => { measureDirectIdx = 0; recalcMeasure(); };
if (btnSchedLive) {
  btnSchedLive.onclick = () => {
    if (!hasLiveDepartures()) return;
    measureUseLive = true;
    measureDirectIdx = 0;
    recalcMeasure({ fit: false });
  };
}
if (btnSchedStd) {
  btnSchedStd.onclick = () => {
    measureUseLive = false;
    measureDirectIdx = 0;
    recalcMeasure({ fit: false });
  };
}
if (btnSchedRefresh) {
  btnSchedRefresh.onclick = () => {
    recalcMeasure({ fit: false });
  };
}
if (selRoute) selRoute.onchange = recalcMeasure;
const btnCancelPick = document.getElementById('btn-cancel-pick');
if (btnCancelPick) btnCancelPick.onclick = () => cancelMapPick(true);
const btnAddVia = document.getElementById('btn-add-via');
if (btnAddVia) {
  btnAddVia.onclick = () => {
    measureVias.push('');
    renderMeasurePickers();
  };
}
document.getElementById('btn-swap').onclick = swapMeasureEndpoints;
document.getElementById('btn-clear-measure').onclick = () => {
  if (mapPickTarget) cancelMapPick(false);
  measureFromKey = '';
  measureToKey = '';
  measureVias = [];
  measureDirectIdx = 0;
  renderMeasurePickers();
  recalcMeasure();
};
routeFilter.addEventListener('input', renderRouteList);

for (const [id, key] of [
  ['t-terrain', 'terrain'], ['t-buildings', 'buildings'], ['t-mtr', 'mtr'], ['t-trains', 'trains'], ['t-train-cars', 'trainCars'], ['t-players', 'players'],
  ['t-depth', 'depth'], ['t-routes', 'routes'],
  ['t-create', 'create'], ['t-create-st', 'createSt'],
  ['t-ftb', 'ftb'], ['t-labels', 'labels'], ['t-grid', 'grid'],
]) {
  document.getElementById(id).addEventListener('change', (e) => {
    layers[key] = e.target.checked;
    if (key === 'trains' && !layers.trains && followTrainUid) {
      setFollowTrain(null);
    }
    view3d?.setLayers(layers);
    if (key === 'mtr' || key === 'depth' || key === 'routes' || key === 'create' || key === 'ftb') {
      invalidateVectorLayer();
    } else {
      scheduleRender();
    }
  });
}

window.addEventListener('keydown', (e) => {
  if (ctxMenuEl && !ctxMenuEl.classList.contains('hidden') && e.key === 'Escape') {
    closeContextMenu();
    return;
  }
  if (helpModal && !helpModal.classList.contains('hidden')) {
    if (e.key === 'Escape' || e.key === '?') closeHelpModal();
    return;
  }
  if (licenseModal && !licenseModal.classList.contains('hidden')) {
    if (e.key === 'Escape') closeLicenseModal();
    return;
  }
  const activeTag = document.activeElement?.tagName;
  if (activeTag === 'INPUT' || activeTag === 'SELECT' || activeTag === 'TEXTAREA') {
    if (e.key === 'Escape') { document.activeElement.blur(); searchResults.classList.add('hidden'); }
    return;
  }
  if (e.key === '?') {
    e.preventDefault();
    openHelpModal();
    return;
  }
  if (mapPickTarget && e.key === 'Escape') {
    cancelMapPick(true);
    return;
  }
  if (followTrainUid && e.key === 'Escape') {
    setFollowTrain(null, null, true);
    scheduleRender();
    return;
  }
  if (e.key === '/') { e.preventDefault(); searchInput.focus(); return; }
  if (view3d && view3d.active) {
    if (e.key === 'Escape') close3dView();
    else if (e.key === '+' || e.key === '=') view3d.zoomBy(1.35);
    else if (e.key === '-') view3d.zoomBy(1 / 1.35);
    else if (e.key === '0') view3d.resetAngle();
    return;
  }
  if (e.key === '+' || e.key === '=') { scale = Math.min(8, scale * 1.4); updateHash(); scheduleRender(); }
  else if (e.key === '-') { scale = Math.max(0.008, scale / 1.4); updateHash(); scheduleRender(); }
  else if (e.key === '0') { fitWorld(); }
});

// Universal Search (Stations + Routes + Live Trains + Online Players + Coordinates)
let currentSearchActions = [];
function parseCoordQuery(raw) {
  // Supports "X Z", "X, Z", "x=X z=Z" AND 3-value Minecraft coords "X Y Z", "x=X y=Y z=Z"
  const m3 = raw.match(/^\s*(?:x\s*=?\s*)?(-?\d+)\s*[,\s]\s*(?:y\s*=?\s*)?(-?\d+)\s*[,\s]\s*(?:z\s*=?\s*)?(-?\d+)\s*$/i);
  if (m3) {
    const x = Number(m3[1]), y = Number(m3[2]), z = Number(m3[3]);
    if (Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(z) && Math.abs(x) <= 100000 && Math.abs(z) <= 100000 && y >= -128 && y <= 512) {
      return { x, y, z };
    }
  }
  const m2 = raw.match(/^\s*(?:x\s*=?\s*)?(-?\d+)\s*[,\s]\s*(?:z\s*=?\s*)?(-?\d+)\s*$/i);
  if (!m2) return null;
  const x = Number(m2[1]), z = Number(m2[2]);
  if (!Number.isFinite(x) || !Number.isFinite(z) || Math.abs(x) > 100000 || Math.abs(z) > 100000) return null;
  return { x, y: null, z };
}

function updateSearchDropdown() {
  const raw = searchInput.value.trim();
  const q = raw.toLowerCase();
  if (!q) {
    currentSearchActions = [];
    searchResults.classList.add('hidden');
    return;
  }

  const actions = [];
  const sections = [];

  // 1. Coordinate Jump ("1200, -450", "x=1200 z=-450", or "1200 70 -450") -> places pin!
  const coord = parseCoordQuery(raw);
  if (coord) {
    const idx = actions.length;
    const coordLabel = coord.y !== null ? `X=${coord.x}, Y=${coord.y}, Z=${coord.z}` : `X=${coord.x}, Z=${coord.z}`;
    actions.push(() => {
      setFollowTrain(null);
      addCoordPin(coord);
      focusWorld(coord.x, coord.z, { y: coord.y ?? undefined, minScale: 1.0, dist3d: 260 });
      scheduleRender();
      showToast(`📍 ピン #${coordPins.length} 設置: ${coordLabel}`);
    });
    sections.push({
      title: '座標ジャンプ（ピン設置）',
      html: `<div class="dd-item" data-sidx="${idx}"><span class="dd-left"><span class="tag-coord">座標</span><span class="dd-name">📍 ${coordLabel} へ移動</span></span><span class="dd-coord">r.${coord.x >> 9}.${coord.z >> 9}</span></div>`,
    });
  }

  // 2. Online Players
  const playerHits = livePlayersCache
    .filter((pl) => q === 'プレイヤー' || q === 'player' || pl.name.toLowerCase().includes(q))
    .slice(0, 6);
  if (playerHits.length > 0) {
    const rows = playerHits.map((pl) => {
      const idx = actions.length;
      actions.push(() => {
        setFollowTrain(null);
        focusWorld(pl.x, pl.z, { minScale: 1.2, dist3d: 200 });
        scheduleRender();
        showToast(`👤 ${pl.name} (X=${Math.round(pl.x)}, Z=${Math.round(pl.z)})`);
      });
      return `<div class="dd-item" data-sidx="${idx}"><span class="dd-left"><span class="tag-player">プレイヤー</span><span class="dd-name">${escHtml(pl.name)}</span></span><span class="dd-coord">${Math.round(pl.x)},${Math.round(pl.z)}</span></div>`;
    });
    sections.push({ title: `オンラインプレイヤー (${playerHits.length})`, html: rows.join('') });
  }

  // 3. Stations (MTR + Create, prefix match prioritized)
  const stationHits = allStations
    .filter((s) => s.name.toLowerCase().includes(q) || s.shortName.toLowerCase().includes(q))
    .sort((a, b) => {
      const ap = a.shortName.toLowerCase().startsWith(q) ? 0 : 1;
      const bp = b.shortName.toLowerCase().startsWith(q) ? 0 : 1;
      return ap - bp || a.shortName.localeCompare(b.shortName, 'ja');
    })
    .slice(0, 10);
  if (stationHits.length > 0) {
    const rows = stationHits.map((st) => {
      const idx = actions.length;
      actions.push(() => selectStation(st, true));
      return `<div class="dd-item" data-sidx="${idx}"><span class="dd-left">${stationTagHtml(st)}<span class="dd-name">${escHtml(st.shortName)}</span></span><span class="dd-coord">${st.cx},${st.cz}</span></div>`;
    });
    sections.push({ title: `駅 (${stationHits.length})`, html: rows.join('') });
  }

  // 4. Live Running Trains
  const activeTrains = (liveSnapshot?.ok ? computeLiveTrains(performance.now()) : []);
  const trainHits = activeTrains
    .filter((t) =>
      q === '列車' || q === '電車' || q === '運行' ||
      t.name.toLowerCase().includes(q) ||
      t.destName.toLowerCase().includes(q) ||
      (t.atStopName || '').toLowerCase().includes(q) ||
      (t.nextStopName || '').toLowerCase().includes(q)
    )
    .slice(0, 6);
  if (trainHits.length > 0) {
    const rows = trainHits.map((tr) => {
      const idx = actions.length;
      actions.push(() => selectLiveTrain(tr, true));
      const stTxt = tr.stopped ? `${tr.atStopName}停` : `${tr.speedKmh}km/h`;
      return `<div class="dd-item" data-sidx="${idx}"><span class="dd-left"><span class="tag-train" style="border-left:3px solid ${tr.color}">列車</span><span class="dd-name">${escHtml(tr.name)} → ${escHtml(tr.destName)}行</span></span><span class="dd-coord">${tr.cars}両 · ${escHtml(stTxt)}</span></div>`;
    });
    sections.push({ title: `運行中の列車 (${trainHits.length})`, html: rows.join('') });
  }

  // 5. MTR Routes (name, number, or serving stop name)
  const routeHits = (overlay?.routes || [])
    .map((rt, rIdx) => {
      const nameLow = (rt.name || '').toLowerCase();
      const numLow = (rt.number || '').toLowerCase();
      const direct = nameLow.includes(q) || numLow.includes(q);
      const viaStop = !direct && (rt.stops || []).some((sp) => (sp.name || '').toLowerCase().includes(q));
      return (direct || viaStop) ? { rt, rIdx, rank: direct ? 0 : 1 } : null;
    })
    .filter(Boolean)
    .sort((a, b) => a.rank - b.rank || a.rt.name.localeCompare(b.rt.name, 'ja'))
    .slice(0, 8);
  if (routeHits.length > 0) {
    const rows = routeHits.map(({ rt, rIdx }) => {
      const idx = actions.length;
      actions.push(() => showRouteDetail(rIdx));
      const { title } = routeTitleAndSub(rt);
      return `<div class="dd-item" data-sidx="${idx}"><span class="dd-left"><span class="tag-route" style="border-left-color:${rt.color}">路線</span><span class="dd-name">${escHtml(title)}</span></span><span class="dd-coord">${rt.stops.length}駅 · ${fmtDistShort(rt.totalDist)}</span></div>`;
    });
    sections.push({ title: `路線 (${routeHits.length})`, html: rows.join('') });
  }

  currentSearchActions = actions;
  if (sections.length === 0) {
    searchResults.innerHTML = '<div class="dd-item">該当する駅・路線・列車・プレイヤーがありません</div>';
  } else {
    searchResults.innerHTML = sections
      .map((sec) => `<div class="dd-sec">${escHtml(sec.title)}</div>${sec.html}`)
      .join('');
    searchResults.querySelectorAll('[data-sidx]').forEach((el) => {
      el.onclick = () => {
        const fn = currentSearchActions[Number(el.dataset.sidx)];
        searchResults.classList.add('hidden');
        searchInput.blur();
        if (fn) fn();
      };
    });
  }
  searchResults.classList.remove('hidden');
}
searchInput.addEventListener('input', updateSearchDropdown);
searchInput.addEventListener('focus', updateSearchDropdown);
searchInput.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && currentSearchActions.length > 0) {
    e.preventDefault();
    const fn = currentSearchActions[0];
    searchResults.classList.add('hidden');
    searchInput.blur();
    if (fn) fn();
  }
});
document.addEventListener('click', (e) => {
  if (!e.target.closest('.search-wrap')) searchResults.classList.add('hidden');
});

// Minimal 1x1 lossless JPEG XL codestream (28 bytes) to probe native createImageBitmap('image/jxl') support
const JXL_PROBE_BYTES = Uint8Array.from(
  atob('/woAELASCAgQAEAASxKlQoUk1sjx2w5Azr/zAQ=='),
  (c) => c.charCodeAt(0)
);

async function detectJxlSupport() {
  if (typeof createImageBitmap !== 'function') return false;
  try {
    const blob = new Blob([JXL_PROBE_BYTES], { type: 'image/jxl' });
    const bmp = await createImageBitmap(blob);
    const ok = Boolean(bmp && bmp.width === 1 && bmp.height === 1);
    if (bmp && typeof bmp.close === 'function') bmp.close();
    return ok;
  } catch {
    return false;
  }
}

async function bootstrap() {
  resize();
  window.addEventListener('resize', resize);

  const [mRes, oRes, supportsJxl] = await Promise.all([
    fetch('/manifest.json'),
    fetch('/data/overlay.json'),
    detectJxlSupport(),
  ]);
  if (mRes.status === 401 || oRes.status === 401) { location.href = '/auth/login'; return; }
  manifest = await mRes.json();
  overlay = await oRes.json();

  const availableExts = Array.isArray(manifest.availableExts) && manifest.availableExts.length
    ? manifest.availableExts
    : (manifest.format === 'both' ? ['jxl', 'webp'] : [manifest.primaryExt || 'jxl']);
  if (availableExts.includes('jxl') && availableExts.includes('webp')) {
    tileExt = supportsJxl ? 'jxl' : 'webp';
  } else {
    tileExt = manifest.primaryExt || availableExts[0] || 'jxl';
  }
  tileVer = String(Date.parse(manifest.generatedAt || '') || Date.now());
  const badgeFmt = tileExt === 'webp' ? 'WebP' : tileExt.toUpperCase();
  const badgeText = `${badgeFmt} q${manifest.quality}`;
  fmtBadge.textContent = badgeText;
  const fmtBadgeM = document.getElementById('fmt-badge-m');
  if (fmtBadgeM) fmtBadgeM.textContent = badgeText;

  for (const [zStr, arr] of Object.entries(manifest.tileIndex || {})) {
    const s = new Set();
    for (let i = 0; i < arr.length; i += 2) s.add(`${arr[i]},${arr[i + 1]}`);
    tileSets.set(Number(zStr), s);
  }

  buildSpatialIndexes();
  populateMeasureSelects();
  renderRouteList();
  recalcMeasure();

  if (!applyHash()) fitWorld();
  else scheduleRender();

  hudCoords.textContent = `準備完了 | MTR駅:${mtrStations.length} Create駅:${createStations.length} 路線:${overlay.routes.length} | 駅クリックで詳細・乗換案内`;

  pollLiveMtr();
  setInterval(pollLiveMtr, 15_000);
}

bootstrap().catch((err) => {
  hudCoords.textContent = `読込エラー: ${err.message}`;
});
