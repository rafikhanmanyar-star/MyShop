// WP-03: the MyShop API, run with the BUNDLED node.exe (AD-4; never a node on PATH). Working folder = the shop's data
// folder, so uploads and backups land in %ProgramData%\MyShop and no stray .env is read. Environment from config/.env +
// runtime.json. Logs to logs/server.log (5 × 5 MB). Restarts after a crash with back-off 1, 2, 5, 10, 10 s; after 5
// failed tries in a row it gives up and reports (the shell then shows the diagnostics screen).
'use strict';
const fs = require('fs');
const http = require('http');
const path = require('path');
const { spawn } = require('child_process');
const { databaseUrl } = require('./postgres');

const BACKOFF_MS = [1000, 2000, 5000, 10000, 10000];
const LOG_MAX = 5 * 1024 * 1024;
const LOG_KEEP = 5;

function rotatingLog(file) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  return (text) => {
    try {
      if (fs.existsSync(file) && fs.statSync(file).size > LOG_MAX) {
        // server.log + server.log.1 … .4 = 5 files of at most 5 MB.
        fs.rmSync(`${file}.${LOG_KEEP - 1}`, { force: true });
        for (let i = LOG_KEEP - 2; i >= 1; i--) if (fs.existsSync(`${file}.${i}`)) fs.renameSync(`${file}.${i}`, `${file}.${i + 1}`);
        fs.renameSync(file, `${file}.1`);
      }
      fs.appendFileSync(file, text);
    } catch { /* logging never stops the shop */ }
  };
}

/** The API's environment: only what it needs; secrets from config/.env; nothing from the dev server/.env. */
function apiEnv({ paths, env, runtime, port, appVersion }) {
  const blocked = /^(MYSHOP_HYBRID_.*|DATABASE_URL|REMOTE_UPLOADS_ORIGIN|RENDER_API_URL|OPENAI_API_KEY|TWILIO_.*|WHATSAPP_WEBHOOK_URL|TYPESENSE_.*|REDIS_URL|GOOGLE_MAPS_API_KEY|NODE_OPTIONS)$/;
  const base = Object.fromEntries(Object.entries(process.env).filter(([k]) => !blocked.test(k)));
  return {
    ...base,
    NODE_ENV: 'production',
    PORT: String(port),
    MYSHOP_EDITION: runtime.edition || 'simple',
    ...(paths.config && runtime.deviceId && ['simple','network-main'].includes(runtime.mode) &&
      fs.existsSync(path.join(paths.config,'hybrid.dpapi')) ?
      { MYSHOP_HYBRID_ENABLED:'true', MYSHOP_HYBRID_DEVICE:runtime.deviceId } : {}),
    MYSHOP_MODE: runtime.mode || 'simple',
    // A Network Main PC serves the shop LAN; Simple stays on this PC. MYSHOP_DEV_BIND_HOST: development/tests only.
    MYSHOP_BIND_HOST: process.env.MYSHOP_DEV_BIND_HOST || (runtime.mode === 'network-main' ? '0.0.0.0' : '127.0.0.1'),
    MYSHOP_APP_VERSION: appVersion,
    // WP-12: the server takes a pre-upgrade backup before migrations when this differs from MYSHOP_APP_VERSION.
    MYSHOP_LAST_RUN_VERSION: runtime.lastRunVersion || '',
    DATABASE_URL: databaseUrl({ port: runtime.pgPort, appPassword: env.DB_APP_PASSWORD }),
    JWT_SECRET: env.JWT_SECRET,
    CLIENT_DIST_PATH: paths.clientDist,
    CORS_ORIGIN: `http://localhost:${port}`,
    BACKUP_DIR: paths.backups,
    PG_BIN_DIR: paths.pgBin,
    MYSHOP_CLIENT_GATE: 'off',
  };
}

function health(port, timeoutMs = 3000) {
  return new Promise((resolve) => {
    const req = http.get({ host: '127.0.0.1', port, path: '/api/health', timeout: timeoutMs }, (res) => {
      let body = '';
      res.on('data', (d) => { body += d; });
      res.on('end', () => { try { resolve({ status: res.statusCode, body: JSON.parse(body) }); } catch { resolve(null); } });
    });
    req.on('error', () => resolve(null));
    req.on('timeout', () => { req.destroy(); resolve(null); });
  });
}

class ApiProcess {
  constructor({ paths, envFor, port = 3001, onGiveUp = () => {}, onStatus = () => {}, backoffMs = BACKOFF_MS }) {
    Object.assign(this, { paths, envFor, port, onGiveUp, onStatus, backoffMs });
    this.child = null; this.failures = 0; this.stopping = false;
    this.log = rotatingLog(path.join(paths.logs, 'server.log'));
  }
  start() {
    this.stopping = false;
    const env = this.envFor();
    this.onStatus('Starting the MyShop service…');
    const child = spawn(this.paths.nodeExe, [this.paths.serverMain], { cwd: this.paths.dataRoot, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    this.child = child;
    const stamp = () => new Date().toISOString();
    child.stdout.on('data', (d) => this.log(`${stamp()} ${d}`));
    child.stderr.on('data', (d) => this.log(`${stamp()} [err] ${d}`));
    child.on('error', (e) => this.log(`${stamp()} [spawn error] ${e.message}\n`));
    child.on('exit', (code, signal) => {
      this.log(`${stamp()} [exit] code=${code} signal=${signal}\n`);
      if (this.child === child) this.child = null;
      if (this.stopping) return;
      const delay = this.backoffMs[this.failures];
      this.failures += 1;
      if (delay === undefined) { this.onGiveUp(`The MyShop service stopped ${this.failures - 1} times in a row.`); return; }
      this.onStatus(`The MyShop service stopped; restarting in ${Math.max(1, Math.round(delay / 1000))} s…`);
      setTimeout(() => { if (!this.stopping) this.start(); }, delay);
    });
    return child;
  }
  /** Healthy = API up and database reachable. Resets the crash counter. */
  async waitHealthy(timeoutMs = 60000) {
    const until = Date.now() + timeoutMs;
    while (Date.now() < until) {
      const h = await health(this.port);
      if (h && h.status === 200 && h.body?.status === 'healthy' && h.body?.database === 'connected') { this.failures = 0; return h.body; }
      await new Promise((r) => setTimeout(r, 500));
    }
    return null;
  }
  stop() {
    this.stopping = true;
    if (this.child) { try { this.child.kill(); } catch { /* gone */ } }
  }
}

module.exports = { ApiProcess, apiEnv, health, rotatingLog, BACKOFF_MS };
