#!/usr/bin/env node
/**
 * Dedicated minimal HTTP origin for Cloudflare Tunnel -> Worker /api/live relay.
 * Binds to 127.0.0.1:8789 by default, requires X-Live-Secret via timingSafeEqual
 * (fail-closed unless ALLOW_INSECURE_LIVE_SERVER="true"), and delegates caching +
 * failure backoff to getLiveMtrSnapshot() in live_mtr.mjs.
 *
 * Env vars:
 *   LIVE_HOST            (default: 127.0.0.1)
 *   LIVE_PORT            (default: 8789)
 *   LIVE_UPSTREAM_SECRET (required: must match Worker secret LIVE_UPSTREAM_SECRET)
 *   LIVE_SERVER_CACHE_MS (default: 5000)
 *   MTR_API_URL / MTR_CONTAINER / MTR_PORT (see live_mtr.mjs)
 *   MTR_UTILITIES_API_URL / MTR_UTILITIES_API_TOKEN / LIVE_VEHICLES_* (see live_vehicles.mjs)
 */
import crypto from 'node:crypto';
import http from 'node:http';
import { getLiveMtrSnapshot } from './live_mtr.mjs';
import { getLiveVehiclesResponse, getLiveVehiclesDiagnostics } from './live_vehicles.mjs';
import { SharedStreamHub } from './stream_hub.mjs';
import { createMcwwStatusProbe } from './mcww_status_probe.mjs';

const HOST = process.env.LIVE_HOST || '127.0.0.1';
const PORT = Number(process.env.LIVE_PORT || 8789);
const SECRET = (process.env.LIVE_UPSTREAM_SECRET || '').trim();
const ALLOW_INSECURE = (process.env.ALLOW_INSECURE_LIVE_SERVER || '').toLowerCase() === 'true';
const CACHE_TTL_MS = Math.max(2000, Number(process.env.LIVE_SERVER_CACHE_MS || 5000));

if (!SECRET && !ALLOW_INSECURE) {
  console.error(
    '[live_server] Refusing to start without LIVE_UPSTREAM_SECRET. ' +
    'Set LIVE_UPSTREAM_SECRET (or ALLOW_INSECURE_LIVE_SERVER="true" for local-only debugging).'
  );
  process.exit(1);
}

function verifySecret(provided, expected) {
  if (!expected) return ALLOW_INSECURE;
  if (!provided) return false;
  const ha = crypto.createHash('sha256').update(String(provided)).digest();
  const hb = crypto.createHash('sha256').update(String(expected)).digest();
  return crypto.timingSafeEqual(ha, hb);
}

const statusProbe = process.env.LIVE_STATUS_PROBE_DISABLED === 'true'
  ? null
  : createMcwwStatusProbe({
      command: process.env.MCWW_BIN || undefined,
      server: process.env.MCWW_SERVER || 'rail',
      timeoutMs: Number(process.env.MCWW_STATUS_TIMEOUT_MS || 3000),
    });
