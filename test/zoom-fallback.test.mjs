import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { pickHystereticZoomLevel } from '../worker/public/routing/tile-zoom.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

test('Zoom hysteresis: keeps level near boundary, jumps multi-level, preserves scale semantics', () => {
  // Boundary between z0 and z1 is scale=0.5 (log2(1/scale)=1).
  let level = pickHystereticZoomLevel(0.55, { zoomMin: 0, zoomMax: 4, current: null });
  assert.equal(level, 0);
  // Small oscillation around the boundary must NOT switch level.
  for (const s of [0.49, 0.51, 0.495, 0.505, 0.48, 0.52]) {
    level = pickHystereticZoomLevel(s, { zoomMin: 0, zoomMax: 4, current: level });
    assert.equal(level, 0, `scale ${s} stays z0 inside hysteresis band`);
  }
  // Zooming out past the hysteresis threshold switches to z1.
  level = pickHystereticZoomLevel(0.43, { zoomMin: 0, zoomMax: 4, current: level });
  assert.equal(level, 1);
  // Small oscillation just above z1 boundary (scale=0.25 for z1/z2) stays z1.
  level = pickHystereticZoomLevel(0.3, { zoomMin: 0, zoomMax: 4, current: level });
  assert.equal(level, 1);
  level = pickHystereticZoomLevel(0.25, { zoomMin: 0, zoomMax: 4, current: level });
  assert.equal(level, 1, 'still inside z1 hysteresis band');
  level = pickHystereticZoomLevel(0.21, { zoomMin: 0, zoomMax: 4, current: level });
  assert.equal(level, 2);

  // Multi-level jump switches directly to ideal level.
  assert.equal(pickHystereticZoomLevel(0.06, { zoomMin: 0, zoomMax: 4, current: 0 }), 4);
  assert.equal(pickHystereticZoomLevel(1.0, { zoomMin: 0, zoomMax: 4, current: 4 }), 0);
  // Clamping to manifest zoomMin/zoomMax.
  assert.equal(pickHystereticZoomLevel(8, { zoomMin: 0, zoomMax: 4, current: null }), 0);
  assert.equal(pickHystereticZoomLevel(0.01, { zoomMin: 0, zoomMax: 4, current: null }), 4);
  // No mutation of actual scale semantics: helper is pure and deterministic.
  const a = pickHystereticZoomLevel(0.49, { zoomMin: 0, zoomMax: 4, current: 0 });
  const b = pickHystereticZoomLevel(0.49, { zoomMin: 0, zoomMax: 4, current: 0 });
  assert.equal(a, b);
});

test('2D zoom fallback: parent then child partial fallback, interaction safe, progressive replacement, fallback-aware eviction', () => {
  const app = fs.readFileSync(path.join(ROOT, 'worker/public/app.js'), 'utf8');
  assert.ok(app.includes("from './routing/tile-zoom.js?v=1'"), 'hysteretic zoom helper imported');
  assert.ok(app.includes('pickHystereticZoomLevel(scale'), 'pickZoomLevel uses hysteresis');
  // In frame(), getTile() null no longer skips fallback drawing.
  const terrainIdx = app.indexOf('// 1. Terrain Tile Pyramid');
  const gridIdx = app.indexOf('// 2. Optional adaptive coordinate grid', terrainIdx);
  const terrainBody = app.slice(terrainIdx, gridIdx);
  assert.ok(terrainBody.includes('drawParentFallback(z, tx, ty, sx, sy, sizePx + 0.5)'));
  assert.ok(terrainBody.includes('drawChildFallback(z, tx, ty, sx, sy, sizePx + 0.5)'));
  assert.ok(!terrainBody.includes('if (!entry) continue;'), 'null entry must still draw cached fallback');
  assert.ok(terrainBody.includes("entry && entry.state === 'ready' && entry.bmp"));
  // Child fallback uses exact 2x2 world-coordinate quadrants and recurses deeper.
  assert.ok(app.includes('const cx = tx * 2 + dx;'));
  assert.ok(app.includes('const cy = ty * 2 + dy;'));
  assert.ok(app.includes('ctx.drawImage(ce.bmp, csx, csy, childSize + 0.5, childSize + 0.5)'));
  assert.ok(app.includes('if (drawChildFallback(childZ, cx, cy, csx, csy, childSize)) drew = true;'));
  // No network fetch in fallback functions.
  const fallbackStart = app.indexOf('function drawParentFallback');
  const fallbackEnd = app.indexOf('function insertRailSegment', fallbackStart);
  const fallbackBody = app.slice(fallbackStart, fallbackEnd);
  assert.ok(!fallbackBody.includes('fetch('), 'fallback drawing must not fetch network data');
  // Eviction protects recent fallback tiles and keeps existing limits/bitmap close.
  const evictStart = app.indexOf('function evictOldTiles()');
  const evictEnd = app.indexOf('let tileRetryTimer', evictStart);
  const evictBody = app.slice(evictStart, evictEnd);
  assert.ok(evictBody.includes('isRecentFallbackEntry'));
  assert.ok(evictBody.includes("typeof v.bmp.close === 'function'"));
  assert.ok(app.includes('function getMaxCacheTiles()'));
  // Progressive replacement: each decoded ImageBitmap schedules a render.
  assert.ok(app.includes('entry.state = \'ready\';'));
  assert.ok(app.includes('scheduleRender();'));
  // Interaction suppression retained.
  assert.ok(app.includes('if (isViewportInteracting(now)) return null;'));
  assert.ok(app.includes("if (typeof pointers !== 'undefined' && pointers.size > 0) return true;"));
});
