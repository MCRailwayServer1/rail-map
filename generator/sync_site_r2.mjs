#!/usr/bin/env node
/**
 * Sync a private company static site directory to Cloudflare R2 under `sites/<company>/`
 * so it is served behind rail-map's Discord/password auth at `/sites/<company>/`.
 *
 * Strictly scoped to `<r2Prefix>/sites/<company>/` — NEVER touches map tiles or other companies!
 *
 * Safety guarantees:
 *   - Requires non-empty source directory and root `index.html` (unless `_root` or `--allow-no-index`).
 *   - Mass-delete protection evaluated BEFORE any upload/write (`--allow-mass-delete` to override).
 *   - Streams MD5 hashing & reads file bodies lazily during bounded-concurrency upload.
 *   - Two-phase upload: Phase 1 uploads assets (CSS/JS/images/fonts), Phase 2 uploads HTML/JSON.
 *   - Checks DeleteObjectsCommand per-object Errors and fails loudly if any deletion fails.
 *
 * Usage:
 *   node generator/sync_site_r2.mjs --company shinkyu --dir /path/to/shinkyu-site/dist
 *   node generator/sync_site_r2.mjs --company _root --dir /path/to/portal-files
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
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  S3Client,
  ListObjectsV2Command,
  PutObjectCommand,
  DeleteObjectsCommand,
} from '@aws-sdk/client-s3';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const SLUG_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/i;

export function contentTypeFor(rel) {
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

export function cacheControlFor(rel) {
  const lower = rel.toLowerCase();
  if (lower.endsWith('.html') || lower.endsWith('.htm') || lower.endsWith('.json')) {
    return 'private, no-cache';
  }
  return 'private, max-age=300';
}

export function isDocumentFile(rel) {
  const lower = rel.toLowerCase();
  return lower.endsWith('.html') || lower.endsWith('.htm') || lower.endsWith('.json');
}

export function partitionSiteUploads(items) {
  const assets = [];
  const docs = [];
  for (const it of items) {
    if (isDocumentFile(it.rel)) docs.push(it);
    else assets.push(it);
  }
  return { assets, docs };
}

export function validateSiteDir(srcDir, localFiles, { isRootPortal = false, allowNoIndex = false } = {}) {
  if (!Array.isArray(localFiles) || localFiles.length === 0) {
    throw new Error(`Refusing to sync empty directory: ${srcDir}`);
  }
  if (!isRootPortal && !allowNoIndex) {
    const hasIndex = localFiles.some((f) => f.rel === 'index.html');
    if (!hasIndex) {
      throw new Error(
        `Aborting site sync: missing root index.html in ${srcDir} (check build output, or pass --allow-no-index if intentional)`
      );
    }
  }
}

export function checkSiteMassDelete(remoteCount, deleteCount, { allowMassDelete = false, minCount = 20, ratio = 0.35 } = {}) {
  if (allowMassDelete || remoteCount <= 0 || deleteCount <= 0) return;
  const threshold = Math.max(minCount, Math.floor(remoteCount * ratio));
  if (deleteCount > threshold) {
    throw new Error(
      `Aborting site sync: ${deleteCount}/${remoteCount} previously published files would be deleted ` +
      `(exceeds safety threshold ${threshold}). Check for incomplete build, or pass --allow-mass-delete if intentional.`
    );
  }
}

function parseArgs(argv) {
  const out = {
    company: '',
    dir: '',
    dryRun: false,
    noDelete: false,
    allowMassDelete: false,
    allowNoIndex: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--company' && argv[i + 1]) out.company = argv[++i];
    else if (a === '--dir' && argv[i + 1]) out.dir = argv[++i];
    else if (a === '--dry-run') out.dryRun = true;
    else if (a === '--no-delete') out.noDelete = true;
    else if (a === '--allow-mass-delete') out.allowMassDelete = true;
    else if (a === '--allow-no-index') out.allowNoIndex = true;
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

function hashFileMd5(filePath) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('md5');
    let size = 0;
    const stream = fs.createReadStream(filePath);
    stream.on('data', (chunk) => {
      size += chunk.length;
      hash.update(chunk);
    });
    stream.on('error', reject);
    stream.on('end', () => resolve({ md5: hash.digest('hex'), size }));
  });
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

async function uploadBatch(s3, bucket, items, concurrency = 12) {
  if (items.length === 0) return;
  let idx = 0;
  await Promise.all(
    Array.from({ length: Math.min(concurrency, items.length) }, async () => {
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
      }
    })
  );
}

async function deleteObjectsStrict(s3, bucket, keys) {
  const errors = [];
  for (let i = 0; i < keys.length; i += 1000) {
    const chunk = keys.slice(i, i + 1000).map((Key) => ({ Key }));
    const res = await s3.send(new DeleteObjectsCommand({
      Bucket: bucket,
      Delete: { Objects: chunk, Quiet: true },
    }));
    if (Array.isArray(res?.Errors) && res.Errors.length > 0) {
      errors.push(...res.Errors);
    }
  }
  if (errors.length > 0) {
    const sample = errors.slice(0, 5).map((e) => `${e.Key} (${e.Code || 'Err'}: ${e.Message || ''})`).join(', ');
    throw new Error(`DeleteObjects reported ${errors.length} error(s): ${sample}`);
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const isRootPortal = args.company === '_root';
  if (!args.company || (!isRootPortal && !SLUG_RE.test(args.company))) {
    console.error('Usage: node generator/sync_site_r2.mjs --company <slug|_root> --dir <static_dir> [--dry-run] [--no-delete] [--allow-mass-delete] [--allow-no-index]');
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
  validateSiteDir(srcDir, localFiles, { isRootPortal, allowNoIndex: args.allowNoIndex });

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
    const { md5, size } = await hashFileMd5(f.full);
    const rem = remote.get(key);
    if (rem && rem.etag === md5 && rem.size === size) {
      continue;
    }
    toUpload.push({ ...f, key, size });
  }

  const toDelete = [];
  if (!args.noDelete) {
    for (const key of remote.keys()) {
      if (key.startsWith(targetPrefix) && !localKeys.has(key)) {
        toDelete.push(key);
      }
    }
  }

  // Mass-delete safety check BEFORE writing anything to R2
  checkSiteMassDelete(remote.size, toDelete.length, { allowMassDelete: args.allowMassDelete });

  const { assets, docs } = partitionSiteUploads(toUpload);
  console.log(
    `[sync_site_r2] Target=${bucket}/${targetPrefix} | local=${localFiles.length} | upload=${toUpload.length} (assets=${assets.length}, docs=${docs.length}) | delete=${toDelete.length}${args.dryRun ? ' (DRY-RUN)' : ''}`
  );
  if (args.dryRun) {
    for (const u of toUpload.slice(0, 20)) console.log(`  + ${u.key}`);
    for (const d of toDelete.slice(0, 20)) console.log(`  - ${d}`);
    return;
  }

  // Phase 1: Upload non-HTML/JSON assets first
  await uploadBatch(s3, bucket, assets, 12);
  // Phase 2: Publish HTML/JSON documents after all assets are available
  await uploadBatch(s3, bucket, docs, 12);
  // Phase 3: Delete removed objects with strict per-object error checking
  if (toDelete.length > 0) {
    await deleteObjectsStrict(s3, bucket, toDelete);
  }

  console.log(`[sync_site_r2] Sync complete -> /sites/${isRootPortal ? '' : `${args.company}/`}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().catch((err) => {
    console.error('[sync_site_r2] Failed:', err);
    process.exit(1);
  });
}
