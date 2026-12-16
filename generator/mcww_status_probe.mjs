/**
 * Read-only mcww statusProbe adapter for Phase 7 SharedStreamHub.
 * Only runs `mcww -s <server> status --json`; never start/stop/autostop commands.
 * Unknown/timeout/parse errors map to degraded and are never treated as stopped.
 */
import { execFile } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';

export function normalizeMcwwStatus(envelope) {
  if (!envelope || typeof envelope !== 'object' || envelope.exit_code !== 0 || !envelope.data || typeof envelope.data !== 'object') {
    return { state: 'degraded', reason: 'mcww_invalid_status', readOnly: true };
  }
  const data = envelope.data;
  const runtimeState = typeof data.runtime?.state === 'string' ? data.runtime.state : 'unknown';
  const mcRaw = data.minecraft;
  const mcState = typeof mcRaw === 'string' ? mcRaw : (typeof mcRaw?.state === 'string' ? mcRaw.state : 'unknown');
  const slp = data.slp && typeof data.slp === 'object' ? data.slp : null;
  const online = Number.isFinite(slp?.online) ? slp.online : null;
  const base = { runtime: runtimeState, minecraft: mcState, online, readOnly: true };

  if (runtimeState === 'stopped') {
    return { ...base, state: 'stopped', reason: 'runtime_stopped' };
  }
  if (runtimeState === 'starting') {
    return { ...base, state: 'starting', reason: 'runtime_starting' };
  }
  if (runtimeState === 'running') {
    if (mcState === 'starting' || mcState === 'restarting' || mcState === 'created') {
      return { ...base, state: 'starting', reason: `minecraft_${mcState}` };
    }
    if (mcState === 'stopped') {
      return { ...base, state: 'stopped', reason: 'minecraft_stopped' };
    }
    if (mcState === 'running') {
      if (slp && slp.configured && slp.attempted && slp.reachable === false) {
        return { ...base, state: 'degraded', reason: 'slp_unreachable' };
      }
      return { ...base, state: 'running', reason: 'minecraft_running' };
    }
    return { ...base, state: 'degraded', reason: `minecraft_${mcState}` };
  }
  return { ...base, state: 'degraded', reason: `runtime_${runtimeState}` };
}

export function createMcwwStatusProbe(options = {}) {
  const command = options.command
    || process.env.MCWW_BIN
    || path.join(process.env.HOME || os.homedir(), '.local', 'bin', 'mcww');
  const server = options.server || process.env.MCWW_SERVER || 'rail';
  const timeoutMs = Math.max(100, Number(options.timeoutMs || process.env.MCWW_STATUS_TIMEOUT_MS || 3000));
  const maxBuffer = Math.max(4096, Number(options.maxBuffer || 256 * 1024));
  // Minimal environment: read-only status does not need unrelated secret environment variables.
  const env = {};
  for (const key of ['HOME', 'USER', 'LOGNAME', 'XDG_CONFIG_HOME', 'XDG_RUNTIME_DIR', 'XDG_STATE_HOME']) {
    if (process.env[key] !== undefined) env[key] = process.env[key];
  }
  env.PATH = [path.dirname(command), process.env.PATH || '/usr/local/bin:/usr/bin:/bin'].join(':');

  return async function statusProbe() {
    return await new Promise((resolve) => {
      let settled = false;
      const finish = (value) => { if (!settled) { settled = true; resolve(value); } };
      try {
        execFile(command, ['-s', server, 'status', '--json'], {
          timeout: timeoutMs,
          killSignal: 'SIGTERM',
          maxBuffer,
          env,
          encoding: 'utf8',
          windowsHide: true,
        }, (error, stdout) => {
          if (error) {
            const code = error.code === 'ETIMEDOUT' || error.killed ? 'mcww_status_timeout' : 'mcww_status_failed';
            finish({ state: 'degraded', reason: code, readOnly: true });
            return;
          }
          try {
            const parsed = JSON.parse(String(stdout || ''));
            finish(normalizeMcwwStatus(parsed));
          } catch {
            finish({ state: 'degraded', reason: 'mcww_status_invalid_json', readOnly: true });
          }
        });
      } catch {
        finish({ state: 'degraded', reason: 'mcww_status_spawn_failed', readOnly: true });
      }
    });
  };
}
