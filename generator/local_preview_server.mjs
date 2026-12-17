#!/usr/bin/env node
/**
 * Zero-dependency local HTTP preview server for testing dist/ + worker/public/
 * without needing Cloudflare credentials.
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

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.jxl': 'image/jxl',
  '.webp': 'image/webp',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
};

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
  if (
    pathname.startsWith('/tiles/') ||
    pathname.startsWith('/hm/') ||
    pathname.startsWith('/data/') ||
    pathname === '/manifest.json'
  ) {
    filePath = path.resolve(DIST_DIR, '.' + pathname);
    if (!filePath.startsWith(DIST_DIR)) {
      res.writeHead(403); return res.end('Forbidden');
    }
  } else {
    filePath = path.resolve(PUBLIC_DIR, '.' + pathname);
    if (!filePath.startsWith(PUBLIC_DIR)) {
      res.writeHead(403); return res.end('Forbidden');
    }
  }

  if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) {
    res.writeHead(404);
    return res.end('Not Found');
  }
  const ext = path.extname(filePath);
  const isTile = pathname.startsWith('/tiles/') || pathname.startsWith('/hm/');
  res.writeHead(200, {
    'Content-Type': MIME[ext] || 'application/octet-stream',
    'Cache-Control': isTile ? 'public, max-age=3600' : 'no-cache, no-store, must-revalidate',
  });
  fs.createReadStream(filePath).pipe(res);
});

server.listen(PORT, HOST, () => {
  console.log(`[rail-map] Local preview running at http://${HOST}:${PORT}/`);
});
