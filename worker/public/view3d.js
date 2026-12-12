/**
 * Zero-dependency WebGL 3D Orbit Viewer for rail-map.
 * Renders:
 *  - Dynamic 64x64 3D terrain heightfield meshes textured with existing 2D JXL/WebP tiles
 *  - Single-draw-call extruded 3D rail ribbons (MTR + Create + Monorail + Narrow/Wide)
 *  - Sea-level reference grid & subtle elevation pillars
 *  - Crisp Retina 2D-projected station pins & Japanese labels
 */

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
  vec3 p = vec3(aPos.x - uOrigin.x, (aPos.y - 63.0) * uYExag, aPos.z - uOrigin.z);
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
    this.showLabels = true;
    this.showTrainCars = true;
    this.liveProvider = null;
    this.liveTimer = 0;

    this.active = false;
    this.dirty = true;
    this.rafId = 0;
    this.viewW = 1;
    this.viewH = 1;
    this.dpr = 1;

    // GPU buffers
    this.railVbo = null;
    this.railVertCount = 0;
    this.trainVbo = gl.createBuffer();
    this.trainVertCount = 0;
    this.trainBuf = new Float32Array(0);
    this.pillarVbo = null;
    this.pillarVertCount = 0;
    this.gridVbo = null;
    this.gridVertCount = 0;
    this.terrainIdxBuf = null;
    this.terrainIdxCount = 0;
    this.terrainCache = new Map(); // "rx,rz" -> { state, vbo, tex, ts }
    this.z0TileSet = new Set();
    this.tileExt = 'jxl';
    this.tileVer = '1';
    this.stations = [];

    this._initTerrainIndexBuffer();
    this._bindControls();
  }

  _initTerrainIndexBuffer() {
    // 64x64 vertices -> 63x63 quads -> 63*63*6 = 23814 uint16 indices
    const gl = this.gl;
    const indices = new Uint16Array(63 * 63 * 6);
    let p = 0;
    for (let z = 0; z < 63; z++) {
      for (let x = 0; x < 63; x++) {
        const i = z * 64 + x;
        indices[p++] = i;
        indices[p++] = i + 64;
        indices[p++] = i + 1;
        indices[p++] = i + 1;
        indices[p++] = i + 64;
        indices[p++] = i + 65;
      }
    }
    this.terrainIdxBuf = gl.createBuffer();
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, this.terrainIdxBuf);
    gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, indices, gl.STATIC_DRAW);
    this.terrainIdxCount = indices.length;
  }

  setData(manifest, overlay, mtrStations, createStations, tileExt) {
    this.tileExt = tileExt;
    this.tileVer = String(Date.parse(manifest.generatedAt || '') || Date.now());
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

  _ensureTerrainRegion(rx, rz) {
    const key = `${rx},${rz}`;
    if (!this.z0TileSet.has(key)) return null;
    let entry = this.terrainCache.get(key);
    if (entry) {
      entry.ts = performance.now();
      return entry;
    }

    // Evict oldest if > 64 regions loaded in GPU
    if (this.terrainCache.size >= 64) {
      const entries = Array.from(this.terrainCache.entries()).sort((a, b) => a[1].ts - b[1].ts);
      const [oldKey, oldVal] = entries[0];
      if (oldVal.vbo) this.gl.deleteBuffer(oldVal.vbo);
      if (oldVal.tex) this.gl.deleteTexture(oldVal.tex);
      this.terrainCache.delete(oldKey);
    }

    entry = { state: 'loading', vbo: null, tex: null, ts: performance.now() };
    this.terrainCache.set(key, entry);

    Promise.all([
      fetch(`/hm/${rx}/${rz}.bin?v=${this.tileVer}`).then((r) => (r.ok ? r.arrayBuffer() : null)),
      fetch(`/tiles/0/${rx}/${rz}.${this.tileExt}?v=${this.tileVer}`).then((r) => (r.ok ? r.blob() : null)).then((b) => (b ? createImageBitmap(b) : null)),
    ])
      .then(([hmBuf, bmp]) => {
        if (!hmBuf || !bmp) {
          entry.state = 'err';
          return;
        }
        const gl = this.gl;
        const hm = new Int16Array(hmBuf);
        const verts = new Float32Array(64 * 64 * 5); // x, y, z, u, v
        const bx0 = rx * 512;
        const bz0 = rz * 512;
        let p = 0;
        for (let gz = 0; gz < 64; gz++) {
          const wz = bz0 + (gz / 63) * 512;
          const v = gz / 63;
          for (let gx = 0; gx < 64; gx++) {
            const wx = bx0 + (gx / 63) * 512;
            const u = gx / 63;
            let h = hm[gz * 64 + gx];
            if (h <= -500) h = 62;
            verts[p++] = wx;
            verts[p++] = h;
            verts[p++] = wz;
            verts[p++] = u;
            verts[p++] = v;
          }
        }
        const vbo = gl.createBuffer();
        gl.bindBuffer(gl.ARRAY_BUFFER, vbo);
        gl.bufferData(gl.ARRAY_BUFFER, verts, gl.STATIC_DRAW);

        const tex = gl.createTexture();
        gl.bindTexture(gl.TEXTURE_2D, tex);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, bmp);
        if (typeof bmp.close === 'function') bmp.close();

        entry.vbo = vbo;
        entry.tex = tex;
        entry.hm = hm;
        entry.state = 'ready';
        entry.ts = performance.now();
        this.scheduleRender();
      })
      .catch(() => {
        entry.state = 'err';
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
    this.scheduleRender();
    clearInterval(this.liveTimer);
    this.liveTimer = setInterval(() => {
      if (this.active && this.liveProvider) this.scheduleRender();
    }, 100);
  }

  close() {
    this.active = false;
    clearInterval(this.liveTimer);
    this.liveTimer = 0;
    this.container.classList.add('hidden');
    if (this.rafId) {
      cancelAnimationFrame(this.rafId);
      this.rafId = 0;
    }
    return { x: this.targetX, z: this.targetZ };
  }

  resetAngle() {
    this.yaw = -0.65;
    this.pitch = 0.62;
    this.dist = 650;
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

  setLiveProvider(fn) {
    this.liveProvider = fn;
  }

  sampleTerrainY(wx, wz) {
    const rx = Math.floor(wx / 512);
    const rz = Math.floor(wz / 512);
    const entry = this.terrainCache.get(`${rx},${rz}`);
    if (!entry || entry.state !== 'ready' || !entry.hm) return null;
    const fx = Math.max(0, Math.min(62.999, ((wx - rx * 512) / 512) * 63));
    const fz = Math.max(0, Math.min(62.999, ((wz - rz * 512) / 512) * 63));
    const x0 = Math.floor(fx), z0 = Math.floor(fz);
    const tx = fx - x0, tz = fz - z0;
    const hm = entry.hm;
    const h = (ix, iz) => {
      const v = hm[iz * 64 + ix];
      return v <= -500 ? 62 : v;
    };
    const h00 = h(x0, z0), h10 = h(x0 + 1, z0);
    const h01 = h(x0, z0 + 1), h11 = h(x0 + 1, z0 + 1);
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

    // Camera in local coordinates centered at (targetX, 0, targetZ) for crisp float32 precision!
    const cp = Math.cos(this.pitch);
    const sp = Math.sin(this.pitch);
    const ex = Math.sin(this.yaw) * cp * this.dist;
    const ey = sp * this.dist;
    const ez = Math.cos(this.yaw) * cp * this.dist;
    const tyLocal = (this.targetY - 63.0) * this.yExag;

    const proj = mat4Perspective(Math.PI / 3.8, this.viewW / Math.max(1, this.viewH), 4.0, Math.max(12000, this.dist * 12));
    const view = mat4LookAt(ex, ey + tyLocal, ez, 0, tyLocal, 0);
    const mvp = mat4Mul(proj, view);

    // 1. Subtle sea-level reference grid snapped to 512-block origin
    if (this.gridVbo) {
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

    const liveData = this.liveProvider ? this.liveProvider() : null;
    this._uploadLiveTrainBoxes(liveData?.trains || []);

    // 2. Opaque 3D Rails, 3D Train Boxes & Viaduct Pillars (real WebGL depth testing!)
    const drawRails = () => {
      gl.useProgram(this.railProg);
      gl.uniformMatrix4fv(this.railLoc.uMvp, false, mvp);
      gl.uniform3f(this.railLoc.uOrigin, this.targetX, 0, this.targetZ);
      gl.uniform1f(this.railLoc.uYExag, this.yExag);

      if (this.pillarVbo && this.pillarVertCount > 0) {
        gl.uniform1f(this.railLoc.uAlpha, 0.55);
        gl.bindBuffer(gl.ARRAY_BUFFER, this.pillarVbo);
        gl.enableVertexAttribArray(this.railLoc.aPos);
        gl.enableVertexAttribArray(this.railLoc.aCol);
        gl.vertexAttribPointer(this.railLoc.aPos, 3, gl.FLOAT, false, 24, 0);
        gl.vertexAttribPointer(this.railLoc.aCol, 3, gl.FLOAT, false, 24, 12);
        gl.drawArrays(gl.LINES, 0, this.pillarVertCount);
      }

      if (this.railVbo && this.railVertCount > 0) {
        gl.uniform1f(this.railLoc.uAlpha, 1.0);
        gl.bindBuffer(gl.ARRAY_BUFFER, this.railVbo);
        gl.enableVertexAttribArray(this.railLoc.aPos);
        gl.enableVertexAttribArray(this.railLoc.aCol);
        gl.vertexAttribPointer(this.railLoc.aPos, 3, gl.FLOAT, false, 24, 0);
        gl.vertexAttribPointer(this.railLoc.aCol, 3, gl.FLOAT, false, 24, 12);
        gl.drawArrays(gl.TRIANGLES, 0, this.railVertCount);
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

    const drawTerrainRegions = () => {
      gl.useProgram(this.terrainProg);
      gl.uniformMatrix4fv(this.terrainLoc.uMvp, false, mvp);
      gl.uniform3f(this.terrainLoc.uOrigin, this.targetX, 0, this.targetZ);
      gl.uniform1f(this.terrainLoc.uYExag, this.yExag);
      gl.uniform1f(this.terrainLoc.uAlpha, this.terrainAlpha);
      gl.uniform1i(this.terrainLoc.uTex, 0);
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
    };

    if (this.terrainAlpha >= 0.99) {
      gl.enable(gl.CULL_FACE);
      gl.cullFace(gl.BACK);
      drawTerrainRegions();
      gl.disable(gl.CULL_FACE);
      drawRails();
    } else if (this.terrainAlpha > 0.01) {
      // 1. Draw opaque rails, pillars, and 3D train boxes first (writes rail depth & color)
      drawRails();
      // 2. Depth prepass for terrain: records ONLY the nearest terrain surface where no rail is in front,
      //    preventing distant mountains from bleeding through foreground terrain!
      gl.enable(gl.CULL_FACE);
      gl.cullFace(gl.BACK);
      gl.colorMask(false, false, false, false);
      gl.depthMask(true);
      drawTerrainRegions();
      // 3. Color pass for terrain: blends ONLY that single nearest terrain shell over underground rails
      gl.colorMask(true, true, true, true);
      gl.depthMask(false);
      drawTerrainRegions();
      gl.depthMask(true);
      gl.disable(gl.CULL_FACE);
    } else {
      drawRails();
    }

    // 3. Project Station Pins & Labels + Live Players onto crisp Retina 2D overlay
    this._drawStationLabels(mvp);
    this._drawLiveOverlay(mvp, liveData);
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
      boxCount += (this.showTrainCars && tr.carSegs && tr.carSegs.length > 0) ? tr.carSegs.length : 1;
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
      const rgb = this._hexToRgb(tr.color);
      if (this.showTrainCars && tr.carSegs && tr.carSegs.length > 0) {
        for (let ci = 0; ci < tr.carSegs.length; ci++) {
          const s = tr.carSegs[ci];
          pushBox(s.x1, s.y1, s.z1, s.x2, s.y2, s.z2, 1.75, carH, rgb, ci === 0);
        }
      } else {
        const ca = Math.cos(tr.angle || 0), sa = Math.sin(tr.angle || 0);
        const hl = 4.5;
        pushBox(tr.x + ca * hl, tr.y ?? 70, tr.z + sa * hl, tr.x - ca * hl, tr.y ?? 70, tr.z - sa * hl, 2.4, carH * 1.25, rgb, true);
      }
    }

    const gl = this.gl;
    gl.bindBuffer(gl.ARRAY_BUFFER, this.trainVbo);
    gl.bufferData(gl.ARRAY_BUFFER, buf.subarray(0, off), gl.DYNAMIC_DRAW);
    this.trainVertCount = off / 6;
  }

  _drawLiveOverlay(mvp, live) {
    if (!live || !live.players || live.players.length === 0) return;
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
      };
    };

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

  _drawStationLabels(mvp) {
    const c = this.lblCtx;
    c.clearRect(0, 0, this.viewW, this.viewH);
    if (!this.showLabels) return;
    const maxDist = Math.max(1800, this.dist * 3.5);
    const projected = [];

    for (let i = 0; i < this.stations.length; i++) {
      const st = this.stations[i];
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
      projected.push({ st, sx, sy, depth: w });
    }

    projected.sort((a, b) => a.depth - b.depth);
    const placed = [];
    c.font = 'bold 11px system-ui, sans-serif';
    for (const p of projected) {
      const st = p.st;
      const isMtr = st.kind === 'mtr';
      const isMono = !isMtr && st.gauge === 1;
      const dotCol = isMtr ? '#ffffff' : (isMono ? '#fb923c' : '#c084fc');

      c.beginPath();
      c.arc(p.sx, p.sy, isMtr ? 4 : 3.5, 0, Math.PI * 2);
      c.fillStyle = dotCol;
      c.fill();
      c.lineWidth = 1.6;
      c.strokeStyle = '#0f172a';
      c.stroke();

      const lx = p.sx + 7, ly = p.sy - 8, lw = st.labelW, lh = 16;
      let hit = false;
      for (let j = 0; j < placed.length; j += 4) {
        if (!(lx + lw < placed[j] || lx > placed[j + 2] || ly + lh < placed[j + 1] || ly > placed[j + 3])) {
          hit = true; break;
        }
      }
      if (!hit) {
        placed.push(lx, ly, lx + lw, ly + lh);
        c.fillStyle = isMtr ? 'rgba(13,17,23,0.84)' : (isMono ? 'rgba(42,20,8,0.86)' : 'rgba(30,16,44,0.86)');
        c.fillRect(lx, ly, lw, lh);
        c.strokeStyle = isMtr ? 'rgba(255,255,255,0.22)' : (isMono ? 'rgba(251,146,60,0.55)' : 'rgba(192,132,252,0.5)');
        c.lineWidth = 0.8;
        c.strokeRect(lx, ly, lw, lh);
        c.fillStyle = isMtr ? '#f8fafc' : (isMono ? '#ffedd5' : '#f5d0fe');
        c.fillText(st.shortName, lx + 5, ly + 12);
      }
    }
  }

  _panByScreenDelta(dx, dy) {
    const panScale = (this.dist * 0.00145);
    const cosY = Math.cos(this.yaw);
    const sinY = Math.sin(this.yaw);
    // Screen right = (cosY, -sinY), screen forward = (-sinY, -cosY)
    this.targetX -= (dx * cosY + dy * sinY) * panScale;
    this.targetZ -= (-dx * sinY + dy * cosY) * panScale;
  }

  _bindControls() {
    const el = this.glCanvas;
    const ptrs = new Map();
    let prevPinch = 0;
    let prevMid = null;
    let panMode = false;

    el.addEventListener('contextmenu', (e) => e.preventDefault());
    el.addEventListener('pointerdown', (e) => {
      el.setPointerCapture(e.pointerId);
      ptrs.set(e.pointerId, { x: e.clientX, y: e.clientY });
      panMode = e.button === 2 || e.button === 1 || e.shiftKey;
      if (ptrs.size === 2) {
        const [a, b] = Array.from(ptrs.values());
        prevPinch = Math.hypot(a.x - b.x, a.y - b.y);
        prevMid = { x: (a.x + b.x) * 0.5, y: (a.y + b.y) * 0.5 };
      }
    });

    el.addEventListener('pointermove', (e) => {
      if (!ptrs.has(e.pointerId)) return;
      const prev = ptrs.get(e.pointerId);
      const cur = { x: e.clientX, y: e.clientY };
      ptrs.set(e.pointerId, cur);

      if (ptrs.size === 1) {
        const dx = cur.x - prev.x;
        const dy = cur.y - prev.y;
        if (panMode) {
          this._panByScreenDelta(dx, dy);
        } else {
          this.yaw -= dx * 0.0065;
          this.pitch = Math.max(0.08, Math.min(1.48, this.pitch + dy * 0.0065));
        }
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
        this.scheduleRender();
      }
    });

    const endPtr = (e) => {
      ptrs.delete(e.pointerId);
      if (ptrs.size < 2) { prevPinch = 0; prevMid = null; }
    };
    el.addEventListener('pointerup', endPtr);
    el.addEventListener('pointercancel', endPtr);

    el.addEventListener('wheel', (e) => {
      e.preventDefault();
      this.dist = Math.max(40, Math.min(5000, this.dist * Math.pow(1.0015, e.deltaY)));
      this.scheduleRender();
    }, { passive: false });
  }
}
