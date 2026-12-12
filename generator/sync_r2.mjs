#!/usr/bin/env node
/**
 * Incremental Cloudflare R2 uploader.
 * Only uploads files whose (size, sha256) changed since the last sync.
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
import { S3Client, PutObjectCommand } from '@aws-sdk/client-s3';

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
  if (rel.endsWith('.json')) return 'public, max-age=60, must-revalidate';
  return 'public, max-age=3600';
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
  const concurrency = Number(cfg.r2?.concurrency || 16);

  if (!accountId || !bucket || !accessKeyId || !secretAccessKey) {
    console.error('Missing R2 credentials. Set R2_ACCOUNT_ID, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY (and R2_BUCKET).');
    process.exit(1);
  }

  const s3 = new S3Client({
    region: 'auto',
    endpoint: `https://${accountId}.r2.cloudflarestorage.com`,
    credentials: { accessKeyId, secretAccessKey },
  });

  const statePath = path.join(cacheDir, 'r2_sync_state.json');
  const prevState = fs.existsSync(statePath) ? JSON.parse(fs.readFileSync(statePath, 'utf8')) : {};
  const newState = { ...prevState };

  const files = walkFiles(outDir);
  // Upload tiles first, manifest.json & overlay.json last (atomic cutover!)
  files.sort((a, b) => (a.rel.endsWith('.json') ? 1 : 0) - (b.rel.endsWith('.json') ? 1 : 0));

  const toUpload = [];
  for (const f of files) {
    const buf = fs.readFileSync(f.full);
    const hash = crypto.createHash('sha256').update(buf).digest('hex');
    const key = prefix ? `${prefix}/${f.rel}` : f.rel;
    if (prevState[key] !== hash) {
      toUpload.push({ ...f, key, hash, size: buf.length });
    }
  }

  console.log(`[sync_r2] Uploading ${toUpload.length}/${files.length} changed files to r2://${bucket}...`);
  let done = 0;
  let idx = 0;
  const workers = Array.from({ length: Math.min(concurrency, toUpload.length) }, async () => {
    while (idx < toUpload.length) {
      const item = toUpload[idx++];
      const body = fs.readFileSync(item.full);
      await s3.send(new PutObjectCommand({
        Bucket: bucket,
        Key: item.key,
        Body: body,
        ContentType: contentTypeFor(item.rel),
        CacheControl: cacheControlFor(item.rel),
      }));
      newState[item.key] = item.hash;
      done++;
      if (done % 100 === 0 || done === toUpload.length) {
        console.log(`[sync_r2]   ${done}/${toUpload.length}`);
      }
    }
  });
  await Promise.all(workers);

  fs.mkdirSync(cacheDir, { recursive: true });
  fs.writeFileSync(statePath, JSON.stringify(newState));
  console.log('[sync_r2] Sync complete.');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
