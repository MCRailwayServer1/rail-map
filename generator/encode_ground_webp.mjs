#!/usr/bin/env node
/**
 * Incrementally encodes .cache/ground_png/r.{rx}.{rz}.png -> dist/ground/{rx}/{rz}.webp (256x256 WebP q80),
 * prunes stale ground textures no longer referenced in bldg/index.json,
 * and marks `hasGround: true` in dist/bldg/index.json.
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
  const force = Boolean(args.force);
  const workers = Number(args.workers) > 0 ? Number(args.workers) : Math.max(1, os.cpus().length);
  sharp.concurrency(workers);

  const idxPath = path.join(outDir, 'bldg', 'index.json');
  if (!fs.existsSync(idxPath)) return;
  const idx = JSON.parse(fs.readFileSync(idxPath, 'utf8'));
  const regs = Array.isArray(idx.regions) ? idx.regions : [];
  const activeSet = new Set();
  const srcDir = path.join(cacheDir, 'ground_png');
  const groundDir = path.join(outDir, 'ground');
  fs.mkdirSync(groundDir, { recursive: true });

  const jobs = [];
  let skipped = 0;
  for (let i = 0; i < regs.length; i += 2) {
    const rx = regs[i], rz = regs[i + 1];
    activeSet.add(`${rx},${rz}`);
    const src = path.join(srcDir, `r.${rx}.${rz}.png`);
    if (!fs.existsSync(src)) continue;
    const dst = path.join(groundDir, String(rx), `${rz}.webp`);
    if (!force && fs.existsSync(dst)) {
      try {
        const sst = fs.statSync(src);
        const dstSt = fs.statSync(dst);
        if (dstSt.size > 0 && dstSt.mtimeMs >= sst.mtimeMs) {
          skipped++;
          continue;
        }
      } catch {
        // Re-encode on stat error
      }
    }
    jobs.push([rx, rz, src, dst]);
  }

  // Prune stale WebP files for regions no longer in bldg/index.json
  let pruned = 0;
  for (const rxEnt of fs.readdirSync(groundDir, { withFileTypes: true })) {
    if (!rxEnt.isDirectory()) continue;
    const rxNum = Number(rxEnt.name);
    if (!Number.isInteger(rxNum)) continue;
    const rxPath = path.join(groundDir, rxEnt.name);
    for (const fn of fs.readdirSync(rxPath)) {
      if (!fn.endsWith('.webp')) continue;
      const rzNum = Number(fn.slice(0, -5));
      if (!Number.isInteger(rzNum)) continue;
      if (!activeSet.has(`${rxNum},${rzNum}`)) {
        try {
          fs.unlinkSync(path.join(rxPath, fn));
          pruned++;
        } catch {
          // ignore
        }
      }
    }
  }

  const t0 = performance.now();
  let nextIdx = 0;
  let totalBytes = 0;
  if (jobs.length > 0) {
    const pool = Array.from({ length: Math.min(workers, jobs.length) }, async () => {
      while (nextIdx < jobs.length) {
        const [, , src, dst] = jobs[nextIdx++];
        fs.mkdirSync(path.dirname(dst), { recursive: true });
        const buf = await sharp(src).webp({ quality: 80, alphaQuality: 100, effort: 4 }).toBuffer();
        const tmp = dst + '.tmp';
        fs.writeFileSync(tmp, buf);
        fs.renameSync(tmp, dst);
        totalBytes += buf.length;
      }
    });
    await Promise.all(pool);
  }

  // Mark hasGround=true without changing the buildings layer content/version.
  // Ground textures have their own manifest layer version, so a ground-only update
  // must not invalidate building meshes or their index.
  const needIndexWrite = idx.hasGround !== true;
  if (needIndexWrite) {
    idx.hasGround = true;
    fs.writeFileSync(idxPath + '.tmp', JSON.stringify(idx));
    fs.renameSync(idxPath + '.tmp', idxPath);
  }

  const dt = ((performance.now() - t0) / 1000).toFixed(2);
  console.log(
    `[encode_ground_webp] Done in ${dt}s (encoded=${jobs.length}, skipped=${skipped}, pruned=${pruned}, ${(totalBytes / 1048576).toFixed(2)} MiB)`
  );
}

main().catch((err) => { console.error(err); process.exit(1); });
