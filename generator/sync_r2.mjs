#!/usr/bin/env node
/**
 * Incremental Cloudflare R2 uploader with two-phase cutover:
 *   Phase 1: Upload all tiles, heightmaps, and data/overlay.json in parallel.
 *   Phase 2: Upload manifest.json ONLY after Phase 1 completes 100%.
 *
 * Sync state is scoped per (accountId, bucket, prefix) and fast-skips
 * unchanged files by (mtimeMs, size) before hashing SHA-256.
 *
 * Required env vars:
 *   R2_ACCOUNT_ID, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY
 * Optional env vars:
 *   R2_BUCKET (overrides config.json r2.bucket)
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { S3Client, PutObjectCommand, DeleteObjectsCommand } from '@aws-sdk/client-s3';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

function walkFiles(dir, base = dir) {
  const out = [];
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) out.push(...walkFiles(full, base));
    else if (ent.isFile()) out.push({ full, rel: path.relative(base, full).replace(/\\/g, '/') });
  }
  return out;
}

function contentTypeFor(rel) {
  if (rel.endsWith('.jxl')) return 'image/jxl';
  if (rel.endsWith('.webp')) return 'image/webp';
  if (rel.endsWith('.png')) return 'image/png';
  if (rel.endsWith('.json')) return 'application/json; charset=utf-8';
  return 'application/octet-stream';
}

function cacheControlFor(rel) {
  if (rel.endsWith('.json')) return 'private, max-age=60, must-revalidate';
  return 'private, max-age=3600';
}

function writeAtomicJson(filePath, obj) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = filePath + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(obj));
  fs.renameSync(tmp, filePath);
}

async function uploadBatch(s3, bucket, items, concurrency, onDone) {
  if (items.length === 0) return;
  let idx = 0;
  let done = 0;
  const workers = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (idx < items.length) {
      const item = items[idx++];
      const body = fs.readFileSync(item.full);
      await s3.send(new PutObjectCommand({
        Bucket: bucket,
        Key: item.key,
        Body: body,
        ContentType: contentTypeFor(item.rel),
        CacheControl: cacheControlFor(item.rel),
      }));
      done++;
      onDone(item, done, items.length);
    }
  });
  await Promise.all(workers);
}

async function main() {
  const cfg = JSON.parse(fs.readFileSync(path.join(ROOT, 'config.json'), 'utf8'));
  const outDir = path.resolve(ROOT, cfg.outputDir || './dist');
  const cacheDir = path.resolve(ROOT, cfg.cacheDir || './.cache');
  const accountId = process.env.R2_ACCOUNT_ID || cfg.r2?.accountId;
  const bucket = process.env.R2_BUCKET || cfg.r2?.bucket;
  const accessKeyId = process.env.R2_ACCESS_KEY_ID;
  const secretAccessKey = process.env.R2_SECRET_ACCESS_KEY;
  const prefix = (cfg.r2?.prefix || '').replace(/^\/+|\/+$/g, '');
  const concurrency = Math.max(1, Number(cfg.r2?.concurrency || 16));

  if (!accountId || !bucket || !accessKeyId || !secretAccessKey) {
    console.error('Missing R2 credentials. Set R2_ACCOUNT_ID, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY (and R2_BUCKET).');
    process.exit(1);
  }

  const s3 = new S3Client({
    region: 'auto',
    endpoint: `https://${accountId}.r2.cloudflarestorage.com`,
    credentials: { accessKeyId, secretAccessKey },
  });

  const targetScope = `${accountId}/${bucket}/${prefix}`;
  const statePath = path.join(cacheDir, 'r2_sync_state.json');
  let allState = {};
  if (fs.existsSync(statePath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(statePath, 'utf8'));
      if (parsed && parsed.scopes && typeof parsed.scopes === 'object') {
        allState = parsed.scopes;
      }
    } catch {
      allState = {};
    }
  }
  const prevScope = allState[targetScope] || {};
  const nextScope = { ...prevScope };

  const files = walkFiles(outDir);
  const currentKeys = new Set();
  const phase1 = []; // tiles, heightmaps, data/overlay.json
  const phase2 = []; // manifest.json (strictly uploaded last!)

  for (const f of files) {
    const st = fs.statSync(f.full);
    const mtimeMs = Math.trunc(st.mtimeMs);
    const size = st.size;
    const key = prefix ? `${prefix}/${f.rel}` : f.rel;
    currentKeys.add(key);
    const prev = prevScope[key];

    // Fast path: skip hashing when mtimeMs and size are identical to last synced state
    if (prev && prev.mtimeMs === mtimeMs && prev.size === size && prev.hash) {
      continue;
    }

    const buf = fs.readFileSync(f.full);
    const hash = crypto.createHash('sha256').update(buf).digest('hex');
    if (prev && prev.hash === hash) {
      nextScope[key] = { hash, mtimeMs, size };
      continue;
    }

    const item = { ...f, key, hash, mtimeMs, size };
    if (f.rel === 'manifest.json') phase2.push(item);
    else phase1.push(item);
  }

  const liveKey = prefix ? `${prefix}/live.json` : 'live.json';
  const staleKeys = Object.keys(prevScope).filter((k) => !currentKeys.has(k) && k !== liveKey);

  const totalChanged = phase1.length + phase2.length;
  console.log(`[sync_r2] Target=${targetScope} | Uploading ${totalChanged}/${files.length} changed files (phase1=${phase1.length}, manifest=${phase2.length}, prune=${staleKeys.length})...`);

  const saveState = () => {
    allState[targetScope] = nextScope;
    writeAtomicJson(statePath, { version: 2, scopes: allState });
  };

  try {
    // Phase 1: Upload all tiles, heightmaps, and overlay.json first and wait for 100% completion
    await uploadBatch(s3, bucket, phase1, concurrency, (item, done, total) => {
      nextScope[item.key] = { hash: item.hash, mtimeMs: item.mtimeMs, size: item.size };
      if (done % 100 === 0 || done === total) {
        console.log(`[sync_r2]   phase1: ${done}/${total}`);
      }
    });

    // Phase 2: Cutover manifest.json ONLY after every tile & overlay is safely in R2
    await uploadBatch(s3, bucket, phase2, 1, (item) => {
      nextScope[item.key] = { hash: item.hash, mtimeMs: item.mtimeMs, size: item.size };
      console.log(`[sync_r2]   phase2 (cutover): ${item.rel}`);
    });

    // Phase 3: Prune deleted objects from R2 ONLY after manifest cutover has succeeded
    if (staleKeys.length > 0) {
      let pruned = 0;
      for (let i = 0; i < staleKeys.length; i += 1000) {
        const chunk = staleKeys.slice(i, i + 1000);
        await s3.send(new DeleteObjectsCommand({
          Bucket: bucket,
          Delete: { Objects: chunk.map((Key) => ({ Key })), Quiet: true },
        }));
        for (const k of chunk) delete nextScope[k];
        pruned += chunk.length;
      }
      console.log(`[sync_r2]   phase3 (prune): deleted ${pruned} stale objects`);
    }
  } finally {
    // Persist progress even if interrupted partway so retries resume cleanly
    saveState();
  }

  console.log('[sync_r2] Sync complete.');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
