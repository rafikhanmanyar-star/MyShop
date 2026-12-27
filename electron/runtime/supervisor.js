// Multi-user fix: the MyShop API supervisor, run by the scheduled task "MyShop POS API" as NetworkService with the
// bundled node.exe (never Electron):
//   node supervisor.js --app-version 1.2.0 [--resources <dir>]
// - waits until this PC is provisioned (runtime.json with a PostgreSQL port);
// - runs the API with the environment from config\.env + runtime.json, and restarts it after a crash (back-off up
//   to 30 s, never gives up; if the supervisor itself dies, Task Scheduler restarts it after 1 minute);
// - re-reads runtime.json every 5 s: when the owner chooses or changes how the PC is used, the API restarts in that
//   mode; a Network counter runs no API (it uses the Main computer's);
// - records lastRunVersion once the API is healthy (the server takes its pre-upgrade backup before migrating when
//   the previous version differs).
// Logs: %ProgramData%\MyShop\logs\supervisor.log and server.log. No secrets are logged.
'use strict';
const path = require('path');
const { runtimePaths } = require('./paths');
const { readEnv } = require('./secrets');
const { readRuntime, writeRuntime } = require('./config');
const { ApiProcess, apiEnv, health, rotatingLog } = require('./apiProcess');
const { apiPortOf } = require('./boot');
const { applyDbService } = require('./counterDb');

const arg = (k, d) => { const i = process.argv.indexOf(k); return i > 0 ? process.argv[i + 1] : d; };
const appVersion = arg('--app-version', '0.0.0');
const resourcesPath = arg('--resources', path.resolve(__dirname, '..', '..', '..'));
const paths = runtimePaths({ isPackaged: true, resourcesPath, appPath: '' });
const log = rotatingLog(path.join(paths.logs, 'supervisor.log'));
const say = (m) => log(`${new Date().toISOString()} ${m}\n`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const BACKOFF = [1000, 2000, 5000, 10000, 20000, 30000];
let api = null;
let runningFor = null; // the mode the current API was started for
let recorded = false;
// WP-05-6: the database service follows the use of this PC (off on a counter), re-checked every minute.
let dbFor = null;
let dbCheckedAt = 0;

function wantedMode(rt) {
  return rt && rt.pgPort ? rt.mode || 'simple' : null;
}

function start(rt) {
  const port = apiPortOf(rt, {});
  runningFor = wantedMode(rt);
  recorded = false;
  api = new ApiProcess({
    paths,
    port,
    backoffMs: Array.from({ length: 1000 }, (_, i) => BACKOFF[Math.min(i, BACKOFF.length - 1)]),
    onStatus: (t) => say(`[api] ${t}`),
    onGiveUp: (why) => say(`[api] ${why}`),
    // Fresh settings at every (re)start: the lastRunVersion the server compares against comes from runtime.json.
    envFor: () => apiEnv({ paths, env: readEnv(paths.envFile), runtime: readRuntime(paths.runtimeJson) || rt, port, appVersion }),
  });
  api.start();
  say(`[supervisor] API started for mode ${runningFor} on 127.0.0.1:${port} (MyShop POS ${appVersion})`);
}

function stop(why) {
  if (!api) return;
  say(`[supervisor] stopping the API: ${why}`);
  api.stop();
  api = null;
  runningFor = null;
}

async function loop() {
  say(`[supervisor] started as ${process.env.USERNAME || 'service'} (pid ${process.pid})`);
  for (;;) {
    const rt = readRuntime(paths.runtimeJson);
    const mode = wantedMode(rt);
    if (mode && (mode !== dbFor || Date.now() - dbCheckedAt > 60_000)) {
      try { const line = applyDbService(mode); if (line) say(line); } catch (e) { say(`[db-service] ${e && e.message ? e.message : e}`); }
      dbFor = mode;
      dbCheckedAt = Date.now();
    }
    if (!mode) {
      stop('this PC is not set up');
    } else if (mode === 'network-terminal') {
      stop('this PC is a Network counter (it uses the Main computer)');
    } else if (!api) {
      start(rt);
    } else if (runningFor !== mode) {
      stop(`the use of this PC changed to ${mode}`);
      await sleep(1500);
      start(rt);
    } else if (!recorded) {
      const h = await health(apiPortOf(rt, {}), 2000);
      if (h && h.status === 200 && h.body?.status === 'healthy') {
        recorded = true;
        api.failures = 0;
        if (rt.lastRunVersion !== appVersion) {
          writeRuntime(paths.runtimeJson, { lastRunVersion: appVersion, lastStartedAt: new Date().toISOString() });
          say(`[supervisor] lastRunVersion ${rt.lastRunVersion || '(none)'} -> ${appVersion}`);
        }
      }
    }
    await sleep(5000);
  }
}

process.on('uncaughtException', (e) => { say(`[supervisor] error: ${e && e.stack ? e.stack : e}`); process.exit(1); });
process.on('SIGTERM', () => { stop('stopped'); process.exit(0); });
loop();
