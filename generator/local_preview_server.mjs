#!/usr/bin/env node
/**
 * Zero-dependency local HTTP preview server for testing dist/ + worker/public/
 * without needing Cloudflare credentials.
 * Mirrors the Worker's versioned URL + Cache-Control/ETag contract.
 */
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getLiveMtrSnapshot } from './live_mtr.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const PUBLIC_DIR = path.join(ROOT, 'worker', 'public');
const DIST_DIR = path.join(ROOT, 'dist');
const PORT = Number(process.env.PORT || 8788);
const HOST = process.env.HOST || '127.0.0.1';

const IMMUTABLE = 'private, max-age=31536000, immutable';

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.jxl': 'image/jxl',
  '.webp': 'image/webp',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
};

function readManifestVersions() {
  try {
    const m = JSON.parse(fs.readFileSync(path.join(DIST_DIR, 'manifest.json'), 'utf8'));
    return m?.versions && typeof m.versions === 'object' ? m.versions : {};
  } catch {
    return {};
  }
}

function layerForPath(rel) {
  if (rel.startsWith('tiles/')) return 'tiles';
  if (rel.startsWith('hm/')) return 'elevation';
  if (rel.startsWith('bldg/')) return 'buildings';
  if (rel.startsWith('ground/')) return 'terrainTextures';
  if (rel === 'data/overlay.json') return 'overlay';
  if (rel === 'data/network.json') return 'network';
  return null;
}

function resolveVersioned(pathname) {
  const m = pathname.match(/^\/v\/([0-9a-f]{16,64})\/(.+)$/);
  if (!m) return null;
  const [, version, rel] = m;
  const layer = layerForPath(rel);
  if (!layer) return null;
  const versions = readManifestVersions();
  if (versions[layer] !== version) return null;
  return rel;
}

function cacheControlFor(pathname, versioned) {
  if (versioned) return IMMUTABLE;
  if (pathname === '/manifest.json') return 'private, no-cache';
  if (pathname.startsWith('/tiles/') || pathname.startsWith('/hm/')
    || pathname.startsWith('/bldg/') || pathname.startsWith('/ground/')) {
    return pathname === '/bldg/index.json' ? 'private, max-age=60' : 'private, max-age=3600';
  }
  if (pathname.startsWith('/data/')) return 'private, max-age=60';
  return 'no-cache, no-store, must-revalidate';
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || '/', `http://127.0.0.1:${PORT}`);
  let pathname = decodeURIComponent(url.pathname);
  if (pathname === '/') pathname = '/index.html';

  if (pathname === '/api/live') {
    const snap = await getLiveMtrSnapshot(8000);
    const body = JSON.stringify(snap);
    res.writeHead(200, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
    });
    return res.end(body);
  }

  let filePath;
  let versioned = false;
  const versionedRel = resolveVersioned(pathname);
  const isDistPath = Boolean(versionedRel)
    || pathname.startsWith('/tiles/')
    || pathname.startsWith('/hm/')
    || pathname.startsWith('/bldg/')
    || pathname.startsWith('/ground/')
    || pathname.startsWith('/data/')
    || pathname === '/manifest.json';

  if (versionedRel) {
    versioned = true;
    filePath = path.resolve(DIST_DIR, versionedRel);
    if (!filePath.startsWith(DIST_DIR + path.sep) && filePath !== DIST_DIR) {
      res.writeHead(403); return res.end('Forbidden');
    }
  } else if (pathname.startsWith('/v/')) {
    res.writeHead(404, { 'Cache-Control': 'private, no-store' });
    return res.end('Not Found');
  } else if (isDistPath) {
    filePath = path.resolve(DIST_DIR, '.' + pathname);
    if (!filePath.startsWith(DIST_DIR + path.sep) && filePath !== DIST_DIR) {
      res.writeHead(403); return res.end('Forbidden');
    }
  } else {
    filePath = path.resolve(PUBLIC_DIR, '.' + pathname);
    if (!filePath.startsWith(PUBLIC_DIR + path.sep) && filePath !== PUBLIC_DIR) {
      res.writeHead(403); return res.end('Forbidden');
    }
  }

  let st;
  try {
    st = fs.statSync(filePath);
  } catch {
    st = null;
  }
  if (!st || !st.isFile()) {
    res.writeHead(404, { 'Cache-Control': 'private, no-store' });
    return res.end('Not Found');
  }

  const ext = path.extname(filePath);
  const etag = `"${st.size.toString(16)}-${Math.trunc(st.mtimeMs).toString(16)}"`;
  const headers = {
    'Content-Type': MIME[ext] || 'application/octet-stream',
    'Cache-Control': cacheControlFor(pathname, versioned),
    ETag: etag,
  };
  if (req.headers['if-none-match'] === etag) {
    res.writeHead(304, headers);
    return res.end();
  }
  res.writeHead(200, headers);
  if (req.method === 'HEAD') return res.end();
  fs.createReadStream(filePath).pipe(res);
});

server.listen(PORT, HOST, () => {
  console.log(`[rail-map] Local preview running at http://${HOST}:${PORT}/`);
});
