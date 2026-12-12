/**
 * High-FPS (60-120fps) GPU-friendly Minecraft Terrain + MTR4/Create/FTB Chunks Tile Viewer
 * Features:
 *  - Multi-zoom 512x512 JXL/WebP tile pyramid with createImageBitmap off-thread decode
 *  - Curved MTR4 rails & Create Bezier tracks with surface/elevated/underground depth styles
 *  - MTR & Create stations with unified search, click inspector, route stop tables, and
 *    inter-station distance calculator (both straight-line & shortest rail-network path!)
 */

import { RailMap3D } from './view3d.js?v=8';

const canvas = document.getElementById('map-canvas');
const ctx = canvas.getContext('2d', { alpha: false });
const hudCoords = document.getElementById('hud-coords');
const fmtBadge = document.getElementById('fmt-badge');
const searchInput = document.getElementById('station-search');
const searchResults = document.getElementById('search-results');
const toastEl = document.getElementById('toast');

const sidePanel = document.getElementById('side-panel');
const tabInfo = document.getElementById('tab-info');
const tabMeasure = document.getElementById('tab-measure');
const tabRoutes = document.getElementById('tab-routes');
const selFrom = document.getElementById('m-from');
const selTo = document.getElementById('m-to');
const mResult = document.getElementById('m-result');
const routeFilter = document.getElementById('route-filter');
const routeList = document.getElementById('route-list');

const CELL_SIZE = 1024;
const MAX_CACHE_TILES = 360;

// Viewer state
let manifest = null;
let overlay = null;
let view3d = null;
const tileSets = new Map();
const tileCache = new Map();
let tileExt = 'jxl';

// Unified Y-aware spatial index for Painter's Algorithm grade-separated rendering
// Each cell stores a Float32Array of 6-tuples: [x1, z1, x2, z2, yBand, styleCode]
// styleCode: 0..2 = MTR (surface/underground/elevated), 10 + gauge*3 + depth = Create
const railSpatialGrid = new Map();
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

// Highlight / selection state
let selectedStation = null;
let highlightedRoute = null;
let measurePathPts = null;      // [[x, z], ...] drawn on map
let measureIsRail = false;      // true = exact curved rail path, false = straight-line fallback
let measureViaStations = [];    // [stationObj, ...] highlighted with start/transfer/end rings

// Camera
let camX = 0;
let camZ = 0;
let scale = 0.25;
let viewW = 1;
let viewH = 1;
let dpr = 1;

