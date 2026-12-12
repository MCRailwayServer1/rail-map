#!/usr/bin/env node
/**
 * Dedicated minimal HTTP origin for Cloudflare Tunnel -> Worker /api/live relay.
 * Binds to 127.0.0.1:8789 by default, enforces X-Live-Secret via timingSafeEqual,
 * and coalesces MTR4 snapshots in-memory (5s TTL) so the Minecraft server is never spammed.
 *
 * Env vars:
 *   LIVE_HOST            (default: 127.0.0.1)
 *   LIVE_PORT            (default: 8789)
 *   LIVE_UPSTREAM_SECRET (strongly recommended: must match Worker secret LIVE_UPSTREAM_SECRET)
 *   MTR_API_URL / MTR_CONTAINER / MTR_PORT (see live_mtr.mjs)
 */
import crypto from 'node:crypto';
import http from 'node:http';
import { buildLiveMtrSnapshot } from './live_mtr.mjs';

const HOST = process.env.LIVE_HOST || '127.0.0.1';
const PORT = Number(process.env.LIVE_PORT || 8789);
const SECRET = process.env.LIVE_UPSTREAM_SECRET || '';
const CACHE_TTL_MS = Math.max(2000, Number(process.env.LIVE_SERVER_CACHE_MS || 5000));

function verifySecret(provided, expected) {
  if (!expected) return true;
  if (!provided) return false;
  const ha = crypto.createHash('sha256').update(String(provided)).digest();
  const hb = crypto.createHash('sha256').update(String(expected)).digest();
  return crypto.timingSafeEqual(ha, hb);
}

let cachedJson = '';
let cachedAt = 0;
let inflight = null;

async function getSnapshotJson() {
  const now = Date.now();
  if (cachedJson && now - cachedAt < CACHE_TTL_MS) {
    return cachedJson;
  }
  if (!inflight) {
    inflight = buildLiveMtrSnapshot()
      .then((snap) => {
        cachedJson = JSON.stringify(snap);
        cachedAt = Date.now();
        return cachedJson;
      })
      .finally(() => {
        inflight = null;
      });
  }
  return inflight;
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || '/', `http://${HOST}:${PORT}`);

  if (req.method === 'GET' && url.pathname === '/healthz') {
    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end('ok');
    return;
  }

  if (req.method === 'GET' && url.pathname === '/api/live') {
    if (!verifySecret(req.headers['x-live-secret'], SECRET)) {
      res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end('{"error":"Forbidden"}');
      return;
    }
    try {
      const body = await getSnapshotJson();
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'private, no-store',
      });
      res.end(body);
    } catch (err) {
      res.writeHead(502, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({ ok: false, error: err?.message || 'upstream error' }));
    }
    return;
  }

  res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end('Not Found');
});

server.listen(PORT, HOST, () => {
  console.log(`[live_server] Listening on http://${HOST}:${PORT}/api/live (secret=${SECRET ? 'enabled' : 'DISABLED!'})`);
});
