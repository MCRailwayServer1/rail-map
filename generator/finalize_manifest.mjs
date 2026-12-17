#!/usr/bin/env node
/**
 * Finalize dist/manifest.json after all generators (tiles, buildings, ground).
 * Adds independent content-hash versions for every cacheable map data layer.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { finalizeManifestFile } from './data_versions.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

function parseArgs(argv) {
  const out = {};
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) continue;
    const eq = a.indexOf('=');
    if (eq !== -1) {
      out[a.slice(2, eq)] = a.slice(eq + 1);
    } else {
      const k = a.slice(2);
      const next = argv[i + 1];
      if (next && !next.startsWith('--')) {
        out[k] = next;
        i++;
      } else {
        out[k] = true;
      }
    }
  }
  return out;
}

const args = parseArgs(process.argv);
const cfgPath = path.resolve(ROOT, args.config || 'config.json');
let cfg = {};
if (fs.existsSync(cfgPath)) {
  try {
    cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
  } catch {
    cfg = {};
  }
}
const outDir = path.resolve(ROOT, args.output || cfg.outputDir || './dist');
const cacheDir = path.resolve(ROOT, args.cache || cfg.cacheDir || './.cache');

const result = finalizeManifestFile(outDir, { cacheDir });
console.log(
  `[finalize_manifest] ${result.changed ? 'updated' : 'unchanged'} manifestVersion=${result.manifest.manifestVersion} ` +
  `generatedAt=${result.manifest.generatedAt} versions=${JSON.stringify(result.manifest.versions)}`
);
