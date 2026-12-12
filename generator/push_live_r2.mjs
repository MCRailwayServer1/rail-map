#!/usr/bin/env node
/**
 * Optional Cloudflare R2 live-train snapshot pusher.
 * Pushes compact (~8 KB) live.json every LIVE_PUSH_INTERVAL_SEC (default 20s)
 * so Cloudflare Workers can serve /api/live without needing a Cloudflare Tunnel.
 *
 * At 20s interval, 24/7 = ~130k R2 Class A ops/month (well inside 1M free tier!).
 *
 * Usage:
 *   node generator/push_live_r2.mjs --once
 *   LIVE_PUSH_INTERVAL_SEC=20 node generator/push_live_r2.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { S3Client, PutObjectCommand } from '@aws-sdk/client-s3';
import { buildLiveMtrSnapshot } from './live_mtr.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

async function main() {
  const once = process.argv.includes('--once');
  const intervalSec = Math.max(5, Number(process.env.LIVE_PUSH_INTERVAL_SEC || 20));
  const cfg = JSON.parse(fs.readFileSync(path.join(ROOT, 'config.json'), 'utf8'));
  const accountId = process.env.R2_ACCOUNT_ID || cfg.r2?.accountId;
  const bucket = process.env.R2_BUCKET || cfg.r2?.bucket;
  const accessKeyId = process.env.R2_ACCESS_KEY_ID;
  const secretAccessKey = process.env.R2_SECRET_ACCESS_KEY;
  const prefix = (cfg.r2?.prefix || '').replace(/^\/+|\/+$/g, '');
  const key = prefix ? `${prefix}/live.json` : 'live.json';

  if (!accountId || !bucket || !accessKeyId || !secretAccessKey) {
    console.error('Missing R2 credentials (R2_ACCOUNT_ID, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY, R2_BUCKET).');
    process.exit(1);
  }

  const s3 = new S3Client({
    region: 'auto',
    endpoint: `https://${accountId}.r2.cloudflarestorage.com`,
    credentials: { accessKeyId, secretAccessKey },
  });

  async function pushOnce() {
    try {
      const snap = await buildLiveMtrSnapshot();
      const body = JSON.stringify(snap);
      await s3.send(new PutObjectCommand({
        Bucket: bucket,
        Key: key,
        Body: body,
        ContentType: 'application/json; charset=utf-8',
        CacheControl: 'private, max-age=10',
      }));
      console.log(`[push_live_r2] Pushed ${key} (${body.length} B, routes=${Object.keys(snap.routes).length}, players=${snap.players.length})`);
    } catch (err) {
      console.error(`[push_live_r2] Error: ${err.message}`);
    }
  }

  await pushOnce();
  if (once) return;
  setInterval(pushOnce, intervalSec * 1000);
}

main();
