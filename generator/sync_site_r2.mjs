#!/usr/bin/env node
/**
 * Sync a private company static site directory to Cloudflare R2 under `sites/<company>/`
 * so it is served behind rail-map's Discord/password auth at `/sites/<company>/`.
 *
 * Strictly scoped to `<r2Prefix>/sites/<company>/` — NEVER touches map tiles or other companies!
 *
 * Usage:
 *   node generator/sync_site_r2.mjs --company shinkyu --dir /path/to/shinkyu-site/dist
 *   node generator/sync_site_r2.mjs --company _root --dir /path/to/portal-files   # uploads sites/index.html or sites/index.json
 *   node generator/sync_site_r2.mjs --company shinkyu --dir ./dist --dry-run
 *
 * Required env vars:
 *   R2_ACCOUNT_ID, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY
 * Optional env vars:
 *   R2_BUCKET (overrides config.json r2.bucket), SITES_R2_PREFIX (default "sites")
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  S3Client,
  ListObjectsV2Command,
  PutObjectCommand,
  DeleteObjectsCommand,
} from '@aws-sdk/client-s3';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const SLUG_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/i;

function contentTypeFor(rel) {
  const lower = rel.toLowerCase();
  if (lower.endsWith('.html') || lower.endsWith('.htm')) return 'text/html; charset=utf-8';
  if (lower.endsWith('.css')) return 'text/css; charset=utf-8';
  if (lower.endsWith('.js') || lower.endsWith('.mjs')) return 'application/javascript; charset=utf-8';
  if (lower.endsWith('.json') || lower.endsWith('.map')) return 'application/json; charset=utf-8';
  if (lower.endsWith('.svg')) return 'image/svg+xml';
  if (lower.endsWith('.jxl')) return 'image/jxl';
  if (lower.endsWith('.webp')) return 'image/webp';
  if (lower.endsWith('.png')) return 'image/png';
  if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) return 'image/jpeg';
  if (lower.endsWith('.gif')) return 'image/gif';
  if (lower.endsWith('.ico')) return 'image/x-icon';
  if (lower.endsWith('.avif')) return 'image/avif';
  if (lower.endsWith('.woff2')) return 'font/woff2';
  if (lower.endsWith('.woff')) return 'font/woff';
  if (lower.endsWith('.ttf')) return 'font/ttf';
  if (lower.endsWith('.otf')) return 'font/otf';
  if (lower.endsWith('.pdf')) return 'application/pdf';
  if (lower.endsWith('.txt') || lower.endsWith('.md')) return 'text/plain; charset=utf-8';
  if (lower.endsWith('.xml')) return 'application/xml; charset=utf-8';
  if (lower.endsWith('.mp4')) return 'video/mp4';
  if (lower.endsWith('.webm')) return 'video/webm';
  if (lower.endsWith('.mp3')) return 'audio/mpeg';
  if (lower.endsWith('.ogg')) return 'audio/ogg';
  if (lower.endsWith('.wasm')) return 'application/wasm';
  return 'application/octet-stream';
}

function cacheControlFor(rel) {
  const lower = rel.toLowerCase();
  if (lower.endsWith('.html') || lower.endsWith('.htm') || lower.endsWith('.json')) {
    return 'private, no-cache';
  }
  return 'private, max-age=300';
}

function parseArgs(argv) {
  const out = { company: '', dir: '', dryRun: false, noDelete: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--company' && argv[i + 1]) out.company = argv[++i];
    else if (a === '--dir' && argv[i + 1]) out.dir = argv[++i];
    else if (a === '--dry-run') out.dryRun = true;
    else if (a === '--no-delete') out.noDelete = true;
  }
  return out;
}

function walkFiles(baseDir, curDir = baseDir, acc = []) {
  for (const ent of fs.readdirSync(curDir, { withFileTypes: true })) {
    if (ent.name.startsWith('.')) continue; // Never upload .git, .env, .DS_Store, etc.
    const full = path.join(curDir, ent.name);
    if (ent.isDirectory()) {
      walkFiles(baseDir, full, acc);
    } else if (ent.isFile()) {
      const rel = path.relative(baseDir, full).split(path.sep).join('/');
      acc.push({ full, rel });
    }
  }
  return acc;
}

async function listAllObjects(s3, bucket, prefix) {
  const map = new Map(); // key -> { etag, size }
  let token;
  do {
    const res = await s3.send(new ListObjectsV2Command({
      Bucket: bucket,
      Prefix: prefix,
      ContinuationToken: token,
    }));
    for (const obj of res.Contents || []) {
      if (!obj.Key) continue;
      const etag = String(obj.ETag || '').replace(/^"+|"+$/g, '');
      map.set(obj.Key, { etag, size: Number(obj.Size || 0) });
    }
    token = res.IsTruncated ? res.NextContinuationToken : undefined;
  } while (token);
  return map;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const isRootPortal = args.company === '_root';
  if (!args.company || (!isRootPortal && !SLUG_RE.test(args.company))) {
    console.error('Usage: node generator/sync_site_r2.mjs --company <slug|_root> --dir <static_dir> [--dry-run] [--no-delete]');
    process.exit(1);
  }
  if (!args.dir || !fs.existsSync(args.dir) || !fs.statSync(args.dir).isDirectory()) {
    console.error(`Static site directory not found: ${args.dir}`);
    process.exit(1);
  }

  let cfg = {};
  const cfgPath = path.join(ROOT, 'config.json');
  if (fs.existsSync(cfgPath)) {
    cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
  }

  const accountId = process.env.R2_ACCOUNT_ID || cfg.r2?.accountId;
  const bucket = process.env.R2_BUCKET || cfg.r2?.bucket;
  const accessKeyId = process.env.R2_ACCESS_KEY_ID;
  const secretAccessKey = process.env.R2_SECRET_ACCESS_KEY;
  const mapPrefix = (process.env.R2_PREFIX ?? cfg.r2?.prefix ?? '').replace(/^\/+|\/+$/g, '');
  const siteRoot = (process.env.SITES_R2_PREFIX || 'sites').replace(/^\/+|\/+$/g, '');
  const basePrefix = mapPrefix ? `${mapPrefix}/${siteRoot}` : siteRoot;
  const targetPrefix = isRootPortal ? `${basePrefix}/` : `${basePrefix}/${args.company}/`;

  if (!accountId || !bucket || !accessKeyId || !secretAccessKey) {
    console.error('Missing R2 credentials. Set R2_ACCOUNT_ID, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY (and R2_BUCKET).');
    process.exit(1);
  }

  const srcDir = path.resolve(args.dir);
  const localFiles = walkFiles(srcDir);
  if (isRootPortal) {
    // Root portal only permits top-level portal files (e.g. index.html, index.json, assets) — never delete company subdirs!
    args.noDelete = true;
  }
  if (localFiles.length === 0) {
    console.error(`Refusing to sync empty directory: ${srcDir}`);
    process.exit(1);
  }

  const s3 = new S3Client({
    region: 'auto',
    endpoint: `https://${accountId}.r2.cloudflarestorage.com`,
    credentials: { accessKeyId, secretAccessKey },
  });

  const remote = await listAllObjects(s3, bucket, targetPrefix);
  const localKeys = new Set();
  const toUpload = [];

  for (const f of localFiles) {
    const key = `${targetPrefix}${f.rel}`;
    localKeys.add(key);
    const body = fs.readFileSync(f.full);
    const md5 = crypto.createHash('md5').update(body).digest('hex');
    const rem = remote.get(key);
    if (rem && rem.etag === md5 && rem.size === body.length) {
      continue;
    }
    toUpload.push({ ...f, key, body });
  }

  const toDelete = [];
  if (!args.noDelete) {
    for (const key of remote.keys()) {
      if (key.startsWith(targetPrefix) && !localKeys.has(key)) {
        toDelete.push(key);
      }
    }
  }

  console.log(
    `[sync_site_r2] Target=${bucket}/${targetPrefix} | local=${localFiles.length} | upload=${toUpload.length} | delete=${toDelete.length}${args.dryRun ? ' (DRY-RUN)' : ''}`
  );
  if (args.dryRun) {
    for (const u of toUpload.slice(0, 20)) console.log(`  + ${u.key}`);
    for (const d of toDelete.slice(0, 20)) console.log(`  - ${d}`);
    return;
  }

  const concurrency = 12;
  let idx = 0;
  await Promise.all(
    Array.from({ length: Math.min(concurrency, Math.max(1, toUpload.length)) }, async () => {
      while (idx < toUpload.length) {
        const item = toUpload[idx++];
        await s3.send(new PutObjectCommand({
          Bucket: bucket,
          Key: item.key,
          Body: item.body,
          ContentType: contentTypeFor(item.rel),
          CacheControl: cacheControlFor(item.rel),
        }));
      }
    })
  );

  for (let i = 0; i < toDelete.length; i += 1000) {
    const chunk = toDelete.slice(i, i + 1000).map((Key) => ({ Key }));
    await s3.send(new DeleteObjectsCommand({ Bucket: bucket, Delete: { Objects: chunk, Quiet: true } }));
  }

  console.log(`[sync_site_r2] Sync complete -> /sites/${isRootPortal ? '' : `${args.company}/`}`);
}

main().catch((err) => {
  console.error('[sync_site_r2] Failed:', err);
  process.exit(1);
});