const streamHub = new SharedStreamHub({
  statusProbe,
  fetchLive: () => getLiveMtrSnapshot(CACHE_TTL_MS),
  fetchVehicles: async () => {
    const result = await getLiveVehiclesResponse();
    if (result?.ok) {
      const diag = getLiveVehiclesDiagnostics();
      return {
        ...result,
        visibilityGeneration: result.visibilityGeneration ?? diag.visibilityGeneration ?? null,
      };
    }
    return result;
  },
  sseDeliveryAllowanceMs: Math.max(0, Number(process.env.LIVE_SSE_DELIVERY_ALLOWANCE_MS || 250)),
});

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || '/', `http://${HOST}:${PORT}`);

  if (req.method === 'GET' && url.pathname === '/healthz') {
    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end('ok');
    return;
  }

  if (url.pathname === '/api/stream-stats') {
    if (req.method !== 'GET') {
      res.writeHead(405, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'private, no-store',
        Allow: 'GET',
      });
      res.end('{"ok":false,"error":"Method Not Allowed"}');
      return;
    }
    if (!verifySecret(req.headers['x-live-secret'], SECRET)) {
      res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end('{"error":"Forbidden"}');
      return;
    }
    const memory = process.memoryUsage();
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'private, no-store' });
    res.end(JSON.stringify({
      ok: true,
      serverTime: Date.now(),
      uptimeSeconds: Math.round(process.uptime() * 1000) / 1000,
      memory: {
        rssBytes: memory.rss,
        heapUsedBytes: memory.heapUsed,
        heapTotalBytes: memory.heapTotal,
        externalBytes: memory.external,
      },
      statusProbeConfigured: Boolean(statusProbe),
      hub: streamHub.getInfo(),
    }));
    return;
  }

  if (url.pathname === '/api/vehicles') {
    if (req.method !== 'GET') {
      res.writeHead(405, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'private, no-store',
        Allow: 'GET',
      });
      res.end('{"ok":false,"error":"Method Not Allowed"}');
      return;
    }
    if (!verifySecret(req.headers['x-live-secret'], SECRET)) {
      res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end('{"error":"Forbidden"}');
      return;
    }
    try {
      const result = await getLiveVehiclesResponse();
      const headers = {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'private, no-store',
      };
      if (result.ok) {
        headers['X-Vehicle-Age-Ms'] = String(Math.max(0, Math.round(result.ageMs)));
        if (result.visibilityGeneration !== undefined && result.visibilityGeneration !== null) {
          headers['X-Vehicle-Visibility-Generation'] = String(result.visibilityGeneration);
        }
        if (result.visibilityEpoch !== undefined && result.visibilityEpoch !== null) {
          headers['X-Vehicle-Visibility-Epoch'] = String(result.visibilityEpoch);
        }
        if (Number.isFinite(result.visibilityValidUntilMs)) {
          headers['X-Vehicle-Visibility-Valid-Until-Ms'] = String(Math.round(result.visibilityValidUntilMs));
        }
        if (Number.isFinite(result.visibilityValidForMs)) {
          headers['X-Vehicle-Visibility-Valid-For-Ms'] = String(Math.max(0, Math.round(result.visibilityValidForMs)));
        }
        res.writeHead(200, headers);
        res.end(JSON.stringify(result.snapshot));
      } else {
        const status = result.status || 503;
        res.writeHead(status, headers);
        res.end(JSON.stringify({ ok: false, error: result.error || 'VEHICLES_UPSTREAM_ERROR' }));
      }
    } catch {
      res.writeHead(503, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'private, no-store' });
      res.end('{"ok":false,"error":"VEHICLES_UPSTREAM_ERROR"}');
    }
    return;
  }

  if (req.method === 'GET' && url.pathname === '/api/live') {
    if (!verifySecret(req.headers['x-live-secret'], SECRET)) {
      res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end('{"error":"Forbidden"}');
      return;
    }
    try {
      const snap = await getLiveMtrSnapshot(CACHE_TTL_MS);
      const status = snap.ok ? 200 : 503;
      res.writeHead(status, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'private, no-store',
      });
      res.end(JSON.stringify(snap));
    } catch (err) {
      res.writeHead(502, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({ ok: false, error: err?.message || 'upstream error' }));
    }
    return;
  }

  if (url.pathname === '/api/stream') {
    if (req.method !== 'GET') {
      res.writeHead(405, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', Allow: 'GET' });
      res.end('{"ok":false,"error":"METHOD_NOT_ALLOWED"}');
      return;
    }
    if (!verifySecret(req.headers['x-live-secret'], SECRET)) {
      res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end('{"error":"Forbidden"}');
      return;
    }
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      'Connection': 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    res.flushHeaders?.();
    let closed = false;
    const clientId = streamHub.addClient({
      write(chunk) {
        if (closed || res.writableEnded) return false;
        try { return res.write(chunk); } catch { return false; }
      },
      close() {
        if (closed) return;
        closed = true;
        try { if (!res.writableEnded) res.end(); } catch { /* ignore */ }
      },
    });
    if (clientId === null) {
      closed = true;
      res.end('event: error\ndata: {"schema":"rail-map.sse/1","type":"error","code":"SSE_CLIENT_LIMIT"}\n\n');
      return;
    }
    res.on('drain', () => streamHub.notifyDrain(clientId));
    const cleanup = () => {
      closed = true;
      streamHub.removeClient(clientId);
    };
    req.on('close', cleanup);
    res.on('close', cleanup);
    req.on('error', cleanup);
    res.on('error', cleanup);
    return;
  }

  res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end('Not Found');
});

server.listen(PORT, HOST, () => {
  console.log(`[live_server] Listening on http://${HOST}:${PORT}/api/live,/api/vehicles,/api/stream (secret=${SECRET ? 'enabled' : 'INSECURE'})`);
});
