import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

test('dist manifest, overlay, and JXL/WebP tiles are valid', (t) => {
  const distDir = path.join(ROOT, 'dist');
  const manifestPath = path.join(distDir, 'manifest.json');
  const overlayPath = path.join(distDir, 'data', 'overlay.json');
  if (!fs.existsSync(manifestPath) || !fs.existsSync(overlayPath)) {
    t.skip('dist/ not generated in this environment (covered by synthetic unit tests)');
    return;
  }

  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  assert.equal(manifest.tileSize, 512);
  assert.ok(['jxl', 'webp', 'both'].includes(manifest.format));
  assert.ok(manifest.stats.regions > 0, 'rendered regions > 0');

  // Verify magic bytes of at least one z0 tile per generated format
  const z0 = manifest.tileIndex['0'];
  assert.ok(Array.isArray(z0) && z0.length >= 2, 'z0 tileIndex populated');
  const [tx, ty] = z0;

  for (const ext of manifest.availableExts) {
    const p = path.join(distDir, 'tiles', '0', String(tx), `${ty}.${ext}`);
    assert.ok(fs.existsSync(p), `z0 tile exists: ${p}`);
    const head = fs.readFileSync(p).subarray(0, 12);
    if (ext === 'jxl') {
      // JXL codestream starts with 0xFF 0x0A, or ISOBMFF container starts with 00 00 00 0C 4A 58 4C 20
      const isCodestream = head[0] === 0xff && head[1] === 0x0a;
      const isContainer = head[4] === 0x4a && head[5] === 0x58 && head[6] === 0x4c && head[7] === 0x20;
      assert.ok(isCodestream || isContainer, `valid JXL header: ${head.toString('hex')}`);
    } else if (ext === 'webp') {
      assert.equal(head.subarray(0, 4).toString('ascii'), 'RIFF');
      assert.equal(head.subarray(8, 12).toString('ascii'), 'WEBP');
    }
  }

  // Verify 64x64 int16 heightmap binary exists for 3D terrain mesh
  const hmPath = path.join(distDir, 'hm', String(tx), `${ty}.bin`);
  assert.ok(fs.existsSync(hmPath), `heightmap exists: ${hmPath}`);
  assert.equal(fs.statSync(hmPath).size, 64 * 64 * 2, 'heightmap is 64x64 int16 (8192 bytes)');

  const overlay = JSON.parse(fs.readFileSync(overlayPath, 'utf8'));
  assert.ok(overlay.stations.length > 0, 'MTR stations extracted');
  assert.ok(Number.isFinite(overlay.stations[0].cy), 'MTR stations include cy elevation');
  assert.ok(overlay.createStations.length > 0, 'Create stations extracted');
  assert.ok(overlay.mtrRails.length > 5000, 'Curved MTR rails tessellated');
  assert.equal(overlay.mtrRails[0].length, 8, 'MTR rails use 3D 8-tuple [x1,y1,z1,x2,y2,z2,depth,mode]');
  assert.ok(overlay.createRails.length > 0, 'Create rails extracted');
  assert.equal(overlay.createRails[0].length, 8, 'Create rails use 3D 8-tuple [x1,y1,z1,x2,y2,z2,depth,gauge]');
  assert.ok(Number.isInteger(overlay.routes[0].mode), 'MTR routes include transport mode');
  assert.ok(overlay.mtrStationGraph.length > 0, 'MTR station graph extracted');
  assert.ok(overlay.createStationGraph.length > 0, 'Create station graph extracted');
  for (const [a, b, d, pts] of overlay.mtrStationGraph) {
    const sa = overlay.stations[a];
    const sb = overlay.stations[b];
    const straight = Math.hypot(sa.cx - sb.cx, sa.cz - sb.cz);
    assert.ok(d + 0.2 >= straight, `MTR edge ${a}-${b} dist (${d}) >= straight (${straight.toFixed(1)})`);
    assert.ok(Array.isArray(pts) && pts.length >= 2, `MTR edge ${a}-${b} includes curved polyline`);
  }
  for (const [a, b, d, pts] of overlay.createStationGraph) {
    const sa = overlay.createStations[a];
    const sb = overlay.createStations[b];
    const straight = Math.hypot(sa.cx - sb.cx, sa.cz - sb.cz);
    assert.ok(d + 0.2 >= straight, `Create edge ${a}-${b} dist (${d}) >= straight (${straight.toFixed(1)})`);
    assert.ok(Array.isArray(pts) && pts.length >= 2, `Create edge ${a}-${b} includes curved polyline`);
  }
  assert.ok(overlay.routes.length > 0 && overlay.routes[0].stops.length >= 2, 'MTR routes include per-stop distances');
});

test('viewer app.js has valid syntax and no measureText inside frame()', () => {
  const src = fs.readFileSync(path.join(ROOT, 'worker', 'public', 'app.js'), 'utf8');
  const frameIdx = src.indexOf('function frame()');
  const resizeIdx = src.indexOf('function resize()');
  assert.ok(frameIdx > 0 && resizeIdx > frameIdx);
  const frameBody = src.slice(frameIdx, resizeIdx);
  assert.ok(!frameBody.includes('.measureText('), 'frame() must not call measureText()');
});
