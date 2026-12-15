import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

// MTR serializes signed long IDs as numeric literals in arrivals, unlike the
// padded hex strings in stations-and-routes. Use the original token on Node 22+.
function retainLongIds(key, value, context) {
  if ((key === 'routeId' || key === 'platformId') && typeof value === 'number') {
    if (context?.source) return context.source;
    if (!Number.isSafeInteger(value)) throw new Error(`Cannot preserve MTR ${key}`);
    return String(value);
  }
  return value;
}

export async function fetchMtrJson(endpointPath, requestBody) {
  const body = JSON.stringify(requestBody);
  const apiUrl = process.env.MTR_API_URL;
  if (apiUrl) {
    const base = apiUrl.replace(/\/+$/, '');
    const res = await fetch(`${base}${endpointPath}`, {
      signal: AbortSignal.timeout(4000),
      ...(body && { method: 'POST', headers: { 'Content-Type': 'application/json' }, body }),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status} from ${endpointPath}`);
    return body ? JSON.parse(await res.text(), retainLongIds) : res.json();
  }
  const container = process.env.MTR_CONTAINER || 'minecraft-rail';
  const port = process.env.MTR_PORT || '8888';
  const { stdout } = await execFileAsync(
    'podman',
    ['exec', container, 'curl', '-fsS', '--max-time', '4',
      ...(body ? ['-H', 'Content-Type: application/json', '--data-binary', body] : []),
      `http://127.0.0.1:${port}${endpointPath}`],
    { maxBuffer: 8 * 1024 * 1024 }
  );
  return JSON.parse(stdout, body ? retainLongIds : undefined);
}
