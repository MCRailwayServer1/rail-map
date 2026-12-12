import fs from 'node:fs';
import path from 'node:path';
import { parentPort, workerData } from 'node:worker_threads';
import encodeJxl, { init as initJxl } from '@jsquash/jxl/encode.js';

const wasmMod = await WebAssembly.compile(fs.readFileSync(workerData.wasmPath));
await initJxl(wasmMod);

parentPort.on('message', async (msg) => {
  try {
    const { id, raw, width, height, options } = msg;
    const imgData = {
      data: new Uint8ClampedArray(raw.buffer, raw.byteOffset, raw.byteLength),
      width,
      height,
    };
    const out = await encodeJxl(imgData, options);
    const buf = Buffer.from(out);
    parentPort.postMessage({ id, ok: true, buf });
  } catch (err) {
    parentPort.postMessage({ id: msg.id, ok: false, error: String(err?.stack || err) });
  }
});
