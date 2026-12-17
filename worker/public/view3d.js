/**
 * Zero-dependency WebGL 3D Orbit Viewer for rail-map.
 * Renders:
 *  - Dynamic 64x64 3D terrain heightfield meshes textured with existing 2D JXL/WebP tiles
 *  - Single-draw-call extruded 3D rail ribbons (MTR + Create + Monorail + Narrow/Wide)
 *  - Sea-level reference grid & subtle elevation pillars
 *  - Crisp Retina 2D-projected station pins & Japanese labels
 */

import { createDataUrls } from './routing/data-urls.js?v=1';

const GAUGE_RGB = [
  [0.753, 0.518, 0.988], // 0: Create standard (#c084fc)
  [0.984, 0.573, 0.235], // 1: Monorail (#fb923c)
  [0.290, 0.871, 0.502], // 2: Narrow (#4ade80)
  [0.957, 0.247, 0.369], // 3: Wide (#f43f5e)
];
const MTR_RGB = [0.220, 0.741, 0.973]; // #38bdf8 (TRAIN)
const MTR_MODE_RGB = [
  MTR_RGB,                  // 0: TRAIN
  [0.961, 0.620, 0.043],    // 1: CABLE_CAR (#f59e0b)
  [0.176, 0.831, 0.749],    // 2: BOAT (#2dd4bf)
  [0.910, 0.475, 0.976],    // 3: AIRPLANE (#e879f9)
];

// --- Minimal 4x4 Column-Major Matrix Helpers ---
function mat4Perspective(fovRad, aspect, near, far) {
  const f = 1.0 / Math.tan(fovRad * 0.5);
  const nf = 1.0 / (near - far);
  const m = new Float32Array(16);
  m[0] = f / aspect;
  m[5] = f;
  m[10] = (far + near) * nf;
  m[11] = -1;
  m[14] = 2 * far * near * nf;
  return m;
}

function mat4LookAt(ex, ey, ez, tx, ty, tz) {
  let zx = ex - tx, zy = ey - ty, zz = ez - tz;
  let zl = Math.hypot(zx, zy, zz) || 1;
  zx /= zl; zy /= zl; zz /= zl;
  // up = (0, 1, 0)
  let xx = zz, xy = 0, xz = -zx;
  let xl = Math.hypot(xx, xy, xz) || 1;
  xx /= xl; xz /= xl;
  const yx = zy * xz - zz * xy;
  const yy = zz * xx - zx * xz;
  const yz = zx * xy - zy * xx;
  const m = new Float32Array(16);
  m[0] = xx; m[1] = yx; m[2] = zx; m[3] = 0;
  m[4] = xy; m[5] = yy; m[6] = zy; m[7] = 0;
  m[8] = xz; m[9] = yz; m[10] = zz; m[11] = 0;
  m[12] = -(xx * ex + xy * ey + xz * ez);
  m[13] = -(yx * ex + yy * ey + yz * ez);
  m[14] = -(zx * ex + zy * ey + zz * ez);
  m[15] = 1;
  return m;
}

function mat4Mul(a, b) {
  const o = new Float32Array(16);
  for (let c = 0; c < 4; c++) {
    for (let r = 0; r < 4; r++) {
      o[c * 4 + r] =
        a[0 * 4 + r] * b[c * 4 + 0] +
        a[1 * 4 + r] * b[c * 4 + 1] +
        a[2 * 4 + r] * b[c * 4 + 2] +
        a[3 * 4 + r] * b[c * 4 + 3];
    }
  }
  return o;
}

