#!/usr/bin/env node
/**
 * Encodes .cache/ground_png/r.{rx}.{rz}.png -> dist/ground/{rx}/{rz}.webp (256x256 WebP q80)
 * and updates dist/bldg/index.json generatedAt so clients refresh clean ground textures.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

function parseArgs(argv) {
  const out = {};
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const k = a.slice(2);
      const next = argv[i + 1];
      if (next && !next.startsWith('--')) { out[k] = next; i++; }
      else out[k] = true;
    }
  }
  return out;
}

async function main() {
  const args = parseArgs(process.argv);
  const cacheDir = path.resolve(ROOT, args.cache || './.cache');
  const outDir = path.resolve(ROOT, args.output || './dist');
  const workers = Number(args.workers) > 0 ? Number(args.workers) : Math.max(1, os.cpus().length);
  sharp.concurrency(workers);

  const idxPath = path.join(outDir, 'bldg', 'index.json');
  if (!fs.existsSync(idxPath)) return;
  const idx = JSON.parse(fs.readFileSync(idxPath, 'utf8'));
  const regs = Array.isArray(idx.regions) ? idx.regions : [];
  const srcDir = path.join(cacheDir, 'ground_png');
  const jobs = [];
  for (let i = 0; i < regs.length; i += 2) {
    const rx = regs[i], rz = regs[i + 1];
    const src = path.join(srcDir, `r.${rx}.${rz}.png`);
    if (fs.existsSync(src)) jobs.push([rx, rz, src]);
  }

  const t0 = performance.now();
  let nextIdx = 0;
  let totalBytes = 0;
  const pool = Array.from({ length: Math.min(workers, jobs.length) }, async () => {
    while (nextIdx < jobs.length) {
      const [rx, rz, src] = jobs[nextIdx++];
      const dst = path.join(outDir, 'ground', String(rx), `${rz}.webp`);
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      const buf = await sharp(src).webp({ quality: 80, alphaQuality: 100, effort: 4 }).toBuffer();
      const tmp = dst + '.tmp';
      fs.writeFileSync(tmp, buf);
      fs.renameSync(tmp, dst);
      totalBytes += buf.length;
    }
  });
  await Promise.all(pool);

  // Bump bldg/index.json generatedAt so browser fetches fresh /ground/{rx}/{rz}.webp
  idx.generatedAt = new Date().toISOString();
  fs.writeFileSync(idxPath + '.tmp', JSON.stringify(idx));
  fs.renameSync(idxPath + '.tmp', idxPath);

  const dt = ((performance.now() - t0) / 1000).toFixed(2);
  console.log(`[encode_ground_webp] Encoded ${jobs.length} WebP ground textures in ${dt}s (${(totalBytes / 1048576).toFixed(2)} MiB total)`);
}

main().catch((err) => { console.error(err); process.exit(1); });
