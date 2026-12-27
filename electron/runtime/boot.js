// WP-03: standalone start-up, independent of Electron (so it can be tested with the bundled node alone):
//   provisioned? → PostgreSQL running (service, or user mode in development) → ready → API (bundled node) → healthy.
// Every failure is a BootProblem the shell shows on the diagnostics screen, in plain words, with what the owner can do.
'use strict';
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const pg = require('./postgres');
const { readEnv } = require('./secrets');
const { readRuntime, writeRuntime } = require('./config');
const { ApiProcess, apiEnv, health } = require('./apiProcess');

class BootProblem extends Error {
  constructor(code, title, detail, { canRepair = false } = {}) {
    super(`${title}: ${detail}`);
    Object.assign(this, { code, title, detail, canRepair });
  }
}

const DEFAULT_API_PORT = 3001;

function apiPortOf(runtime, env = process.env) {
  const p = parseInt(env.MYSHOP_API_PORT || runtime?.apiPort || DEFAULT_API_PORT, 10);
  return Number.isFinite(p) && p > 0 ? p : DEFAULT_API_PORT;
}

async function startDatabase(paths, runtime, onStatus) {
  onStatus('Starting the database…');
  if (runtime.serviceMode === 'user') {
    try { pg.startUserMode({ pgBin: paths.pgBin, pgdata: paths.pgdata, logDir: paths.logs }); }
    catch (e) { throw new BootProblem('PG_START', 'The database did not start', e.message, { canRepair: true }); }
  } else {
    const state = pg.serviceState();
    if (state === 'MISSING') throw new BootProblem('PG_SERVICE_MISSING', 'The MyShop database service is not installed', `Windows service ${pg.SERVICE} was not found.`, { canRepair: true });
    if (state !== 'RUNNING' && state !== 'START_PENDING') {
      try { pg.run('sc.exe', ['start', pg.SERVICE]); }
      catch (e) { throw new BootProblem('PG_SERVICE_START', 'The MyShop database service did not start', e.message, { canRepair: true }); }
    }
  }
  if (!(await pg.waitReady({ pgBin: paths.pgBin, port: runtime.pgPort, timeoutMs: 60000 }))) {
    throw new BootProblem('PG_NOT_READY', 'The database did not become ready', `PostgreSQL is not answering on 127.0.0.1:${runtime.pgPort}. See the logs folder.`, { canRepair: true });
  }
}

/**
 * Starts the shop. Returns { api, port, health, runtime }. Throws BootProblem.
 * `appVersion` is recorded as lastRunVersion once the API is healthy.
 */
/**
 * Installed PC (service mode): the API runs as NetworkService from the task "MyShop POS API" (apiTask.js), for every
 * Windows user. The shell never reads config.env here (Windows users cannot); it waits for the service to answer in
 * the chosen mode (the supervisor restarts it within seconds after the first-start choice).
 */
async function bootService(paths, runtime, { onStatus, env }) {
  await startDatabase(paths, runtime, onStatus);
  const port = apiPortOf(runtime, env);
  const want = runtime.mode || 'simple';
  onStatus('Opening MyShop…');
  const until = Date.now() + 120000;
  let last = null;
  while (Date.now() < until) {
    last = await health(port, 2000);
    if (last && last.status === 200 && last.body?.status === 'healthy' && last.body?.mode === want) return { api: null, port, health: last.body, runtime };
    await new Promise((r) => setTimeout(r, 1000));
  }
  const { apiTaskState } = require('./apiTask');
  const state = apiTaskState();
  if (state === 'MISSING') throw new BootProblem('API_TASK_MISSING', 'The MyShop service is not installed', 'The scheduled task "MyShop POS API" was not found.', { canRepair: true });
  throw new BootProblem('API_NOT_HEALTHY', 'The MyShop service is not answering',
    last ? `It answers as ${last.body?.mode ?? '?'} (${last.body?.status ?? '?'}), expected ${want}. See server.log and supervisor.log in the logs folder.` : `No answer on 127.0.0.1:${port} (task: ${state}). See supervisor.log in the logs folder.`,
    { canRepair: true });
}