function compileProgram(gl, vsSrc, fsSrc) {
  const vs = gl.createShader(gl.VERTEX_SHADER);
  gl.shaderSource(vs, vsSrc);
  gl.compileShader(vs);
  if (!gl.getShaderParameter(vs, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(vs));

  const fs = gl.createShader(gl.FRAGMENT_SHADER);
  gl.shaderSource(fs, fsSrc);
  gl.compileShader(fs);
  if (!gl.getShaderParameter(fs, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(fs));

  const prog = gl.createProgram();
  gl.attachShader(prog, vs);
  gl.attachShader(prog, fs);
  gl.linkProgram(prog);
  if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(prog));
  return prog;
}

const RAIL_VS = `
attribute vec3 aPos;
attribute vec3 aCol;
uniform mat4 uMvp;
uniform vec3 uOrigin;
uniform float uYExag;
varying vec3 vCol;
void main() {
  vec3 p = vec3(aPos.x - uOrigin.x, (aPos.y - 63.0) * uYExag, aPos.z - uOrigin.z);
  gl_Position = uMvp * vec4(p, 1.0);
  vCol = aCol;
}`;

const RAIL_FS = `
precision mediump float;
uniform float uAlpha;
varying vec3 vCol;
void main() {
  gl_FragColor = vec4(vCol, uAlpha);
}`;

const TERRAIN_VS = `
attribute vec3 aPos;
attribute vec2 aUv;
uniform mat4 uMvp;
uniform vec3 uOrigin;
uniform float uYExag;
varying vec2 vUv;
void main() {
  vec3 p = vec3(aPos.x - uOrigin.x, (aPos.y - uOrigin.y - 63.0) * uYExag, aPos.z - uOrigin.z);
  gl_Position = uMvp * vec4(p, 1.0);
  vUv = aUv;
}`;

const TERRAIN_FS = `
precision mediump float;
uniform sampler2D uTex;
uniform float uAlpha;
varying vec2 vUv;
void main() {
  vec4 c = texture2D(uTex, vUv);
  if (c.a < 0.1) discard;
  gl_FragColor = vec4(c.rgb, c.a * uAlpha);
}`;

export class RailMap3D {
  constructor(container, callbacks) {
    this.container = container;
    this.callbacks = callbacks || {};
    this.glCanvas = document.getElementById('map3d-canvas');
    this.lblCanvas = document.getElementById('label3d-canvas');
    this.lblCtx = this.lblCanvas.getContext('2d');

    this.gl = this.glCanvas.getContext('webgl', { antialias: true, alpha: false, depth: true });
    if (!this.gl) throw new Error('WebGL not supported');

    const gl = this.gl;
    this.railProg = compileProgram(gl, RAIL_VS, RAIL_FS);
    this.terrainProg = compileProgram(gl, TERRAIN_VS, TERRAIN_FS);

    this.railLoc = {
      aPos: gl.getAttribLocation(this.railProg, 'aPos'),
      aCol: gl.getAttribLocation(this.railProg, 'aCol'),
      uMvp: gl.getUniformLocation(this.railProg, 'uMvp'),
      uOrigin: gl.getUniformLocation(this.railProg, 'uOrigin'),
      uYExag: gl.getUniformLocation(this.railProg, 'uYExag'),
      uAlpha: gl.getUniformLocation(this.railProg, 'uAlpha'),
    };
    this.terrainLoc = {
      aPos: gl.getAttribLocation(this.terrainProg, 'aPos'),
      aUv: gl.getAttribLocation(this.terrainProg, 'aUv'),
      uMvp: gl.getUniformLocation(this.terrainProg, 'uMvp'),
      uOrigin: gl.getUniformLocation(this.terrainProg, 'uOrigin'),
      uYExag: gl.getUniformLocation(this.terrainProg, 'uYExag'),
      uTex: gl.getUniformLocation(this.terrainProg, 'uTex'),
      uAlpha: gl.getUniformLocation(this.terrainProg, 'uAlpha'),
    };

    // Camera orbit state
    this.targetX = 0;
    this.targetY = 72;
    this.targetZ = 0;
    this.yaw = -0.65;      // radians
    this.pitch = 0.62;     // radians (0.08 .. 1.48)
    this.dist = 650;       // blocks
    this.yExag = 2.0;
    this.terrainAlpha = 0.68;
    this.showTerrain = true;
    this.showBuildings = true;
    this.showMtr = true;
    this.showRoutes = false;
    this.showCreate = true;
    this.showCreateSt = true;
    this.showLabels = true;
    this.showTrainCars = true;
    this.showGrid = false;
    this.selectedStationKey = null;
    this.selectedTrainUid = null;
    this.pickMode = false;
    this.liveProvider = null;
    this.liveTimer = 0;
    this._lastFollowPerf = 0;

    this.active = false;
    this.dirty = true;
    this.rafId = 0;
    this.viewW = 1;
    this.viewH = 1;
    this.dpr = 1;

    // GPU buffers
    this.railVbo = null;
    this.railVertCount = 0;
    this.mtrRailVertCount = 0;
    this.routeRailVbo = null;
    this.routeRailVertCount = 0;
    this.highlightVbo = gl.createBuffer();
    this.highlightVertCount = 0;
    this.trainVbo = gl.createBuffer();
    this.trainVertCount = 0;
    this.trainBuf = new Float32Array(0);
    this.pillarVbo = null;
    this.pillarVertCount = 0;
    this.mtrPillarVertCount = 0;
    this.gridVbo = null;
    this.gridVertCount = 0;
    this.terrainIdxBuf = null;
    this.terrainIdxCount = 0;
    this._dataUrls = null;
    this._lastCameraInputAt = -Infinity;
    this._cameraSettleTimer = 0;
    this._cameraPointerActive = false;
    this.terrainCache = new Map(); // "rx,rz" -> { state, vbo, tex, hm, ts, retryAt, abort }
    this.maxTerrainRegions = 72;
    this._inflightSet = new Set();
    this._retryTimer = 0;
    this._retryAt = Infinity;
    this.bldgSet = new Set();      // "rx,rz" regions with 3D building meshes
    this.bldgVer = '1';
    this._bldgIndexLoaded = false;
    this.bldgCache = new Map();    // "rx,rz" -> { state, opaqueVbo, opaqueVerts, glassVbo, glassVerts, bytes, ts, abort }
    this.maxBldgRegions = 48;
    this.maxBldgBytes = 128 * 1024 * 1024; // 128 MiB GPU vertex buffer budget
    this.bldgBytes = 0;
    this._bldgInflight = new Set();
    this._bldgRetryTimer = 0;
    this._bldgRetryAt = Infinity;
    this._onVisChange = () => {
      if (!this.active) return;
      if (typeof document !== 'undefined' && document.hidden) {
        if (this._retryTimer) { clearTimeout(this._retryTimer); this._retryTimer = 0; this._retryAt = Infinity; }
        if (this._bldgRetryTimer) { clearTimeout(this._bldgRetryTimer); this._bldgRetryTimer = 0; this._bldgRetryAt = Infinity; }
        return;
      }
      this._scheduleTerrainRetry();
      this._scheduleBldgRetry();
    };
    this.z0TileSet = new Set();
    this.tileExt = 'jxl';
    this.tileVer = '1';
    this.stations = [];
    this._hitStations = [];
    this._hitTrains = [];

    this._initTerrainIndexBuffer();
    this._bindControls();
  }

  _initTerrainIndexBuffer() {
    // 65x65 vertices -> 64x64 quads (exact 8-block spacing) -> 64*64*6 = 24576 uint16 indices
    const gl = this.gl;
    const indices = new Uint16Array(64 * 64 * 6);
    let p = 0;
    for (let z = 0; z < 64; z++) {
      for (let x = 0; x < 64; x++) {
        const i = z * 65 + x;
        indices[p++] = i;
        indices[p++] = i + 65;
        indices[p++] = i + 1;
        indices[p++] = i + 1;
        indices[p++] = i + 65;
        indices[p++] = i + 66;
      }
    }
    this.terrainIdxBuf = gl.createBuffer();
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, this.terrainIdxBuf);
    gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, indices, gl.STATIC_DRAW);
    this.terrainIdxCount = indices.length;
  }

  /** Read a single 8x8 heightmap cell across region boundaries (returns null if that region isn't loaded). */
  _sampleTerrainCell(rx, rz, cx, cz) {
    let trx = rx;
    let trz = rz;
    let lx = cx;
    let lz = cz;
    if (lx < 0) { trx -= 1; lx += 64; }
    else if (lx >= 64) { trx += 1; lx -= 64; }
    if (lz < 0) { trz -= 1; lz += 64; }
    else if (lz >= 64) { trz += 1; lz -= 64; }
    const e = this.terrainCache.get(`${trx},${trz}`);
    if (!e || e.state !== 'ready' || !e.hm) return null;
    const v = e.hm[lz * 64 + lx];
    return v <= -500 ? 62 : v;
  }

  /**
   * Symmetric 4-cell average at grid corner (rx*512 + gx*8, rz*512 + gz*8) for gx,gz in [0..64].
   * Because adjacent regions evaluate the exact same 4 cells in the same order along shared edges/corners,
   * all region borders are bit-exact watertight with zero seams!
   */
  _sampleTerrainVertexY(rx, rz, gx, gz) {
    let sum = 0;
    let cnt = 0;
    const h00 = this._sampleTerrainCell(rx, rz, gx - 1, gz - 1);
    if (h00 !== null) { sum += h00; cnt++; }
    const h10 = this._sampleTerrainCell(rx, rz, gx, gz - 1);
    if (h10 !== null) { sum += h10; cnt++; }
    const h01 = this._sampleTerrainCell(rx, rz, gx - 1, gz);
    if (h01 !== null) { sum += h01; cnt++; }
    const h11 = this._sampleTerrainCell(rx, rz, gx, gz);
    if (h11 !== null) { sum += h11; cnt++; }
    return cnt > 0 ? sum / cnt : 62;
  }

  _buildTerrainVerts(rx, rz) {
    const verts = new Float32Array(65 * 65 * 5); // x, y, z, u, v
    const bx0 = rx * 512;
    const bz0 = rz * 512;
    let p = 0;
    for (let gz = 0; gz <= 64; gz++) {
      const wz = bz0 + gz * 8;
      const v = gz / 64;
      for (let gx = 0; gx <= 64; gx++) {
        const wx = bx0 + gx * 8;
        const u = gx / 64;
        verts[p++] = wx;
        verts[p++] = this._sampleTerrainVertexY(rx, rz, gx, gz);
        verts[p++] = wz;
        verts[p++] = u;
        verts[p++] = v;
      }
    }
    return verts;
  }

  _uploadTerrainVbo(rx, rz, entry) {
    const gl = this.gl;
    const verts = this._buildTerrainVerts(rx, rz);
    if (!entry.vbo) entry.vbo = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, entry.vbo);
    gl.bufferData(gl.ARRAY_BUFFER, verts, gl.STATIC_DRAW);
  }

  _restitchTerrainNeighbors(rx, rz) {
    for (let dx = -1; dx <= 1; dx++) {
      for (let dz = -1; dz <= 1; dz++) {
        if (dx === 0 && dz === 0) continue;
        const nrx = rx + dx;
        const nrz = rz + dz;
        const ne = this.terrainCache.get(`${nrx},${nrz}`);
        if (ne && ne.state === 'ready' && ne.hm) {
          this._uploadTerrainVbo(nrx, nrz, ne);
        }
      }
    }
  }

  setData(manifest, overlay, mtrStations, createStations, tileExt) {
    this.tileExt = tileExt;
    this._dataUrls = createDataUrls(manifest);
    this.tileVer = this._dataUrls.legacyVer;
    this.bldgVer = this._dataUrls.versions.buildings || this.tileVer;
    this.z0TileSet.clear();
    const z0 = (manifest.tileIndex && manifest.tileIndex['0']) || [];
    for (let i = 0; i < z0.length; i += 2) {
      this.z0TileSet.add(`${z0[i]},${z0[i + 1]}`);
    }
    this.stations = [...mtrStations, ...createStations];
    this.stationByHex = new Map();
    for (const s of mtrStations) {
      if (s.hexId) this.stationByHex.set(s.hexId, s);
    }
    this._buildRailGeometry(overlay);
    this.scheduleRender();
  }

  _buildRailGeometry(overlay) {
    const gl = this.gl;
    const mtr = overlay.mtrRails || [];
    const cr = overlay.createRails || [];
    // Each rail segment -> 1 horizontal ribbon (2 tris = 6 verts) + 1 vertical side skirt (2 tris = 6 verts) = 12 verts * 6 floats
    // Actually 1 horizontal ribbon (6 verts) + thin dark border underneath is super crisp & fast!
    const totalSegs = mtr.length + cr.length;
    const data = new Float32Array(totalSegs * 12 * 6); // 12 verts (top ribbon + dark lower shadow ribbon) * (x,y,z,r,g,b)
    const pillars = [];
    let off = 0;

    const pushRibbon = (x1, y1, z1, x2, y2, z2, halfW, r, g, b, lift) => {
      const dx = x2 - x1;
      const dz = z2 - z1;
      const len = Math.hypot(dx, dz);
      if (len < 0.05) return;
      const nx = (-dz / len) * halfW;
      const nz = (dx / len) * halfW;
      const ay = y1 + lift;
      const by = y2 + lift;

      // Top colored ribbon (6 verts)
      const put = (x, y, z, cr_, cg_, cb_) => {
        data[off++] = x; data[off++] = y; data[off++] = z;
        data[off++] = cr_; data[off++] = cg_; data[off++] = cb_;
      };
      // Underside dark casing slightly wider & lower (-0.35 blocks) for crisp overpass separation!
      const nx2 = nx * 1.45, nz2 = nz * 1.45;
      const ayD = ay - 0.35, byD = by - 0.35;
      put(x1 - nx2, ayD, z1 - nz2, 0.05, 0.07, 0.10);
      put(x1 + nx2, ayD, z1 + nz2, 0.05, 0.07, 0.10);
      put(x2 + nx2, byD, z2 + nz2, 0.05, 0.07, 0.10);
      put(x1 - nx2, ayD, z1 - nz2, 0.05, 0.07, 0.10);
      put(x2 + nx2, byD, z2 + nz2, 0.05, 0.07, 0.10);
      put(x2 - nx2, byD, z2 - nz2, 0.05, 0.07, 0.10);

      // Colored top ribbon
      put(x1 - nx, ay, z1 - nz, r, g, b);
      put(x1 + nx, ay, z1 + nz, r, g, b);
      put(x2 + nx, by, z2 + nz, r, g, b);
      put(x1 - nx, ay, z1 - nz, r, g, b);
      put(x2 + nx, by, z2 + nz, r, g, b);
      put(x2 - nx, by, z2 - nz, r, g, b);
    };

    for (let i = 0; i < mtr.length; i++) {
      const s = mtr[i];
      const [x1, y1, z1, x2, y2, z2, depth, mode = 0] = s;
      const baseRgb = MTR_MODE_RGB[mode] || MTR_RGB;
      // Subtle brightness tint by Y height so stacked tracks stand out even more!
      const yTint = mode === 0 ? Math.max(0.75, Math.min(1.18, 0.85 + ((y1 + y2) * 0.5 - 50) * 0.004)) : 1.0;
      const r = Math.min(1, baseRgb[0] * yTint);
      const g = Math.min(1, baseRgb[1] * yTint);
      const b = Math.min(1, baseRgb[2] * yTint);
      const hw = mode === 1 ? 0.85 : (mode === 2 ? 1.2 : (mode === 3 ? 0.95 : 1.55));
      pushRibbon(x1, y1, z1, x2, y2, z2, hw, r, g, b, mode === 2 ? 0.6 : 1.1);
      if (mode === 0 && depth === 2 && (i % 4 === 0)) {
        pillars.push(x1, y1 + 0.5, z1, 0.35, 0.45, 0.55, x1, 63, z1, 0.15, 0.2, 0.26);
      } else if (mode === 1 && (i % 3 === 0)) {
        pillars.push(x1, y1 + 0.5, z1, 0.75, 0.50, 0.12, x1, 63, z1, 0.28, 0.20, 0.08);
      }
    }
    this.mtrRailVertCount = off / 6;
    this.mtrPillarVertCount = pillars.length / 6;

    for (let i = 0; i < cr.length; i++) {
      const s = cr[i];
      const [x1, y1, z1, x2, y2, z2, depth, gauge] = s;
      const col = GAUGE_RGB[gauge] || GAUGE_RGB[0];
      const hw = gauge === 1 ? 1.75 : (gauge === 2 ? 1.1 : (gauge === 3 ? 2.0 : 1.45));
      pushRibbon(x1, y1, z1, x2, y2, z2, hw, col[0], col[1], col[2], 1.25);
      if (depth === 2 && (i % 5 === 0)) {
        pillars.push(x1, y1 + 0.5, z1, col[0] * 0.5, col[1] * 0.5, col[2] * 0.5, x1, 63, z1, 0.15, 0.2, 0.26);
      }
    }

    if (this.railVbo) gl.deleteBuffer(this.railVbo);
    this.railVbo = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, this.railVbo);
    gl.bufferData(gl.ARRAY_BUFFER, data.subarray(0, off), gl.STATIC_DRAW);
    this.railVertCount = off / 6;

    if (this.pillarVbo) gl.deleteBuffer(this.pillarVbo);
    this.pillarVbo = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, this.pillarVbo);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(pillars), gl.STATIC_DRAW);
    this.pillarVertCount = pillars.length / 6;

    // Build 3D MTR route-colored ribbons (for 路線色 toggle in 3D!)
    const routes = overlay.routes || [];
    let rtSegs = 0;
    for (let ri = 0; ri < routes.length; ri++) {
      const pts = routes[ri].pts;
      if (pts && pts.length >= 2) rtSegs += pts.length - 1;
    }
    const rData = new Float32Array(rtSegs * 12 * 6);
    let rOff = 0;
    const putR = (x, y, z, cr_, cg_, cb_) => {
      rData[rOff++] = x; rData[rOff++] = y; rData[rOff++] = z;
      rData[rOff++] = cr_; rData[rOff++] = cg_; rData[rOff++] = cb_;
    };
    for (let ri = 0; ri < routes.length; ri++) {
      const rt = routes[ri];
      const pts = rt.pts;
      if (!pts || pts.length < 2) continue;
      const [rr, rg, rb] = this._hexToRgb(rt.color || '#38bdf8');
      const halfW = 1.95;
      // Tiny per-route vertical stagger prevents shared-corridor Z-fighting
      const lift = 1.48 + (ri % 7) * 0.04;
      for (let i = 0; i < pts.length - 1; i++) {
        const a = pts[i], b = pts[i + 1];
        const x1 = a[0], z1 = a[1], y1 = Number.isFinite(a[2]) ? a[2] : 64;
        const x2 = b[0], z2 = b[1], y2 = Number.isFinite(b[2]) ? b[2] : 64;
        const dx = x2 - x1, dz = z2 - z1;
        const len = Math.hypot(dx, dz);
        if (len < 0.05) continue;
        const nx = (-dz / len) * halfW, nz = (dx / len) * halfW;
        const nx2 = nx * 1.38, nz2 = nz * 1.38;
        const ay = y1 + lift, by = y2 + lift;
        const ayD = ay - 0.25, byD = by - 0.25;
        putR(x1 - nx2, ayD, z1 - nz2, 0.05, 0.07, 0.10);
        putR(x1 + nx2, ayD, z1 + nz2, 0.05, 0.07, 0.10);
        putR(x2 + nx2, byD, z2 + nz2, 0.05, 0.07, 0.10);
        putR(x1 - nx2, ayD, z1 - nz2, 0.05, 0.07, 0.10);
        putR(x2 + nx2, byD, z2 + nz2, 0.05, 0.07, 0.10);
        putR(x2 - nx2, byD, z2 - nz2, 0.05, 0.07, 0.10);
        putR(x1 - nx, ay, z1 - nz, rr, rg, rb);
        putR(x1 + nx, ay, z1 + nz, rr, rg, rb);
        putR(x2 + nx, by, z2 + nz, rr, rg, rb);
        putR(x1 - nx, ay, z1 - nz, rr, rg, rb);
        putR(x2 + nx, by, z2 + nz, rr, rg, rb);
        putR(x2 - nx, by, z2 - nz, rr, rg, rb);
      }
    }
    if (this.routeRailVbo) gl.deleteBuffer(this.routeRailVbo);
    this.routeRailVbo = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, this.routeRailVbo);
    gl.bufferData(gl.ARRAY_BUFFER, rData.subarray(0, rOff), gl.STATIC_DRAW);
    this.routeRailVertCount = rOff / 6;

    // Build reusable sea-level reference grid (local around origin, 2000x2000 every 64 blocks)
    const gVerts = [];
    const half = 1536, step = 64;
    for (let v = -half; v <= half; v += step) {
      const isMaj = (v % 512 === 0);
      const c = isMaj ? 0.20 : 0.11;
      gVerts.push(-half, 63, v, c, c + 0.03, c + 0.06, half, 63, v, c, c + 0.03, c + 0.06);
      gVerts.push(v, 63, -half, c, c + 0.03, c + 0.06, v, 63, half, c, c + 0.03, c + 0.06);
    }
    if (this.gridVbo) gl.deleteBuffer(this.gridVbo);
    this.gridVbo = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, this.gridVbo);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(gVerts), gl.STATIC_DRAW);
    this.gridVertCount = gVerts.length / 6;
  }

  _scheduleTerrainRetry() {
    let earliest = Infinity;
    for (const [, v] of this.terrainCache) {
      if (v.state === 'err' && Number.isFinite(v.retryAt) && v.retryAt < earliest) {
        earliest = v.retryAt;
      }
    }
    if (!Number.isFinite(earliest)) return;
    if (this._retryTimer && this._retryAt <= earliest) return;
    if (this._retryTimer) clearTimeout(this._retryTimer);
    this._retryAt = earliest;
    const delay = Math.max(250, Math.ceil(earliest - performance.now()) + 100);
    this._retryTimer = setTimeout(() => {
      this._retryTimer = 0;
      this._retryAt = Infinity;
      if (!this.active) return;
      const now = performance.now();
      let cleared = 0;
      for (const [k, v] of this.terrainCache) {
        if (v.state === 'err' && now >= (v.retryAt || 0)) {
          this.terrainCache.delete(k);
          cleared++;
        }
      }
      if (cleared > 0 && !document.hidden) this.scheduleRender();
      this._scheduleTerrainRetry();
    }, delay);
  }

  _clearTerrainCache() {
    clearTimeout(this._retryTimer);
    this._retryTimer = 0;
    this._retryAt = Infinity;
    for (const [, entry] of this.terrainCache) {
      entry.abort?.abort();
      if (entry.vbo) this.gl.deleteBuffer(entry.vbo);
      if (entry.tex) this.gl.deleteTexture(entry.tex);
    }
    this.terrainCache.clear();
    this._inflightSet.clear();
  }

  _ensureTerrainRegion(rx, rz) {
    const key = `${rx},${rz}`;
    if (!this.z0TileSet.has(key)) return null;
    const now = performance.now();
    let entry = this.terrainCache.get(key);
    if (entry) {
      if (entry.state === 'err' && now >= (entry.retryAt || 0)) {
        this.terrainCache.delete(key);
      } else {
        entry.ts = now;
        return entry;
      }
    }

    // During active camera drag/zoom, reuse cached terrain only; the settle timer
    // schedules a render that fetches the final visible region rings.
    if (this._cameraPointerActive || (Number.isFinite(this._lastCameraInputAt) && now - this._lastCameraInputAt < 100)) return null;

    // Throttle concurrent fetches so fast panning doesn't saturate network/GPU
    if (this._inflightSet.size >= 8) return null;

    // Evict oldest ready/error entries first (aborting in-flight only if necessary)
    if (this.terrainCache.size >= this.maxTerrainRegions) {
      const entries = Array.from(this.terrainCache.entries()).sort((a, b) => {
        const aLoad = a[1].state === 'loading' ? 1 : 0;
        const bLoad = b[1].state === 'loading' ? 1 : 0;
        return aLoad - bLoad || a[1].ts - b[1].ts;
      });
      const [oldKey, oldVal] = entries[0];
      oldVal.abort?.abort();
      this._inflightSet.delete(oldVal);
      if (oldVal.vbo) this.gl.deleteBuffer(oldVal.vbo);
      if (oldVal.tex) this.gl.deleteTexture(oldVal.tex);
      this.terrainCache.delete(oldKey);
    }

    const abort = new AbortController();
    const useGroundTex = this.showBuildings && this.bldgSet.has(key);
    entry = { state: 'loading', vbo: null, tex: null, hm: null, useGroundTex, ts: now, retryAt: 0, abort };
    this.terrainCache.set(key, entry);
    this._inflightSet.add(entry);

    const legacyTileUrl = `/tiles/0/${rx}/${rz}.${this.tileExt}?v=${this.tileVer}`;
    const tileFallbackUrl = this._dataUrls ? this._dataUrls.tile(0, rx, rz, this.tileExt) : legacyTileUrl;
    const tileUrl = useGroundTex
      ? (this._dataUrls ? this._dataUrls.terrainTexture(rx, rz, this.bldgVer) : `/ground/${rx}/${rz}.webp?v=${this.bldgVer}`)
      : tileFallbackUrl;
    const hmUrl = this._dataUrls ? this._dataUrls.elevation(rx, rz) : `/hm/${rx}/${rz}.bin?v=${this.tileVer}`;
    let permanentMissing = false;
    const fetchTex = () =>
      fetch(tileUrl, { signal: abort.signal })
        .then((r) => {
          if (r.status === 404) {
            this._notifyVersionedDataNotFound(tileUrl);
            if (useGroundTex) {
              return fetch(tileFallbackUrl, { signal: abort.signal }).then((r2) => {
                if (r2.status === 404) {
                  this._notifyVersionedDataNotFound(tileFallbackUrl);
                  permanentMissing = true;
                  return null;
                }
                if (!r2.ok) throw new Error(`HTTP ${r2.status}`);
                return r2.blob();
              });
            }
            permanentMissing = true;
            return null;
          }
          if (!r.ok) throw new Error(`HTTP ${r.status}`);
          return r.blob();
        })
        .then((b) => (b ? createImageBitmap(b) : null));

    Promise.all([
      fetch(hmUrl, { signal: abort.signal }).then((r) => {
        if (r.status === 404) {
          this._notifyVersionedDataNotFound(hmUrl);
          permanentMissing = true;
          return null;
        }
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        return r.arrayBuffer();
      }),
      fetchTex(),
    ])
      .then(([hmBuf, bmp]) => {
        // Guard against race: if evicted or 3D closed mid-flight, release ImageBitmap & do NOT allocate GPU objects!
        if (!this.active || this.terrainCache.get(key) !== entry) {
          if (bmp && typeof bmp.close === 'function') bmp.close();
          return;
        }
        if (!hmBuf || !bmp) {
          if (bmp && typeof bmp.close === 'function') bmp.close();
          entry.abort = null;
          if (permanentMissing) {
            entry.state = 'missing';
            entry.retryAt = Infinity;
            return;
          }
          entry.state = 'err';
          entry.retryAt = performance.now() + 15_000;
          this._scheduleTerrainRetry();
          return;
        }
        const gl = this.gl;
        const hm = new Int16Array(hmBuf);
        const tex = gl.createTexture();
        gl.bindTexture(gl.TEXTURE_2D, tex);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, bmp);
        if (typeof bmp.close === 'function') bmp.close();

        entry.tex = tex;
        entry.hm = hm;
        entry.abort = null;
        entry.state = 'ready';
        entry.ts = performance.now();
        this._uploadTerrainVbo(rx, rz, entry);
        this._restitchTerrainNeighbors(rx, rz);
        this.scheduleRender();
      })
      .catch(() => {
        if (this.terrainCache.get(key) === entry) {
          entry.abort = null;
          entry.state = 'err';
          entry.retryAt = performance.now() + 15_000;
          this._scheduleTerrainRetry();
        }
      })
      .finally(() => {
        this._inflightSet.delete(entry);
        if (this.active && this._inflightSet.size < 8) this.scheduleRender();
      });
    return entry;
  }

  _isBldgRegionVisible(rx, rz) {
    const crx = Math.floor(this.targetX / 512);
    const crz = Math.floor(this.targetZ / 512);
    const rad = this.dist > 1400 ? 2 : 1;
    return Math.max(Math.abs(rx - crx), Math.abs(rz - crz)) <= rad;
  }

  _scheduleBldgRetry() {
    if (!this.active) return;
    if (typeof document !== 'undefined' && document.hidden) {
      if (this._bldgRetryTimer) {
        clearTimeout(this._bldgRetryTimer);
        this._bldgRetryTimer = 0;
        this._bldgRetryAt = Infinity;
      }
      return;
    }
    let earliest = Infinity;
    for (const [k, v] of this.bldgCache) {
      if (v.state !== 'err' || !Number.isFinite(v.retryAt)) continue;
      const [rx, rz] = k.split(',').map(Number);
      if (!this._isBldgRegionVisible(rx, rz)) continue;
      if (v.retryAt < earliest) earliest = v.retryAt;
    }
    if (!Number.isFinite(earliest)) {
      if (this._bldgRetryTimer) {
        clearTimeout(this._bldgRetryTimer);
        this._bldgRetryTimer = 0;
        this._bldgRetryAt = Infinity;
      }
      return;
    }
    if (this._bldgRetryTimer && this._bldgRetryAt <= earliest) return;
    if (this._bldgRetryTimer) clearTimeout(this._bldgRetryTimer);
    this._bldgRetryAt = earliest;
    const delay = Math.max(50, Math.ceil(earliest - performance.now()) + 100);
    this._bldgRetryTimer = setTimeout(() => {
      this._bldgRetryTimer = 0;
      this._bldgRetryAt = Infinity;
      if (!this.active) return;
      if (typeof document !== 'undefined' && document.hidden) return;
      const now = performance.now();
      let visibleCleared = 0;
      for (const [k, v] of this.bldgCache) {
        if (v.state !== 'err' || now < (v.retryAt || 0)) continue;
        this.bldgCache.delete(k);
        const [rx, rz] = k.split(',').map(Number);
        if (this._isBldgRegionVisible(rx, rz)) visibleCleared++;
      }
      if (visibleCleared > 0) this.scheduleRender();
      this._scheduleBldgRetry();
    }, delay);
  }

  _clearBldgCache() {
    clearTimeout(this._bldgRetryTimer);
    this._bldgRetryTimer = 0;
    this._bldgRetryAt = Infinity;
    for (const [, v] of this.bldgCache) {
      v.abort?.abort();
      if (v.opaqueVbo) this.gl.deleteBuffer(v.opaqueVbo);
      if (v.glassVbo) this.gl.deleteBuffer(v.glassVbo);
    }
    this.bldgCache.clear();
    this.bldgBytes = 0;
    this._bldgInflight.clear();
  }

  _evictBldgCache(protectKey = null, targetRegions = this.maxBldgRegions, targetBytes = this.maxBldgBytes, minEvictDist = -1) {
    if (this.bldgCache.size <= targetRegions && this.bldgBytes <= targetBytes) return true;
    const crx = Math.floor(this.targetX / 512);
    const crz = Math.floor(this.targetZ / 512);
    const entries = Array.from(this.bldgCache.entries())
      .filter(([k]) => k !== protectKey)
      .map(([k, v]) => {
        const [rx, rz] = k.split(',').map(Number);
        const dist = Math.max(Math.abs(rx - crx), Math.abs(rz - crz));
        return [k, v, dist];
      })
      .filter(([, , dist]) => minEvictDist < 0 || dist > minEvictDist)
      .sort((a, b) => {
        const aLoad = a[1].state === 'loading' ? 1 : 0;
        const bLoad = b[1].state === 'loading' ? 1 : 0;
        if (aLoad !== bLoad) return aLoad - bLoad;
        return b[2] - a[2] || a[1].ts - b[1].ts; // evict farthest region first
      });
    for (const [oldKey, oldVal] of entries) {
      if (this.bldgCache.size <= targetRegions && this.bldgBytes <= targetBytes) break;
      oldVal.abort?.abort();
      this._bldgInflight.delete(oldVal);
      if (oldVal.opaqueVbo) this.gl.deleteBuffer(oldVal.opaqueVbo);
      if (oldVal.glassVbo) this.gl.deleteBuffer(oldVal.glassVbo);
      this.bldgBytes = Math.max(0, this.bldgBytes - (oldVal.bytes || 0));
      this.bldgCache.delete(oldKey);
    }
    return this.bldgCache.size <= targetRegions && this.bldgBytes <= targetBytes;
  }

  _notifyVersionedDataNotFound(url) {
    if (!url || !this._dataUrls?.hasVersioning) return;
    if (!String(url).startsWith('/v/')) return;
    try { this.callbacks?.onVersionedDataNotFound?.(url); } catch { /* ignore */ }
  }

  _loadBldgIndex() {
    if (this._bldgIndexLoaded) return;
    this._bldgIndexLoaded = true;
    const idxUrl = this._dataUrls ? this._dataUrls.buildingsIndex() : `/bldg/index.json?v=${this.tileVer}`;
    fetch(idxUrl)
      .then((r) => {
        if (r.status === 404) this._notifyVersionedDataNotFound(idxUrl);
        return r.ok ? r.json() : null;
      })
      .then((idx) => {
        if (!idx || !Array.isArray(idx.regions)) return;
        this.bldgSet.clear();
        for (let i = 0; i < idx.regions.length; i += 2) {
          this.bldgSet.add(`${idx.regions[i]},${idx.regions[i + 1]}`);
        }
        if (this._dataUrls?.versions?.buildings) this.bldgVer = this._dataUrls.versions.buildings;
        else this.bldgVer = String(Date.parse(idx.generatedAt || '') || this.tileVer);
        // Evict any terrain tiles that loaded before bldgSet arrived so they swap to clean natural-ground textures
        if (this.showBuildings) {
          for (const [k, v] of Array.from(this.terrainCache.entries())) {
            if (this.bldgSet.has(k) && !v.useGroundTex) {
              v.abort?.abort();
              this._inflightSet.delete(v);
              if (v.vbo) this.gl.deleteBuffer(v.vbo);
              if (v.tex) this.gl.deleteTexture(v.tex);
              this.terrainCache.delete(k);
            }
          }
        }
        if (this.active && this.showBuildings) this.scheduleRender();
      })
      .catch(() => {});
  }

  _buildBldgVbo(dv, startByte, count, bx0, bz0) {
    if (count <= 0) return { vbo: null, verts: 0 };
    const FACE_SHADE = [1.0, 0.50, 0.84, 0.78, 0.72, 0.66];
    const arr = new Float32Array(count * 36); // 6 verts * 6 floats (x,y,z,r,g,b)
    let p = 0;
    let off = startByte;
    for (let i = 0; i < count; i++) {
      const lx = dv.getUint16(off, true);
      const y0 = dv.getInt16(off + 2, true);
      const lz = dv.getUint16(off + 4, true);
      const w = dv.getUint8(off + 6);
      const h = dv.getUint8(off + 7);
      const face = dv.getUint8(off + 8);
      const sh = FACE_SHADE[face] || 0.8;
      const cr = (dv.getUint8(off + 9) / 255) * sh;
      const cg = (dv.getUint8(off + 10) / 255) * sh;
      const cb = (dv.getUint8(off + 11) / 255) * sh;
      off += 12;

      const x0 = bx0 + lx;
      const z0 = bz0 + lz;
      let ax, ay, az, bx, by, bz, cx, cy, cz, dx, dy, dz;
      if (face === 0) { // +Y top
        const y = y0 + 1;
        ax = x0; ay = y; az = z0;
        bx = x0; by = y; bz = z0 + h;
        cx = x0 + w; cy = y; cz = z0 + h;
        dx = x0 + w; dy = y; dz = z0;
      } else if (face === 1) { // -Y bottom
        const y = y0;
        ax = x0; ay = y; az = z0;
        bx = x0 + w; by = y; bz = z0;
        cx = x0 + w; cy = y; cz = z0 + h;
        dx = x0; dy = y; dz = z0 + h;
      } else if (face === 2) { // +X east
        const x = x0 + 1;
        ax = x; ay = y0; az = z0;
        bx = x; by = y0 + h; bz = z0;
        cx = x; cy = y0 + h; cz = z0 + w;
        dx = x; dy = y0; dz = z0 + w;
      } else if (face === 3) { // -X west
        const x = x0;
        ax = x; ay = y0; az = z0;
        bx = x; by = y0; bz = z0 + w;
        cx = x; cy = y0 + h; cz = z0 + w;
        dx = x; dy = y0 + h; dz = z0;
      } else if (face === 4) { // +Z south
        const z = z0 + 1;
        ax = x0; ay = y0; az = z;
        bx = x0 + w; by = y0; bz = z;
        cx = x0 + w; cy = y0 + h; cz = z;
        dx = x0; dy = y0 + h; dz = z;
      } else { // 5: -Z north
        const z = z0;
        ax = x0; ay = y0; az = z;
        bx = x0; by = y0 + h; bz = z;
        cx = x0 + w; cy = y0 + h; cz = z;
        dx = x0 + w; dy = y0; dz = z;
      }

      arr[p++] = ax; arr[p++] = ay; arr[p++] = az; arr[p++] = cr; arr[p++] = cg; arr[p++] = cb;
      arr[p++] = bx; arr[p++] = by; arr[p++] = bz; arr[p++] = cr; arr[p++] = cg; arr[p++] = cb;
      arr[p++] = cx; arr[p++] = cy; arr[p++] = cz; arr[p++] = cr; arr[p++] = cg; arr[p++] = cb;
      arr[p++] = ax; arr[p++] = ay; arr[p++] = az; arr[p++] = cr; arr[p++] = cg; arr[p++] = cb;
      arr[p++] = cx; arr[p++] = cy; arr[p++] = cz; arr[p++] = cr; arr[p++] = cg; arr[p++] = cb;
      arr[p++] = dx; arr[p++] = dy; arr[p++] = dz; arr[p++] = cr; arr[p++] = cg; arr[p++] = cb;
    }
    const gl = this.gl;
    const vbo = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, vbo);
    gl.bufferData(gl.ARRAY_BUFFER, arr, gl.STATIC_DRAW);
    return { vbo, verts: count * 6 };
  }

  _ensureBldgRegion(rx, rz, curRad = 1) {
    const key = `${rx},${rz}`;
    if (!this.bldgSet.has(key)) return null;
    const now = performance.now();
    const crx = Math.floor(this.targetX / 512);
    const crz = Math.floor(this.targetZ / 512);
    const camSig = `${crx},${crz},${curRad}`;
    const reqDist = Math.max(Math.abs(rx - crx), Math.abs(rz - crz));

    let entry = this.bldgCache.get(key);
    if (entry) {
      if (entry.state === 'err' && now >= entry.retryAt) {
        this.bldgCache.delete(key);
      } else if (entry.state === 'budget' && entry.budgetCam !== camSig) {
        this.bldgCache.delete(key);
      } else {
        entry.ts = now;
        if (entry.state === 'err') this._scheduleBldgRetry();
        return entry;
      }
    }
    if (this._cameraPointerActive || (Number.isFinite(this._lastCameraInputAt) && now - this._lastCameraInputAt < 100)) return null;
    if (this._bldgInflight.size >= 4) return null;

    // Evict strictly farther regions before fetching; never thrash closer visible regions!
    if (this.bldgCache.size >= this.maxBldgRegions || this.bldgBytes >= this.maxBldgBytes) {
      const hasRoom = this._evictBldgCache(
        null,
        Math.max(0, this.maxBldgRegions - 1),
        this.maxBldgBytes,
        reqDist
      );
      if (!hasRoom && this.bldgBytes >= this.maxBldgBytes) {
        const skipped = { state: 'budget', opaqueVbo: null, opaqueVerts: 0, glassVbo: null, glassVerts: 0, bytes: 0, ts: now, retryAt: 0, budgetCam: camSig, abort: null };
        this.bldgCache.set(key, skipped);
        return skipped;
      }
    }

    const abort = new AbortController();
    entry = { state: 'loading', opaqueVbo: null, opaqueVerts: 0, glassVbo: null, glassVerts: 0, bytes: 0, ts: now, retryAt: 0, budgetCam: '', abort };
    this.bldgCache.set(key, entry);
    this._bldgInflight.add(entry);

    const bldgUrl = this._dataUrls
      ? this._dataUrls.building(rx, rz, this.bldgVer)
      : `/bldg/${rx}/${rz}.bin?v=${this.bldgVer}`;
    fetch(bldgUrl, { signal: abort.signal })
      .then((r) => {
        if (r.status === 404) {
          this._notifyVersionedDataNotFound(bldgUrl);
          return { notFound: true };
        }
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        return r.arrayBuffer().then((buf) => ({ buf }));
      })
      .then(async (asset) => {
        if (!asset || asset.notFound) return { notFound: true };
        const rawBuf = asset.buf;
        if (!rawBuf || rawBuf.byteLength < 16) return { buf: null };
        const u8 = new Uint8Array(rawBuf);
        let buf = rawBuf;
        if (u8[0] === 0x1f && u8[1] === 0x8b && typeof DecompressionStream === 'function') {
          const ds = new DecompressionStream('gzip');
          buf = await new Response(new Blob([rawBuf]).stream().pipeThrough(ds)).arrayBuffer();
        }
        return { buf };
      })
      .then((result) => {
        if (!this.active || this.bldgCache.get(key) !== entry) return;
        if (result?.notFound) {
          entry.abort = null;
          entry.state = 'missing';
          entry.retryAt = Infinity;
          return;
        }
        const buf = result?.buf || null;
        if (!buf || buf.byteLength < 16) {
          entry.abort = null;
          entry.state = 'err';
          entry.retryAt = performance.now() + 20_000;
          this._scheduleBldgRetry();
          return;
        }
        const dv = new DataView(buf);
        // Check magic "BLDG"
        if (dv.getUint8(0) !== 66 || dv.getUint8(1) !== 76 || dv.getUint8(2) !== 68 || dv.getUint8(3) !== 71) {
          entry.abort = null;
          entry.state = 'err';
          entry.retryAt = performance.now() + 60_000;
          this._scheduleBldgRetry();
          return;
        }
        const opCount = dv.getUint32(8, true);
        const glCount = dv.getUint32(12, true);
        if (16 + (opCount + glCount) * 12 > buf.byteLength) {
          entry.abort = null;
          entry.state = 'err';
          entry.retryAt = performance.now() + 20_000;
          this._scheduleBldgRetry();
          return;
        }

        // Pre-check required GPU vertex buffer bytes BEFORE allocating Float32Array / VBO!
        // 1 face = 6 vertices * 6 Float32 attrs * 4 bytes = 144 bytes.
        const estBytes = (opCount + glCount) * 144;
        if (estBytes > this.maxBldgBytes) {
          entry.abort = null;
          entry.state = 'oversize';
          entry.ts = performance.now();
          return;
        }
        const curCrx = Math.floor(this.targetX / 512);
        const curCrz = Math.floor(this.targetZ / 512);
        const curDist = Math.max(Math.abs(rx - curCrx), Math.abs(rz - curCrz));
        const curCamSig = `${curCrx},${curCrz},${this.dist > 1400 ? 2 : 1}`;
        if (this.bldgBytes + estBytes > this.maxBldgBytes) {
          const fits = this._evictBldgCache(key, this.maxBldgRegions, Math.max(0, this.maxBldgBytes - estBytes), curDist);
          if (!fits) {
            // Closer/equal-distance visible regions already fill the GPU budget; defer without thrashing!
            entry.abort = null;
            entry.state = 'budget';
            entry.budgetCam = curCamSig;
            entry.ts = performance.now();
            return;
          }
        }

        const bx0 = rx * 512;
        const bz0 = rz * 512;
        const op = this._buildBldgVbo(dv, 16, opCount, bx0, bz0);
        const gls = this._buildBldgVbo(dv, 16 + opCount * 12, glCount, bx0, bz0);
        entry.opaqueVbo = op.vbo;
        entry.opaqueVerts = op.verts;
        entry.glassVbo = gls.vbo;
        entry.glassVerts = gls.verts;
        entry.bytes = (op.verts + gls.verts) * 24; // 6 Float32 attrs * 4 bytes per vertex
        this.bldgBytes += entry.bytes;
        entry.abort = null;
        entry.state = 'ready';
        entry.ts = performance.now();
        this._evictBldgCache(key, this.maxBldgRegions, this.maxBldgBytes, -1);
        this.scheduleRender();
      })
      .catch(() => {
        if (this.bldgCache.get(key) === entry) {
          entry.abort = null;
          entry.state = 'err';
          entry.retryAt = performance.now() + 20_000;
          this._scheduleBldgRetry();
        }
      })
      .finally(() => {
        this._bldgInflight.delete(entry);
      });
    return entry;
  }

  open(camX, camZ, scale2d) {
    this.targetX = camX;
    this.targetZ = camZ;
    this.targetY = 72;
    this.dist = Math.max(120, Math.min(2400, 260 / Math.max(0.08, scale2d)));
    this.active = true;
    this.container.classList.remove('hidden');
    this.resize();
    this._loadBldgIndex();
    this.scheduleRender();
    if (typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', this._onVisChange);
      document.addEventListener('visibilitychange', this._onVisChange);
    }
    clearInterval(this.liveTimer);
    this.liveTimer = setInterval(() => {
      if (!this.active || document.hidden || !this.liveProvider) return;
      if (this.callbacks.hasLiveMotion && !this.callbacks.hasLiveMotion()) return;
      this.scheduleRender();
    }, 50);
  }

  close() {
    this.active = false;
    if (this._cameraSettleTimer) {
      clearTimeout(this._cameraSettleTimer);
      this._cameraSettleTimer = 0;
    }
    this._lastCameraInputAt = -Infinity;
    this._cameraPointerActive = false;
    if (typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', this._onVisChange);
    }
    clearInterval(this.liveTimer);
    this.liveTimer = 0;
    this.container.classList.add('hidden');
    if (this.rafId) {
      cancelAnimationFrame(this.rafId);
      this.rafId = 0;
    }
    this._clearTerrainCache();
    this._clearBldgCache();
    return { x: this.targetX, z: this.targetZ };
  }

  resetAngle() {
    this.yaw = -0.65;
    this.pitch = 0.62;
    this.dist = 650;
    this.scheduleRender();
  }

  setNorthUp() {
    this.yaw = 0;
    this.scheduleRender();
  }

  setYExag(val) {
    this.yExag = val;
    this.scheduleRender();
  }

  setTerrainAlpha(val) {
    this.terrainAlpha = val;
    this.scheduleRender();
  }

  setShowLabels(val) {
    this.showLabels = !!val;
    this.scheduleRender();
  }

  setShowTrainCars(val) {
    this.showTrainCars = !!val;
    this.scheduleRender();
  }

  setLayers(ly) {
    if (!ly) return;
    const prevBuildings = this.showBuildings;
    this.showTerrain = ly.terrain !== false;
    this.showBuildings = ly.buildings !== false;
    this.showMtr = ly.mtr !== false;
    this.showRoutes = !!ly.routes;
    this.showCreate = ly.create !== false;
    this.showCreateSt = ly.createSt !== false;
    this.showLabels = ly.labels !== false;
    this.showTrainCars = ly.trainCars !== false;
    this.showGrid = !!ly.grid;
    // Swap between clean natural-ground texture (buildings ON) and full 2D texture (buildings OFF)
    if (prevBuildings !== this.showBuildings && this.bldgSet.size > 0) {
      for (const [k, v] of Array.from(this.terrainCache.entries())) {
        if (this.bldgSet.has(k) && Boolean(v.useGroundTex) !== this.showBuildings) {
          v.abort?.abort();
          this._inflightSet.delete(v);
          if (v.vbo) this.gl.deleteBuffer(v.vbo);
          if (v.tex) this.gl.deleteTexture(v.tex);
          this.terrainCache.delete(k);
        }
      }
    }
    this.scheduleRender();
  }

  setPickMode(active) {
    this.pickMode = !!active;
    this.glCanvas.classList.toggle('pick-mode', this.pickMode);
  }

  getCameraState() {
    return {
      x: this.targetX,
      y: this.targetY,
      z: this.targetZ,
      dist: this.dist,
      yaw: this.yaw,
      pitch: this.pitch,
      yExag: this.yExag,
      terrainAlpha: this.terrainAlpha,
    };
  }

  setCameraState(st) {
    if (!st) return;
    if (Number.isFinite(st.x)) this.targetX = st.x;
    if (Number.isFinite(st.y)) this.targetY = st.y;
    if (Number.isFinite(st.z)) this.targetZ = st.z;
    if (Number.isFinite(st.dist)) this.dist = Math.max(40, Math.min(5000, st.dist));
    if (Number.isFinite(st.yaw)) this.yaw = st.yaw;
    if (Number.isFinite(st.pitch)) this.pitch = Math.max(0.08, Math.min(1.48, st.pitch));
    if (Number.isFinite(st.yExag)) this.yExag = Math.max(1, Math.min(3, st.yExag));
    if (Number.isFinite(st.terrainAlpha)) this.terrainAlpha = Math.max(0, Math.min(1, st.terrainAlpha));
    this.scheduleRender();
  }

  _pickWorldAt(clientX, clientY) {
    const cp = Math.cos(this.pitch), sp = Math.sin(this.pitch);
    const ex = Math.sin(this.yaw) * cp * this.dist;
    const ey = sp * this.dist;
    const ez = Math.cos(this.yaw) * cp * this.dist;
    const tyLocal = (this.targetY - 63.0) * this.yExag;
    // Camera eye in local space: (ex, ey + tyLocal, ez), looking at (0, tyLocal, 0)
    let fx = -ex, fy = -ey, fz = -ez;
    const fl = Math.hypot(fx, fy, fz) || 1;
    fx /= fl; fy /= fl; fz /= fl;
    // right = normalize(cross(forward, up(0,1,0))) = normalize(-fz, 0, fx)
    let rx = -fz, ry = 0, rz = fx;
    const rl = Math.hypot(rx, rz) || 1;
    rx /= rl; rz /= rl;
    // camUp = cross(right, forward)
    const ux = ry * fz - rz * fy;
    const uy = rz * fx - rx * fz;
    const uz = rx * fy - ry * fx;

    const ndcX = (clientX / Math.max(1, this.viewW)) * 2 - 1;
    const ndcY = 1 - (clientY / Math.max(1, this.viewH)) * 2;
    const tanHalf = Math.tan(Math.PI / 7.6);
    const aspect = this.viewW / Math.max(1, this.viewH);
    let dx = fx + rx * (ndcX * aspect * tanHalf) + ux * (ndcY * tanHalf);
    let dy = fy + ry * (ndcX * aspect * tanHalf) + uy * (ndcY * tanHalf);
    let dz = fz + rz * (ndcX * aspect * tanHalf) + uz * (ndcY * tanHalf);
    const dl = Math.hypot(dx, dy, dz) || 1;
    dx /= dl; dy /= dl; dz /= dl;

    const eyeY = ey + tyLocal;
    if (Math.abs(dy) < 1e-4) return null;
    // Initial intersection with targetY plane, then refine against heightmap terrain
    let t = (tyLocal - eyeY) / dy;
    if (t <= 0 || t > 12000) return null;
    for (let iter = 0; iter < 5; iter++) {
      const wx = this.targetX + ex + dx * t;
      const wz = this.targetZ + ez + dz * t;
      const gy = this.sampleTerrainY(wx, wz);
      const planeY = ((gy !== null ? gy : this.targetY) - 63.0) * this.yExag;
      const nt = (planeY - eyeY) / dy;
      if (nt > 0 && nt < 12000) t = t * 0.4 + nt * 0.6;
    }
    const wx = Math.round(this.targetX + ex + dx * t);
    const wz = Math.round(this.targetZ + ez + dz * t);
    const gy = this.sampleTerrainY(wx, wz);
    return { x: wx, y: gy !== null ? Math.round(gy) : Math.round(this.targetY), z: wz };
  }

  focusOn(x, z, y = null, maxDist = null) {
    if (Number.isFinite(x)) this.targetX = x;
    if (Number.isFinite(z)) this.targetZ = z;
    if (Number.isFinite(y)) this.targetY = y;
    else {
      const gy = this.sampleTerrainY(this.targetX, this.targetZ);
      this.targetY = gy !== null ? gy : 72;
    }
    if (Number.isFinite(maxDist) && this.dist > maxDist) {
      this.dist = Math.max(80, maxDist);
    }
    this.scheduleRender();
  }

  fitBounds(x0, z0, x1, z1) {
    this.targetX = (x0 + x1) * 0.5;
    this.targetZ = (z0 + z1) * 0.5;
    const span = Math.hypot(x1 - x0, z1 - z0);
    this.dist = Math.max(180, Math.min(2800, span * 0.85));
    this.scheduleRender();
  }

  zoomBy(factor) {
    this.dist = Math.max(40, Math.min(5000, this.dist / factor));
    this.scheduleRender();
  }

  setHighlight(spec) {
    const gl = this.gl;
    this.selectedStationKey = spec?.selectedStationKey || null;
    this.selectedTrainUid = spec?.selectedTrainUid || null;

    const segs = spec?.segments || [];
    let segCount = 0;
    for (const seg of segs) {
      if (seg.pts && seg.pts.length >= 2) segCount += seg.pts.length - 1;
    }
    if (segCount === 0) {
      this.highlightVertCount = 0;
      this.scheduleRender();
      return;
    }

    const buf = new Float32Array(segCount * 6 * 6);
    let off = 0;
    const put = (x, y, z, r, g, b) => {
      buf[off++] = x; buf[off++] = y; buf[off++] = z;
      buf[off++] = r; buf[off++] = g; buf[off++] = b;
    };
    const halfW = 2.65;
    const lift = 1.65;
    for (const seg of segs) {
      const pts = seg.pts;
      if (!pts || pts.length < 2) continue;
      const rgb = this._hexToRgb(seg.color || '#facc15');
      const r = Math.min(1, rgb[0] * 1.15 + 0.12);
      const g = Math.min(1, rgb[1] * 1.15 + 0.12);
      const b = Math.min(1, rgb[2] * 1.15 + 0.12);
      for (let i = 0; i < pts.length - 1; i++) {
        const a = pts[i], c = pts[i + 1];
        const x1 = a[0], z1 = a[1];
        const x2 = c[0], z2 = c[1];
        const dx = x2 - x1, dz = z2 - z1;
        const len = Math.hypot(dx, dz);
        if (len < 0.05) continue;
        const nx = (-dz / len) * halfW;
        const nz = (dx / len) * halfW;
        const y1 = (a.length >= 3 && Number.isFinite(a[2]) ? a[2] : (this.sampleTerrainY(x1, z1) ?? 72)) + lift;
        const y2 = (c.length >= 3 && Number.isFinite(c[2]) ? c[2] : (this.sampleTerrainY(x2, z2) ?? 72)) + lift;
        put(x1 - nx, y1, z1 - nz, r, g, b);
        put(x1 + nx, y1, z1 + nz, r, g, b);
        put(x2 + nx, y2, z2 + nz, r, g, b);
        put(x1 - nx, y1, z1 - nz, r, g, b);
        put(x2 + nx, y2, z2 + nz, r, g, b);
        put(x2 - nx, y2, z2 - nz, r, g, b);
      }
    }
    gl.bindBuffer(gl.ARRAY_BUFFER, this.highlightVbo);
    gl.bufferData(gl.ARRAY_BUFFER, buf.subarray(0, off), gl.DYNAMIC_DRAW);
    this.highlightVertCount = off / 6;
    this.scheduleRender();
  }

  setLiveProvider(fn) {
    this.liveProvider = fn;
  }

  sampleTerrainY(wx, wz) {
    const rx = Math.floor(wx / 512);
    const rz = Math.floor(wz / 512);
    const entry = this.terrainCache.get(`${rx},${rz}`);
    if (!entry || entry.state !== 'ready' || !entry.hm) return null;
    const fx = Math.max(0, Math.min(63.999, ((wx - rx * 512) / 512) * 64));
    const fz = Math.max(0, Math.min(63.999, ((wz - rz * 512) / 512) * 64));
    const x0 = Math.floor(fx), z0 = Math.floor(fz);
    const tx = fx - x0, tz = fz - z0;
    const h00 = this._sampleTerrainVertexY(rx, rz, x0, z0);
    const h10 = this._sampleTerrainVertexY(rx, rz, x0 + 1, z0);
    const h01 = this._sampleTerrainVertexY(rx, rz, x0, z0 + 1);
    const h11 = this._sampleTerrainVertexY(rx, rz, x0 + 1, z0 + 1);
    const top = h00 + (h10 - h00) * tx;
    const bot = h01 + (h11 - h01) * tx;
    return top + (bot - top) * tz;
  }

  resize() {
    if (!this.active) return;
    this.dpr = Math.min(window.devicePixelRatio || 1, 2);
    this.viewW = window.innerWidth;
    this.viewH = window.innerHeight;
    this.glCanvas.width = Math.round(this.viewW * this.dpr);
    this.glCanvas.height = Math.round(this.viewH * this.dpr);
    this.lblCanvas.width = Math.round(this.viewW * this.dpr);
    this.lblCanvas.height = Math.round(this.viewH * this.dpr);
    this.lblCtx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    this.gl.viewport(0, 0, this.glCanvas.width, this.glCanvas.height);
    this.scheduleRender();
  }

  scheduleRender() {
    if (!this.active) return;
    this.dirty = true;
    if (!this.rafId) {
      this.rafId = requestAnimationFrame(() => this.render());
    }
  }

  render() {
    this.rafId = 0;
    if (!this.active || !this.dirty) return;
    this.dirty = false;

    const gl = this.gl;
    gl.clearColor(0.051, 0.067, 0.090, 1.0);
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
    gl.enable(gl.DEPTH_TEST);
    gl.depthFunc(gl.LEQUAL);
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);

    const liveData = this.liveProvider ? this.liveProvider() : null;
    if (liveData?.followTrain) {
      const nowPerf = performance.now();
      const dtSec = this._lastFollowPerf ? Math.min(0.1, Math.max(0.001, (nowPerf - this._lastFollowPerf) / 1000)) : 1;
      this._lastFollowPerf = nowPerf;
      const ft = liveData.followTrain;
      const err = Math.hypot(ft.x - this.targetX, ft.z - this.targetZ);
      if (err > 450 || dtSec >= 0.5) {
        this.targetX = ft.x;
        this.targetZ = ft.z;
        if (Number.isFinite(ft.y)) this.targetY = ft.y;
      } else {
        const a = 1 - Math.exp(-dtSec * 12);
        this.targetX += (ft.x - this.targetX) * a;
        this.targetZ += (ft.z - this.targetZ) * a;
        if (Number.isFinite(ft.y)) {
          const ay = 1 - Math.exp(-dtSec * 7);
          this.targetY += (ft.y - this.targetY) * ay;
        }
      }
    } else {
      this._lastFollowPerf = 0;
    }

    // Camera in local coordinates centered at (targetX, 0, targetZ) for crisp float32 precision!
    const cp = Math.cos(this.pitch);
    const sp = Math.sin(this.pitch);
    const ex = Math.sin(this.yaw) * cp * this.dist;
    const ey = sp * this.dist;
    const ez = Math.cos(this.yaw) * cp * this.dist;
    const tyLocal = (this.targetY - 63.0) * this.yExag;

    // Dynamic near/far planes scale with camera distance -> 30x better depth precision when zoomed out (eliminates far building Z-fighting!)
    const near = Math.max(4.0, this.dist * 0.045);
    const far = Math.max(7000, this.dist * 7.5);
    const proj = mat4Perspective(Math.PI / 3.8, this.viewW / Math.max(1, this.viewH), near, far);
    const view = mat4LookAt(ex, ey + tyLocal, ez, 0, tyLocal, 0);
    const mvp = mat4Mul(proj, view);

    // Notify HUD scale bar & compass of current 3D heading and center-screen scale
    const pxPerBlock = this.viewH / Math.max(1e-3, 2 * this.dist * Math.tan(Math.PI / 7.6));
    this.callbacks.onCameraChange?.({ yaw: this.yaw, pitch: this.pitch, dist: this.dist, pxPerBlock });

    // 1. Subtle sea-level reference grid snapped to 512-block origin (controlled by グリッド toggle)
    if (this.showGrid && this.gridVbo) {
      gl.useProgram(this.railProg);
      gl.uniformMatrix4fv(this.railLoc.uMvp, false, mvp);
      const snapX = Math.floor(this.targetX / 512) * 512;
      const snapZ = Math.floor(this.targetZ / 512) * 512;
      gl.uniform3f(this.railLoc.uOrigin, this.targetX - snapX, 0, this.targetZ - snapZ);
      gl.uniform1f(this.railLoc.uYExag, this.yExag);
      gl.uniform1f(this.railLoc.uAlpha, 0.55);
      gl.bindBuffer(gl.ARRAY_BUFFER, this.gridVbo);
      gl.enableVertexAttribArray(this.railLoc.aPos);
      gl.enableVertexAttribArray(this.railLoc.aCol);
      gl.vertexAttribPointer(this.railLoc.aPos, 3, gl.FLOAT, false, 24, 0);
      gl.vertexAttribPointer(this.railLoc.aCol, 3, gl.FLOAT, false, 24, 12);
      gl.drawArrays(gl.LINES, 0, this.gridVertCount);
    }

    this._uploadLiveTrainBoxes(liveData?.trains || []);

    // 2. Opaque 3D Rails, Highlighted Routes, 3D Train Boxes & Viaduct Pillars (real WebGL depth testing!)
    const drawRails = () => {
      gl.useProgram(this.railProg);
      gl.uniformMatrix4fv(this.railLoc.uMvp, false, mvp);
      gl.uniform3f(this.railLoc.uOrigin, this.targetX, 0, this.targetZ);
      gl.uniform1f(this.railLoc.uYExag, this.yExag);

      if (this.pillarVbo && this.pillarVertCount > 0 && (this.showMtr || this.showCreate)) {
        gl.uniform1f(this.railLoc.uAlpha, 0.55);
        gl.bindBuffer(gl.ARRAY_BUFFER, this.pillarVbo);
        gl.enableVertexAttribArray(this.railLoc.aPos);
        gl.enableVertexAttribArray(this.railLoc.aCol);
        gl.vertexAttribPointer(this.railLoc.aPos, 3, gl.FLOAT, false, 24, 0);
        gl.vertexAttribPointer(this.railLoc.aCol, 3, gl.FLOAT, false, 24, 12);
        if (this.showMtr && this.mtrPillarVertCount > 0) {
          gl.drawArrays(gl.LINES, 0, this.mtrPillarVertCount);
        }
        const crPillars = this.pillarVertCount - this.mtrPillarVertCount;
        if (this.showCreate && crPillars > 0) {
          gl.drawArrays(gl.LINES, this.mtrPillarVertCount, crPillars);
        }
      }

      if (this.railVbo && this.railVertCount > 0 && (this.showMtr || this.showCreate)) {
        gl.uniform1f(this.railLoc.uAlpha, 1.0);
        gl.bindBuffer(gl.ARRAY_BUFFER, this.railVbo);
        gl.enableVertexAttribArray(this.railLoc.aPos);
        gl.enableVertexAttribArray(this.railLoc.aCol);
        gl.vertexAttribPointer(this.railLoc.aPos, 3, gl.FLOAT, false, 24, 0);
        gl.vertexAttribPointer(this.railLoc.aCol, 3, gl.FLOAT, false, 24, 12);
        if (this.showMtr && this.mtrRailVertCount > 0) {
          gl.drawArrays(gl.TRIANGLES, 0, this.mtrRailVertCount);
        }
        const crRails = this.railVertCount - this.mtrRailVertCount;
        if (this.showCreate && crRails > 0) {
          gl.drawArrays(gl.TRIANGLES, this.mtrRailVertCount, crRails);
        }
      }

      if (this.showRoutes && this.routeRailVbo && this.routeRailVertCount > 0) {
        gl.uniform1f(this.railLoc.uAlpha, 1.0);
        gl.bindBuffer(gl.ARRAY_BUFFER, this.routeRailVbo);
        gl.enableVertexAttribArray(this.railLoc.aPos);
        gl.enableVertexAttribArray(this.railLoc.aCol);
        gl.vertexAttribPointer(this.railLoc.aPos, 3, gl.FLOAT, false, 24, 0);
        gl.vertexAttribPointer(this.railLoc.aCol, 3, gl.FLOAT, false, 24, 12);
        gl.drawArrays(gl.TRIANGLES, 0, this.routeRailVertCount);
      }

      if (this.highlightVbo && this.highlightVertCount > 0) {
        gl.uniform1f(this.railLoc.uAlpha, 1.0);
        gl.bindBuffer(gl.ARRAY_BUFFER, this.highlightVbo);
        gl.enableVertexAttribArray(this.railLoc.aPos);
        gl.enableVertexAttribArray(this.railLoc.aCol);
        gl.vertexAttribPointer(this.railLoc.aPos, 3, gl.FLOAT, false, 24, 0);
        gl.vertexAttribPointer(this.railLoc.aCol, 3, gl.FLOAT, false, 24, 12);
        gl.drawArrays(gl.TRIANGLES, 0, this.highlightVertCount);
      }

      if (this.trainVbo && this.trainVertCount > 0) {
        gl.uniform1f(this.railLoc.uAlpha, 1.0);
        gl.bindBuffer(gl.ARRAY_BUFFER, this.trainVbo);
        gl.enableVertexAttribArray(this.railLoc.aPos);
        gl.enableVertexAttribArray(this.railLoc.aCol);
        gl.vertexAttribPointer(this.railLoc.aPos, 3, gl.FLOAT, false, 24, 0);
        gl.vertexAttribPointer(this.railLoc.aCol, 3, gl.FLOAT, false, 24, 12);
        gl.drawArrays(gl.TRIANGLES, 0, this.trainVertCount);
      }
    };

    const effectiveAlpha = this.showTerrain ? this.terrainAlpha : 0;
    const drawTerrainRegions = () => {
      gl.useProgram(this.terrainProg);
      gl.uniformMatrix4fv(this.terrainLoc.uMvp, false, mvp);
      // Slight polygon offset + -0.15 block sink prevents ground-floor building slabs from Z-fighting with terrain
      gl.uniform3f(this.terrainLoc.uOrigin, this.targetX, 0.15, this.targetZ);
      gl.uniform1f(this.terrainLoc.uYExag, this.yExag);
      gl.uniform1f(this.terrainLoc.uAlpha, effectiveAlpha);
      gl.uniform1i(this.terrainLoc.uTex, 0);
      gl.enable(gl.POLYGON_OFFSET_FILL);
      gl.polygonOffset(1.5, 2.0);
      gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, this.terrainIdxBuf);

      const crx = Math.floor(this.targetX / 512);
      const crz = Math.floor(this.targetZ / 512);
      const rad = this.dist > 1400 ? 3 : 2;
      for (let rx = crx - rad; rx <= crx + rad; rx++) {
        for (let rz = crz - rad; rz <= crz + rad; rz++) {
          const entry = this._ensureTerrainRegion(rx, rz);
          if (!entry || entry.state !== 'ready') continue;
          gl.activeTexture(gl.TEXTURE0);
          gl.bindTexture(gl.TEXTURE_2D, entry.tex);
          gl.bindBuffer(gl.ARRAY_BUFFER, entry.vbo);
          gl.enableVertexAttribArray(this.terrainLoc.aPos);
          gl.enableVertexAttribArray(this.terrainLoc.aUv);
          gl.vertexAttribPointer(this.terrainLoc.aPos, 3, gl.FLOAT, false, 20, 0);
          gl.vertexAttribPointer(this.terrainLoc.aUv, 2, gl.FLOAT, false, 20, 12);
          gl.drawElements(gl.TRIANGLES, this.terrainIdxCount, gl.UNSIGNED_SHORT, 0);
        }
      }
      gl.disable(gl.POLYGON_OFFSET_FILL);
    };

    const drawBuildings = (glassPass) => {
      if (!this.showBuildings || this.bldgSet.size === 0) return;
      const crx = Math.floor(this.targetX / 512);
      const crz = Math.floor(this.targetZ / 512);
      const rad = this.dist > 1400 ? 2 : 1;
      gl.useProgram(this.railProg);
      gl.uniformMatrix4fv(this.railLoc.uMvp, false, mvp);
      gl.uniform3f(this.railLoc.uOrigin, this.targetX, 0, this.targetZ);
      gl.uniform1f(this.railLoc.uYExag, this.yExag);
      gl.uniform1f(this.railLoc.uAlpha, glassPass ? 0.42 : 1.0);
      if (glassPass) {
        gl.disable(gl.CULL_FACE);
        gl.depthMask(false);
      } else {
        gl.enable(gl.CULL_FACE);
        gl.cullFace(gl.BACK);
        gl.depthMask(true);
      }
      // Visit nearest regions first so close urban buildings load & claim GPU budget before distant rings
      const regionCoords = [];
      for (let rx = crx - rad; rx <= crx + rad; rx++) {
        for (let rz = crz - rad; rz <= crz + rad; rz++) {
          const dx = rx - crx;
          const dz = rz - crz;
          regionCoords.push([rx, rz, Math.max(Math.abs(dx), Math.abs(dz)), dx * dx + dz * dz]);
        }
      }
      regionCoords.sort((a, b) => a[2] - b[2] || a[3] - b[3]);
      for (const [rx, rz] of regionCoords) {
        const entry = this._ensureBldgRegion(rx, rz, rad);
        if (!entry || entry.state !== 'ready') continue;
        const vbo = glassPass ? entry.glassVbo : entry.opaqueVbo;
        const verts = glassPass ? entry.glassVerts : entry.opaqueVerts;
        if (!vbo || verts <= 0) continue;
        gl.bindBuffer(gl.ARRAY_BUFFER, vbo);
        gl.enableVertexAttribArray(this.railLoc.aPos);
        gl.enableVertexAttribArray(this.railLoc.aCol);
        gl.vertexAttribPointer(this.railLoc.aPos, 3, gl.FLOAT, false, 24, 0);
        gl.vertexAttribPointer(this.railLoc.aCol, 3, gl.FLOAT, false, 24, 12);
        gl.drawArrays(gl.TRIANGLES, 0, verts);
      }
      gl.depthMask(true);
      gl.disable(gl.CULL_FACE);
    };

    if (effectiveAlpha >= 0.99) {
      gl.enable(gl.CULL_FACE);
      gl.cullFace(gl.BACK);
      drawTerrainRegions();
      gl.disable(gl.CULL_FACE);
      drawBuildings(false);
      drawRails();
      drawBuildings(true);
    } else if (effectiveAlpha > 0.01) {
      // 1. Draw opaque rails, pillars, 3D train boxes, and opaque 3D buildings first (writes depth & color)
      drawBuildings(false);
      drawRails();
      // 2. Depth prepass for terrain: records ONLY the nearest terrain surface where no rail/building is in front,
      //    preventing distant mountains from bleeding through foreground terrain!
      gl.enable(gl.CULL_FACE);
      gl.cullFace(gl.BACK);
      gl.colorMask(false, false, false, false);
      gl.depthMask(true);
      drawTerrainRegions();
      // 3. Color pass for terrain: blends ONLY that single nearest terrain shell over underground rails/stations
      gl.colorMask(true, true, true, true);
      gl.depthMask(false);
      drawTerrainRegions();
      gl.depthMask(true);
      gl.disable(gl.CULL_FACE);
      // 4. Translucent glass roofs & windows blended cleanly on top
      drawBuildings(true);
    } else {
      drawBuildings(false);
      drawRails();
      drawBuildings(true);
    }

    // 3. Project Station Pins & Labels + Live Players + Coordinate Pin onto crisp Retina 2D overlay
    this._drawStationLabels(mvp);
    this._drawLiveOverlay(mvp, liveData);

    // Native 60-120fps VSync loop while actively following a train in 3D!
    if (liveData?.followTrain && !document.hidden) {
      this.scheduleRender();
    }
  }

  _hexToRgb(hex) {
    const h = String(hex || '#38bdf8').replace('#', '');
    if (h.length !== 6) return [0.22, 0.74, 0.97];
    const n = parseInt(h, 16);
    if (!Number.isFinite(n)) return [0.22, 0.74, 0.97];
    return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255];
  }

  _uploadLiveTrainBoxes(trains) {
    if (!trains || trains.length === 0) {
      this.trainVertCount = 0;
      return;
    }
    // Count total 3D rectangular prism boxes (30 verts * 6 floats = 180 floats per box)
    let boxCount = 0;
    for (let i = 0; i < trains.length; i++) {
      const tr = trains[i];
      if (this.showTrainCars && tr.carSegs && tr.carSegs.length > 0) {
        for (const seg of tr.carSegs) {
          if (tr.source === 'vehicle' && seg.directionUnknown) continue;
          boxCount++;
        }
      } else if (!(tr.source === 'vehicle' && tr.directionUnknown)) {
        boxCount++;
      }
    }
    const needFloats = boxCount * 30 * 6;
    if (this.trainBuf.length < needFloats) {
      this.trainBuf = new Float32Array(Math.max(needFloats, 16384));
    }
    const buf = this.trainBuf;
    let off = 0;

    const putQuad = (ax, ay, az, bx, by, bz, cx, cy, cz, dx, dy, dz, r, g, b) => {
      buf[off++] = ax; buf[off++] = ay; buf[off++] = az; buf[off++] = r; buf[off++] = g; buf[off++] = b;
      buf[off++] = bx; buf[off++] = by; buf[off++] = bz; buf[off++] = r; buf[off++] = g; buf[off++] = b;
      buf[off++] = cx; buf[off++] = cy; buf[off++] = cz; buf[off++] = r; buf[off++] = g; buf[off++] = b;
      buf[off++] = ax; buf[off++] = ay; buf[off++] = az; buf[off++] = r; buf[off++] = g; buf[off++] = b;
      buf[off++] = cx; buf[off++] = cy; buf[off++] = cz; buf[off++] = r; buf[off++] = g; buf[off++] = b;
      buf[off++] = dx; buf[off++] = dy; buf[off++] = dz; buf[off++] = r; buf[off++] = g; buf[off++] = b;
    };

    const pushBox = (x1, y1, z1, x2, y2, z2, halfW, height, rgb, isLead) => {
      const dx = x1 - x2;
      const dz = z1 - z2;
      const len = Math.hypot(dx, dz);
      if (len < 0.2) return;
      const nx = (-dz / len) * halfW;
      const nz = (dx / len) * halfW;
      const lift = 1.25;
      const b1 = y1 + lift, t1 = b1 + height;
      const b2 = y2 + lift, t2 = b2 + height;

      // 8 corners: Front Left/Right (fl/fr), Back Left/Right (bl/br) x Bottom/Top
      const flx = x1 + nx, flz = z1 + nz;
      const frx = x1 - nx, frz = z1 - nz;
      const blx = x2 + nx, blz = z2 + nz;
      const brx = x2 - nx, brz = z2 - nz;

      const r = rgb[0], g = rgb[1], b = rgb[2];
      // Roof (brightest)
      putQuad(flx, t1, flz, frx, t1, frz, brx, t2, brz, blx, t2, blz, Math.min(1, r * 1.12 + 0.06), Math.min(1, g * 1.12 + 0.06), Math.min(1, b * 1.12 + 0.06));
      // Right side wall (lit)
      putQuad(frx, b1, frz, brx, b2, brz, brx, t2, brz, frx, t1, frz, r * 0.88, g * 0.88, b * 0.88);
      // Left side wall (shaded for strong 3D volume!)
      putQuad(blx, b2, blz, flx, b1, flz, flx, t1, flz, blx, t2, blz, r * 0.62, g * 0.62, b * 0.62);
      // Front face (bright white headlight nose on lead car!)
      if (isLead) {
        putQuad(flx, b1, flz, frx, b1, frz, frx, t1, frz, flx, t1, flz, 0.96, 0.98, 1.0);
      } else {
        putQuad(flx, b1, flz, frx, b1, frz, frx, t1, frz, flx, t1, flz, r * 0.45, g * 0.45, b * 0.45);
      }
      // Rear face (darker)
      putQuad(brx, b2, brz, blx, b2, blz, blx, t2, blz, brx, t2, brz, r * 0.42, g * 0.42, b * 0.42);
    };

    const carH = 3.6 / Math.max(1.0, this.yExag * 0.65); // keep realistic visual car proportion across 1x/2x/3x!
    for (let i = 0; i < trains.length; i++) {
      const tr = trains[i];
      const isSel = this.selectedTrainUid && tr.uid === this.selectedTrainUid;
      const rgb = isSel ? [0.99, 0.88, 0.28] : this._hexToRgb(tr.color);
      const wScale = isSel ? 1.25 : 1.0;
      const hScale = isSel ? 1.25 : 1.0;
      const isActualVehicle = tr.source === 'vehicle';
      if (this.showTrainCars && tr.carSegs && tr.carSegs.length > 0) {
        for (let ci = 0; ci < tr.carSegs.length; ci++) {
          const s = tr.carSegs[ci];
          if (isActualVehicle && s.directionUnknown) continue;
          const halfW = isActualVehicle && Number.isFinite(s.width)
            ? Math.max(0.4, s.width * 0.5 * wScale)
            : 1.75 * wScale;
          // Real-coordinate mode never asserts which car end is the lead/headlight face.
          pushBox(s.x1, s.y1, s.z1, s.x2, s.y2, s.z2, halfW, carH * hScale, rgb, isActualVehicle ? false : ci === 0);
        }
      } else if (!(isActualVehicle && tr.directionUnknown)) {
        const ca = Math.cos(tr.angle || 0), sa = Math.sin(tr.angle || 0);
        const hl = isActualVehicle && Number.isFinite(tr.totalLength) ? Math.max(2, tr.totalLength * 0.5) : 4.5;
        const halfW = isActualVehicle && Number.isFinite(tr.width) ? Math.max(0.4, tr.width * 0.5 * wScale) : 2.4 * wScale;
        pushBox(tr.x + ca * hl, tr.y ?? 70, tr.z + sa * hl, tr.x - ca * hl, tr.y ?? 70, tr.z - sa * hl, halfW, carH * (isActualVehicle ? hScale : 1.25 * hScale), rgb, !isActualVehicle);
      }
    }

    const gl = this.gl;
    gl.bindBuffer(gl.ARRAY_BUFFER, this.trainVbo);
    gl.bufferData(gl.ARRAY_BUFFER, buf.subarray(0, off), gl.DYNAMIC_DRAW);
    this.trainVertCount = off / 6;
  }

  _drawLiveOverlay(mvp, live) {
    this._hitTrains = [];
    if (!live) return;
    const c = this.lblCtx;
    const maxDist = Math.max(2400, this.dist * 4.0);

    const project = (wx, wy, wz) => {
      const lx = wx - this.targetX;
      const lz = wz - this.targetZ;
      if (Math.abs(lx) > maxDist || Math.abs(lz) > maxDist) return null;
      const ly = (wy - 63.0) * this.yExag + 3.5;
      const w = mvp[3] * lx + mvp[7] * ly + mvp[11] * lz + mvp[15];
      if (w <= 1.0) return null;
      const ndcX = (mvp[0] * lx + mvp[4] * ly + mvp[8] * lz + mvp[12]) / w;
      const ndcY = (mvp[1] * lx + mvp[5] * ly + mvp[9] * lz + mvp[13]) / w;
      if (ndcX < -1.05 || ndcX > 1.05 || ndcY < -1.05 || ndcY > 1.05) return null;
      return {
        sx: (ndcX * 0.5 + 0.5) * this.viewW,
        sy: (-ndcY * 0.5 + 0.5) * this.viewH,
        depth: w,
      };
    };

    // Project live trains for click/hover hit-testing & draw highlight badge on selected train
    for (const tr of (live.trains || [])) {
      const p = project(tr.x, (tr.y ?? 70) + 2.5, tr.z);
      if (!p) continue;
      this._hitTrains.push({ tr, sx: p.sx, sy: p.sy, depth: p.depth });
      if (this.selectedTrainUid && tr.uid === this.selectedTrainUid) {
        c.beginPath();
        c.arc(p.sx, p.sy, 11, 0, Math.PI * 2);
        c.fillStyle = 'rgba(250, 204, 21, 0.20)';
        c.fill();
        c.lineWidth = 2;
        c.strokeStyle = '#fde047';
        c.stroke();

        const tag = `🚆 ${tr.name}${tr.source === 'vehicle' ? (tr.partial ? ' [実座標・一部欠損]' : ' [実座標]') : ' [推定]'}`;
        c.font = 'bold 11px system-ui, sans-serif';
        const lw = Math.ceil(c.measureText(tag).width) + 10;
        const lx = p.sx + 13, ly = p.sy - 9;
        c.fillStyle = 'rgba(15, 23, 42, 0.92)';
        c.fillRect(lx, ly, lw, 18);
        c.strokeStyle = '#fde047';
        c.lineWidth = 1.2;
        c.strokeRect(lx, ly, lw, 18);
        c.fillStyle = '#fef08a';
        c.fillText(tag, lx + 5, ly + 13);
      }
    }

    // Development-only diagnostic overlay: raw-latest vs same-time estimate centers and manual pair links
    if (live.diagnostic && live.diagnostic.current !== false) {
      const diag = live.diagnostic;
      const drawDiagMarkerAt = (pos, color, dashed) => {
        if (!pos) return null;
        const p = project(pos.x, (pos.y ?? 70) + 2.5, pos.z);
        if (!p) return null;
        c.save();
        c.setLineDash(dashed ? [4, 3] : []);
        c.beginPath();
        c.arc(p.sx, p.sy, 8, 0, Math.PI * 2);
        c.strokeStyle = color;
        c.lineWidth = 1.8;
        c.stroke();
        c.restore();
        return p;
      };
      const estCenters = diag.estimateCenters instanceof Map ? diag.estimateCenters : new Map();
      const realCenters = diag.realCenters instanceof Map ? diag.realCenters : new Map();
      for (const tr of (diag.estimateTrains || [])) {
        const pos = estCenters.get(tr.uid) || { x: tr.x, y: tr.y, z: tr.z };
        drawDiagMarkerAt(pos, '#f59e0b', true);
      }
      for (const tr of (diag.realTrains || [])) {
        const pos = realCenters.get(tr.uid) || { x: tr.x, y: tr.y, z: tr.z };
        drawDiagMarkerAt(pos, '#22d3ee', false);
      }
      // Draw only comparison lines that passed the same same-time validity/exclusion filters
      // as the statistics. Never fall back to raw manualPairs, which can include excluded pairs.
      if (Array.isArray(diag.pairLines)) {
        c.save();
        c.setLineDash([4, 3]);
        c.strokeStyle = 'rgba(250, 204, 21, 0.7)';
        c.lineWidth = 1.3;
        for (const line of diag.pairLines) {
          const a = project(line.from.x, (line.from.y ?? 70) + 2.5, line.from.z);
          const b = project(line.to.x, (line.to.y ?? 70) + 2.5, line.to.z);
          if (!a || !b) continue;
          c.beginPath();
          c.moveTo(a.sx, a.sy);
          c.lineTo(b.sx, b.sy);
          c.stroke();
        }
        c.restore();
      }
    }

    if (live.players && live.players.length > 0) {
      c.font = 'bold 11px system-ui, sans-serif';
      for (const pl of live.players) {
        const groundY = this.sampleTerrainY(pl.x, pl.z);
        const stObj = pl.stationId ? this.stationByHex.get(pl.stationId) : null;
        let py = groundY !== null ? groundY : (stObj ? stObj.cy : 68);
        // If inside an underground station, place player at station elevation instead of roof!
        if (stObj && groundY !== null && stObj.cy < groundY - 6) {
          py = stObj.cy;
        }
        const pGround = project(pl.x, py, pl.z);
        const pTop = project(pl.x, py + 8, pl.z);
        if (!pTop) continue;
        if (pGround) {
          c.beginPath();
          c.moveTo(pGround.sx, pGround.sy);
          c.lineTo(pTop.sx, pTop.sy);
          c.strokeStyle = 'rgba(74, 222, 128, 0.85)';
          c.lineWidth = 2;
          c.stroke();
          c.beginPath();
          c.arc(pGround.sx, pGround.sy, 3, 0, Math.PI * 2);
          c.fillStyle = 'rgba(74, 222, 128, 0.65)';
          c.fill();
        }
        c.beginPath();
        c.arc(pTop.sx, pTop.sy, 5.5, 0, Math.PI * 2);
        c.fillStyle = '#22c55e';
        c.fill();
        c.lineWidth = 2;
        c.strokeStyle = '#052e16';
        c.stroke();
        const label = pl.name || 'Player';
        const lw = label.length * 7 + 12;
        c.fillStyle = 'rgba(5, 46, 22, 0.90)';
        c.fillRect(pTop.sx + 7, pTop.sy - 8, lw, 16);
        c.strokeStyle = 'rgba(74, 222, 128, 0.7)';
        c.lineWidth = 1;
        c.strokeRect(pTop.sx + 7, pTop.sy - 8, lw, 16);
        c.fillStyle = '#dcfce7';
        c.fillText(label, pTop.sx + 12, pTop.sy + 4);
      }
    }

    // Coordinate Pins + Straight-Line Distance Connectors in 3D
    const pins = Array.isArray(live.coordPins) ? live.coordPins : [];
    if (pins.length > 0) {
      const projPins = pins.map((pin) => {
        const groundY = this.sampleTerrainY(pin.x, pin.z);
        const baseY = Number.isFinite(pin.y) ? pin.y : (groundY !== null ? groundY : 68);
        return {
          pin,
          baseY,
          pBase: project(pin.x, baseY, pin.z),
          pTop: project(pin.x, baseY + 18, pin.z),
        };
      });

      // Draw dashed straight-line segments & midpoint distance labels between consecutive pins
      if (projPins.length >= 2) {
        for (let i = 0; i < projPins.length - 1; i++) {
          const a = projPins[i], b = projPins[i + 1];
          const pa = a.pTop || a.pBase;
          const pb = b.pTop || b.pBase;
          if (!pa || !pb) continue;
          c.save();
          c.setLineDash([6, 4]);
          c.beginPath();
          c.moveTo(pa.sx, pa.sy);
          c.lineTo(pb.sx, pb.sy);
          c.strokeStyle = 'rgba(15, 23, 42, 0.8)';
          c.lineWidth = 4;
          c.stroke();
          c.strokeStyle = '#f87171';
          c.lineWidth = 2;
          c.stroke();
          c.restore();

          const d2 = Math.hypot(b.pin.x - a.pin.x, b.pin.z - a.pin.z);
          const dLbl = d2 >= 1000 ? `${(d2 / 1000).toFixed(2)} km` : `${Math.round(d2)} m`;
          const mx = (pa.sx + pb.sx) * 0.5;
          const my = (pa.sy + pb.sy) * 0.5;
          const lw = Math.ceil(dLbl.length * 6.4) + 10;
          const bx = Math.round(mx - lw * 0.5);
          const by = Math.round(my - 9);
          c.font = 'bold 10.5px ui-monospace, monospace';
          c.fillStyle = 'rgba(69, 10, 10, 0.92)';
          c.fillRect(bx, by, lw, 17);
          c.strokeStyle = 'rgba(248, 113, 113, 0.85)';
          c.lineWidth = 1;
          c.strokeRect(bx + 0.5, by + 0.5, lw - 1, 16);
          c.fillStyle = '#fef2f2';
          c.fillText(dLbl, bx + 5, by + 12);
        }
      }

      for (let i = 0; i < projPins.length; i++) {
        const { pin, pBase, pTop } = projPins[i];
        if (!pTop) continue;
        if (pBase) {
          c.beginPath();
          c.moveTo(pBase.sx, pBase.sy);
          c.lineTo(pTop.sx, pTop.sy);
          c.strokeStyle = 'rgba(248, 113, 113, 0.92)';
          c.lineWidth = 2.4;
          c.stroke();
          c.beginPath();
          c.arc(pBase.sx, pBase.sy, 4, 0, Math.PI * 2);
          c.fillStyle = 'rgba(239, 68, 68, 0.75)';
          c.fill();
        }
        c.beginPath();
        c.arc(pTop.sx, pTop.sy, 8, 0, Math.PI * 2);
        c.fillStyle = '#ef4444';
        c.fill();
        c.lineWidth = 2;
        c.strokeStyle = '#450a0a';
        c.stroke();
        c.font = 'bold 10px ui-monospace, monospace';
        c.fillStyle = '#ffffff';
        const numStr = String(i + 1);
        c.fillText(numStr, pTop.sx - (numStr.length * 3), pTop.sy + 3.5);

        const lbl = Number.isFinite(pin.y)
          ? `#${i + 1} X=${pin.x}, Y=${pin.y}, Z=${pin.z}`
          : `#${i + 1} X=${pin.x}, Z=${pin.z}`;
        const lw = Math.ceil(lbl.length * 6.4) + 12;
        const lx = Math.round(pTop.sx + 10);
        const ly = Math.round(pTop.sy - 9);
        c.font = 'bold 10.5px ui-monospace, monospace';
        c.fillStyle = 'rgba(69, 10, 10, 0.92)';
        c.fillRect(lx, ly, lw, 17);
        c.strokeStyle = 'rgba(248, 113, 113, 0.85)';
        c.lineWidth = 1;
        c.strokeRect(lx + 0.5, ly + 0.5, lw - 1, 16);
        c.fillStyle = '#fef2f2';
        c.fillText(lbl, lx + 6, ly + 12);
      }
    }
  }

  _drawStationLabels(mvp) {
    const c = this.lblCtx;
    c.clearRect(0, 0, this.viewW, this.viewH);

    // 3D grid coordinate labels at major 512-block intersections on sea level (Y=63)
    if (this.showGrid) {
      const snapX = Math.floor(this.targetX / 512) * 512;
      const snapZ = Math.floor(this.targetZ / 512) * 512;
      const span = 1536;
      const gPlaced = [];
      c.font = 'bold 10px ui-monospace, monospace';
      for (let gx = snapX - span; gx <= snapX + span; gx += 512) {
        for (let gz = snapZ - span; gz <= snapZ + span; gz += 512) {
          const lx = gx - this.targetX;
          const lz = gz - this.targetZ;
          const ly = 0.0;
          const w = mvp[3] * lx + mvp[7] * ly + mvp[11] * lz + mvp[15];
          if (w <= 10.0) continue;
          const ndcX = (mvp[0] * lx + mvp[4] * ly + mvp[8] * lz + mvp[12]) / w;
          const ndcY = (mvp[1] * lx + mvp[5] * ly + mvp[9] * lz + mvp[13]) / w;
          if (ndcX < -0.96 || ndcX > 0.96 || ndcY < -0.92 || ndcY > 0.88) continue;
          const sx = (ndcX * 0.5 + 0.5) * this.viewW;
          const sy = (-ndcY * 0.5 + 0.5) * this.viewH;
          const lbl = `${gx}, ${gz}`;
          const lw = Math.ceil(lbl.length * 6.2) + 8;
          const lh = 14;
          const bx = Math.round(sx - lw * 0.5);
          const by = Math.round(sy - lh * 0.5);
          let hit = false;
          for (let j = 0; j < gPlaced.length; j += 4) {
            if (!(bx + lw + 6 < gPlaced[j] || bx - 6 > gPlaced[j + 2] || by + lh + 4 < gPlaced[j + 1] || by - 4 > gPlaced[j + 3])) {
              hit = true; break;
            }
          }
          if (hit) continue;
          gPlaced.push(bx, by, bx + lw, by + lh);
          const isOrigin = gx === 0 && gz === 0;
          c.fillStyle = isOrigin ? 'rgba(14, 72, 112, 0.86)' : 'rgba(13, 17, 23, 0.72)';
          c.fillRect(bx, by, lw, lh);
          c.strokeStyle = isOrigin ? 'rgba(56, 189, 248, 0.75)' : 'rgba(148, 163, 184, 0.30)';
          c.lineWidth = 0.8;
          c.strokeRect(bx + 0.5, by + 0.5, lw - 1, lh - 1);
          c.fillStyle = isOrigin ? '#e0f2fe' : '#cbd5e1';
          c.fillText(lbl, bx + 4, by + 10.5);
        }
      }
    }

    this._hitStations = [];
    const maxDist = Math.max(1800, this.dist * 3.5);
    const projected = [];

    for (let i = 0; i < this.stations.length; i++) {
      const st = this.stations[i];
      if (st.kind === 'create' && !this.showCreateSt) continue;
      const lx = st.cx - this.targetX;
      const lz = st.cz - this.targetZ;
      if (Math.abs(lx) > maxDist || Math.abs(lz) > maxDist) continue;
      const ly = ((st.cy ?? 72) - 63.0) * this.yExag + 6.0;
      const w = mvp[3] * lx + mvp[7] * ly + mvp[11] * lz + mvp[15];
      if (w <= 1.0) continue;
      const ndcX = (mvp[0] * lx + mvp[4] * ly + mvp[8] * lz + mvp[12]) / w;
      const ndcY = (mvp[1] * lx + mvp[5] * ly + mvp[9] * lz + mvp[13]) / w;
      if (ndcX < -1.05 || ndcX > 1.05 || ndcY < -1.05 || ndcY > 1.05) continue;
      const sx = (ndcX * 0.5 + 0.5) * this.viewW;
      const sy = (-ndcY * 0.5 + 0.5) * this.viewH;
      const isSel = this.selectedStationKey && st.key === this.selectedStationKey;
      projected.push({ st, sx, sy, depth: isSel ? -1 : w, isSel });
    }

    projected.sort((a, b) => a.depth - b.depth);
    const placed = [];
    c.font = 'bold 11px system-ui, sans-serif';
    for (const p of projected) {
      const st = p.st;
      const isMtr = st.kind === 'mtr';
      const isMono = !isMtr && st.gauge === 1;
      const isSel = p.isSel;
      const dotCol = isSel ? '#fde047' : (isMtr ? '#ffffff' : (isMono ? '#fb923c' : '#c084fc'));

      this._hitStations.push({ st, sx: p.sx, sy: p.sy, depth: p.depth });

      c.beginPath();
      c.arc(p.sx, p.sy, isSel ? 6 : (isMtr ? 4 : 3.5), 0, Math.PI * 2);
      c.fillStyle = dotCol;
      c.fill();
      c.lineWidth = isSel ? 2.2 : 1.6;
      c.strokeStyle = '#0f172a';
      c.stroke();

      if (this.showLabels || isSel) {
        const lx = p.sx + 7, ly = p.sy - 8, lw = st.labelW, lh = 16;
        let hit = false;
        if (!isSel) {
          for (let j = 0; j < placed.length; j += 4) {
            if (!(lx + lw < placed[j] || lx > placed[j + 2] || ly + lh < placed[j + 1] || ly > placed[j + 3])) {
              hit = true; break;
            }
          }
        }
        if (!hit) {
          placed.push(lx, ly, lx + lw, ly + lh);
          c.fillStyle = isSel ? 'rgba(250,204,21,0.95)' : (isMtr ? 'rgba(13,17,23,0.86)' : (isMono ? 'rgba(42,20,8,0.88)' : 'rgba(30,16,44,0.88)'));
          c.fillRect(lx, ly, lw, lh);
          c.strokeStyle = isSel ? '#fde047' : (isMtr ? 'rgba(255,255,255,0.22)' : (isMono ? 'rgba(251,146,60,0.55)' : 'rgba(192,132,252,0.5)'));
          c.lineWidth = 0.8;
          c.strokeRect(lx, ly, lw, lh);
          c.fillStyle = isSel ? '#0f172a' : (isMtr ? '#f8fafc' : (isMono ? '#ffedd5' : '#f5d0fe'));
          c.fillText(st.shortName, lx + 5, ly + 12);
        }
      }
    }
  }

  _hitTest(sx, sy) {
    let bestSt = null, bestStD = 18;
    for (let i = 0; i < this._hitStations.length; i++) {
      const h = this._hitStations[i];
      const d = Math.hypot(h.sx - sx, h.sy - sy);
      if (d < bestStD) { bestStD = d; bestSt = h.st; }
    }
    if (bestSt) return { st: bestSt, tr: null };
    if (!this.pickMode) {
      let bestTr = null, bestTrD = 22;
      for (let i = 0; i < this._hitTrains.length; i++) {
        const h = this._hitTrains[i];
        const d = Math.hypot(h.sx - sx, h.sy - sy);
        if (d < bestTrD) { bestTrD = d; bestTr = h.tr; }
      }
      if (bestTr) return { st: null, tr: bestTr };
    }
    return { st: null, tr: null };
  }

  _panByScreenDelta(dx, dy) {
    const panScale = (this.dist * 0.00145);
    const cosY = Math.cos(this.yaw);
    const sinY = Math.sin(this.yaw);
    // Screen right = (cosY, -sinY), screen forward = (-sinY, -cosY)
    this.targetX -= (dx * cosY + dy * sinY) * panScale;
    this.targetZ -= (-dx * sinY + dy * cosY) * panScale;
    this.callbacks.onUserPan?.();
  }

  _noteCameraInput() {
    try {
      this._lastCameraInputAt = performance.now();
      if (this._cameraSettleTimer) {
        clearTimeout(this._cameraSettleTimer);
        this._cameraSettleTimer = 0;
      }
      // While a pointer is captured, endPtr schedules the single settle render.
      if (this._cameraPointerActive) return;
      this._cameraSettleTimer = setTimeout(() => {
        this._cameraSettleTimer = 0;
        if (this.active && !(typeof document !== 'undefined' && document.hidden)) this.scheduleRender();
      }, 110);
    } catch {
      // ignore in non-browser tests
    }
  }

  _bindControls() {
    const el = this.glCanvas;
    const ptrs = new Map();
    let prevPinch = 0;
    let prevMid = null;
    let panMode = false;
    let downPos = null;
    let dragMoved = false;
    let lastHoverTs = 0;

    el.addEventListener('contextmenu', (e) => e.preventDefault());
    el.addEventListener('pointerdown', (e) => {
      el.setPointerCapture(e.pointerId);
      ptrs.set(e.pointerId, { x: e.clientX, y: e.clientY });
      this._cameraPointerActive = true;
      panMode = e.button === 2 || e.button === 1 || e.shiftKey;
      if (ptrs.size === 1) {
        downPos = { x: e.clientX, y: e.clientY };
        dragMoved = false;
      } else if (ptrs.size === 2) {
        dragMoved = true;
        const [a, b] = Array.from(ptrs.values());
        prevPinch = Math.hypot(a.x - b.x, a.y - b.y);
        prevMid = { x: (a.x + b.x) * 0.5, y: (a.y + b.y) * 0.5 };
      }
    });

    el.addEventListener('pointermove', (e) => {
      if (ptrs.has(e.pointerId)) {
        const prev = ptrs.get(e.pointerId);
        const cur = { x: e.clientX, y: e.clientY };
        ptrs.set(e.pointerId, cur);

        if (ptrs.size === 1) {
          const dx = cur.x - prev.x;
          const dy = cur.y - prev.y;
          if (downPos && Math.hypot(cur.x - downPos.x, cur.y - downPos.y) > 5) {
            dragMoved = true;
          }
          if (panMode) {
            this._panByScreenDelta(dx, dy);
          } else {
            this.yaw -= dx * 0.0065;
            this.pitch = Math.max(0.08, Math.min(1.48, this.pitch + dy * 0.0065));
          }
          this._noteCameraInput();
          this.scheduleRender();
        } else if (ptrs.size === 2) {
          const [a, b] = Array.from(ptrs.values());
          const d = Math.hypot(a.x - b.x, a.y - b.y);
          const mid = { x: (a.x + b.x) * 0.5, y: (a.y + b.y) * 0.5 };
          if (prevPinch > 0) {
            this.dist = Math.max(40, Math.min(5000, this.dist * (prevPinch / d)));
          }
          if (prevMid) {
            this._panByScreenDelta(mid.x - prevMid.x, mid.y - prevMid.y);
          }
          prevPinch = d;
          prevMid = mid;
          this._noteCameraInput();
          this.scheduleRender();
        }
        return;
      }

      const now = performance.now();
      if (now - lastHoverTs < 50) return;
      lastHoverTs = now;
      const hit = this._hitTest(e.clientX, e.clientY);
      el.style.cursor = (hit.st || hit.tr) ? 'pointer' : (this.pickMode ? 'crosshair' : 'grab');
      this.callbacks.onHover?.(hit);
    });

    const endPtr = (e) => {
      if (!ptrs.has(e.pointerId)) return;
      ptrs.delete(e.pointerId);
      if (ptrs.size === 0 && !dragMoved) {
        if (e.button === 0) {
          const hit = this._hitTest(e.clientX, e.clientY);
          if (hit.st) this.callbacks.onClickStation?.(hit.st);
          else if (hit.tr) this.callbacks.onClickTrain?.(hit.tr);
        } else if (e.button === 2) {
          const wp = this._pickWorldAt(e.clientX, e.clientY);
          if (wp) {
            this.callbacks.onContextMenu?.({ x: wp.x, y: wp.y, z: wp.z, clientX: e.clientX, clientY: e.clientY });
          }
        }
      }
      if (ptrs.size < 2) { prevPinch = 0; prevMid = null; }
      if (ptrs.size === 0) {
        this._cameraPointerActive = false;
        this._noteCameraInput();
      }
    };
    el.addEventListener('pointerup', endPtr);
    el.addEventListener('pointercancel', endPtr);

    el.addEventListener('wheel', (e) => {
      e.preventDefault();
      this.dist = Math.max(40, Math.min(5000, this.dist * Math.pow(1.0015, e.deltaY)));
      this._noteCameraInput();
      this.scheduleRender();
    }, { passive: false });
  }
}
