/**
 * High-FPS (60-120fps) GPU-friendly Minecraft Terrain + MTR4/Create/FTB Chunks Tile Viewer
 *
 * Key optimizations for silky-smooth dragging & zooming:
 *  1. requestAnimationFrame coalescing (never draws synchronously in pointermove)
 *  2. Multi-zoom 512x512 tile pyramid (z0..z4) decoded off-main-thread via createImageBitmap()
 *  3. Manifest tile availability index (zero 404 requests for ungenerated regions)
 *  4. Parent-tile fallback while child tiles stream in (zero visual flash)
 *  5. 1024-block spatial grid culling for MTR rails & Create tracks
 *  6. Pre-measured station label widths (zero ctx.measureText calls during pan/zoom)
 */

const canvas = document.getElementById('map-canvas');
const ctx = canvas.getContext('2d', { alpha: false, desynchronized: true });
const hudCoords = document.getElementById('hud-coords');
const fmtBadge = document.getElementById('fmt-badge');
const searchInput = document.getElementById('station-search');
const searchResults = document.getElementById('search-results');
const toastEl = document.getElementById('toast');

const CELL_SIZE = 1024;
const MAX_CACHE_TILES = 360;

// Viewer state
let manifest = null;
let overlay = null;
let tileSets = new Map(); // z -> Set("tx,ty")
let tileCache = new Map(); // "z/tx/ty" -> { state: 'loading'|'ready'|'err', bmp, ts }
let tileExt = 'jxl';

// Spatial index for fast viewport-only vector drawing
const mtrBuckets = [new Map(), new Map(), new Map()]; // [surface, underground, elevated]
const createBuckets = [new Map(), new Map(), new Map()]; // [surface, underground, elevated]
let stationsPrepped = []; // { name, shortName, cx, cz, x1, x2, z1, z2, labelW }

// Camera (world coords at viewport center, scale = CSS pixels per block)
let camX = 0;
let camZ = 0;
let scale = 0.25;
let viewW = 1;
let viewH = 1;
let dpr = 1;

// Layer flags
const layers = {
  terrain: true,
  mtr: true,
  routes: false,
  create: true,
  ftb: true,
  labels: true,
  grid: false,
};

// rAF render scheduler
let dirty = true;
let rafId = 0;
function scheduleRender() {
  dirty = true;
  if (!rafId) {
    rafId = requestAnimationFrame(frame);
  }
}

function showToast(msg) {
  toastEl.textContent = msg;
  toastEl.classList.remove('hidden');
  clearTimeout(showToast._t);
  showToast._t = setTimeout(() => toastEl.classList.add('hidden'), 1800);
}

// Coordinate conversions
function w2sX(wx) { return (wx - camX) * scale + viewW * 0.5; }
function w2sZ(wz) { return (wz - camZ) * scale + viewH * 0.5; }
function s2wX(sx) { return (sx - viewW * 0.5) / scale + camX; }
function s2wZ(sy) { return (sy - viewH * 0.5) / scale + camZ; }