async function bootStandalone(paths, { appVersion = '0.0.0', onStatus = () => {}, onGiveUp = () => {}, env = process.env } = {}) {
  const runtime = readRuntime(paths.runtimeJson);
  if (runtime && runtime.pgPort && runtime.serviceMode === 'service') {
    for (const [what, file] of [['the bundled Node runtime', paths.nodeExe], ['the bundled PostgreSQL', paths.pgBin]]) {
      if (!fs.existsSync(file)) throw new BootProblem('FILES_MISSING', 'Some MyShop files are missing', `Could not find ${what} (${file}). Reinstall MyShop; your data is kept.`);
    }
    return bootService(paths, runtime, { onStatus, env });
  }
  const secrets = fs.existsSync(paths.envFile) ? readEnv(paths.envFile) : null;
  if (!runtime || !runtime.pgPort || !secrets?.DB_APP_PASSWORD || !secrets?.JWT_SECRET) {
    throw new BootProblem('NOT_PROVISIONED', 'MyShop is not set up on this PC yet', `No database settings were found in ${paths.config}.`, { canRepair: true });
  }
  for (const [what, file] of [['the bundled Node runtime', paths.nodeExe], ['the MyShop service', paths.serverMain], ['the bundled PostgreSQL', paths.pgBin]]) {
    if (!fs.existsSync(file)) throw new BootProblem('FILES_MISSING', 'Some MyShop files are missing', `Could not find ${what} (${file}). Reinstall MyShop; your data is kept.`);
  }
  await startDatabase(paths, runtime, onStatus);

  const port = apiPortOf(runtime, env);
  let existing = await health(port, 1500);
  if (existing) {
    // A MyShop API left running by this installation (e.g. the window crashed): stop it and start cleanly.
    const { listenerPid, pidsOfExecutable } = require('./maintenance');
    const pid = listenerPid(port);
    if (pid && pidsOfExecutable(paths.nodeExe).includes(pid)) {
      onStatus('Restarting the MyShop service…');
      spawnSync('taskkill.exe', ['/PID', String(pid), '/T', '/F'], { windowsHide: true });
      await new Promise((r) => setTimeout(r, 1000));
      existing = await health(port, 1500);
    }
  }
  if (existing) throw new BootProblem('API_PORT_BUSY', `Another program is using port ${port}`, `Something already answers on 127.0.0.1:${port}${existing.body?.edition ? ` (a MyShop ${existing.body.edition} service)` : ''}. Close it and try again.`);

  const api = new ApiProcess({
    paths, port, onStatus, onGiveUp,
    envFor: () => apiEnv({ paths, env: readEnv(paths.envFile), runtime, port, appVersion }),
  });
  api.start();
  onStatus('Opening MyShop…');
  const h = await api.waitHealthy(120000);
  if (!h) {
    api.stop();
    throw new BootProblem('API_NOT_HEALTHY', 'The MyShop service did not start', `It did not answer on 127.0.0.1:${port} within 2 minutes. See server.log in the logs folder.`);
  }
  writeRuntime(paths.runtimeJson, { lastRunVersion: appVersion, lastStartedAt: new Date().toISOString() });
  return { api, port, health: h, runtime };
}

function tail(file, n = 50) {
  try { return fs.readFileSync(file, 'utf8').split(/\r?\n/).slice(-n - 1).join('\n'); } catch { return '(no log yet)'; }
}

/** Text for the diagnostics screen: service, ports, reachability, the last 50 lines of server.log. No secrets. */
async function diagnostics(paths, env = process.env) {
  const runtime = readRuntime(paths.runtimeJson);
  const port = apiPortOf(runtime, env);
  const lines = [
    `Data folder: ${paths.dataRoot}`,
    `Mode: ${runtime?.mode ?? 'not set up'} · database: ${runtime?.serviceMode === 'user' ? 'user mode (development)' : `service ${pg.SERVICE} = ${pg.serviceState()} · API task = ${require('./apiTask').apiTaskState()}`}`,
  ];
  if (runtime?.pgPort) {
    const r = spawnSync(path.join(paths.pgBin, 'pg_isready.exe'), ['-h', '127.0.0.1', '-p', String(runtime.pgPort), '-t', '2'], { encoding: 'utf8', windowsHide: true });
    lines.push(`PostgreSQL 127.0.0.1:${runtime.pgPort}: ${r.status === 0 ? 'accepting connections' : 'not answering'}`);
  }
  const h = await health(port, 1500);
  lines.push(`MyShop service 127.0.0.1:${port}: ${h ? `${h.body?.status} (database ${h.body?.database})` : 'not answering'}`);
  lines.push('', 'Last lines of server.log:', tail(path.join(paths.logs, 'server.log')));
  if (runtime?.serviceMode === 'service') lines.push('', 'Last lines of supervisor.log:', tail(path.join(paths.logs, 'supervisor.log'), 15));
  return lines.join('\n');
}

module.exports = { diagnostics, bootStandalone, BootProblem, apiPortOf, DEFAULT_API_PORT };
