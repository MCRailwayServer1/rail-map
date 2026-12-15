#!/usr/bin/env node
/**
 * Synthetic vehicle interpolation/model benchmark (Node only).
 * Measures pure per-call interpolation/model generation cost; this is NOT a browser 2D/3D or
 * Minecraft MSPT measurement. Run with `node --expose-gc generator/bench_vehicles.mjs`.
 */
import { performance } from 'node:perf_hooks';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
const moduleArg = process.argv[2];
const moduleUrl = moduleArg
  ? pathToFileURL(path.resolve(moduleArg)).href
  : new URL('../worker/public/routing/vehicle-sync.js', import.meta.url).href;
const { interpolateSnapshotPair } = await import(moduleUrl);

const T0 = 1_800_000_000_000;
const CAR_LEN = 20;
const CAR_WIDTH = 2.8;
const SPEED_KMH = 120;
const SPEED_MPS = SPEED_KMH / 3.6;

function makeSnapshot(sequence, capturedAt, consists, carsPerConsist) {
  const vehicles = [];
  for (let i = 0; i < consists; i++) {
    const cars = [];
    const baseX = (i % 40) * 80;
    const baseZ = Math.floor(i / 40) * 80;
    const travel = ((capturedAt - T0) / 1000) * SPEED_MPS;
    for (let c = 0; c < carsPerConsist; c++) {
      const x = baseX + travel - c * (CAR_LEN + 1);
      cars.push({
        index: c,
        anchor1: [x, 65 + (i % 4) * 2, baseZ],
        anchor2: [x + 14, 65 + (i % 4) * 2, baseZ],
        length: CAR_LEN,
        width: CAR_WIDTH,
      });
    }
    vehicles.push({
      id: String(BigInt(i) + 1000n),
      routeId: '0000000000000001',
      routeName: '快速',
      routeNumber: 'A',
      routeColor: 16711680,
      destination: '中央駅',
      nextStation: '次駅',
      speedKmh: SPEED_KMH,
      deviationMillis: 0,
      scheduleAvailable: true,
      realTimeSchedule: true,
      cars,
    });
  }
  return {
    schemaVersion: 1,
    sessionId: '76ba2eb1-0b74-4cc5-a5e9-05129660a7e1',
    sequence,
    capturedAt,
    dimension: 'minecraft:overworld',
    partial: false,
    vehicles,
  };
}

function percentile(sorted, p) {
  if (!sorted.length) return null;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(p * sorted.length) - 1));
  return sorted[idx];
}

function runCase(consists, carsPerConsist) {
  const prev = makeSnapshot(1, T0, consists, carsPerConsist);
  const next = makeSnapshot(2, T0 + 1000, consists, carsPerConsist);
  const iterations = consists >= 300 ? 4 : (consists >= 100 ? 10 : 25);
  const trials = 9;
  const warmup = Math.max(2, Math.floor(iterations / 2));
  for (let i = 0; i < warmup; i++) interpolateSnapshotPair(prev, next, 0.5);

  if (typeof global.gc === 'function') global.gc();
  const heapBefore = process.memoryUsage().heapUsed;
  const samples = [];
  for (let t = 0; t < trials; t++) {
    const start = performance.now();
    for (let i = 0; i < iterations; i++) {
      const res = interpolateSnapshotPair(prev, next, (i % 10) / 10);
      if (res.vehicles.length !== consists) throw new Error('unexpected vehicle count');
    }
    samples.push((performance.now() - start) / iterations);
  }
  if (typeof global.gc === 'function') global.gc();
  const heapAfter = process.memoryUsage().heapUsed;
  samples.sort((a, b) => a - b);
  return {
    consists,
    carsPerConsist,
    iterations,
    trials,
    medianMs: percentile(samples, 0.5),
    p95Ms: percentile(samples, 0.95),
    maxMs: samples[samples.length - 1],
    heapDeltaMiB: (heapAfter - heapBefore) / (1024 * 1024),
  };
}

const results = [50, 100, 300].map((n) => runCase(n, 6));
const output = {
  module: moduleArg || '../worker/public/routing/vehicle-sync.js',
  environment: {
    node: process.version,
    platform: process.platform,
    arch: process.arch,
    exposedGc: typeof global.gc === 'function',
  },
  fixture: 'synthetic 120km/h straight consists, 6 cars each, capturedAt 0..1000ms, alpha 0..0.9',
  results,
};
console.log(JSON.stringify(output, null, 2));