function pickZoomLevel() {
  if (!manifest) return 0;
  // At z, 1 tile pixel = 2^z blocks, so 1:1 display is scale = 1 / 2^z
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

  const url = `/tiles/${z}/${tx}/${ty}.${tileExt}`;
  fetch(url)
    .then((res) => {
      if (res.status === 401) {
        location.href = '/auth/login';
        throw new Error('Unauthorized');
      }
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
    .catch(() => {
      entry.state = 'err';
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

function insertSegmentBuckets(map, x1, z1, x2, z2) {
  const gx0 = Math.floor(Math.min(x1, x2) / CELL_SIZE);
  const gx1 = Math.floor(Math.max(x1, x2) / CELL_SIZE);
  const gz0 = Math.floor(Math.min(z1, z2) / CELL_SIZE);
  const gz1 = Math.floor(Math.max(z1, z2) / CELL_SIZE);
  for (let gx = gx0; gx <= gx1; gx++) {
    for (let gz = gz0; gz <= gz1; gz++) {
      const k = `${gx},${gz}`;
      let arr = map.get(k);
      if (!arr) { arr = []; map.set(k, arr); }
      arr.push(x1, z1, x2, z2);
    }
  }
}

function finalizeBuckets(map) {
  for (const [k, arr] of map.entries()) {
    map.set(k, new Float32Array(arr));
  }
}

function buildSpatialIndexes() {
  for (const m of mtrBuckets) m.clear();
  for (const m of createBuckets) m.clear();
  if (!overlay) return;

  for (const r of overlay.mtrRails) {
    const cls = r[4] === 1 ? 1 : (r[4] === 2 ? 2 : 0);
    insertSegmentBuckets(mtrBuckets[cls], r[0], r[1], r[2], r[3]);
  }
  for (const m of mtrBuckets) finalizeBuckets(m);

  for (const c of overlay.createRails) {
    const cls = c[4] === 1 ? 1 : (c[4] === 2 ? 2 : 0);
    insertSegmentBuckets(createBuckets[cls], c[0], c[1], c[2], c[3]);
  }
  for (const m of createBuckets) finalizeBuckets(m);

  // Pre-measure all station labels ONCE so render loop never calls measureText()
  ctx.font = 'bold 11px system-ui, sans-serif';
  stationsPrepped = overlay.stations.map((s) => {
    const shortName = s.name.split('|')[0];
    return {
      ...s,
      shortName,
      labelW: Math.ceil(ctx.measureText(shortName).width) + 10,
    };
  });
}

function strokeSpatialBuckets(bucketMap, gx0, gx1, gz0, gz1, strokeStyle, lineWidth, dash = null) {
  ctx.beginPath();
  for (let gx = gx0; gx <= gx1; gx++) {
    for (let gz = gz0; gz <= gz1; gz++) {
      const segs = bucketMap.get(`${gx},${gz}`);
      if (!segs) continue;
      for (let i = 0; i < segs.length; i += 4) {
        ctx.moveTo(w2sX(segs[i]), w2sZ(segs[i + 1]));
        ctx.lineTo(w2sX(segs[i + 2]), w2sZ(segs[i + 3]));
      }
    }
  }
  if (dash) ctx.setLineDash(dash);
  ctx.strokeStyle = strokeStyle;
  ctx.lineWidth = lineWidth;
  ctx.stroke();
  if (dash) ctx.setLineDash([]);
}

function frame() {
  rafId = 0;
  if (!dirty) return;
  dirty = false;

  ctx.fillStyle = '#0d1117';
  ctx.fillRect(0, 0, viewW, viewH);

  const vx0 = s2wX(0);
  const vx1 = s2wX(viewW);
  const vz0 = s2wZ(0);
  const vz1 = s2wZ(viewH);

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
      const sx = w2sX(x);
      ctx.moveTo(sx, 0); ctx.lineTo(sx, viewH);
    }
    for (let z = Math.floor(vz0 / step) * step; z <= vz1; z += step) {
      const sy = w2sZ(z);
      ctx.moveTo(0, sy); ctx.lineTo(viewW, sy);
    }
    ctx.stroke();
  }

  if (!overlay) return;

  // 3. FTB Chunks claims
  if (layers.ftb && overlay.ftbClaims.length > 0) {
    const sz = Math.max(2, 16 * scale);
    ctx.fillStyle = 'rgba(239, 68, 68, 0.30)';
    ctx.strokeStyle = 'rgba(239, 68, 68, 0.78)';
    ctx.lineWidth = 0.8;
    const drawBorder = sz >= 4.5;
    for (let i = 0; i < overlay.ftbClaims.length; i++) {
      const cx = overlay.ftbClaims[i][0] * 16;
      const cz = overlay.ftbClaims[i][1] * 16;
      if (cx + 16 < vx0 || cx > vx1 || cz + 16 < vz0 || cz > vz1) continue;
      const sx = w2sX(cx);
      const sy = w2sZ(cz);
      ctx.fillRect(sx, sy, sz, sz);
      if (drawBorder) ctx.strokeRect(sx, sy, sz, sz);
    }
  }

  // 4. Optional MTR Route color polylines
  if (layers.routes && overlay.routes.length > 0) {
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    ctx.lineWidth = Math.max(2, Math.min(4, 6 * scale));
    ctx.globalAlpha = 0.72;
    for (const rt of overlay.routes) {
      ctx.strokeStyle = rt.color;
      ctx.beginPath();
      const pts = rt.pts;
      for (let i = 0; i < pts.length; i++) {
        const sx = w2sX(pts[i][0]);
        const sy = w2sZ(pts[i][1]);
        if (i === 0) ctx.moveTo(sx, sy); else ctx.lineTo(sx, sy);
      }
      ctx.stroke();
    }
    ctx.globalAlpha = 1.0;
  }

  const gx0 = Math.floor(vx0 / CELL_SIZE);
  const gx1 = Math.floor(vx1 / CELL_SIZE);
  const gz0 = Math.floor(vz0 / CELL_SIZE);
  const gz1 = Math.floor(vz1 / CELL_SIZE);

  // 5. Create Tracks (spatial culled, depth-classified)
  if (layers.create) {
    ctx.lineCap = 'round';
    const lw = Math.max(1.4, Math.min(3.4, 5 * scale));
    strokeSpatialBuckets(createBuckets[1], gx0, gx1, gz0, gz1, 'rgba(192, 132, 252, 0.80)', lw, [6, 4]);
    strokeSpatialBuckets(createBuckets[0], gx0, gx1, gz0, gz1, 'rgba(192, 132, 252, 0.94)', lw);
    strokeSpatialBuckets(createBuckets[2], gx0, gx1, gz0, gz1, '#e879f9', lw + 0.5);
  }

  // 6. MTR Rails (spatial culled, depth-classified)
  if (layers.mtr) {
    ctx.lineCap = 'round';
    const lw = Math.max(1.6, Math.min(4.2, 6 * scale));
    // Underground (dashed)
    strokeSpatialBuckets(mtrBuckets[1], gx0, gx1, gz0, gz1, 'rgba(56, 189, 248, 0.85)', lw, [6, 4]);
    // Surface (dark casing + cyan)
    if (scale >= 0.12) {
      strokeSpatialBuckets(mtrBuckets[0], gx0, gx1, gz0, gz1, 'rgba(13, 17, 23, 0.72)', lw + 2);
    }
    strokeSpatialBuckets(mtrBuckets[0], gx0, gx1, gz0, gz1, '#38bdf8', lw);
    // Elevated (dark casing + yellow)
    if (scale >= 0.12) {
      strokeSpatialBuckets(mtrBuckets[2], gx0, gx1, gz0, gz1, 'rgba(13, 17, 23, 0.82)', lw + 2.4);
    }
    strokeSpatialBuckets(mtrBuckets[2], gx0, gx1, gz0, gz1, '#facc15', lw + 0.5);
  }

  // 7. Stations & zero-measureText non-overlapping labels
  const placed = [];
  ctx.font = 'bold 11px system-ui, sans-serif';
  for (let i = 0; i < stationsPrepped.length; i++) {
    const st = stationsPrepped[i];
    if (st.cx < vx0 - 200 || st.cx > vx1 + 200 || st.cz < vz0 - 200 || st.cz > vz1 + 200) continue;
    const sx = w2sX(st.cx);
    const sy = w2sZ(st.cz);

    if (scale >= 0.45) {
      const bx1 = w2sX(st.x1), bz1 = w2sZ(st.z1);
      const bx2 = w2sX(st.x2), bz2 = w2sZ(st.z2);
      ctx.fillStyle = 'rgba(250, 204, 21, 0.16)';
      ctx.strokeStyle = 'rgba(250, 204, 21, 0.78)';
      ctx.lineWidth = 1.2;
      ctx.fillRect(bx1, bz1, bx2 - bx1, bz2 - bz1);
      ctx.strokeRect(bx1, bz1, bx2 - bx1, bz2 - bz1);
    }

    ctx.beginPath();
    ctx.arc(sx, sy, 4, 0, Math.PI * 2);
    ctx.fillStyle = '#ffffff';
    ctx.fill();
    ctx.lineWidth = 1.8;
    ctx.strokeStyle = '#0f172a';
    ctx.stroke();

    if (layers.labels) {
      const lx = sx + 7;
      const ly = sy - 8;
      const lw = st.labelW;
      const lh = 16;
      let hit = false;
      for (let j = 0; j < placed.length; j += 4) {
        if (!(lx + lw < placed[j] || lx > placed[j + 2] || ly + lh < placed[j + 1] || ly > placed[j + 3])) {
          hit = true; break;
        }
      }
      if (!hit) {
        placed.push(lx, ly, lx + lw, ly + lh);
        ctx.fillStyle = 'rgba(13, 17, 23, 0.84)';
        ctx.fillRect(lx, ly, lw, lh);
        ctx.strokeStyle = 'rgba(255,255,255,0.20)';
        ctx.lineWidth = 0.8;
        ctx.strokeRect(lx, ly, lw, lh);
        ctx.fillStyle = '#f8fafc';
        ctx.fillText(st.shortName, lx + 5, ly + 12);
      }
    }
  }
}

function resize() {
  dpr = Math.min(window.devicePixelRatio || 1, 2);
  viewW = window.innerWidth;
  viewH = window.innerHeight;
  canvas.width = Math.round(viewW * dpr);
  canvas.height = Math.round(viewH * dpr);
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  scheduleRender();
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
    const h = `#x=${Math.round(camX)}&z=${Math.round(camZ)}&s=${scale.toFixed(3)}`;
    history.replaceState(null, '', h);
  }, 250);
}

function applyHash() {
  const h = location.hash.replace(/^#/, '');
  if (!h) return false;
  const p = new URLSearchParams(h);
  const x = Number(p.get('x'));
  const z = Number(p.get('z'));
  const s = Number(p.get('s'));
  if (Number.isFinite(x) && Number.isFinite(z) && Number.isFinite(s) && s > 0) {
    camX = x; camZ = z; scale = Math.max(0.008, Math.min(8, s));
    return true;
  }
  return false;
}

// Pointer Events (unified mouse drag + touch pan + 2-finger pinch zoom!)
const pointers = new Map();
let dragMoved = false;
let prevPinchDist = 0;
let lastHoverTs = 0;

canvas.addEventListener('pointerdown', (e) => {
  canvas.setPointerCapture(e.pointerId);
  pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
  dragMoved = false;
  if (pointers.size === 1) canvas.classList.add('dragging');
  if (pointers.size === 2) {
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
      if (Math.abs(dx) > 1 || Math.abs(dy) > 1) dragMoved = true;
      camX -= dx / scale;
      camZ -= dy / scale;
      scheduleRender();
    } else if (pointers.size === 2) {
      dragMoved = true;
      const [a, b] = Array.from(pointers.values());
      const dist = Math.hypot(a.x - b.x, a.y - b.y);
      const midX = (a.x + b.x) * 0.5;
      const midY = (a.y + b.y) * 0.5;
      if (prevPinchDist > 0) {
        const wx = s2wX(midX);
        const wz = s2wZ(midY);
        scale = Math.max(0.008, Math.min(8, scale * (dist / prevPinchDist)));
        camX = wx - (midX - viewW * 0.5) / scale;
        camZ = wz - (midY - viewH * 0.5) / scale;
        scheduleRender();
      }
      prevPinchDist = dist;
    }
    return;
  }

  // Throttled HUD hover update (max 20Hz, skipped during drag)
  const now = performance.now();
  if (now - lastHoverTs < 50) return;
  lastHoverTs = now;
  const bx = Math.round(s2wX(e.clientX));
  const bz = Math.round(s2wZ(e.clientY));
  let near = '';
  let best = 24;
  for (let i = 0; i < stationsPrepped.length; i++) {
    const st = stationsPrepped[i];
    const d = Math.hypot(w2sX(st.cx) - e.clientX, w2sZ(st.cz) - e.clientY);
    if (d < best) { best = d; near = ` | 駅: ${st.name}`; }
  }
  hudCoords.textContent = `X=${bx}, Z=${bz} (r.${bx >> 9}.${bz >> 9}, z${pickZoomLevel()})${near}`;
});

function endPointer(e) {
  if (!pointers.has(e.pointerId)) return;
  pointers.delete(e.pointerId);
  if (pointers.size === 0) {
    canvas.classList.remove('dragging');
    updateHash();
  }
}
canvas.addEventListener('pointerup', endPointer);
canvas.addEventListener('pointercancel', endPointer);

// Double-click copies /tp coordinates
canvas.addEventListener('dblclick', (e) => {
  const bx = Math.round(s2wX(e.clientX));
  const bz = Math.round(s2wZ(e.clientY));
  const cmd = `/tp @s ${bx} ~ ${bz}`;
  if (navigator.clipboard) {
    navigator.clipboard.writeText(cmd).then(() => showToast(`コピー: ${cmd}`)).catch(() => {});
  }
});

// Smooth wheel zoom toward cursor
canvas.addEventListener('wheel', (e) => {
  e.preventDefault();
  const wx = s2wX(e.clientX);
  const wz = s2wZ(e.clientY);
  const factor = Math.pow(1.0018, -e.deltaY);
  scale = Math.max(0.008, Math.min(8, scale * factor));
  camX = wx - (e.clientX - viewW * 0.5) / scale;
  camZ = wz - (e.clientY - viewH * 0.5) / scale;
  updateHash();
  scheduleRender();
}, { passive: false });

// Controls & keyboard shortcuts
document.getElementById('btn-zin').onclick = () => { scale = Math.min(8, scale * 1.45); updateHash(); scheduleRender(); };
document.getElementById('btn-zout').onclick = () => { scale = Math.max(0.008, scale / 1.45); updateHash(); scheduleRender(); };
document.getElementById('btn-fit').onclick = fitWorld;

for (const [id, key] of [
  ['t-terrain', 'terrain'], ['t-mtr', 'mtr'], ['t-routes', 'routes'],
  ['t-create', 'create'], ['t-ftb', 'ftb'], ['t-labels', 'labels'], ['t-grid', 'grid'],
]) {
  document.getElementById(id).addEventListener('change', (e) => {
    layers[key] = e.target.checked;
    scheduleRender();
  });
}

window.addEventListener('keydown', (e) => {
  if (document.activeElement === searchInput) {
    if (e.key === 'Escape') { searchInput.blur(); searchResults.classList.add('hidden'); }
    return;
  }
  if (e.key === '/') { e.preventDefault(); searchInput.focus(); }
  else if (e.key === '+' || e.key === '=') { scale = Math.min(8, scale * 1.4); updateHash(); scheduleRender(); }
  else if (e.key === '-') { scale = Math.max(0.008, scale / 1.4); updateHash(); scheduleRender(); }
  else if (e.key === '0') { fitWorld(); }
});

// Station Search
function updateSearchDropdown() {
  const q = searchInput.value.trim().toLowerCase();
  if (!q) {
    searchResults.classList.add('hidden');
    return;
  }
  const matches = stationsPrepped.filter((s) => s.name.toLowerCase().includes(q)).slice(0, 15);
  if (matches.length === 0) {
    searchResults.innerHTML = '<div class="dd-item">該当する駅がありません</div>';
  } else {
    searchResults.innerHTML = matches
      .map((s) => `<div class="dd-item" data-x="${s.cx}" data-z="${s.cz}"><span>${s.shortName}</span><span class="dd-coord">${s.cx}, ${s.cz}</span></div>`)
      .join('');
    searchResults.querySelectorAll('.dd-item').forEach((el) => {
      el.onclick = () => {
        camX = Number(el.dataset.x);
        camZ = Number(el.dataset.z);
        scale = 1.25;
        searchResults.classList.add('hidden');
        updateHash();
        scheduleRender();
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
  if (mRes.status === 401 || oRes.status === 401) {
    location.href = '/auth/login';
    return;
  }
  manifest = await mRes.json();
  overlay = await oRes.json();

  tileExt = manifest.format === 'both' ? 'auto' : (manifest.primaryExt || 'jxl');
  fmtBadge.textContent = `${manifest.format.toUpperCase()} q${manifest.quality}`;

  for (const [zStr, arr] of Object.entries(manifest.tileIndex || {})) {
    const s = new Set();
    for (let i = 0; i < arr.length; i += 2) s.add(`${arr[i]},${arr[i + 1]}`);
    tileSets.set(Number(zStr), s);
  }

  buildSpatialIndexes();
  if (!applyHash()) fitWorld();
  else scheduleRender();

  hudCoords.textContent = `準備完了 | 駅:${overlay.stations.length} MTR:${overlay.mtrRails.length} Create:${overlay.createRails.length} | ダブルクリックで座標コピー`;
}

bootstrap().catch((err) => {
  hudCoords.textContent = `読込エラー: ${err.message}`;
});