const layers = {
  terrain: true,
  mtr: true,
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
function scheduleRender() {
  dirty = true;
  if (!rafId) rafId = requestAnimationFrame(frame);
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
  if (tileCache.size <= MAX_CACHE_TILES) return;
  const entries = Array.from(tileCache.entries()).sort((a, b) => a[1].ts - b[1].ts);
  const dropCount = tileCache.size - Math.floor(MAX_CACHE_TILES * 0.8);
  for (let i = 0; i < dropCount; i++) {
    const [k, v] = entries[i];
    if (v.bmp && typeof v.bmp.close === 'function') v.bmp.close();
    tileCache.delete(k);
  }
}

function getTile(z, tx, ty) {
  const zSet = tileSets.get(z);
  if (!zSet || !zSet.has(`${tx},${ty}`)) return null;
  const key = `${z}/${tx}/${ty}`;
  let entry = tileCache.get(key);
  if (entry) {
    entry.ts = performance.now();
    return entry;
  }
  entry = { state: 'loading', bmp: null, ts: performance.now() };
  tileCache.set(key, entry);
  evictOldTiles();

  fetch(`/tiles/${z}/${tx}/${ty}.${tileExt}`)
    .then((res) => {
      if (res.status === 401) { location.href = '/auth/login'; throw new Error('Unauthorized'); }
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return res.blob();
    })
    .then((blob) => createImageBitmap(blob))
    .then((bmp) => {
      entry.bmp = bmp;
      entry.state = 'ready';
      entry.ts = performance.now();
      scheduleRender();
    })
    .catch(() => { entry.state = 'err'; });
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
    // 3D segment format: [x1, y1, z1, x2, y2, z2, depth]
    const cls = r[6] === 1 ? 1 : (r[6] === 2 ? 2 : 0);
    const y = (r[1] + r[4]) * 0.5;
    // 2-block elevation bands: same-level switches merge smoothly, overpasses (>=3 blocks higher) bridge cleanly!
    const yBand = Math.floor(y / 2);
    insertRailSegment(r[0], r[2], r[3], r[5], yBand, cls);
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
  vecValid = false;
  scheduleRender();
}

function scheduleVectorRefresh(delayMs = 110) {
  clearTimeout(vecRebuildTimer);
  vecRebuildTimer = setTimeout(() => {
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
          if (layers.depth) {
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
      scheduleVectorRefresh(80);
    } else {
      rebuildVectorLayer();
    }
  } else if (zoomChanged) {
    scheduleVectorRefresh(isInteracting ? 90 : 110);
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

  // 2. Optional region grid
  if (layers.grid) {
    const step = scale < 0.08 ? 2048 : 512;
    ctx.strokeStyle = 'rgba(255,255,255,0.10)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    for (let x = Math.floor(vx0 / step) * step; x <= vx1; x += step) {
      const sx = w2sX(x); ctx.moveTo(sx, 0); ctx.lineTo(sx, viewH);
    }
    for (let z = Math.floor(vz0 / step) * step; z <= vz1; z += step) {
      const sy = w2sZ(z); ctx.moveTo(0, sy); ctx.lineTo(viewW, sy);
    }
    ctx.stroke();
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

  // 8. Distance measurement highlight path (exact curved rails + start/transfer/goal station rings!)
  if (measurePathPts && measurePathPts.length >= 2) {
    ctx.save();
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    ctx.beginPath();
    measurePathPts.forEach(([x, z], i) => {
      const sx = w2sX(x), sy = w2sZ(z);
      if (i === 0) ctx.moveTo(sx, sy); else ctx.lineTo(sx, sy);
    });
    if (measureIsRail) {
      ctx.strokeStyle = 'rgba(34, 197, 94, 0.28)';
      ctx.lineWidth = 12;
      ctx.stroke();
      ctx.strokeStyle = 'rgba(13, 17, 23, 0.90)';
      ctx.lineWidth = 7.5;
      ctx.stroke();
      ctx.strokeStyle = '#4ade80';
      ctx.lineWidth = 4.2;
      ctx.stroke();
    } else {
      ctx.strokeStyle = 'rgba(13, 17, 23, 0.88)';
      ctx.lineWidth = 6.5;
      ctx.stroke();
      ctx.strokeStyle = '#4ade80';
      ctx.lineWidth = 3.2;
      ctx.setLineDash([10, 6]);
      ctx.stroke();
    }
    ctx.restore();
  }
  if (measureViaStations.length >= 2) {
    ctx.save();
    for (let i = 0; i < measureViaStations.length; i++) {
      const st = measureViaStations[i];
      const sx = w2sX(st.cx), sy = w2sZ(st.cz);
      const isStart = i === 0;
      const isEnd = i === measureViaStations.length - 1;
      const col = isStart ? '#22c55e' : (isEnd ? '#f43f5e' : '#facc15');
      const r = (isStart || isEnd) ? 8.5 : 6.5;
      ctx.beginPath();
      ctx.arc(sx, sy, r, 0, Math.PI * 2);
      ctx.fillStyle = 'rgba(13, 17, 23, 0.72)';
      ctx.fill();
      ctx.lineWidth = 2.6;
      ctx.strokeStyle = col;
      ctx.stroke();
    }
    ctx.restore();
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
}

// --- Side Panel UI (Station Info, Inter-Station Distance, Routes) ---
function openPanel(tabName) {
  sidePanel.classList.remove('hidden');
  document.querySelectorAll('.sp-tab').forEach((b) => b.classList.toggle('active', b.dataset.tab === tabName));
  tabInfo.classList.toggle('hidden', tabName !== 'info');
  tabMeasure.classList.toggle('hidden', tabName !== 'measure');
  tabRoutes.classList.toggle('hidden', tabName !== 'routes');
}

function selectStation(st, panTo = false) {
  selectedStation = st;
  if (panTo) {
    camX = st.cx;
    camZ = st.cz;
    if (scale < 0.85) scale = 1.1;
    updateHash();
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
      <button class="icon-btn primary" id="btn-set-from">ここから距離を測る</button>
      <button class="icon-btn" id="btn-set-to">終点にセット</button>
      <button class="icon-btn" id="btn-copy-tp">/tp コピー</button>
    </div>
  `;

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
              <div class="route-name">${escHtml(title)}</div>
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
    selFrom.value = st.key;
    openPanel('measure');
    recalcMeasure();
  };
  document.getElementById('btn-set-to').onclick = () => {
    selTo.value = st.key;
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
  measurePathPts = null;
  measureIsRail = false;
  measureViaStations = [];
  openPanel('routes');

  let html = `
    <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:8px">
      <button class="icon-btn" id="btn-back-routes">← 路線一覧</button>
      <button class="icon-btn" id="btn-clear-route">ハイライト解除</button>
    </div>
    <div class="route-pill selected" style="border-left-color:${rt.color}">
      <div>
        <div style="font-weight:700">${escHtml(rt.name)}</div>
        <div style="font-size:11px;color:#9ca3af">${escHtml(rt.number || '')} / ${rt.stops.length}駅</div>
      </div>
      <span class="dist-val">${fmtDistShort(rt.totalDist)}</span>
    </div>
    <div class="sp-sec-h" style="margin-top:10px">停車駅・駅間距離（線路距離 / 累計）</div>
  `;
  rt.stops.forEach((sp, i) => {
    const hop = i === 0 ? '起点' : `+${fmtDistShort(sp.trackDist)} / 計${fmtDistShort(sp.cumDist)}`;
    html += `<div class="stop-row" data-x="${sp.x}" data-z="${sp.z}" data-sid="${sp.sid ?? ''}">
      <span class="stop-dot" style="background:${rt.color}"></span>
      <span>${escHtml(sp.name.split('|')[0])}</span>
      <span class="stop-hop">${hop}</span>
    </div>`;
  });
  routeList.innerHTML = html;

  document.getElementById('btn-back-routes').onclick = () => renderRouteList();
  document.getElementById('btn-clear-route').onclick = () => { highlightedRoute = null; scheduleRender(); };
  routeList.querySelectorAll('.stop-row').forEach((el) => {
    el.onclick = () => {
      camX = Number(el.dataset.x);
      camZ = Number(el.dataset.z);
      if (scale < 0.7) scale = 0.9;
      updateHash();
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
      return `<div class="route-pill ${isSel ? 'selected' : ''}" style="border-left-color:${rt.color}" data-ridx="${rIdx}">
        <div class="route-main">
          <div class="route-name">${escHtml(title)}</div>
          <div class="route-sub">${sub ? escHtml(sub) + ' / ' : ''}${rt.stops.length}駅</div>
        </div>
        <span class="dist-val">${fmtDistShort(rt.totalDist)}</span>
      </div>`;
    })
    .join('');
  routeList.querySelectorAll('[data-ridx]').forEach((el) => {
    el.onclick = () => showRouteDetail(Number(el.dataset.ridx));
  });
}

function populateMeasureSelects() {
  const opts = ['<option value="">駅を選択...</option>'];
  opts.push('<optgroup label="MTR 駅">');
  for (const s of mtrStations) opts.push(`<option value="${s.key}">[MTR] ${escHtml(s.shortName)}</option>`);
  opts.push('</optgroup><optgroup label="Create 駅">');
  for (const s of createStations) opts.push(`<option value="${s.key}">[Create] ${escHtml(s.shortName)}</option>`);
  opts.push('</optgroup>');
  const html = opts.join('');
  selFrom.innerHTML = html;
  selTo.innerHTML = html;
}

function recalcMeasure() {
  const a = stationByKey.get(selFrom.value);
  const b = stationByKey.get(selTo.value);
  if (!a || !b) {
    measurePathPts = null;
    measureIsRail = false;
    measureViaStations = [];
    mResult.innerHTML = '<div class="sp-empty">起点駅と終点駅を選ぶと、直線距離と線路経由の最短距離を計算し、経路をマップ上にハイライトします。</div>';
    scheduleRender();
    return;
  }

  highlightedRoute = null;
  const straight = Math.hypot(b.cx - a.cx, b.cz - a.cz);
  let railHtml = '';
  if (a.kind === b.kind) {
    const adjMap = a.kind === 'mtr' ? mtrAdj : createAdj;
    const stList = a.kind === 'mtr' ? mtrStations : createStations;
    const sp = shortestStationPath(adjMap, a.id, b.id);
    if (sp) {
      measureViaStations = sp.path.map((id) => stList[id]).filter(Boolean);
      measurePathPts = (sp.pts && sp.pts.length >= 2)
        ? sp.pts
        : measureViaStations.map((st) => [st.cx, st.cz]);
      measureIsRail = true;
      let cum = 0;
      const legRows = sp.path.map((id, i) => {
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
      railHtml = `
        <div class="m-box">
          <div class="sp-sec-h">線路経由 最短距離 (${a.kind.toUpperCase()} / 実カーブ長)</div>
          <div class="m-big ${a.kind === 'create' ? 'purple' : ''}">${fmtDist(sp.dist)}</div>
          <div class="sp-sec-h" style="margin-top:8px">計測経路 (${sp.path.length}駅・マップ上にハイライト中)</div>
          <div>${legRows}</div>
        </div>
      `;
    } else {
      measurePathPts = [[a.cx, a.cz], [b.cx, b.cz]];
      measureIsRail = false;
      measureViaStations = [a, b];
      railHtml = `<div class="m-box"><div class="sp-sec-h">線路経由</div><div class="sp-empty">同一線路網では接続されていません（直線のみ表示）</div></div>`;
    }
  } else {
    measurePathPts = [[a.cx, a.cz], [b.cx, b.cz]];
    measureIsRail = false;
    measureViaStations = [a, b];
    railHtml = `<div class="m-box"><div class="sp-sec-h">線路経由</div><div class="sp-empty">MTR と Create 間のため直線距離を表示しています</div></div>`;
  }

  mResult.innerHTML = `
    ${railHtml}
    <div class="m-box">
      <div class="sp-sec-h">直線距離</div>
      <div class="m-big" style="color:#e6edf3;font-size:15px">${fmtDist(straight)}</div>
      <div class="sp-sub" style="margin:4px 0 0">ΔX=${b.cx - a.cx}, ΔZ=${b.cz - a.cz}</div>
    </div>
  `;

  mResult.querySelectorAll('[data-jump-key]').forEach((el) => {
    el.onclick = () => {
      const st = stationByKey.get(el.dataset.jumpKey);
      if (st) {
        camX = st.cx;
        camZ = st.cz;
        if (scale < 0.7) scale = 0.9;
        updateHash();
        scheduleRender();
      }
    };
  });

  // Fit entire highlighted route (including curves & detours!) into view
  let x0 = Math.min(a.cx, b.cx), x1 = Math.max(a.cx, b.cx);
  let z0 = Math.min(a.cz, b.cz), z1 = Math.max(a.cz, b.cz);
  if (measurePathPts) {
    for (const [x, z] of measurePathPts) {
      if (x < x0) x0 = x; if (x > x1) x1 = x;
      if (z < z0) z0 = z; if (z > z1) z1 = z;
    }
  }
  camX = (x0 + x1) * 0.5;
  camZ = (z0 + z1) * 0.5;
  scale = Math.max(0.02, Math.min(1.1, Math.min((viewW * 0.62) / Math.max(350, x1 - x0), (viewH * 0.72) / Math.max(350, z1 - z0))));
  updateHash();
  scheduleRender();
}

function findStationAtScreen(mx, my) {
  let bestSt = null;
  let bestD = 16;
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

function syncTopbarHeight() {
  const tb = document.getElementById('topbar');
  if (tb) {
    document.documentElement.style.setProperty('--topbar-h', `${Math.ceil(tb.getBoundingClientRect().height) + 18}px`);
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
  const x = Number(p.get('x')), z = Number(p.get('z')), s = Number(p.get('s'));
  if (Number.isFinite(x) && Number.isFinite(z) && Number.isFinite(s) && s > 0) {
    camX = x; camZ = z; scale = Math.max(0.008, Math.min(8, s));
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

canvas.addEventListener('pointerdown', (e) => {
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
      if (downPos && Math.hypot(cur.x - downPos.x, cur.y - downPos.y) > 4) dragMoved = true;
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
  const near = st ? ` | [${st.kind.toUpperCase()}] ${st.name} (クリックで詳細・距離)` : '';
  canvas.style.cursor = st ? 'pointer' : 'grab';
  hudCoords.textContent = `X=${bx}, Z=${bz} (r.${bx >> 9}.${bz >> 9}, z${pickZoomLevel()})${near}`;
});

function endPointer(e) {
  if (!pointers.has(e.pointerId)) return;
  pointers.delete(e.pointerId);
  if (pointers.size === 0) {
    canvas.classList.remove('dragging');
    if (!dragMoved) {
      const st = findStationAtScreen(e.clientX, e.clientY);
      if (st) selectStation(st, false);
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

document.getElementById('btn-zin').onclick = () => { scale = Math.min(8, scale * 1.45); updateHash(); scheduleRender(); };
document.getElementById('btn-zout').onclick = () => { scale = Math.max(0.008, scale / 1.45); updateHash(); scheduleRender(); };
document.getElementById('btn-fit').onclick = fitWorld;

// 3D WebGL Orbit View wiring
function ensureView3d() {
  if (view3d) return view3d;
  try {
    view3d = new RailMap3D(document.getElementById('view3d-overlay'));
    if (manifest && overlay) {
      view3d.setData(manifest, overlay, mtrStations, createStations, tileExt);
    }
    return view3d;
  } catch (err) {
    showToast(`3D初期化エラー: ${err.message}`);
    return null;
  }
}

function close3dView() {
  if (!view3d || !view3d.active) return;
  const pos = view3d.close();
  camX = pos.x;
  camZ = pos.z;
  updateHash();
  invalidateVectorLayer();
}

const btn3d = document.getElementById('btn-3d');
if (btn3d) {
  btn3d.onclick = () => {
    if (!manifest || !overlay) return;
    layersBar?.classList.remove('open');
    btnLayersMobile?.classList.remove('active');
    sidePanel.classList.add('hidden');
    const v3 = ensureView3d();
    if (v3) v3.open(camX, camZ, scale);
  };
}
const btn2d = document.getElementById('btn-2d');
if (btn2d) btn2d.onclick = close3dView;

const rngTerrainAlpha = document.getElementById('rng-terrain-alpha');
if (rngTerrainAlpha) {
  rngTerrainAlpha.addEventListener('input', (e) => {
    view3d?.setTerrainAlpha(Number(e.target.value) / 100);
  });
}
document.querySelectorAll('.exag-btn').forEach((btn) => {
  btn.onclick = () => {
    document.querySelectorAll('.exag-btn').forEach((b) => b.classList.toggle('active', b === btn));
    view3d?.setYExag(Number(btn.dataset.exag));
  };
});
const btn3dLabels = document.getElementById('btn-3d-labels');
if (btn3dLabels) {
  btn3dLabels.onclick = () => {
    const isOn = btn3dLabels.classList.toggle('active');
    view3d?.setShowLabels(isOn);
  };
}
const btn3dReset = document.getElementById('btn-3d-reset');
if (btn3dReset) btn3dReset.onclick = () => view3d?.resetAngle();
document.getElementById('btn-panel').onclick = () => {
  layersBar?.classList.remove('open');
  btnLayersMobile?.classList.remove('active');
  if (sidePanel.classList.contains('hidden')) openPanel(selectedStation ? 'info' : 'measure');
  else sidePanel.classList.add('hidden');
};
document.getElementById('btn-close-panel').onclick = () => sidePanel.classList.add('hidden');
document.querySelectorAll('.sp-tab').forEach((b) => {
  b.onclick = () => openPanel(b.dataset.tab);
});
selFrom.onchange = recalcMeasure;
selTo.onchange = recalcMeasure;
document.getElementById('btn-swap').onclick = () => {
  const tmp = selFrom.value; selFrom.value = selTo.value; selTo.value = tmp; recalcMeasure();
};
document.getElementById('btn-clear-measure').onclick = () => {
  selFrom.value = ''; selTo.value = ''; recalcMeasure();
};
routeFilter.addEventListener('input', renderRouteList);

for (const [id, key] of [
  ['t-terrain', 'terrain'], ['t-mtr', 'mtr'], ['t-depth', 'depth'], ['t-routes', 'routes'],
  ['t-create', 'create'], ['t-create-st', 'createSt'],
  ['t-ftb', 'ftb'], ['t-labels', 'labels'], ['t-grid', 'grid'],
]) {
  document.getElementById(id).addEventListener('change', (e) => {
    layers[key] = e.target.checked;
    if (key === 'mtr' || key === 'depth' || key === 'routes' || key === 'create' || key === 'ftb') {
      invalidateVectorLayer();
    } else {
      scheduleRender();
    }
  });
}

window.addEventListener('keydown', (e) => {
  if (view3d && view3d.active) {
    if (e.key === 'Escape') close3dView();
    return;
  }
  if (document.activeElement === searchInput || document.activeElement === routeFilter) {
    if (e.key === 'Escape') { document.activeElement.blur(); searchResults.classList.add('hidden'); }
    return;
  }
  if (e.key === '/') { e.preventDefault(); searchInput.focus(); }
  else if (e.key === '+' || e.key === '=') { scale = Math.min(8, scale * 1.4); updateHash(); scheduleRender(); }
  else if (e.key === '-') { scale = Math.max(0.008, scale / 1.4); updateHash(); scheduleRender(); }
  else if (e.key === '0') { fitWorld(); }
});

// Unified Station Search (MTR + Create)
function updateSearchDropdown() {
  const q = searchInput.value.trim().toLowerCase();
  if (!q) { searchResults.classList.add('hidden'); return; }
  const matches = allStations.filter((s) => s.name.toLowerCase().includes(q)).slice(0, 18);
  if (matches.length === 0) {
    searchResults.innerHTML = '<div class="dd-item">該当する駅がありません</div>';
  } else {
    searchResults.innerHTML = matches
      .map((s) => {
        const tag = stationTagHtml(s);
        return `<div class="dd-item" data-key="${s.key}"><span class="dd-left">${tag}<span class="dd-name">${escHtml(s.shortName)}</span></span><span class="dd-coord">${s.cx},${s.cz}</span></div>`;
      })
      .join('');
    searchResults.querySelectorAll('[data-key]').forEach((el) => {
      el.onclick = () => {
        const st = stationByKey.get(el.dataset.key);
        searchResults.classList.add('hidden');
        if (st) selectStation(st, true);
      };
    });
  }
  searchResults.classList.remove('hidden');
}
searchInput.addEventListener('input', updateSearchDropdown);
searchInput.addEventListener('focus', updateSearchDropdown);
document.addEventListener('click', (e) => {
  if (!e.target.closest('.search-wrap')) searchResults.classList.add('hidden');
});

async function bootstrap() {
  resize();
  window.addEventListener('resize', resize);

  const [mRes, oRes] = await Promise.all([fetch('/manifest.json'), fetch('/data/overlay.json')]);
  if (mRes.status === 401 || oRes.status === 401) { location.href = '/auth/login'; return; }
  manifest = await mRes.json();
  overlay = await oRes.json();

  tileExt = manifest.format === 'both' ? 'auto' : (manifest.primaryExt || 'jxl');
  const badgeText = `${manifest.format.toUpperCase()} q${manifest.quality}`;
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

  hudCoords.textContent = `準備完了 | MTR駅:${mtrStations.length} Create駅:${createStations.length} 路線:${overlay.routes.length} | 駅クリックで距離・路線表示`;
}

bootstrap().catch((err) => {
  hudCoords.textContent = `読込エラー: ${err.message}`;
});
