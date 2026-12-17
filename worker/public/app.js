/**
 * High-FPS (60-120fps) GPU-friendly Minecraft Terrain + MTR4/Create/FTB Chunks Tile Viewer
 * Features:
 *  - Multi-zoom 512x512 JXL/WebP tile pyramid with createImageBitmap off-thread decode
 *  - Curved MTR4 rails & Create Bezier tracks with surface/elevated/underground depth styles
 *  - MTR & Create stations with unified search, click inspector, route stop tables, and
 *    inter-station distance calculator (both straight-line & shortest rail-network path!)
 */

import {
  DEFAULT_LIVE_STALE_MS,
  assignFrameTrainUids,
  computeLiveSnapshotAnchor,
  deriveTrainStateAtDist,
  inferTrainServiceType,
  TrainVisualSmoother,
} from './routing/live-sync.js?v=4';
import {
  buildPiecewiseKinematicsProfile,
  buildRouteTrackFromNetwork,
  evalPiecewiseKinematics,
  sampleStoppedTrainOnNetworkTrack,
  sampleTrainOnNetworkTrack,
  validateOverlayNetworkRouteAlignment,
} from './routing/network-track.js?v=2';
import { RailMap3D } from './view3d.js?v=40';
import { createDataUrls } from './routing/data-urls.js?v=1';
import { createManifestUpdateChecker } from './routing/data-update.js?v=1';
import { pickHystereticZoomLevel } from './routing/tile-zoom.js?v=1';
import {
  VEHICLE_BADGE_LABELS,
  VEHICLE_MAX_JSON_BYTES,
  VehicleDiagnostics,
  VehiclePoller,
  VehicleSyncState,
  computeTrainBodyCenterFromSegments,
  evaluateDiagnosticOverlayAvailability,
  evaluateVehicleEstimateComparison,
  normalizeRouteId,
} from './routing/vehicle-sync.js?v=1';
import { HybridTrainEngine } from './routing/hybrid-train.js?v=2';
import { HybridStreamTransport, resolveInitialTrainMode } from './routing/hybrid-transport.js?v=2';
import {
  prepareLiveSchedules,
  getRouteTiming as getRouteTimingCore,
  getThroughDwellMs as getThroughDwellMsCore,
  getRouteSpanTimeMs as getRouteSpanTimeMsCore,
  matchRouteSubsequence,
  findDirectRoutes as findDirectRoutesCore,
  findMultiRouteCandidates as findMultiRouteCandidatesCore,
  evaluateCandidateRealtime as evaluateCandidateRealtimeCore,
  findMultiRealtimeCandidates as findMultiRealtimeCandidatesCore,
} from './routing/transit.js?v=3';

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
const updateBannerEl = document.getElementById('update-banner');
const updateBannerTextEl = document.getElementById('update-banner-text');
const btnUpdateReload = document.getElementById('btn-update-reload');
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
const vehicleDiagPanelEl = document.getElementById('vehicle-diag-panel');
const vehicleDiagMetricsEl = document.getElementById('vd-metrics');
const vehicleDiagPairsEl = document.getElementById('vd-pairs');
const vehicleDiagExportBtn = document.getElementById('vd-export');
const vehicleDiagCloseBtn = document.getElementById('vd-close');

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
const LIVE_STALE_MS = DEFAULT_LIVE_STALE_MS;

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
// Network topology load state machine (L-02 & L-09: raw network.json is NEVER retained after building tracks!)
// 'loading' | 'ready' | 'unavailable_legacy' | 'fetch_error' | 'invalid_schema'
let networkLoadState = 'loading';
let networkLoadPromise = null;
let networkRetryTimer = 0;
let networkRetryCount = 0;
const tileSets = new Map();
const tileCache = new Map();
let tileExt = 'jxl';
let tileVer = '1';
let currentTileZoom = null;
let tileRenderFrame = 0;
let dataUrls = null;
let manifestUpdateChecker = null;
// Debounce new tile fetches while dragging/zooming so intermediate tiles are not requested.
const VIEWPORT_SETTLE_MS = 100;
let lastViewportInputPerf = -Infinity;
let viewportSettleTimer = 0;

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
const routeByIdNormalized = new Map(); // case-normalized 16-hex route id -> route object
const routeIdxById = new Map(); // routeIdHex -> overlay.routes index
const routeIdCollisions = new Set();
const throughOutByRouteIdx = new Map(); // fromRIdx -> [{ toRIdx, stationId, dwellMs }]
const throughInByRouteIdx = new Map();  // toRIdx -> [{ fromRIdx, stationId, dwellMs }]

// Live MTR trains & online players state
let liveSnapshot = null;     // latest /api/live JSON
let liveFetchedPerf = 0;     // performance.now() when snapshot was anchored
let liveBaseOffsetMs = 0;    // NTP-aligned age of snapshot.serverTime on arrival
let liveAnchorServerTime = 0;// monotonic serverTime of current liveSnapshot
const trainVisualSmoother = new TrainVisualSmoother();
let liveTrainsCache = [];    // latest computed active trains for hover/click hit-testing
let livePlayersCache = [];   // pre-measured players { name, x, z, labelW, routeId }
let liveMarkedStale = false; // tracks transition from fresh LIVE -> stale offline state
let liveAnimTimer = 0;
let liveFreshTimer = 0;

// Phase 5 real vehicle coordinates state (independent of /api/live and network.json)
// Display labels from vehicle-sync.js: 実座標 / 実座標（一部欠損） / 推定 / 取得停止
const vehicleState = new VehicleSyncState();
let trainMode = 'legacy'; // legacy(default Phase6) | estimate | measured | hybrid (?trainMode=...)
let hybridEngine = null;
let hybridTransport = null;
let hybridLastSummary = null;
let hybridLastIngest = null;
let hybridTransportState = null;
let hybridTransportStatus = null;
let hybridTransportError = null;
let hybridDiagEnabled = false;
let hybridVisibility = { generation: null, validUntilPerf: Infinity };
let vehiclePoller = null;
let activeRenderSource = 'none';
let activeRenderSourceStatus = 'none';
let activeRenderSourceBadge = VEHICLE_BADGE_LABELS.none;
let activeVehicleSessionEpoch = -1;
let renderModelCache = { nowPerf: NaN, source: 'none', status: 'none', trains: [] };
let vehiclePollAttempted = false;
let onRenderSourceChangedHook = null;

// Explicit development-only vehicle/estimate diagnostic mode (off by default; ?vehicleDiag=1)
let vehicleDiagEnabled = false;
let vehicleDiagnostics = null;
let vehicleDiagManualPairs = new Map();
let vehicleDiagRealTrains = [];
let vehicleDiagEstimateTrains = [];
let vehicleDiagLastAccepted = null;
let vehicleDiagLastSeqKey = null;
let vehicleDiagLastSessionId = null;
let vehicleDiagLastComputeKey = '';
let vehicleDiagLastUiPerf = 0;
let vehicleDiagLastResourcePerf = 0;
let vehicleDiagLastResourceRenderMs = null;
let vehicleDiagPairSignature = '';
let vehicleDiagPairLines = [];
let vehicleDiagRealCenters = new Map();
let vehicleDiagEstimateCenters = new Map();
let vehicleDiagOverlayReason = 'no_snapshot';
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

function getVehicleRouteInfo(routeIdRaw) {
  const norm = normalizeRouteId(routeIdRaw);
  if (!norm || routeIdCollisions.has(norm)) return { route: null, rIdx: -1 };
  const rt = routeByIdNormalized.get(norm) || null;
  if (!rt) return { route: null, rIdx: -1 };
  const rIdx = routeIdxById.get(norm) ?? routeIdxById.get(`#norm:${norm}`) ?? overlay?.routes?.indexOf(rt) ?? -1;
  return { route: rt, rIdx };
}

function getRouteTiming(rt) {
  return getRouteTimingCore(rt, liveSnapshot);
}

function getThroughDwellMs(fromRt, link) {
  return getThroughDwellMsCore(fromRt, link, liveSnapshot);
}

// Exact MTR4 travel time (ms) from stop startIdx to stop endIdx (including intermediate stop dwells)
function getRouteSpanTimeMs(rt, startIdx = 0, endIdx = null) {
  return getRouteSpanTimeMsCore(rt, startIdx, endIdx, liveSnapshot);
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
  currentTileZoom = pickHystereticZoomLevel(scale, {
    zoomMin: manifest.zoomMin,
    zoomMax: manifest.zoomMax,
    current: currentTileZoom,
  });
  return currentTileZoom;
}

function isRecentFallbackEntry(entry) {
  return Number.isFinite(entry?.fallbackLastFrame) && tileRenderFrame - entry.fallbackLastFrame <= 1;
}

