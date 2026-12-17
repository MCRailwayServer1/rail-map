#!/usr/bin/env node
/**
 * End-to-end incremental pipeline runner:
 *   1. render_regions.py (changed .mca -> raw PNG + heightmaps)
 *   2. extract_overlay.py (MTR4 + Create + FTB Chunks -> dist/data/overlay.json)
 *   3. extract_network.py (MTR4 physical rail graph, platforms, sidings, depots, routes -> dist/data/network.json)
 *   4. build_tiles.mjs (zoom pyramid z0..zN in JXL / WebP / both + dist/manifest.json)
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

function run(label, cmd, args) {
  const t0 = performance.now();
  const res = spawnSync(cmd, args, { stdio: 'inherit', cwd: ROOT });
  const dt = ((performance.now() - t0) / 1000).toFixed(2);
  if (res.status !== 0) {
    console.error(`[pipeline] ${label} failed after ${dt}s (exit=${res.status})`);
    process.exit(res.status || 1);
  }
  console.log(`[pipeline] ${label} finished in ${dt}s`);
}

function parseArgs(argv) {
  const out = {};
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const eq = a.indexOf('=');
      if (eq !== -1) {
        out[a.slice(2, eq)] = a.slice(eq + 1);
      } else {
        const k = a.slice(2);
        const next = argv[i + 1];
        if (next && !next.startsWith('--')) {
          out[k] = next;
          i++;
        } else {
          out[k] = true;
        }
      }
    }
  }
  return out;
}

const args = parseArgs(process.argv);
const configPath = path.resolve(ROOT, args.config || 'config.json');
if (!fs.existsSync(configPath)) {
  console.error(`Config not found: ${configPath}. Copy config.example.json -> config.json.`);
  process.exit(1);
}
const cfg = JSON.parse(fs.readFileSync(configPath, 'utf8'));

const worldPath = path.resolve(ROOT, args.world || cfg.worldPath);
const cacheDir = path.resolve(ROOT, args.cache || cfg.cacheDir || './.cache');
const outputDir = path.resolve(ROOT, args.output || cfg.outputDir || './dist');
const box = args.box || (Array.isArray(cfg.regionBox) ? cfg.regionBox.join(',') : '');

const workers = args.workers ? Number(args.workers) : (Number(cfg.workers) || 0);
const renderArgs = [
  path.join(__dirname, 'render_regions.py'),
  '--world', worldPath,
  '--cache', cacheDir,
];
if (box) renderArgs.push(`--box=${box}`);
if (workers > 0) renderArgs.push('--workers', String(workers));
if (args.force) renderArgs.push('--force');

run('render_regions', 'python3', renderArgs);

run('extract_overlay', 'python3', [
  path.join(__dirname, 'extract_overlay.py'),
  '--world', worldPath,
  '--cache', cacheDir,
  '--output', outputDir,
]);

run('extract_network', 'python3', [
  path.join(__dirname, 'extract_network.py'),
  '--world', worldPath,
  '--output', outputDir,
]);

const tileArgs = [
  path.join(__dirname, 'build_tiles.mjs'),
  '--config', configPath,
  '--cache', cacheDir,
  '--output', outputDir,
];
if (args.format) tileArgs.push('--format', args.format);
if (args.quality) tileArgs.push('--quality', String(args.quality));
if (args.lossless) tileArgs.push('--lossless', String(args.lossless));
if (args.zoomMax) tileArgs.push('--zoomMax', String(args.zoomMax));
if (workers > 0) tileArgs.push('--workers', String(workers));
if (args.force) tileArgs.push('--force');

run('build_tiles', 'node', tileArgs);

const bldgArgs = [
  path.join(__dirname, 'build_buildings.py'),
  '--world', worldPath,
  '--overlay', path.join(outputDir, 'data', 'overlay.json'),
  '--cache', cacheDir,
  '--output', outputDir,
];
if (box) bldgArgs.push(`--box=${box}`);
if (workers > 0) bldgArgs.push('--workers', String(workers));
if (args.force) bldgArgs.push('--force');
run('build_buildings', 'python3', bldgArgs);

const gndPyArgs = [
  path.join(__dirname, 'build_ground_tex.py'),
  '--world', worldPath,
  '--cache', cacheDir,
  '--output', outputDir,
];
if (workers > 0) gndPyArgs.push('--workers', String(workers));
if (args.force) gndPyArgs.push('--force');
run('build_ground_tex', 'python3', gndPyArgs);

const gndWebpArgs = [
  path.join(__dirname, 'encode_ground_webp.mjs'),
  '--cache', cacheDir,
  '--output', outputDir,
];
if (workers > 0) gndWebpArgs.push('--workers', String(workers));
if (args.force) gndWebpArgs.push('--force');
run('encode_ground_webp', 'node', gndWebpArgs);

run('finalize_manifest', 'node', [
  path.join(__dirname, 'finalize_manifest.mjs'),
  '--output', outputDir,
  '--cache', cacheDir,
]);