function evictOldTiles() {
  const maxTiles = getMaxCacheTiles();
  if (tileCache.size <= maxTiles) return;
  const entries = Array.from(tileCache.entries()).sort((a, b) => {
    // Eviction priority (lowest first): ordinary ready tiles -> recently used
    // fallback tiles -> in-flight loads. Once a new target tile is ready the
    // old fallback stops being touched and returns to ordinary LRU eviction.
    const aLoad = a[1].state === 'loading' ? 2 : (isRecentFallbackEntry(a[1]) ? 1 : 0);
    const bLoad = b[1].state === 'loading' ? 2 : (isRecentFallbackEntry(b[1]) ? 1 : 0);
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

function noteViewportInteraction(now = performance.now()) {
  lastViewportInputPerf = now;
  if (viewportSettleTimer) {
    clearTimeout(viewportSettleTimer);
    viewportSettleTimer = 0;
  }
  // While a pointer is captured, endPointer schedules the single settle render;
  // avoiding a timer per move also prevents extra renders on slow devices.
  if (typeof pointers !== 'undefined' && pointers.size > 0) return;
  viewportSettleTimer = setTimeout(() => {
    viewportSettleTimer = 0;
    if (!document.hidden && (!view3d || !view3d.active)) scheduleRender();
  }, VIEWPORT_SETTLE_MS + 10);
}

function isViewportInteracting(now = performance.now()) {
  // Keep suppressing while a pointer is captured even if frames/pointermove
  // events are slow on a software-rendered or low-end device.
  if (typeof pointers !== 'undefined' && pointers.size > 0) return true;
  return now - lastViewportInputPerf < VIEWPORT_SETTLE_MS;
}

function showUpdateBanner() {
  if (!updateBannerEl) return;
  updateBannerTextEl.textContent = '新しいバージョンの地図データが公開されました。ページを更新してください。';
  updateBannerEl.classList.remove('hidden');
}

function fetchManifestForCheck() {
  return fetch('/manifest.json', { cache: 'no-cache' }).then(async (res) => {
    if (res.status === 401) {
      location.href = '/auth/login';
      throw new Error('Unauthorized');
    }
    if (!res.ok) throw new Error(`manifest HTTP ${res.status}`);
    return await res.json();
  });
}

function reportVersionedDataNotFound(url) {
  if (!manifestUpdateChecker) return Promise.resolve('legacy_missing');
  return manifestUpdateChecker.reportVersionedNotFound(url).catch(() => 'check_failed');
}

if (btnUpdateReload) {
  btnUpdateReload.addEventListener('click', () => {
    btnUpdateReload.disabled = true;
    location.reload();
  });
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
  // During active drag/zoom, render cached tiles/parent fallback only; the settle
  // timer triggers one render that fetches the final visible tiles only.
  if (isViewportInteracting(now)) return null;

  const abort = new AbortController();
  entry = { state: 'loading', bmp: null, ts: now, retryAt: 0, abort };
  tileCache.set(key, entry);
  evictOldTiles();

  const url = dataUrls
    ? dataUrls.tile(z, tx, ty, tileExt)
    : `/tiles/${z}/${tx}/${ty}.${tileExt}?v=${tileVer}`;
  fetch(url, { signal: abort.signal })
    .then((res) => {
      if (res.status === 401) { location.href = '/auth/login'; throw new Error('Unauthorized'); }
      if (res.status === 404) {
        const err = new Error('HTTP 404');
        err.status = 404;
        throw err;
      }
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
    .catch((err) => {
      if (tileCache.get(key) === entry) {
        entry.abort = null;
        if (err?.status === 404) {
          // Missing tile: remember the negative result for this cache entry instead
          // of retrying a 404 every 15 seconds while it stays visible. For versioned
          // URLs, re-check manifest once to distinguish old-generation pruning from a
          // normally missing object and prompt a manual page update.
          entry.state = 'missing';
          entry.retryAt = Infinity;
          if (dataUrls?.hasVersioning) {
            reportVersionedDataNotFound(url).then((kind) => {
              if (kind === 'stale' && tileCache.get(key) === entry) entry.state = 'stale';
            });
          }
          return;
        }
        entry.state = 'err';
        entry.retryAt = performance.now() + 15_000;
        scheduleTileRetry();
      }
    });
  return entry;
}

function markFallbackUsed(entry, now) {
  if (!entry) return;
  entry.ts = now;
  entry.fallbackLastFrame = tileRenderFrame;
}

function drawParentFallback(z, tx, ty, sx, sy, sizePx) {
  if (!manifest) return false;
  const now = performance.now();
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
      markFallbackUsed(pe, now);
      return true;
    }
    pz++;
    ptx = Math.floor(ptx / 2);
    pty = Math.floor(pty / 2);
  }
  return false;
}

/**
 * Zoom-out fallback: draw cached finer-level descendant tiles into their exact
 * world quadrants, recursively filling deeper levels where needed.
 */
function drawChildFallback(z, tx, ty, sx, sy, sizePx) {
  if (!manifest || z <= manifest.zoomMin) return false;
  const childZ = z - 1;
  const childSet = tileSets.get(childZ);
  if (!childSet) return false;
  const childSize = sizePx * 0.5;
  const now = performance.now();
  let drew = false;
  for (let dx = 0; dx < 2; dx++) {
    for (let dy = 0; dy < 2; dy++) {
      const cx = tx * 2 + dx;
      const cy = ty * 2 + dy;
      if (!childSet.has(`${cx},${cy}`)) continue;
      const ce = tileCache.get(`${childZ}/${cx}/${cy}`);
      const csx = sx + dx * childSize;
      const csy = sy + dy * childSize;
      if (ce && ce.state === 'ready' && ce.bmp) {
        ctx.drawImage(ce.bmp, csx, csy, childSize + 0.5, childSize + 0.5);
        markFallbackUsed(ce, now);
        drew = true;
      } else if (childZ > manifest.zoomMin) {
        if (drawChildFallback(childZ, cx, cy, csx, csy, childSize)) drew = true;
      }
    }
  }
  return drew;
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

  // Precompute routeId lookup & baseline Overlay metadata (L-02 & L-09).
  // Physical train paths are loaded asynchronously from `/data/network.json` via `applyNetworkPayload()`
  // so initial static map rendering is never blocked and raw Network JSON is never retained in memory.
  routeById.clear();
  routeByIdNormalized.clear();
  routeIdxById.clear();
  routeIdCollisions.clear();
  for (const rt of (overlay.routes || [])) {
    if (!rt.id) continue;
    const stops = rt.stops || [];
    if (stops.length < 2) continue;

    // Build static non-null station hex IDs & platform names for L-03 / L-08 static-vs-live verification
    const ovStationHexIds = [];
    const ovPlatformNames = [];
    for (let k = 0; k < stops.length; k++) {
      const sid = stops[k].sid;
      if (sid != null && mtrStations[sid]?.hexId) {
        ovStationHexIds.push(mtrStations[sid].hexId);
        ovPlatformNames.push(String(stops[k].pf || ''));
      }
    }

    const pts = rt.pts || [];
    if (pts.length >= 2) {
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
    }

    rt._netTrack = null;
    rt._trackState = 'pending';
    rt._trackReason = '';
    rt._hopResolved = null;
    rt._hopSegments = null;
    rt._profileCache = null;
    rt._stationHexIds = ovStationHexIds;
    rt._platformNames = ovPlatformNames;
    rt._pathSource = 'overlay';
    rt._title = routeTitleAndSub(rt).title;
    routeById.set(rt.id, rt);
    const normId = normalizeRouteId(rt.id);
    if (normId) {
      if (routeByIdNormalized.has(normId) && routeByIdNormalized.get(normId) !== rt) {
        routeIdCollisions.add(normId);
        console.warn(`[rail-map] Route ID normalization collision: ${normId}`);
      } else {
        routeByIdNormalized.set(normId, rt);
      }
    }
  }

  // Build same-train through-service / service-type change (種別変更) lookup maps
  throughOutByRouteIdx.clear();
  throughInByRouteIdx.clear();
  (overlay.routes || []).forEach((rt, idx) => {
    if (rt.id) {
      routeIdxById.set(rt.id, idx);
      const normId = normalizeRouteId(rt.id);
      if (normId && !routeIdxById.has(`#norm:${normId}`)) routeIdxById.set(`#norm:${normId}`, idx);
    }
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
  if (!liveSnapshot || !liveSnapshot.ok || !Number.isFinite(liveBaseOffsetMs)) return Infinity;
  return liveBaseOffsetMs + Math.max(0, nowPerf - liveFetchedPerf);
}

function isLiveFresh(nowPerf = performance.now()) {
  return Boolean(liveSnapshot?.ok) && getLiveAgeMs(nowPerf) <= LIVE_STALE_MS;
}

/**
 * Apply parsed `/data/network.json` to `routeById` and immediately drop all temporary maps & raw JSON (L-02, L-03, L-09).
 * When Network is ready, individual routes that are missing, misaligned with Overlay, or fully unresolved
 * NEVER fall back silently to Overlay geometry.
 */
function applyNetworkPayload(parsedNet) {
  const netEdgeById = new Map();
  const netPlatformById = new Map();
  const netRouteById = new Map();
  for (const e of parsedNet.edges) netEdgeById.set(e.id, e);
  for (const p of (parsedNet.platforms || [])) netPlatformById.set(p.id, p);
  for (const nr of parsedNet.routes) netRouteById.set(nr.id, nr);

  let readyCount = 0;
  let partialCount = 0;
  let unmappedCount = 0;

  for (const rt of routeById.values()) {
    const netRt = netRouteById.get(rt.id);
    if (!netRt) {
      rt._netTrack = null;
      rt._trackState = 'missing_in_network';
      rt._trackReason = 'route_not_found_in_network';
      rt._pathSource = 'none';
      unmappedCount++;
      continue;
    }

    const align = validateOverlayNetworkRouteAlignment(rt, netRt, mtrStations, netPlatformById);
    if (!align.ok) {
      rt._netTrack = null;
      rt._trackState = 'overlay_mismatch';
      rt._trackReason = align.reason;
      rt._pathSource = 'none';
      unmappedCount++;
      console.warn(`[rail-map] Network/Overlay mismatch on route ${rt.id} (${rt.name}): ${align.reason}`);
      continue;
    }

    const track = buildRouteTrackFromNetwork(netRt, netEdgeById, netPlatformById);
    if (!track || !track.anyResolved) {
      rt._netTrack = null;
      rt._trackState = 'all_unresolved';
      rt._trackReason = 'all_hops_unresolved';
      rt._pathSource = 'none';
      unmappedCount++;
      continue;
    }

    rt._netTrack = track;
    rt._trackState = track.allResolved ? 'ready' : 'partial';
    rt._trackReason = track.allResolved ? 'ok' : 'partial_unresolved';
    rt._hopResolved = track.hopResolved;
    rt._hopSegments = track.hopSegments;
    rt._profileCache = new Array(track.nHops).fill(null);
    rt._stationHexIds = track.stationHexIds;
    rt._platformNames = track.platformNames;
    rt._pathSource = 'network';
    // Release legacy overlay arc tables on network-backed routes to minimize retained RAM (L-09)
    rt._fullPts = null;
    rt._fullCum = null;
    rt._fullYs = null;
    rt._stopDists = null;

    if (track.allResolved) readyCount++;
    else partialCount++;
  }

  networkLoadState = 'ready';
  if (unmappedCount > 0 || partialCount > 0) {
    console.info(`[rail-map] Network tracks ready: full=${readyCount}, partial=${partialCount}, unmapped=${unmappedCount}`);
  }
  if (liveSnapshot?.ok) {
    precomputeLiveSchedule(liveSnapshot);
    scheduleRender();
    ensureLiveAnimLoop();
  }
}

/**
 * Deduplicated, non-blocking `/data/network.json` loader with strict L-02 error classification & bounded retry.
 */
function loadNetworkTracksAsync() {
  if (networkLoadState === 'ready' || networkLoadState === 'unavailable_legacy' || networkLoadState === 'invalid_schema') {
    return Promise.resolve(networkLoadState);
  }
  if (networkLoadPromise) return networkLoadPromise;

  networkLoadState = 'loading';
  networkLoadPromise = fetch(dataUrls ? dataUrls.network() : '/data/network.json')
    .then(async (res) => {
      if (res.status === 401) {
        location.href = '/auth/login';
        return 'auth_redirect';
      }
      if (res.status === 404) {
        // Explicit legacy deployment without network.json -> permit legacy Overlay fallback (L-02)
        networkLoadState = 'unavailable_legacy';
        for (const rt of routeById.values()) {
          rt._trackState = rt._fullPts?.length >= 2 ? 'legacy_overlay' : 'all_unresolved';
          rt._hopResolved = new Array(Math.max(0, (rt.stops?.length || 1) - 1)).fill(true);
        }
        if (liveSnapshot?.ok) {
          precomputeLiveSchedule(liveSnapshot);
          scheduleRender();
          ensureLiveAnimLoop();
        }
        return networkLoadState;
      }
      if (!res.ok) {
        throw new Error(`HTTP ${res.status}`);
      }
      let parsed;
      try {
        parsed = await res.json();
      } catch (err) {
        networkLoadState = 'invalid_schema';
        console.error('[rail-map] Invalid JSON in /data/network.json:', err);
        return networkLoadState;
      }
      if (!parsed || parsed.schemaVersion !== 1 || !Array.isArray(parsed.edges) || !Array.isArray(parsed.routes)) {
        networkLoadState = 'invalid_schema';
        console.error('[rail-map] Unsupported or malformed /data/network.json schemaVersion:', parsed?.schemaVersion);
        return networkLoadState;
      }
      applyNetworkPayload(parsed);
      return networkLoadState;
    })
    .catch((err) => {
      // Transient fetch/5xx error: do NOT fall back to Overlay; retry safely with bounded backoff (L-02)
      networkLoadState = 'fetch_error';
      console.warn('[rail-map] Failed to load /data/network.json (will retry):', err);
      if (networkRetryCount < 3) {
        networkRetryCount++;
        const delayMs = 3000 * networkRetryCount;
        if (networkRetryTimer) clearTimeout(networkRetryTimer);
        networkRetryTimer = setTimeout(() => {
          networkRetryTimer = 0;
          loadNetworkTracksAsync();
        }, delayMs);
      }
      return networkLoadState;
    })
    .finally(() => {
      networkLoadPromise = null;
    });
  return networkLoadPromise;
}

function precomputeLiveSchedule(snapshot) {
  prepareLiveSchedules(snapshot, routeById);
  if (!snapshot || !snapshot.routes) return;
  for (const [rid, rLive] of Object.entries(snapshot.routes)) {
    if (rLive._incompatible) continue;
    const rt = routeById.get(rid);
    if (!rt || !rt._hopSegments) continue;
    const durs = rLive.durations || [];
    const nHops = rLive._nHops || 0;
    const accel = Number(rt.accel || 1.0);
    const decel = Number(rt.decel || 1.3);
    const cache = rt._profileCache || (rt._profileCache = new Array(nHops).fill(null));
    const profiles = new Array(nHops);
    for (let k = 0; k < nHops; k++) {
      const segs = rt._hopSegments[k];
      const durMs = Math.max(1, Number(durs[k] || 0));
      if (Array.isArray(segs) && segs.length > 0) {
        // Reuse cached piecewise profile when hop duration is unchanged across live refreshes (L-09)
        const cached = cache[k];
        if (cached && cached.durMs === durMs) {
          profiles[k] = cached.profile;
        } else {
          const prof = buildPiecewiseKinematicsProfile(segs, durMs / 1000, accel, decel);
          cache[k] = { durMs, profile: prof };
          profiles[k] = prof;
        }
      } else {
        profiles[k] = null;
      }
    }
    rLive._hopProfiles = profiles;
  }
}

function computeLiveTrains(nowPerf = performance.now(), opts = {}) {
  const skipSmoother = Boolean(opts.skipSmoother);
  const skipFollow = Boolean(opts.skipFollow);
  const serverTimeMs = Number.isFinite(opts.serverTimeMs) ? Number(opts.serverTimeMs) : null;
  if (!isLiveFresh(nowPerf) || !liveSnapshot.routes) {
    if (!skipSmoother) trainVisualSmoother.clear();
    return [];
  }
  // Never draw estimated trains while Network is still loading, errored, or invalid (L-02 & L-09)
  if (networkLoadState !== 'ready' && networkLoadState !== 'unavailable_legacy') {
    if (!skipSmoother) trainVisualSmoother.clear();
    return [];
  }

  const dtSinceFetch = serverTimeMs !== null
    ? (serverTimeMs - liveSnapshot.serverTime)
    : (liveBaseOffsetMs + Math.max(0, nowPerf - liveFetchedPerf));
  const staged = [];
  if (!skipSmoother) trainVisualSmoother.beginFrame();

  for (const [rid, rLive] of Object.entries(liveSnapshot.routes)) {
    if (rLive._incompatible) continue;
    const rt = routeById.get(rid);
    if (!rt) continue;
    const useNetwork = networkLoadState === 'ready';
    const track = useNetwork ? rt._netTrack : null;
    if (useNetwork) {
      if (!track || (rt._trackState !== 'ready' && rt._trackState !== 'partial')) continue;
    } else if (!rt._fullPts || rt._fullPts.length < 2) {
      continue;
    }

    const stops = rt.stops;
    const durs = rLive.durations || [];
    const dwells = rLive.dwells || [];
    const nHops = rLive._nHops || 0;
    if (nHops <= 0) continue;

    const totalDur = rLive._totalDur ?? 0;
    const dwell0 = rLive._dwell0 ?? (dwells[0] || 0);
    const carsN = Math.max(1, Number(rt.cars || 4));
    const carLen = Math.max(4, Number(rt.carLen || 20));
    const accel = Number(rt.accel || 1.0);
    const decel = Number(rt.decel || 1.3);
    const destName = (stops[stops.length - 1]?.name || '').split('|')[0];
    const stopArrOff = rLive._stopArrOff || new Float64Array(stops.length);
    const stopDepOff = rLive._stopDepOff || new Float64Array(stops.length);
    const hopProfiles = rLive._hopProfiles || null;

    // Collect active departures on this route first so same-second duplicates are reliably detected (L-06)
    const activeDeps = [];
    const depGroups = rLive.departures || [];
    for (let gi = 0; gi < depGroups.length; gi++) {
      const grp = depGroups[gi];
      const dev = grp.dev || 0;
      for (const rel of (grp.rels || [])) {
        const elapsed = dtSinceFetch - (rel + dev);
        if (elapsed < -dwell0 || elapsed > totalDur) continue;
        activeDeps.push({ rel, dev, elapsed });
      }
    }
    if (activeDeps.length === 0) continue;

    const uidInfos = assignFrameTrainUids(rid, liveSnapshot.serverTime, activeDeps);

    for (let di = 0; di < activeDeps.length; di++) {
      const { rel, dev, elapsed } = activeDeps[di];
      const { uid, ambiguous: uidAmbiguous, uidSource } = uidInfos[di];

      let rawCenterDist = 0;
      let runId = 0;
      let runMax = useNetwork ? 0 : rt._totalArc;
      let standaloneStopIdx = -1;
      let stopped = false;
      let speedKmh = 0;
      let phase = 'stopped';
      let curStopIdx = 0;
      let hopFrac = 0;
      let atStopName = '';
      let nextStopName = (stops[1]?.name || '').split('|')[0];
      let etaSec = 0;
      let skipUnresolvedHop = false;

      if (elapsed < 0) {
        stopped = true;
        curStopIdx = 0;
        atStopName = (stops[0].name || '').split('|')[0];
        etaSec = Math.max(0, Math.round(-elapsed / 1000));
        if (useNetwork) {
          const st0 = track.stops[0];
          if (!st0 || st0.missing) {
            skipUnresolvedHop = true;
          } else if (st0.runId >= 0) {
            runId = st0.runId;
            rawCenterDist = st0.runDist;
            runMax = track.runs[runId].totalArc;
          } else {
            standaloneStopIdx = 0;
          }
        } else {
          rawCenterDist = rt._stopDists[0];
        }
      } else {
        let rem = elapsed;
        for (let k = 0; k < nHops; k++) {
          const hopDur = Math.max(1, durs[k]);
          if (rem < hopDur) {
            if (useNetwork) {
              const netHop = track.hops[k];
              if (!netHop || !netHop.resolved) {
                skipUnresolvedHop = true;
                break;
              }
              const hopDist = netHop.length;
              const prof = hopProfiles?.[k];
              const kin = prof
                ? evalPiecewiseKinematics(prof, rem / 1000)
                : evalTrapezoidKinematics(hopDist, hopDur / 1000, accel, decel, rem / 1000);
              runId = netHop.runId;
              runMax = track.runs[runId].totalArc;
              rawCenterDist = netHop.runStartDist + kin.dist;
              speedKmh = Math.round(kin.speedMps * 3.6);
              phase = kin.phase;
              stopped = false;
              curStopIdx = k;
              hopFrac = hopDist > 1e-4 ? Math.max(0, Math.min(1, kin.dist / hopDist)) : (rem / hopDur);
              nextStopName = (stops[k + 1]?.name || '').split('|')[0];
              etaSec = Math.max(0, Math.round((hopDur - rem) / 1000));
            } else {
              const d0 = rt._stopDists[k];
              const d1 = rt._stopDists[k + 1];
              const hopDist = Math.max(0, d1 - d0);
              const kin = evalTrapezoidKinematics(hopDist, hopDur / 1000, accel, decel, rem / 1000);
              rawCenterDist = d0 + kin.dist;
              speedKmh = Math.round(kin.speedMps * 3.6);
              phase = kin.phase;
              stopped = false;
              curStopIdx = k;
              hopFrac = hopDist > 1e-4 ? Math.max(0, Math.min(1, kin.dist / hopDist)) : (rem / hopDur);
              nextStopName = (stops[k + 1]?.name || '').split('|')[0];
              etaSec = Math.max(0, Math.round((hopDur - rem) / 1000));
            }
            break;
          }
          rem -= hopDur;
          const dw = dwells[k + 1] || 0;
          if (rem <= dw || k === nHops - 1) {
            stopped = true;
            curStopIdx = k + 1;
            atStopName = (stops[k + 1]?.name || '').split('|')[0];
            nextStopName = (stops[k + 2]?.name || '終点').split('|')[0];
            etaSec = Math.max(0, Math.round((dw - rem) / 1000));
            if (useNetwork) {
              const stNext = track.stops[k + 1];
              if (!stNext || stNext.missing) {
                skipUnresolvedHop = true;
              } else if (stNext.runId >= 0) {
                runId = stNext.runId;
                rawCenterDist = stNext.runDist;
                runMax = track.runs[runId].totalArc;
              } else {
                standaloneStopIdx = k + 1;
              }
            } else {
              rawCenterDist = rt._stopDists[k + 1];
            }
            break;
          }
          rem -= dw;
        }
      }

      if (skipUnresolvedHop) continue;

      const renderedDist = standaloneStopIdx >= 0 || skipSmoother
        ? rawCenterDist
        : trainVisualSmoother.step(uid, rawCenterDist, nowPerf, runMax, {
            runId,
            disableSmoothing: uidAmbiguous,
          });

      staged.push({
        uid,
        uidAmbiguous,
        uidSource,
        routeId: rid,
        rt,
        useNetwork,
        track,
        runId,
        standaloneStopIdx,
        rawDist: rawCenterDist,
        renderedDist,
        rawState: { rawCenterDist, stopped, speedKmh, phase, curStopIdx, hopFrac, atStopName, nextStopName, etaSec },
        durs,
        dwells,
        nHops,
        hopProfiles,
        carsN,
        carLen,
        destName,
        elapsed,
        stopArrOff,
        stopDepOff,
        dev,
        rel,
        dwell0,
        totalDur,
        routeLive: rLive,
      });
    }
  }

  // L-07: Prevent smoothing from inverting train order within the same (routeId, runId)
  if (!skipSmoother) {
    trainVisualSmoother.enforceSameRouteOrdering(staged.filter((s) => s.standaloneStopIdx < 0));
  }

  const out = [];
  for (let i = 0; i < staged.length; i++) {
    const s = staged[i];
    const rt = s.rt;
    let headPos;
    let carSegs;

    if (s.useNetwork) {
      const sampled = s.standaloneStopIdx >= 0
        ? sampleStoppedTrainOnNetworkTrack(s.track, s.standaloneStopIdx, s.carsN, s.carLen)
        : sampleTrainOnNetworkTrack(s.track, s.runId, s.renderedDist, s.carsN, s.carLen);
      if (!sampled) continue;
      headPos = sampled.headPos;
      carSegs = sampled.carSegs.map((seg, ci) => ({ ...seg, index: ci }));
    } else {
      headPos = sampleRouteAtDist(rt, s.renderedDist);
      carSegs = [];
      const gap = Math.min(1.1, s.carLen * 0.12);
      const totalTrainLen = s.carsN * s.carLen;
      const frontMost = s.renderedDist + totalTrainLen * 0.5;
      for (let ci = 0; ci < s.carsN; ci++) {
        const dFront = Math.max(0, Math.min(rt._totalArc, frontMost - ci * s.carLen));
        const dBack = Math.max(0, Math.min(rt._totalArc, frontMost - ci * s.carLen - (s.carLen - gap)));
        const pF = sampleRouteAtDist(rt, dFront);
        const pB = sampleRouteAtDist(rt, dBack);
        carSegs.push({ index: ci, x1: pF.x, y1: pF.y, z1: pF.z, x2: pB.x, y2: pB.y, z2: pB.z });
      }
    }

    const synced = s.standaloneStopIdx >= 0
      ? { ...s.rawState, telemetryEstimated: true }
      : deriveTrainStateAtDist(rt, s.renderedDist, s.rawState, s.durs, s.dwells, s.nHops, {
          track: s.track,
          runId: s.runId,
          hopProfiles: s.hopProfiles,
        });

    out.push({
      source: 'estimate',
      uid: s.uid,
      uidAmbiguous: s.uidAmbiguous,
      uidSource: s.uidSource,
      routeId: s.routeId,
      route: rt,
      color: rt.color || '#38bdf8',
      name: rt._title || rt.name,
      destName: s.destName,
      cars: s.carsN,
      carLen: s.carLen,
      carSegs,
      x: headPos.x, y: headPos.y, z: headPos.z, angle: headPos.angle,
      stopped: synced.stopped,
      speedKmh: synced.speedKmh,
      phase: synced.phase,
      curStopIdx: synced.curStopIdx,
      hopFrac: synced.hopFrac,
      telemetryEstimated: synced.telemetryEstimated,
      elapsed: s.elapsed,
      stopArrOff: s.stopArrOff,
      stopDepOff: s.stopDepOff,
      atStopName: synced.atStopName,
      nextStopName: synced.nextStopName,
      etaSec: synced.etaSec,
      devSec: Math.round(s.dev / 1000),
      // Non-UI metadata for Phase 7 hybrid predictions/diagnostics (does not change existing rendering).
      runId: s.runId,
      standaloneStopIdx: s.standaloneStopIdx,
      rawDist: s.rawDist,
      renderedDist: s.renderedDist,
      track: s.track,
      rawState: s.rawState,
      durs: s.durs,
      dwells: s.dwells,
      nHops: s.nHops,
      hopProfiles: s.hopProfiles,
      relay: s.rel,
      dev: s.dev,
      useNetwork: s.useNetwork,
      baselineDescriptor: {
        routeId: s.routeId,
        rt,
        routeLive: s.routeLive,
        track: s.track,
        useNetwork: s.useNetwork,
        durs: s.durs,
        dwells: s.dwells,
        nHops: s.nHops,
        dwell0: s.dwell0,
        totalDur: s.totalDur,
        rel: s.rel,
        dev: s.dev,
        serverTimeMs: liveSnapshot.serverTime,
        hopProfiles: s.hopProfiles,
        carsN: s.carsN,
        carLen: s.carLen,
      },
    });
  }

  // Release camera follow safely if the followed train became an ambiguous duplicate (L-06)
  if (!skipFollow && !skipSmoother && followTrainUid) {
    const followed = out.find((t) => t.uid === followTrainUid);
    if (followed && followed.uidAmbiguous) {
      setFollowTrain(null);
    }
  }

  if (!skipSmoother) trainVisualSmoother.endFrame();
  return out;
}

function getLiveUpstreamNowMs(nowPerf = performance.now()) {
  if (!liveSnapshot?.ok || !Number.isFinite(liveBaseOffsetMs)) return null;
  return liveSnapshot.serverTime + liveBaseOffsetMs + Math.max(0, nowPerf - liveFetchedPerf);
}

function materializeHybridTrain(model, track) {
  const desc = track.baselineDescriptor || model.baselineDescriptor || null;
  const trackData = desc?.track || model.track || null;
  const runId = track.runId;
  const sRender = track.renderState?.s ?? track.s;
  let sampled = null;
  if (trackData && trackData.runs?.[runId]) {
    sampled = sampleTrainOnNetworkTrack(trackData, runId, sRender, model.cars, model.carLen);
  }
  if (!sampled) return model; // safe fallback to baseline estimate if geometry cannot be resolved
  const rawState = {
    ...(model.rawState || {}),
    ...(track.rawState || {}),
    rawCenterDist: sRender,
    stopped: track.stopped,
    speedKmh: Math.max(0, Math.round(track.v * 3.6)),
  };
  let synced = rawState;
  if (desc?.rt && desc.track) {
    synced = deriveTrainStateAtDist(desc.rt, sRender, rawState, desc.durs, desc.dwells, desc.nHops, {
      track: desc.track, runId, hopProfiles: desc.hopProfiles,
    });
  }
  return {
    ...model,
    source: 'estimate',
    hybrid: true,
    hybridStatus: track.status,
    hybridCorrected: track.status === 'observation_corrected',
    hybridObservationAgeMs: track.observationAgeMs,
    speedKmh: Math.max(0, Math.round(track.v * 3.6)),
    stopped: Boolean(track.stopped),
    phase: track.stopped ? 'stopped' : (synced?.phase || track.phase || 'cruise'),
    curStopIdx: synced?.curStopIdx ?? model.curStopIdx,
    hopFrac: synced?.hopFrac ?? model.hopFrac,
    telemetryEstimated: true,
    atStopName: synced?.atStopName || track.rawState?.atStopName || model.atStopName || '',
    nextStopName: synced?.nextStopName || track.rawState?.nextStopName || model.nextStopName || '',
    etaSec: synced?.etaSec ?? model.etaSec ?? null,
    rawDist: track.s,
    renderedDist: sRender,
    x: sampled.headPos.x, y: sampled.headPos.y, z: sampled.headPos.z, angle: sampled.headPos.angle,
    carSegs: sampled.carSegs.map((seg, ci) => ({ ...seg, index: ci })),
  };
}

function computeHybridTrains(nowPerf = performance.now()) {
  if (!hybridEngine) return [];
  if (!liveSnapshot?.ok || !isLiveFresh(nowPerf)) return [];
  if (networkLoadState !== 'ready' && networkLoadState !== 'unavailable_legacy') return [];
  const baseline = computeLiveTrains(nowPerf, { skipSmoother: true, skipFollow: true });
  const upstreamNowMs = getLiveUpstreamNowMs(nowPerf);
  if (!Number.isFinite(upstreamNowMs)) return baseline;
  const prediction = hybridEngine.predict(nowPerf, { upstreamNowMs });
  hybridLastSummary = prediction.summary;
  const correctedByUid = new Map();
  for (const tr of prediction.tracks) {
    if (tr.baselineUid && !correctedByUid.has(tr.baselineUid)) correctedByUid.set(tr.baselineUid, tr);
  }
  return baseline.map((model) => {
    const tr = correctedByUid.get(model.uid);
    return tr ? materializeHybridTrain(model, tr) : model;
  });
}

function handleHybridLive(data, meta = {}) {
  if (!data || typeof data !== 'object') return;
  const nowPerf = performance.now();
  const clientNowMs = Date.now();
  const rttMs = Number.isFinite(meta.rttMs) ? Math.max(0, meta.rttMs) : 0;
  const serverNowHeaderMs = Number.isFinite(meta.serverNowHeaderMs) ? meta.serverNowHeaderMs : 0;
  applyLiveSnapshotData(data, { clientNowMs, serverNowHeaderMs, rttMs, nowPerf });
}

function handleHybridVehicles(snapshot, meta = {}) {
  if (!hybridEngine) return;
  const nowPerf = performance.now();
  const localElapsed = Number.isFinite(meta.receivedPerf) ? Math.max(0, nowPerf - meta.receivedPerf) : 0;
  let ageUpperMs;
  if (meta.source === 'sse') {
    const eventAge = Number(meta.ageUpperMs);
    const allowance = Number(meta.deliveryAllowanceMs);
    // SSE must provide an explicit conservative delivery allowance (server margin +
    // measured connection latency); otherwise fail closed.
    ageUpperMs = Number.isFinite(eventAge) && Number.isFinite(allowance) && allowance >= 0
      ? eventAge + allowance + localElapsed : Infinity;
  } else {
    const ageHeader = Number(meta.ageHeaderMs);
    const rtt = Number(meta.rttMs);
    ageUpperMs = Number.isFinite(ageHeader) && Number.isFinite(rtt)
      ? ageHeader + Math.max(0, rtt) + localElapsed : NaN;
  }
  const capturedAt = snapshot?.capturedAt;
  let baselineAtObservation = [];
  if (Number.isSafeInteger(capturedAt)) {
    try {
      baselineAtObservation = computeLiveTrains(nowPerf, {
        serverTimeMs: capturedAt, skipSmoother: true, skipFollow: true,
      });
    } catch { baselineAtObservation = []; }
  }
  let visibility = null;
  if (meta.visibility && typeof meta.visibility === 'object') {
    const v = meta.visibility;
    let remainingMs = null;
    if (Number.isFinite(v.validForMs)) {
      remainingMs = v.validForMs;
    } else if (Number.isFinite(v.validUntilMs)) {
      const emittedAt = Number.isFinite(meta.emittedAtMs) ? meta.emittedAtMs : Date.now();
      remainingMs = v.validUntilMs - emittedAt;
    }
    if (remainingMs !== null) {
      // Conservatively subtract delivery/transport delay so the client never outlives
      // the origin allowlist validity window.
      const transportDeduction = meta.source === 'sse'
        ? Math.max(0, Number(meta.deliveryAllowanceMs) || 0)
        : Math.max(0, Number(meta.rttMs) || 0);
      const validUntilPerf = nowPerf + Math.max(0, remainingMs - transportDeduction - localElapsed);
      visibility = { generation: v.generation ?? hybridVisibility.generation, validUntilPerf };
      hybridVisibility = visibility;
    }
  }
  const result = hybridEngine.ingestSnapshot(snapshot, {
    nowPerf,
    ageUpperMs,
    baselineAtObservation,
    visibility: visibility || undefined,
    routeTracks: undefined,
  });
  hybridLastIngest = result;
  if (!result.accepted) return;
  const renderNow = performance.now();
  liveTrainsCache = getRenderableTrains(renderNow);
  updateLiveBadge(renderNow, liveTrainsCache);
  scheduleRender();
  ensureLiveAnimLoop();
}

function initHybridMode() {
  if (hybridEngine) return;
  hybridEngine = new HybridTrainEngine({
    routeTrackProvider: (rid) => routeById.get(rid)?._netTrack || null,
    nowPerf: () => performance.now(),
  });
  hybridTransport = new HybridStreamTransport({
    urls: { stream: '/api/stream', live: '/api/live', vehicles: '/api/vehicles' },
    fetchImpl: (url, init) => fetch(url, init),
    onEvent: (ev) => {
      if (!ev) return;
      if (ev.type === 'status') {
        hybridTransportStatus = ev.data || null;
      } else if (ev.type === 'error') {
        hybridTransportError = ev.data || { code: 'STREAM_ERROR' };
        const code = ev.data?.code;
        if (ev.data?.scope === 'vehicles' && ['VEHICLES_VISIBILITY_UNAVAILABLE', 'VEHICLES_VISIBILITY_CHANGED', 'VEHICLES_VISIBILITY_EXPIRED', 'VEHICLES_CONFIG_ERROR'].includes(code)) {
          hybridEngine?.invalidateVisibility(code);
          hybridLastSummary = { confirmed: 0, corrected: 0, lost: 0, expired: 0, excluded: 0 };
          const nowPerf = performance.now();
          liveTrainsCache = getRenderableTrains(nowPerf);
          updateLiveBadge(nowPerf, liveTrainsCache);
          scheduleRender();
        }
      } else if (ev.type === 'invalidate') {
        hybridEngine?.invalidateVisibility(ev.data?.reason || 'server_invalidate');
        hybridLastSummary = { confirmed: 0, corrected: 0, lost: 0, expired: 0, excluded: 0 };
        const nowPerf = performance.now();
        liveTrainsCache = getRenderableTrains(nowPerf);
        updateLiveBadge(nowPerf, liveTrainsCache);
        scheduleRender();
      }
    },
    onLive: (data, meta) => handleHybridLive(data, meta),
    onVehicles: (snapshot, meta) => handleHybridVehicles(snapshot, meta),
    onAuthExpired: () => {
      hybridEngine?.markAuthExpired('stream_auth_expired');
      if (typeof location !== 'undefined') location.href = '/auth/login';
    },
    onError: (info) => {
      hybridTransportError = info;
      if (info?.scope === 'http-fallback' && info?.kind === 'vehicles'
        && ['VEHICLES_VISIBILITY_UNAVAILABLE', 'VEHICLES_VISIBILITY_CHANGED', 'VEHICLES_VISIBILITY_EXPIRED', 'VEHICLES_CONFIG_ERROR'].includes(info.code)) {
        hybridEngine?.invalidateVisibility(info.code);
        hybridLastSummary = { confirmed: 0, corrected: 0, lost: 0, expired: 0, excluded: 0 };
        const nowPerf = performance.now();
        liveTrainsCache = getRenderableTrains(nowPerf);
        updateLiveBadge(nowPerf, liveTrainsCache);
        scheduleRender();
      }
    },
    onStateChange: (state) => { hybridTransportState = state; },
  });
  document.addEventListener('visibilitychange', () => {
    hybridTransport?.setActive(!document.hidden);
  });
  if (hybridDiagEnabled) {
    window.__railMapHybridState = () => ({
      trainMode,
      engine: hybridEngine?.getMetrics() || null,
      lastSummary: hybridLastSummary,
      lastIngest: hybridLastIngest,
      transport: hybridTransport?.state || null,
      transportStatus: hybridTransportStatus,
      transportError: hybridTransportError,
      visibility: hybridVisibility,
      networkLoadState,
      liveFresh: isLiveFresh(performance.now()),
    });
  }
  hybridTransport.start(true);
}

function enrichVehicleTrain(v) {
  const { route, rIdx } = getVehicleRouteInfo(v.routeId);
  const routeTitle = route ? (route._title || routeTitleAndSub(route).title) : null;
  const name = v.routeName || routeTitle || '列車';
  const color = v.color || route?.color || '#38bdf8';
  return {
    ...v,
    route,
    routeIdx: rIdx,
    routeTitle,
    name,
    color,
    destName: v.destName || '',
  };
}

function currentSourceInfo(nowPerf = performance.now()) {
  if (trainMode === 'hybrid') {
    if (!liveSnapshot?.ok) return { source: 'none', status: 'no_live', badgeLabel: VEHICLE_BADGE_LABELS.none, partial: false };
    if (!isLiveFresh(nowPerf)) return { source: 'none', status: 'live_stale', badgeLabel: VEHICLE_BADGE_LABELS.none, partial: false };
    const s = hybridLastSummary || {};
    if ((s.lost || 0) > 0 && !(s.corrected > 0)) {
      return { source: 'estimate', status: 'hybrid_observation_lost', badgeLabel: '推定（観測途絶）', partial: false };
    }
    if ((s.lost || 0) > 0) {
      return { source: 'estimate', status: 'hybrid_observation_lost', badgeLabel: '観測補正済み推定／一部観測途絶', partial: false };
    }
    if ((s.corrected || 0) > 0) {
      return { source: 'estimate', status: 'hybrid_observation_corrected', badgeLabel: '観測補正済み推定', partial: false };
    }
    return { source: 'estimate', status: 'hybrid_estimate', badgeLabel: VEHICLE_BADGE_LABELS.estimate, partial: false };
  }
  if (trainMode === 'estimate') {
    const liveAvailable = Boolean(liveSnapshot?.ok);
    const liveFresh = isLiveFresh(nowPerf);
    if (liveAvailable && liveFresh) return { source: 'estimate', status: 'estimate', badgeLabel: VEHICLE_BADGE_LABELS.estimate, partial: false };
    return { source: 'none', status: liveAvailable ? 'live_stale' : 'no_live', badgeLabel: VEHICLE_BADGE_LABELS.none, partial: false };
  }
  return vehicleState.getSource(nowPerf, {
    liveAvailable: Boolean(liveSnapshot?.ok),
    liveFresh: isLiveFresh(nowPerf),
  });
}

function handleRenderSourceTransition(info, nowPerf) {
  const sessionEpoch = vehicleState.getSessionEpoch();
  const sourceChanged = info.source !== activeRenderSource;
  const statusChanged = info.status !== activeRenderSourceStatus;
  const sessionChanged = info.source === 'vehicle' && activeVehicleSessionEpoch !== -1 && activeVehicleSessionEpoch !== sessionEpoch;
  if (!sourceChanged && !statusChanged && !sessionChanged) {
    activeRenderSourceBadge = info.badgeLabel;
    return false;
  }
  if (sourceChanged || sessionChanged) {
    // Never mix source models or carry selection/follow/UIDs across a source or session change.
    // A partial→complete badge change within the same vehicle source keeps selection/follow.
    if (sourceChanged) trainVisualSmoother.clear();
    selectedTrainUid = null;
    followTrainUid = null;
    lastFollowPerf = 0;
    updateFollowBanner(null);
    _last3dHlSig = '';
    if (view3d) sync3dHighlight(true);
  }
  activeRenderSource = info.source;
  activeRenderSourceStatus = info.status;
  activeRenderSourceBadge = info.badgeLabel;
  if (info.source === 'vehicle') activeVehicleSessionEpoch = sessionEpoch;
  if (typeof onRenderSourceChangedHook === 'function') onRenderSourceChangedHook(info, nowPerf);
  return sourceChanged || statusChanged || sessionChanged;
}

/**
 * Unified render model provider used by 2D frame, 3D provider, hit testing, follow, tab and search.
 * Real coordinates are the sole source when a fresh vehicle snapshot exists (including 0 vehicles
 * and partial snapshots); otherwise falls back as one whole unit to estimate-only or none.
 */
function getRenderableTrains(nowPerf = performance.now()) {
  if (Number.isFinite(nowPerf) && renderModelCache.nowPerf === nowPerf) {
    return renderModelCache.trains;
  }
  const info = currentSourceInfo(nowPerf);
  const transitioned = handleRenderSourceTransition(info, nowPerf);
  let trains = [];
  if (info.source === 'vehicle') {
    trains = vehicleState.getRenderableVehicles(nowPerf).map(enrichVehicleTrain);
  } else if (info.source === 'estimate') {
    trains = trainMode === 'hybrid' ? computeHybridTrains(nowPerf) : computeLiveTrains(nowPerf);
  } else {
    trains = [];
  }
  renderModelCache = {
    nowPerf,
    source: info.source,
    status: info.status,
    badgeLabel: info.badgeLabel,
    trains,
  };
  if (transitioned) updateLiveBadge(nowPerf, trains);
  return trains;
}

function getStationLiveArrivals(stationId, limit = 6) {
  if (!isLiveFresh() || !liveSnapshot.routes) return [];
  const dtSinceFetch = liveBaseOffsetMs + Math.max(0, performance.now() - liveFetchedPerf);
  const nowMs = Date.now();
  const hits = [];
  for (const [rid, rLive] of Object.entries(liveSnapshot.routes)) {
    if (rLive._incompatible) continue;
    const rt = routeById.get(rid);
    if (!rt) continue;
    const stops = rt.stops || [];
    if (!rLive._stopArrOff || !rLive._stopDepOff) continue;
    for (let si = 0; si < stops.length - 1; si++) {
      if (stops[si].sid !== stationId) continue;
      const arrOff = rLive._stopArrOff[si];
      const depOff = rLive._stopDepOff[si];
      const dest = (stops[stops.length - 1]?.name || '').split('|')[0];
      for (const grp of (rLive.departures || [])) {
        const dev = grp.dev || 0;
        for (const rel of (grp.rels || [])) {
          const baseMs = Number(rel) + dev - dtSinceFetch;
          const arrInMs = baseMs + arrOff;
          const depInMs = baseMs + depOff;
          if (depInMs >= -2000 && depInMs <= 900_000) {
            hits.push({
              route: rt,
              rIdx: overlay.routes.indexOf(rt),
              title: rt._title || rt.name,
              dest,
              pf: stops[si].pf || '',
              arrSec: Math.round(arrInMs / 1000),
              depSec: Math.round(depInMs / 1000),
              depEpochMs: nowMs + depInMs,
              devSec: Math.round(dev / 1000),
            });
          }
        }
      }
    }
  }
  hits.sort((a, b) => a.depSec - b.depSec || a.arrSec - b.arrSec);
  return hits.slice(0, limit);
}

function applyLiveSnapshotData(data, timing = {}) {
  const nowPerf = Number.isFinite(timing.nowPerf) ? timing.nowPerf : performance.now();
  const reqEndMs = Number.isFinite(timing.clientNowMs) ? timing.clientNowMs : Date.now();
  const serverNowHeaderMs = Number.isFinite(timing.serverNowHeaderMs) ? timing.serverNowHeaderMs : 0;
  const rttMs = Number.isFinite(timing.rttMs) ? Math.max(0, timing.rttMs) : 0;
  const hadTimings = Boolean(liveSnapshot?.timings);
  const anchor = computeLiveSnapshotAnchor(
      data,
      liveSnapshot,
      { baseOffsetMs: liveBaseOffsetMs, fetchedPerf: liveFetchedPerf, serverTime: liveAnchorServerTime },
      {
        nowPerf,
        clientNowMs: reqEndMs,
        serverNowHeaderMs,
        rttMs,
        liveStaleMs: LIVE_STALE_MS,
      }
    );
  if (anchor.action === 'ignore') return;
  if (anchor.action === 'replace') {
    liveSnapshot = data;
    liveFetchedPerf = anchor.fetchedPerf;
    liveBaseOffsetMs = anchor.baseOffsetMs;
    liveAnchorServerTime = anchor.serverTime;
    precomputeLiveSchedule(data);
  }

  const fresh = isLiveFresh(nowPerf);
  if (!fresh) {
    trainVisualSmoother.clear();
    liveTrainsCache = [];
  }
  ctx.font = 'bold 11px system-ui, sans-serif';
  livePlayersCache = fresh
    ? (data.players || []).map((p) => ({
        ...p,
        labelW: Math.ceil(ctx.measureText(p.name || 'Player').width) + 12,
      }))
    : [];

  liveMarkedStale = Boolean(data.ok) && !fresh;
  const renderNow = performance.now();
  liveTrainsCache = getRenderableTrains(renderNow);
  updateLiveBadge(renderNow, liveTrainsCache);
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
}

async function pollLiveMtr() {
  if (document.hidden) return;
  try {
    const reqStartMs = Date.now();
    const res = await fetch('/api/live', { cache: 'no-store' });
    if (res.status === 401 || !res.ok) return;
    const reqEndMs = Date.now();
    const serverNowHeaderMs = Number(res.headers.get('X-Server-Time') || 0);
    const data = await res.json();
    applyLiveSnapshotData(data, {
      clientNowMs: reqEndMs,
      serverNowHeaderMs,
      rttMs: Math.max(0, reqEndMs - reqStartMs),
      nowPerf: performance.now(),
    });
  } catch {
    // Offline or no live upstream — silently keep static map working
  }
}

function updateLiveBadge(nowPerf = performance.now(), trains = null) {
  if (!liveBadge) return;
  const info = currentSourceInfo(nowPerf);
  const trs = trains || liveTrainsCache;
  if (info.source === 'vehicle') {
    liveBadge.textContent = `● ${info.badgeLabel} 列車:${trs.length}`;
    liveBadge.classList.remove('hidden', 'stale');
    return;
  }
  if (info.source === 'estimate') {
    liveBadge.textContent = `● ${info.badgeLabel} 列車:${trs.length} 人:${livePlayersCache.length}`;
    liveBadge.classList.remove('hidden', 'stale');
    return;
  }
  if (vehiclePollAttempted || liveSnapshot || vehicleState.getEntries().length > 0) {
    liveBadge.textContent = `○ ${info.badgeLabel}`;
    liveBadge.classList.remove('hidden');
    liveBadge.classList.add('stale');
  } else {
    liveBadge.classList.add('hidden');
    liveBadge.classList.remove('stale');
  }
}

function hasRenderableLiveMotion(nowPerf = performance.now()) {
  if (!layers.trains) return false;
  const info = currentSourceInfo(nowPerf);
  if (info.source === 'vehicle') {
    return vehicleState.isFresh(nowPerf) && liveTrainsCache.length > 0;
  }
  if (info.source === 'estimate') {
    return isLiveFresh(nowPerf) && Object.keys(liveSnapshot?.routes || {}).length > 0;
  }
  return false;
}

function checkLiveFreshness() {
  const nowPerf = performance.now();
  const info = currentSourceInfo(nowPerf);
  const sessionEpoch = vehicleState.getSessionEpoch();
  const sourceChanged = info.source !== activeRenderSource
    || info.status !== activeRenderSourceStatus
    || (info.source === 'vehicle' && vehicleState.isFresh(nowPerf) && activeVehicleSessionEpoch !== -1 && activeVehicleSessionEpoch !== sessionEpoch);
  if (!sourceChanged) {
    if (activeRenderSource !== 'estimate' && info.source === 'none' && !liveMarkedStale && liveSnapshot?.ok && !isLiveFresh(nowPerf)) {
      liveMarkedStale = true;
      livePlayersCache = [];
    }
    return;
  }
  liveTrainsCache = getRenderableTrains(nowPerf);
  if (!isLiveFresh(nowPerf)) livePlayersCache = [];
  if (info.source === 'none' && liveSnapshot?.ok) liveMarkedStale = true;
  syncMeasureLiveToggleUi();
  if (vehicleDiagEnabled) syncVehicleDiagnosticOverlayState(nowPerf, { render: true });
  updateLiveBadge(nowPerf, liveTrainsCache);
  if (selectedStation && !sidePanel.classList.contains('hidden') && !tabInfo.classList.contains('hidden')) {
    renderStationInfo(selectedStation);
  }
  if (sidePanel && !sidePanel.classList.contains('hidden') && tabTrains && !tabTrains.classList.contains('hidden')) {
    renderTrainTab();
  }
  scheduleRender();
}

function ensureLiveAnimLoop() {
  if (!liveFreshTimer) {
    // Independent 2D/3D freshness watchdog (works even with 0 trains or while in 3D view!)
    liveFreshTimer = setInterval(checkLiveFreshness, 500);
  }
  if (liveAnimTimer) return;
  liveAnimTimer = setInterval(() => {
    if (document.hidden || (view3d && view3d.active)) return;
    if (hasRenderableLiveMotion(performance.now())) {
      scheduleRender();
    }
  }, 50); // smooth 20fps live train motion only when fresh trains are active!
}

function isVehiclePollingActive() {
  if (typeof document !== 'undefined' && document.hidden) return false;
  if (vehicleDiagEnabled) return true;
  if (layers.trains) return true;
  if (followTrainUid || selectedTrainUid) return true;
  if (sidePanel && !sidePanel.classList.contains('hidden') && tabTrains && !tabTrains.classList.contains('hidden')) return true;
  return false;
}

function syncVehiclePollingActivity() {
  if (!vehiclePoller) return;
  vehiclePoller.setActive(isVehiclePollingActive());
}

function onVehicleSnapshot(result) {
  vehiclePollAttempted = true;
  if (vehicleDiagEnabled && vehicleDiagnostics && result?.accepted && result.sessionId) {
    const prev = vehicleDiagLastAccepted;
    let sequenceDelta = null;
    let capturedAtDeltaMs = null;
    let sequenceGap = null;
    if (prev && prev.sessionId === result.sessionId) {
      sequenceDelta = result.sequence - prev.sequence;
      capturedAtDeltaMs = result.capturedAt - prev.capturedAt;
      sequenceGap = sequenceDelta > 1 ? sequenceDelta - 1 : 0;
    }
    vehicleDiagnostics.recordAcquisition({
      sequence: result.sequence,
      capturedAt: result.capturedAt,
      sequenceDelta,
      capturedAtDeltaMs,
      sequenceGap,
      ageHeaderMs: result.ageHeaderMs,
      rttMs: result.rttMs,
      payloadBytes: result.payloadBytes,
      requestCount: result.requestCount,
    });
    vehicleDiagLastAccepted = {
      sessionId: result.sessionId,
      sequence: result.sequence,
      capturedAt: result.capturedAt,
    };
  }
  const nowPerf = performance.now();
  liveTrainsCache = getRenderableTrains(nowPerf);
  updateLiveBadge(nowPerf, liveTrainsCache);
  if (sidePanel && !sidePanel.classList.contains('hidden') && tabTrains && !tabTrains.classList.contains('hidden')) {
    if (document.activeElement?.id !== 'train-filter') renderTrainTab();
  }
  if (vehicleDiagEnabled && result?.accepted) {
    recomputeVehicleDiagnosticsComparison(nowPerf, { force: true });
  } else if (vehicleDiagEnabled) {
    syncVehicleDiagnosticOverlayState(nowPerf, { render: true });
  }
  scheduleRender();
  ensureLiveAnimLoop();
}

function onVehiclePollError() {
  vehiclePollAttempted = true;
  const nowPerf = performance.now();
  updateLiveBadge(nowPerf, liveTrainsCache);
  // Within 2 s of the last accepted snapshot the diagnostic overlay stays current; after
  // expiry it is cleared without discarding historical statistics.
  if (vehicleDiagEnabled) syncVehicleDiagnosticOverlayState(nowPerf, { render: true });
  // Keep previous fresh real coordinates until the 2 s freshness ceiling; never synthesize empty data.
  checkLiveFreshness();
}

function onVehiclesDisabled() {
  vehiclePollAttempted = true;
  const nowPerf = performance.now();
  liveTrainsCache = getRenderableTrains(nowPerf);
  updateLiveBadge(nowPerf, liveTrainsCache);
  if (vehicleDiagEnabled) syncVehicleDiagnosticOverlayState(nowPerf, { render: true });
  if (sidePanel && !sidePanel.classList.contains('hidden') && tabTrains && !tabTrains.classList.contains('hidden')) {
    renderTrainTab();
  }
  scheduleRender();
  ensureLiveAnimLoop();
}

function onVehiclesAuthExpired() {
  vehiclePollAttempted = true;
  selectedTrainUid = null;
  followTrainUid = null;
  lastFollowPerf = 0;
  updateFollowBanner(null);
  liveTrainsCache = [];
  renderModelCache = { nowPerf: NaN, source: 'none', status: 'auth_expired', trains: [] };
  if (vehicleDiagEnabled) {
    vehicleDiagManualPairs.clear();
    clearVehicleDiagnosticOverlay('auth_expired');
    renderVehicleDiagnosticsUi(false);
  }
  updateLiveBadge(performance.now(), []);
  scheduleRender();
  if (typeof location !== 'undefined') location.href = '/auth/login';
}

function startVehiclePolling() {
  if (vehiclePoller) return;
  vehiclePoller = new VehiclePoller({
    state: vehicleState,
    url: '/api/vehicles',
    maxBytes: VEHICLE_MAX_JSON_BYTES,
    onSnapshot: onVehicleSnapshot,
    onError: onVehiclePollError,
    onDisabled: onVehiclesDisabled,
    onAuthExpired: onVehiclesAuthExpired,
  });
  vehiclePoller.start(false);
  syncVehiclePollingActivity();
}

function initVehicleDiagnostics() {
  if (!vehicleDiagEnabled || !vehicleDiagPanelEl) return;
  vehicleDiagnostics = new VehicleDiagnostics({ enabled: true, maxSamples: 256 });
  vehicleDiagPanelEl.classList.remove('hidden');
  if (vehicleDiagExportBtn) {
    vehicleDiagExportBtn.onclick = () => {
      if (!vehicleDiagnostics) return;
      const blob = new Blob([vehicleDiagnostics.exportJson()], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `vehicle-diagnostics-${Date.now()}.json`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    };
  }
  if (vehicleDiagCloseBtn) {
    vehicleDiagCloseBtn.onclick = () => {
      vehicleDiagEnabled = false;
      vehicleDiagnostics?.setEnabled(false);
      vehicleDiagPanelEl.classList.add('hidden');
      scheduleRender();
      syncVehiclePollingActivity();
    };
  }
}

function maybeRecordVehicleDiagResource(nowPerf = performance.now()) {
  if (!vehicleDiagEnabled || !vehicleDiagnostics) return;
  if (nowPerf - vehicleDiagLastResourcePerf < 1000) return;
  vehicleDiagLastResourcePerf = nowPerf;
  const metrics = vehicleState.getMetrics();
  vehicleDiagnostics.recordResource({
    renderMs: vehicleDiagLastResourceRenderMs,
    heapBytes: (typeof performance !== 'undefined' && performance.memory?.usedJSHeapSize) || null,
    requests: vehiclePoller?.requestCount ?? 0,
    payloadBytes: metrics.payloadBytes,
    timestampPerf: nowPerf,
  });
  if (nowPerf - vehicleDiagLastUiPerf >= 500) {
    vehicleDiagLastUiPerf = nowPerf;
    renderVehicleDiagnosticsUi(false);
  }
}

function clearVehicleDiagnosticOverlay(reason = 'no_snapshot') {
  vehicleDiagRealTrains = [];
  vehicleDiagEstimateTrains = [];
  vehicleDiagPairLines = [];
  vehicleDiagRealCenters = new Map();
  vehicleDiagEstimateCenters = new Map();
  vehicleDiagLastComputeKey = '';
  vehicleDiagPairSignature = '';
  vehicleDiagOverlayReason = reason;
}

function syncVehicleDiagnosticOverlayState(nowPerf = performance.now(), opts = {}) {
  if (!vehicleDiagEnabled || !vehicleDiagnostics) return false;
  const availability = evaluateDiagnosticOverlayAvailability({
    enabled: true,
    state: vehicleState,
    nowPerf,
  });
  if (!availability.current) {
    const hadCurrent = vehicleDiagRealTrains.length > 0
      || vehicleDiagEstimateTrains.length > 0
      || vehicleDiagPairLines.length > 0
      || vehicleDiagRealCenters.size > 0
      || vehicleDiagEstimateCenters.size > 0
      || vehicleDiagOverlayReason !== availability.reason;
    if (hadCurrent) clearVehicleDiagnosticOverlay(availability.reason);
    if (opts.render || hadCurrent) renderVehicleDiagnosticsUi(false);
    return false;
  }
  vehicleDiagOverlayReason = 'current';
  if (opts.render) renderVehicleDiagnosticsUi(false);
  return true;
}

function syncVehicleDiagPairSelection() {
  const realUids = new Set(vehicleDiagRealTrains.map((t) => t.uid));
  for (const uid of Array.from(vehicleDiagManualPairs.keys())) {
    if (!realUids.has(uid)) vehicleDiagManualPairs.delete(uid);
  }
}

function recomputeVehicleDiagnosticsComparison(nowPerf = performance.now(), opts = {}) {
  if (!vehicleDiagEnabled || !vehicleDiagnostics) return;
  const availability = evaluateDiagnosticOverlayAvailability({
    enabled: true,
    state: vehicleState,
    nowPerf,
  });
  if (!availability.current) {
    // Dropped when stale/auth-expired/disabled; historical samples in vehicleDiagnostics remain.
    clearVehicleDiagnosticOverlay(availability.reason);
    renderVehicleDiagnosticsUi(false);
    return;
  }
  const latestEntry = vehicleState.getLatestEntry();
  if (!latestEntry) {
    clearVehicleDiagnosticOverlay('no_snapshot');
    renderVehicleDiagnosticsUi(false);
    return;
  }
  if (latestEntry.sessionId !== vehicleDiagLastSessionId) {
    // Session change discards old manual correspondences and current overlay data.
    vehicleDiagManualPairs.clear();
    clearVehicleDiagnosticOverlay('session_change');
    vehicleDiagLastSessionId = latestEntry.sessionId;
    vehicleDiagLastSeqKey = null;
  }
  vehicleDiagOverlayReason = 'current';
  const manualSig = Array.from(vehicleDiagManualPairs.entries())
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([a, b]) => `${a}>${b}`)
    .join(',');
  const computeKey = `${latestEntry.sessionId}:${latestEntry.sequence}:${manualSig}`;
  if (!opts.force && computeKey === vehicleDiagLastComputeKey) return;
  vehicleDiagLastComputeKey = computeKey;

  const capturedAt = latestEntry.capturedAt;
  // V-R02: compare raw latest snapshot anchors (alpha=1, no interpolation) with estimate re-evaluated at the same capturedAt.
  vehicleDiagRealTrains = vehicleState.getLatestRawVehicles().map(enrichVehicleTrain);
  vehicleDiagEstimateTrains = [];
  if (Number.isFinite(capturedAt) && liveSnapshot?.ok && isLiveFresh(nowPerf)) {
    try {
      vehicleDiagEstimateTrains = computeLiveTrains(nowPerf, {
        serverTimeMs: capturedAt,
        skipSmoother: true,
        skipFollow: true,
      });
    } catch {
      vehicleDiagEstimateTrains = [];
    }
  }
  syncVehicleDiagPairSelection();

  const realByUid = new Map(vehicleDiagRealTrains.map((t) => [t.uid, t]));
  const estByUid = new Map(vehicleDiagEstimateTrains.map((t) => [t.uid, t]));
  const realCenters = new Map();
  const estimateCenters = new Map();
  for (const tr of vehicleDiagRealTrains) {
    const c = computeTrainBodyCenterFromSegments(tr.carSegs);
    if (c) realCenters.set(tr.uid, { x: c.x, y: c.y, z: c.z });
  }
  for (const tr of vehicleDiagEstimateTrains) {
    const c = computeTrainBodyCenterFromSegments(tr.carSegs);
    if (c) estimateCenters.set(tr.uid, { x: c.x, y: c.y, z: c.z });
  }
  vehicleDiagRealCenters = realCenters;
  vehicleDiagEstimateCenters = estimateCenters;
  vehicleDiagPairLines = [];

  const seqKey = `${latestEntry.sessionId}:${latestEntry.sequence}`;
  if (latestEntry.partial) {
    vehicleDiagnostics.recordExcluded('partial_snapshot', 1, `${seqKey}:partial`);
  } else {
    const estUseCounts = new Map();
    for (const estUid of vehicleDiagManualPairs.values()) {
      estUseCounts.set(estUid, (estUseCounts.get(estUid) || 0) + 1);
    }
    for (const [realUid, estUid] of vehicleDiagManualPairs) {
      const rv = realByUid.get(realUid);
      if (!rv) continue;
      const pairKey = `${seqKey}:${realUid}:${estUid}`;
      if ((estUseCounts.get(estUid) || 0) > 1) {
        vehicleDiagnostics.recordExcluded('duplicate_estimate_uid', 1, `${pairKey}:duplicate`);
        continue;
      }
      const ev = estByUid.get(estUid);
      if (!ev) {
        vehicleDiagnostics.recordExcluded('out_of_range', 1, `${pairKey}:out_of_range`);
        continue;
      }
      const comp = evaluateVehicleEstimateComparison({ partial: false, realTrain: rv, estimateTrain: ev });
      if (!comp.included) {
        vehicleDiagnostics.recordExcluded(comp.reason, 1, `${pairKey}:${comp.reason}`);
        continue;
      }
      vehicleDiagPairLines.push({
        from: { ...comp.vehiclePosition },
        to: { ...comp.estimatePosition },
        vehicleUid: realUid,
        estimateUid: estUid,
      });
      vehicleDiagnostics.recordComparison({
        key: pairKey,
        correspondence: 'manual',
        capturedAt,
        vehicleUid: realUid,
        estimateUid: estUid,
        vehiclePosition: comp.vehiclePosition,
        estimatePosition: comp.estimatePosition,
        vehicleSpeedKmh: rv.speedKmh,
        estimateSpeedKmh: ev.speedKmh,
        timestampPerf: nowPerf,
      });
    }
    for (const rv of vehicleDiagRealTrains) {
      if (!vehicleDiagManualPairs.has(rv.uid)) {
        vehicleDiagnostics.recordExcluded('unmatched', 1, `${seqKey}:unmatched:${rv.uid}`);
      }
    }
  }
  renderVehicleDiagnosticsUi(false);
}

function fmtDiagStat(stat, unit = '') {
  if (!stat || !stat.count) return 'n=0';
  const fmt = (v) => (Number.isFinite(v) ? `${v.toFixed(2)}${unit}` : '—');
  return `n=${stat.count} 中央値=${fmt(stat.median)} p95=${fmt(stat.p95)} 最大=${fmt(stat.max)}`;
}

function renderVehicleDiagnosticsUi(force = false) {
  if (!vehicleDiagEnabled || !vehicleDiagnostics) return;
  const nowPerf = performance.now();
  const stats = vehicleDiagnostics.getStats();
  const metrics = vehicleState.getMetrics();
  const ageMs = vehicleState.getAgeMs(nowPerf);
  const latest = vehicleState.getLatestEntry();
  const interp = vehicleState.getInterpolationState(nowPerf);
  const renderDelayMs = latest && interp.renderTimeMs !== null ? latest.capturedAt - interp.renderTimeMs : null;
  const acq = stats.acquisition.latest;
  const res = stats.resource.latest;
  const srcInfo = currentSourceInfo(nowPerf);
  const availability = evaluateDiagnosticOverlayAvailability({
    enabled: vehicleDiagEnabled,
    state: vehicleState,
    nowPerf,
  });
  const overlayReasonLabel = {
    current: '現在の実座標で比較中',
    stale: '取得停止中（実座標が失効）',
    auth_expired: '認証切れ',
    disabled: '車両API無効',
    no_snapshot: 'スナップショットなし',
    diagnostics_off: '診断無効',
  }[availability.reason] || availability.reason;
  if (vehicleDiagMetricsEl) {
    vehicleDiagMetricsEl.innerHTML = `
      <div><b>診断オーバーレイ</b>: ${availability.current ? '有効' : '消去済み'}（${escHtml(overlayReasonLabel)}。過去の統計は保持）</div>
      <div><b>表示ソース</b>: ${escHtml(srcInfo.badgeLabel)} / fetch=${escHtml(String(metrics.fetchState))} / error=${escHtml(metrics.lastError?.code || 'なし')}</div>
      <div><b>セッション</b>: ${escHtml(String(metrics.sessionId || 'なし'))} / seq=${metrics.sequence ?? '—'} / partial=${metrics.partial ?? '—'} / entries=${metrics.entries}</div>
      <div><b>実測取得間隔</b>: seqΔ=${acq?.sequenceDelta ?? '—'} 欠番=${acq?.sequenceGap ?? '—'} capturedΔ=${acq?.capturedAtDeltaMs ?? '—'}ms</div>
      <div><b>上流鮮度・RTT</b>: ageHeader=${metrics.ageHeaderMs ?? '—'}ms / 現在年齢=${Number.isFinite(ageMs) ? Math.round(ageMs) : '—'}ms / RTT=${metrics.rttMs != null ? Math.round(metrics.rttMs) : '—'}ms</div>
      <div><b>描画遅延</b>: ${renderDelayMs != null ? `${Math.round(renderDelayMs)}ms（補間遅延 ${vehicleState.interpolationDelayMs}ms）` : '—'} / alpha=${interp.alpha.toFixed(3)} / ${interp.reason}${interp.clamped ? ` (${interp.clamped})` : ''}</div>
      <div><b>補間区間外クランプ</b>: 計=${metrics.interpolationClamps?.total ?? 0}（最古以前=${metrics.interpolationClamps?.beforeOldest ?? 0} / 最新以後=${metrics.interpolationClamps?.afterLatest ?? 0}）</div>
      <div><b>3D距離差</b>: ${fmtDiagStat(stats.comparison.distance3d, 'm')}</div>
      <div><b>水平距離差</b>: ${fmtDiagStat(stats.comparison.horizontalDistance, 'm')}</div>
      <div><b>Y差 (推定−実測)</b>: ${fmtDiagStat(stats.comparison.yDiff, 'm')}</div>
      <div><b>速度差 (実測−推定)</b>: ${fmtDiagStat(stats.comparison.speedDiffKmh, 'km/h')}</div>
      <div><b>対応サンプル</b>: 手動=${stats.comparison.manualCount} 自動=0 未対応=${stats.comparison.unmatched} 除外計=${stats.comparison.excludedTotal ?? 0} (上限 ${stats.sampleCap})</div>
      <div><b>除外理由</b>: ${escHtml(Object.entries(stats.comparison.excluded || {}).map(([k, v]) => `${k}=${v}`).join(' / ') || 'なし')}</div>
      <div><b>リソース</b>: 描画=${res?.renderMs != null ? `${res.renderMs.toFixed(2)}ms` : '—'} CPU(描画処理)=${res?.cpuMs != null ? `${res.cpuMs.toFixed(2)}ms` : 'N/A'} ヒープ=${res?.heapBytes ? `${Math.round(res.heapBytes / 1048576)}MiB` : 'N/A'} 要求=${res?.requests ?? 0} payload=${res?.payloadBytes ?? '—'}B 上流MSPT/GC=N/A (API v1)</div>
      <div class="vd-note">最新スナップショットの生アンカー（補間なし）と、同じ capturedAt で再評価した推定の車体中心を比較します。推定 UID はダイヤ由来で実車両 ID を含みません。自動最近傍対応は行わず、手動対応のみ比較します。partial は主統計から除外します。</div>
    `;
  }
  if (!vehicleDiagPairsEl) return;
  const sig = availability.current
    ? (vehicleDiagRealTrains.map((t) => `${t.uid}:${t.name}:${t.destName}`).join('|')
      + '::'
      + vehicleDiagEstimateTrains.map((t) => `${t.uid}:${t.name}`).join('|'))
    : `inactive:${availability.reason}`;
  if (!force && sig === vehicleDiagPairSignature) return;
  vehicleDiagPairSignature = sig;
  if (!availability.current) {
    vehicleDiagPairsEl.innerHTML = `<div class="vd-empty">現在の実座標がありません（${escHtml(overlayReasonLabel)}）。比較候補を消去しました。過去の統計はJSON出力で保持しています。</div>`;
    return;
  }
  const realUids = new Set(vehicleDiagRealTrains.map((t) => t.uid));
  for (const uid of Array.from(vehicleDiagManualPairs.keys())) {
    if (!realUids.has(uid)) vehicleDiagManualPairs.delete(uid);
  }
  if (vehicleDiagRealTrains.length === 0) {
    vehicleDiagPairsEl.innerHTML = '<div class="vd-empty">有効な実座標車両がありません。</div>';
    return;
  }
  vehicleDiagPairsEl.innerHTML = vehicleDiagRealTrains.map((rv) => {
    const selected = vehicleDiagManualPairs.get(rv.uid) || '';
    const opts = ['<option value="">未対応</option>'].concat(
      vehicleDiagEstimateTrains.map((ev) => `<option value="${escHtml(ev.uid)}" ${ev.uid === selected ? 'selected' : ''}>${escHtml(ev.name)} (${escHtml(ev.uid)})</option>`)
    ).join('');
    return `<div class="vd-pair-row"><span>${escHtml(rv.name)} (${escHtml(rv.uid)})</span><select data-vuid="${escHtml(rv.uid)}">${opts}</select></div>`;
  }).join('');
  vehicleDiagPairsEl.querySelectorAll('select[data-vuid]').forEach((sel) => {
    sel.onchange = () => {
      const vuid = sel.dataset.vuid;
      if (sel.value) vehicleDiagManualPairs.set(vuid, sel.value);
      else vehicleDiagManualPairs.delete(vuid);
      recomputeVehicleDiagnosticsComparison(performance.now(), { force: true });
    };
  });
}

function drawVehicleDiagnosticOverlay() {
  const availability = evaluateDiagnosticOverlayAvailability({
    enabled: vehicleDiagEnabled,
    state: vehicleState,
    nowPerf: performance.now(),
  });
  if (!availability.current) return;
  const drawGhostAt = (pos, color, dashed) => {
    if (!pos) return;
    const sx = w2sX(pos.x), sy = w2sZ(pos.z);
    ctx.save();
    ctx.setLineDash(dashed ? [5, 4] : []);
    ctx.beginPath();
    ctx.arc(sx, sy, 9, 0, Math.PI * 2);
    ctx.strokeStyle = color;
    ctx.lineWidth = 2;
    ctx.stroke();
    ctx.beginPath();
    ctx.moveTo(sx - 3, sy); ctx.lineTo(sx + 3, sy);
    ctx.moveTo(sx, sy - 3); ctx.lineTo(sx, sy + 3);
    ctx.stroke();
    ctx.restore();
  };
  // Diagnostic layer is independent of normal interpolated rendering; both compared raw-latest
  // and same-time estimate centers are always drawn at their exact comparison positions.
  for (const tr of vehicleDiagEstimateTrains) {
    drawGhostAt(vehicleDiagEstimateCenters.get(tr.uid) || { x: tr.x, y: tr.y, z: tr.z }, '#f59e0b', true);
  }
  for (const tr of vehicleDiagRealTrains) {
    drawGhostAt(vehicleDiagRealCenters.get(tr.uid) || { x: tr.x, y: tr.y, z: tr.z }, '#22d3ee', false);
  }
  ctx.save();
  ctx.setLineDash([4, 4]);
  ctx.strokeStyle = 'rgba(250, 204, 21, 0.75)';
  ctx.lineWidth = 1.4;
  for (const line of vehicleDiagPairLines) {
    ctx.beginPath();
    ctx.moveTo(w2sX(line.from.x), w2sZ(line.from.z));
    ctx.lineTo(w2sX(line.to.x), w2sZ(line.to.z));
    ctx.stroke();
  }
  ctx.restore();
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
  // Compute the unified live train model (vehicle or estimate) & follow target BEFORE drawing (0-frame lag!)
  if (layers.trains) {
    const renderStart = vehicleDiagEnabled ? performance.now() : 0;
    liveTrainsCache = getRenderableTrains(nowPerf);
    if (vehicleDiagEnabled) vehicleDiagLastResourceRenderMs = performance.now() - renderStart;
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
        followTrainUid = null;
        lastFollowPerf = 0;
        updateFollowBanner(null);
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
  if (vehicleDiagEnabled) maybeRecordVehicleDiagResource(nowPerf);

  updateScaleBar(scale, false);
  updateCompass(0, false);

  ctx.fillStyle = '#0d1117';
  ctx.fillRect(0, 0, viewW, viewH);

  const vx0 = s2wX(0), vx1 = s2wX(viewW);
  const vz0 = s2wZ(0), vz1 = s2wZ(viewH);

  // 1. Terrain Tile Pyramid
  if (layers.terrain && manifest) {
    tileRenderFrame++;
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
        if (entry && entry.state === 'ready' && entry.bmp) {
          ctx.drawImage(entry.bmp, sx, sy, sizePx + 0.5, sizePx + 0.5);
        } else if (!drawParentFallback(z, tx, ty, sx, sy, sizePx + 0.5)) {
          // Zoom-out / partial fallback from already cached finer tiles. Never
          // triggers network fetches; unavailable regions remain background.
          drawChildFallback(z, tx, ty, sx, sy, sizePx + 0.5);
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
      const isActualVehicle = tr.source === 'vehicle';
      if (layers.trainCars && tr.carSegs && tr.carSegs.length > 0 && totalPx >= 7) {
        // Draw each individual articulated car (per-car width/length; no fake lead-car headlight in real-coordinate mode)
        ctx.save();
        ctx.lineCap = 'butt';
        for (let ci = 0; ci < tr.carSegs.length; ci++) {
          const seg = tr.carSegs[ci];
          const sx1 = w2sX(seg.x1), sy1 = w2sZ(seg.z1);
          const sx2 = w2sX(seg.x2), sy2 = w2sZ(seg.z2);
          const segWidth = isActualVehicle && Number.isFinite(seg.width)
            ? Math.max(3.8, Math.min(18, seg.width * scale * 1.2))
            : carBodyW;
          if (isActualVehicle && seg.directionUnknown) {
            ctx.beginPath();
            ctx.arc(sx1, sy1, Math.max(3.2, segWidth * 0.6), 0, Math.PI * 2);
            ctx.fillStyle = isSelTr ? '#fde047' : tr.color;
            ctx.fill();
            ctx.lineWidth = 1.6;
            ctx.strokeStyle = '#0f172a';
            ctx.stroke();
            continue;
          }
          ctx.beginPath();
          ctx.moveTo(sx1, sy1);
          ctx.lineTo(sx2, sy2);
          if (isSelTr) {
            ctx.strokeStyle = 'rgba(250, 204, 21, 0.55)';
            ctx.lineWidth = segWidth + 7.5;
            ctx.stroke();
          }
          ctx.strokeStyle = isSelTr ? '#fde047' : '#0f172a';
          ctx.lineWidth = segWidth + 2.4;
          ctx.stroke();
          ctx.strokeStyle = tr.color;
          ctx.lineWidth = segWidth;
          ctx.stroke();
          // Subtle inner window stripe on zoomed-in cars
          if (segWidth >= 5.5) {
            ctx.strokeStyle = 'rgba(255, 255, 255, 0.28)';
            ctx.lineWidth = Math.max(1, segWidth * 0.28);
            ctx.stroke();
          }
          if (ci === 0 && !isActualVehicle) {
            // Crisp white headlight on estimated lead car nose (not asserted for real-coordinate cars)
            ctx.beginPath();
            ctx.arc(sx1, sy1, Math.max(1.4, segWidth * 0.34), 0, Math.PI * 2);
            ctx.fillStyle = '#ffffff';
            ctx.fill();
            ctx.lineWidth = 0.9;
            ctx.strokeStyle = '#0f172a';
            ctx.stroke();
          }
        }
        ctx.restore();
      } else if (isActualVehicle) {
        // Symmetric marker for real-coordinate vehicles (no directional arrow/lead assertion)
        const sx = w2sX(tr.x), sy = w2sZ(tr.z);
        const r = Math.max(4.5, Math.min(9, (tr.width || 2.8) * scale * 0.8));
        ctx.save();
        ctx.beginPath();
        ctx.arc(sx, sy, r, 0, Math.PI * 2);
        ctx.fillStyle = tr.color;
        ctx.fill();
        ctx.lineWidth = isSelTr ? 2.4 : 1.6;
        ctx.strokeStyle = isSelTr ? '#fde047' : '#0f172a';
        ctx.stroke();
        if (isSelTr || tr.stopped) {
          ctx.beginPath();
          ctx.arc(sx, sy, r + 4, 0, Math.PI * 2);
          ctx.strokeStyle = isSelTr ? 'rgba(250, 204, 21, 0.75)' : 'rgba(255, 255, 255, 0.35)';
          ctx.lineWidth = isSelTr ? 2 : 1.3;
          ctx.stroke();
        }
        ctx.restore();
      } else {
        // Compact directional capsule for estimate mode (scaled gently by car count when trainCars is ON!)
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

  // 10b. Development-only vehicle/estimate comparison overlay (explicitly enabled via ?vehicleDiag=1)
  if (vehicleDiagEnabled) drawVehicleDiagnosticOverlay();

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
  syncVehiclePollingActivity();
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

function trainSourceBadgeText(tr) {
  if (tr.source === 'vehicle') {
    return tr.partial ? VEHICLE_BADGE_LABELS.vehiclePartial : VEHICLE_BADGE_LABELS.vehicle;
  }
  if (tr.hybrid) {
    if (tr.hybridStatus === 'observation_lost') return '推定（観測途絶）';
    return tr.hybridCorrected ? '観測補正済み推定' : '推定';
  }
  return VEHICLE_BADGE_LABELS.estimate;
}

function trainSourceIconInfo(tr) {
  if (tr.source === 'vehicle') {
    return {
      id: 'locate-fixed',
      label: tr.partial ? VEHICLE_BADGE_LABELS.vehiclePartial : VEHICLE_BADGE_LABELS.vehicle,
    };
  }
  if (tr.hybrid) {
    if (tr.hybridStatus === 'observation_lost') return { id: 'radar', label: '観測途絶中' };
    if (tr.hybridCorrected) return { id: 'crosshair', label: '観測補正済み推定' };
  }
  return { id: 'route', label: '従来推定' };
}

function trainSourceBadgeIconHtml(tr) {
  const info = trainSourceIconInfo(tr);
  const isActual = tr.source === 'vehicle';
  const cls = `jr-source-badge badge-icon ${isActual ? 'actual' : 'estimate'}${isActual && tr.partial ? ' partial' : ''}`;
  const label = escHtml(info.label);
  return `<span class="${cls}" role="img" aria-label="${label}" title="${label}" data-source-icon="${info.id}"><svg class="jr-source-icon" width="15" height="15" viewBox="0 0 24 24" aria-hidden="true" focusable="false"><use href="/icons.svg#${info.id}"></use></svg></span>`;
}

function trainCarsLabel(tr) {
  if (tr.source === 'vehicle' && tr.partial) return `取得 ${tr.cars} 両`;
  return `${tr.cars}両`;
}

function formatActualSpeed(kmh) {
  const n = Number(kmh);
  if (!Number.isFinite(n)) return '不明';
  return Number.isInteger(n) ? String(n) : n.toFixed(1);
}

function trainHoverStateText(tr) {
  if (tr.source === 'vehicle') {
    const speed = tr.stopped ? '停止中' : `実測 ${formatActualSpeed(tr.speedKmh)} km/h`;
    const next = tr.nextStation ? ` 次駅:${tr.nextStation}` : '';
    return `${speed}${next}`;
  }
  const phaseJa = tr.phase === 'accel' ? '加速' : ((tr.phase === 'brake' || tr.phase === 'decel') ? '減速' : '巡航');
  return tr.stopped
    ? `${tr.atStopName} 停車中 (発車まで${tr.etaSec}秒)`
    : `${tr.speedKmh}km/h(${phaseJa}) 次:${tr.nextStopName} (あと${tr.etaSec}秒)`;
}

function renderTrainTab() {
  if (!trainViewEl) return;
  const nowPerf = performance.now();
  const trains = getRenderableTrains(nowPerf);
  liveTrainsCache = trains;
  updateLiveBadge(nowPerf, trains);

  if (selectedTrainUid) {
    const tr = trains.find((t) => t.uid === selectedTrainUid);
    if (tr && tr.source === 'vehicle') {
      const rt = tr.route;
      const isFollowing = followTrainUid === tr.uid;
      const sourceLabel = trainSourceBadgeText(tr);
      const svc = rt ? inferTrainServiceType(rt) : { label: tr.routeName || '列車', bg: tr.color };
      const routeAvailable = Boolean(rt && tr.routeIdx >= 0);
      const destTxt = tr.destName || '不明';
      const sortedSegs = (tr.carSegs || []).slice().sort((a, b) => a.index - b.index);
      const carsHtml = sortedSegs.map((seg) => {
        const cls = seg.directionUnknown ? 'unknown' : '';
        return `<div class="jr-car ${cls}" style="--car-col:${tr.color}"><span>${seg.index + 1}</span></div>`;
      }).join('');
      const speedLine = tr.stopped
        ? '停止中（駅停車を保証しません）'
        : `実測速度 ${formatActualSpeed(tr.speedKmh)} km/h`;
      const apiRouteNumber = tr.routeNumber ?? (routeAvailable ? rt.number : null);
      const routeSub = routeAvailable
        ? `${escHtml(tr.routeName || tr.routeTitle || tr.name)}${apiRouteNumber ? ` / ${escHtml(String(apiRouteNumber))}` : ''}`
        : `${escHtml(tr.routeName || tr.name)}${tr.routeId ? ` / Route ${escHtml(String(tr.routeId))}` : ' / 路線情報なし'}`;
      const partialBlock = tr.partial
        ? `<div class="jr-route-sub" style="color:#fbbf24">部分取得: 取得 ${tr.cars} 両（欠落車両は描画していません）</div>`
        : '';
      const timelineBlock = '<div class="sp-sec-h">路線タイムライン</div><div class="sp-empty">実座標 API v1 には停車駅・次駅ID・ETA・発車時刻が含まれないため、タイムラインは推定しません。</div>';

      trainViewEl.innerHTML = `
        <div class="jr-top-bar">
          <button class="icon-btn" id="btn-back-trains">← 列車一覧 (${trains.length})</button>
          <button class="icon-btn ${isFollowing ? 'primary' : ''}" id="btn-follow-train">${isFollowing ? '📍 追尾中' : '📍 追尾'}</button>
        </div>
        <div class="jr-card">
          <div class="jr-card-band" style="background:${tr.color}"></div>
          <div class="jr-card-head">
            <div class="jr-badges">
              <span class="jr-type" style="background:${svc.bg}">${escHtml(svc.label)}</span>
              <span class="jr-source-badge actual ${tr.partial ? 'partial' : ''}">${escHtml(sourceLabel)}</span>
              <span class="jr-delay source-note" title="deviationMillis の符号・意味は実機確認まで断定しません">遅延判定 未確認</span>
              <span class="dist-val">${escHtml(trainCarsLabel(tr))}</span>
            </div>
            <div class="jr-dest-row">
              <div class="jr-dest">${escHtml(destTxt)}<small>行き</small></div>
            </div>
            <div class="jr-route-sub">${routeSub}</div>
            ${partialBlock}
          </div>
          <div class="jr-consist-box">
            <div class="jr-consist-meta">
              <span class="jr-speed ${tr.stopped ? 'stopped' : ''}">${escHtml(speedLine)}</span>
              <span>次駅: ${escHtml(tr.nextStation || '不明')}</span>
            </div>
            <div class="jr-cars-strip">${carsHtml}</div>
            <div class="jr-dir-hint"><span>号車番号は API index（先頭方向・進行方向は不明）</span></div>
          </div>
          <div class="jr-actions">
            <button class="icon-btn" id="btn-center-train">地図中央へ</button>
            <button class="icon-btn" id="btn-open-rt" data-ridx="${tr.routeIdx}" ${routeAvailable ? '' : 'disabled title="路線情報なし"'}>路線詳細を見る →</button>
          </div>
        </div>
        ${timelineBlock}
      `;

      document.getElementById('btn-back-trains').onclick = () => {
        selectedTrainUid = null;
        followTrainUid = null;
        lastFollowPerf = 0;
        updateFollowBanner(null);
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
      if (btnOpenRt && routeAvailable) {
        btnOpenRt.onclick = () => { setFollowTrain(null); showRouteDetail(Number(btnOpenRt.dataset.ridx)); };
      }
      return;
    }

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
        ? `${tr.atStopName} 停車中（発車まで推定 ${tr.etaSec}秒）`
        : `推定 ${tr.speedKmh} km/h・${tr.phase === 'accel' ? '加速中' : ((tr.phase === 'brake' || tr.phase === 'decel') ? '減速中' : '巡航中')}`;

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
              <span class="jr-source-badge estimate">${escHtml(trainSourceBadgeText(tr))}</span>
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
      // Train reached terminus / disappeared
      selectedTrainUid = null;
      followTrainUid = null;
      lastFollowPerf = 0;
      updateFollowBanner(null);
    }
  }

  // Trains list view (preserve #train-filter focus while typing!)
  const q = trainFilterText.trim().toLowerCase();
  const filtered = trains.filter((t) => !q || t.name.toLowerCase().includes(q) || t.destName.toLowerCase().includes(q));
  const emptyMsg = activeRenderSource === 'vehicle'
    ? '該当する対象車両がありません。'
    : (isLiveFresh() && Boolean(liveSnapshot?.ok) ? '該当する運行中列車がありません。' : 'リアルタイム列車データ未接続です。');
  const listHtml = filtered.length === 0
    ? `<div class="sp-empty">${emptyMsg}</div>`
    : filtered
      .map((t) => {
        const isActual = t.source === 'vehicle';
        const status = isActual
          ? (t.stopped ? '停止中' : `実測 ${formatActualSpeed(t.speedKmh)} km/h${t.nextStation ? ` 次駅:${t.nextStation}` : ''}`)
          : (t.stopped ? `${t.atStopName} 停車中` : `${t.speedKmh}km/h → ${t.nextStopName}`);
        const rightTxt = isActual
          ? (t.stopped ? '停止中' : `${formatActualSpeed(t.speedKmh)} km/h`)
          : (t.stopped ? `発${t.etaSec}s` : `着${t.etaSec}s`);
        const badge = trainSourceBadgeIconHtml(t);
        return `<div class="jr-list-card" style="border-left-color:${t.color}" data-tuid="${escHtml(t.uid)}">
          <div class="route-main">
            <div class="route-name">${badge} ${escHtml(t.name)} <span style="color:#9ca3af;font-weight:500">→ ${escHtml(t.destName || '不明')}${t.destName ? '行' : ''}</span></div>
            <div class="route-sub">${escHtml(trainCarsLabel(t))} · ${escHtml(status)}</div>
          </div>
          <span class="dist-val">${escHtml(rightTxt)}</span>
        </div>`;
      })
      .join('');

  let listBody = document.getElementById('train-list-body');
  if (!listBody) {
    trainViewEl.innerHTML = `
      <input id="train-filter" type="search" class="sp-input" value="${escHtml(trainFilterText)}" placeholder="表示中の列車 (${trains.length}本) を絞り込み...">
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
    if (tf) tf.placeholder = `表示中の列車 (${trains.length}本) を絞り込み...`;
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
          const eta = a.arrSec <= 2
            ? '停車中'
            : (a.depSec >= 60 ? `${Math.floor(a.depSec / 60)}分${a.depSec % 60}秒` : `あと${Math.max(0, a.depSec)}秒`);
          const depClock = fmtClock(a.depEpochMs);
          const dev = a.devSec > 1 ? ` (+${a.devSec}s)` : '';
          return `<div class="route-pill" style="border-left-color:${a.route.color}" data-ridx="${a.rIdx}">
            <div class="route-main">
              <div class="route-name">${routeModeBadgeHtml(a.route)}${escHtml(a.title)}${pfBadgeHtml(a.pf)}</div>
              <div class="route-sub">→ ${escHtml(a.dest)} 方面${escHtml(dev)}</div>
            </div>
            <span class="dist-val">${depClock ? `${depClock} ` : ''}${eta}</span>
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

function getTransitCtx() {
  return {
    routes: overlay?.routes || [],
    stations: mtrStations,
    throughOutByRouteIdx,
    liveSnapshot,
  };
}

function findDirectRoutes(stationIds) {
  return findDirectRoutesCore(getTransitCtx(), stationIds);
}

function findMultiRouteCandidates(stationIds, sortMode = 'fastest', maxCands = 5) {
  return findMultiRouteCandidatesCore(getTransitCtx(), stationIds, sortMode, maxCands);
}

function evaluateCandidateRealtime(cand, nowEpochMs, dtSinceFetch, minStartRelMs = 0) {
  return evaluateCandidateRealtimeCore(getTransitCtx(), cand, nowEpochMs, dtSinceFetch, minStartRelMs);
}

function findMultiRealtimeCandidates(stationIds, sortMode = 'fastest', maxCands = 5) {
  if (!hasLiveDepartures()) return [];
  const nowEpochMs = Date.now();
  const dtSinceFetch = liveBaseOffsetMs + Math.max(0, performance.now() - liveFetchedPerf);
  return findMultiRealtimeCandidatesCore(getTransitCtx(), stationIds, { sortMode, maxCands, nowEpochMs, dtSinceFetch });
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
  const statePart = tr.source === 'vehicle'
    ? (tr.stopped ? '停止中' : `実測 ${formatActualSpeed(tr.speedKmh)}km/h`)
    : (tr.stopped ? `${tr.atStopName || ''}停車中` : `${tr.speedKmh}km/h`);
  const srcPart = tr.source === 'vehicle' ? trainSourceBadgeText(tr) : (tr.hybrid ? trainSourceBadgeText(tr) : VEHICLE_BADGE_LABELS.estimate);
  const detail = [destPart, statePart, srcPart].filter(Boolean).join('・');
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
  syncVehiclePollingActivity();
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
      noteViewportInteraction();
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
        noteViewportInteraction();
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
    const stateTxt = trainHoverStateText(tr);
    if (tr.source === 'vehicle') {
      near = ` | 🚆 ${tr.name} (${trainCarsLabel(tr)}・${trainSourceBadgeText(tr)}) | ${stateTxt}`;
    } else {
      const devTxt = tr.devSec > 1 ? ` / +${tr.devSec}秒` : '';
      near = ` | 🚆 ${tr.name} (${tr.cars}両・${Math.round(tr.cars * tr.carLen)}m) | ${stateTxt}${devTxt}`;
    }
  }
  canvas.style.cursor = (st || tr) ? 'pointer' : (mapPickTarget ? 'crosshair' : 'grab');
  hudCoords.textContent = `X=${bx}, Z=${bz} (r.${bx >> 9}.${bz >> 9}, z${pickZoomLevel()})${near}`;
});

function endPointer(e) {
  if (!pointers.has(e.pointerId)) return;
  pointers.delete(e.pointerId);
  if (pointers.size === 0) {
    canvas.classList.remove('dragging');
    noteViewportInteraction();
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
  noteViewportInteraction();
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
      hasLiveMotion: () => hasRenderableLiveMotion(performance.now()),
      onCameraChange: ({ yaw, pxPerBlock }) => {
        updateCompass(yaw, true);
        updateScaleBar(pxPerBlock, true);
      },
      onVersionedDataNotFound: (url) => {
        reportVersionedDataNotFound(url);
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
          const stateTxt = trainHoverStateText(tr);
          hudCoords.textContent = `🚆 ${tr.name} (${trainCarsLabel(tr)}・${trainSourceBadgeText(tr)}) | ${stateTxt}`;
        } else {
          hudCoords.textContent = HUD_3D_HINT;
        }
      },
    });
    if (manifest && overlay) {
      view3d.setData(manifest, overlay, mtrStations, createStations, tileExt);
    }
    view3d.setLiveProvider(() => {
      const nowPerf = performance.now();
      const trains = layers.trains ? getRenderableTrains(nowPerf) : [];
      if (layers.trains) {
        liveTrainsCache = trains;
        updateLiveBadge(nowPerf, trains);
      }
      const fresh = isLiveFresh(nowPerf);
      const followTrain = followTrainUid ? (trains.find((t) => t.uid === followTrainUid) || null) : null;
      if (followTrainUid) {
        if (followTrain) updateFollowBanner(followTrain);
        else {
          followTrainUid = null;
          lastFollowPerf = 0;
          updateFollowBanner(null);
        }
      } else if (_lastFollowBannerSig) {
        updateFollowBanner(null);
      }
      if (vehicleDiagEnabled) maybeRecordVehicleDiagResource(nowPerf);
      const diagAvailability = vehicleDiagEnabled
        ? evaluateDiagnosticOverlayAvailability({ enabled: true, state: vehicleState, nowPerf })
        : null;
      return {
        trains,
        players: (layers.players && fresh) ? livePlayersCache : [],
        followTrain,
        coordPins,
        diagnostic: diagAvailability?.current ? {
          current: true,
          estimateTrains: vehicleDiagEstimateTrains,
          realTrains: vehicleDiagRealTrains,
          pairLines: vehicleDiagPairLines,
          realCenters: vehicleDiagRealCenters,
          estimateCenters: vehicleDiagEstimateCenters,
          manualPairs: vehicleDiagManualPairs,
        } : null,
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
  syncVehiclePollingActivity();
};
document.getElementById('btn-close-panel').onclick = () => {
  sidePanel.classList.add('hidden');
  if (layers.grid) scheduleRender();
  syncVehiclePollingActivity();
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
    if (key === 'trains') syncVehiclePollingActivity();
  });
}

if (typeof document !== 'undefined') {
  document.addEventListener('visibilitychange', () => {
    // Diagnostic overlays are not carried across tab hide/restore; wait for a newly accepted
    // snapshot to recompute them at its capturedAt (historical statistics remain intact).
    if (vehicleDiagEnabled) {
      clearVehicleDiagnosticOverlay('inactive');
      renderVehicleDiagnosticsUi(false);
    }
    syncVehiclePollingActivity();
    if (!document.hidden) {
      scheduleRender();
      ensureLiveAnimLoop();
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

  // 4. Unified live trains (real vehicle coordinates or estimate-only fallback)
  const activeTrains = getRenderableTrains(performance.now());
  const trainHits = activeTrains
    .filter((t) =>
      q === '列車' || q === '電車' || q === '運行' ||
      (t.name || '').toLowerCase().includes(q) ||
      (t.destName || '').toLowerCase().includes(q) ||
      (t.atStopName || '').toLowerCase().includes(q) ||
      (t.nextStopName || '').toLowerCase().includes(q) ||
      (t.nextStation || '').toLowerCase().includes(q)
    )
    .slice(0, 6);
  if (trainHits.length > 0) {
    const rows = trainHits.map((tr) => {
      const idx = actions.length;
      actions.push(() => selectLiveTrain(tr, true));
      const stTxt = tr.source === 'vehicle'
        ? (tr.stopped ? '停止中' : `実測 ${formatActualSpeed(tr.speedKmh)}km/h`)
        : (tr.stopped ? `${tr.atStopName}停` : `${tr.speedKmh}km/h`);
      return `<div class="dd-item" data-sidx="${idx}"><span class="dd-left"><span class="tag-train" style="border-left:3px solid ${tr.color}">列車</span><span class="dd-name">${escHtml(tr.name)} → ${escHtml(tr.destName || '不明')}${tr.destName ? '行' : ''}</span></span><span class="dd-coord">${escHtml(trainCarsLabel(tr))} · ${escHtml(stTxt)}</span></div>`;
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

  // L-09: Load only manifest + overlay before first paint; load network.json asynchronously without blocking initial map!
  // manifest is private, no-cache (revalidated with ETag); it is also the update
  // check point that supplies immutable versioned URLs for all map data layers.
  manifest = await fetchManifestForCheck();
  dataUrls = createDataUrls(manifest);
  manifestUpdateChecker = createManifestUpdateChecker({
    getCurrentManifest: () => manifest,
    fetchManifest: fetchManifestForCheck,
    onUpdateAvailable: () => showUpdateBanner(),
  });
  const [oRes, supportsJxl] = await Promise.all([
    fetch(dataUrls.overlay()),
    detectJxlSupport(),
  ]);
  if (oRes.status === 401) { location.href = '/auth/login'; return; }
  if (!oRes.ok) throw new Error(`overlay HTTP ${oRes.status}`);
  overlay = await oRes.json();

  const availableExts = Array.isArray(manifest.availableExts) && manifest.availableExts.length
    ? manifest.availableExts
    : (manifest.format === 'both' ? ['jxl', 'webp'] : [manifest.primaryExt || 'jxl']);
  if (availableExts.includes('jxl') && availableExts.includes('webp')) {
    tileExt = supportsJxl ? 'jxl' : 'webp';
  } else {
    tileExt = manifest.primaryExt || availableExts[0] || 'jxl';
  }
  tileVer = dataUrls.legacyVer;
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

  // Start non-blocking Network topology load and the selected train data mode.
  try {
    const params = new URLSearchParams(location.search);
    const configuredDefault = typeof window !== 'undefined' ? window.__RAIL_MAP_DEFAULT_TRAIN_MODE : null;
    const disabledModes = typeof window !== 'undefined' && Array.isArray(window.__RAIL_MAP_DISABLED_TRAIN_MODES)
      ? window.__RAIL_MAP_DISABLED_TRAIN_MODES : [];
    const resolvedMode = resolveInitialTrainMode(location.search, { defaultMode: configuredDefault, disabledModes });
    if (resolvedMode) trainMode = resolvedMode;
    if (params.get('vehicleDiag') === '1') {
      vehicleDiagEnabled = true;
      initVehicleDiagnostics();
    }
    if (params.get('hybridDiag') === '1') hybridDiagEnabled = true;
  } catch { /* ignore */ }
  loadNetworkTracksAsync();
  if (trainMode === 'hybrid') {
    initHybridMode();
  } else {
    pollLiveMtr();
    setInterval(pollLiveMtr, 15_000);
    if (trainMode !== 'estimate') startVehiclePolling();
  }
  ensureLiveAnimLoop();
}

bootstrap().catch((err) => {
  hudCoords.textContent = `読込エラー: ${err.message}`;
});
