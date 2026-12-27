// WP-03 / WP-13 / WP-12 (subset): installer-time maintenance, run elevated by the NSIS scripts.
//   --backup-now [--reason=pre-upgrade]  verified pg_dump -Fc into %ProgramData%\MyShop\backups (upgrade stops if it fails)
//   --stop-service                        stops MyShopPostgres and any MyShop API still running from this installation,
//                                         so the installer can replace the files (upgrade)
//   --remove-service                      uninstall: stops and unregisters the service; the shop data is kept
'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');
const pg = require('./postgres');
const { readEnv } = require('./secrets');
const { readRuntime } = require('./config');

// Same file name and sidecar as the server's backups (WP-12), so Settings › Backup lists and restores these too:
// myshop_<shop>_<YYYYMMDD-HHmmss>_<appVersion>_<kind>.dump + .json { sha256, sizeBytes, appVersion, schemaVersion, … }.
const stamp = (d = new Date()) => {
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
};
const KINDS = ['auto', 'manual', 'pre-upgrade', 'pre-restore'];

/** Processes whose executable is `exe` (case-insensitive). Windows only. */
function pidsOfExecutable(exe) {
  const ps = `Get-CimInstance Win32_Process | Where-Object { $_.ExecutablePath -and ($_.ExecutablePath -ieq '${exe.replace(/'/g, "''")}') } | ForEach-Object { $_.ProcessId }`;
  const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], { encoding: 'utf8', windowsHide: true, timeout: 60000, stdio: ['ignore', 'pipe', 'pipe'] });
  return (r.stdout || '').split(/\s+/).filter(Boolean).map(Number).filter(Number.isFinite);
}

/** PID listening on 127.0.0.1:port (or 0.0.0.0:port), from netstat. */
function listenerPid(port) {
  const r = spawnSync('netstat.exe', ['-ano', '-p', 'TCP'], { encoding: 'utf8', windowsHide: true });
  const line = (r.stdout || '').split(/\r?\n/).find((l) => /LISTENING/.test(l) && new RegExp(`(127\\.0\\.0\\.1|0\\.0\\.0\\.0):${port}\\s`).test(l));
  return line ? Number(line.trim().split(/\s+/).pop()) : null;
}

function stopApiProcesses(paths, log = () => {}) {
  const pids = pidsOfExecutable(paths.nodeExe);
  for (const pid of pids) {
    spawnSync('taskkill.exe', ['/PID', String(pid), '/T', '/F'], { windowsHide: true });
    log(`[stop] MyShop API process ${pid} stopped`);
  }
  return pids;
}

function waitState(want, tries = 60) {
  for (let i = 0; i < tries; i++) {
    if (pg.serviceState() === want) return true;
    spawnSync('powershell.exe', ['-NoProfile', '-Command', 'Start-Sleep -Milliseconds 500'], { windowsHide: true });
  }
  return pg.serviceState() === want;
}

function stopService(paths, log = () => {}) {
  const task = require('./apiTask');
  if (task.apiTaskState() !== 'MISSING') { task.endApiTask(paths); log(`[stop] task "${task.TASK}" ended`); }
  stopApiProcesses(paths, log);
  const state = pg.serviceState();
  if (state === 'MISSING' || state === 'STOPPED') { log(`[stop] ${pg.SERVICE}: ${state}`); return state; }
  spawnSync('sc.exe', ['stop', pg.SERVICE], { windowsHide: true });
  const ok = waitState('STOPPED');
  log(`[stop] ${pg.SERVICE}: ${pg.serviceState()}`);
  if (!ok) throw new Error(`${pg.SERVICE} did not stop`);
  return 'STOPPED';
}

/**
 * A verified custom-format dump of the shop database. Returns { file, bytes, entries } or { skipped } when this PC has
 * no MyShop database yet. Throws when the dump or its check fails (the installer then stops the upgrade).
 */
async function backupNow(paths, { reason = 'manual', appVersion = '0.0.0', log = () => {} } = {}) {
  const runtime = readRuntime(paths.runtimeJson);
  const env = readEnv(paths.envFile);
  if (!runtime || !runtime.pgPort || !env.DB_APP_PASSWORD) { log('[backup] no MyShop database on this PC yet: nothing to back up'); return { skipped: true }; }
  if (runtime.serviceMode === 'user') pg.startUserMode({ pgBin: paths.pgBin, pgdata: paths.pgdata, logDir: paths.logs });
  else if (pg.serviceState() !== 'RUNNING') { pg.run('sc.exe', ['start', pg.SERVICE]); }
  if (!(await pg.waitReady({ pgBin: paths.pgBin, port: runtime.pgPort, timeoutMs: 60000 }))) throw new Error(`the database is not answering on port ${runtime.pgPort}`);
  fs.mkdirSync(paths.backups, { recursive: true });
  const pgEnv = { ...process.env, PGPASSWORD: env.DB_APP_PASSWORD };
  const common = ['-h', '127.0.0.1', '-p', String(runtime.pgPort), '-U', pg.APP_ROLE];
  const sql = (q) => spawnSync(path.join(paths.pgBin, 'psql.exe'), [...common, '-d', pg.DB, '-tAX', '-c', q], { env: pgEnv, encoding: 'utf8', windowsHide: true });
  const shopRow = sql("SELECT COALESCE(NULLIF(company_name, ''), name) FROM tenants ORDER BY created_at ASC LIMIT 1");
  const slug = String(shopRow.stdout || 'shop').trim().toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 30) || 'shop';
  const kind = KINDS.includes(reason) ? reason : 'manual';
  const createdAt = new Date();
  const file = path.join(paths.backups, `myshop_${slug}_${stamp(createdAt)}_${String(appVersion).replace(/[^0-9A-Za-z.-]/g, '')}_${kind}.dump`);
  const migrations = sql('SELECT name FROM schema_migrations');
  const schemaVersion = Math.max(0, ...String(migrations.stdout || '').split(/\r?\n/).map((n) => Number(/^(\d{3})-/.exec(n.trim())?.[1] ?? 0)));
  const rowCounts = {};
  for (const [label, table] of [['sales', 'shop_sales'], ['products', 'shop_products'], ['khataEntries', 'khata_ledger'], ['customers', 'contacts']]) {
    const r = sql(`SELECT count(*) FROM ${table}`);
    if (r.status === 0) rowCounts[label] = Number(String(r.stdout).trim()) || 0;
  }
  // Headline totals, so "Verify Installation" after an upgrade can compare stock and accounting too (read-only queries).
  const totals = {};
  for (const [label, q] of [['stockUnits', 'SELECT COALESCE(SUM(quantity_on_hand),0) FROM shop_inventory'], ['salesTotal', 'SELECT COALESCE(SUM(grand_total),0) FROM shop_sales'], ['debitTotal', 'SELECT COALESCE(SUM(debit),0) FROM ledger_entries'], ['creditTotal', 'SELECT COALESCE(SUM(credit),0) FROM ledger_entries']]) {
    const r = sql(q);
    if (r.status === 0) totals[label] = Number(String(r.stdout).trim()) || 0;
  }
  const dump = spawnSync(path.join(paths.pgBin, 'pg_dump.exe'), [...common, '-d', pg.DB, '-Fc', '--no-owner', '--no-acl', '-f', file], { env: pgEnv, encoding: 'utf8', windowsHide: true });
  if (dump.status !== 0) { fs.rmSync(file, { force: true }); throw new Error(`pg_dump failed: ${(dump.stderr || '').trim().slice(0, 400)}`); }
  // Verified = pg_restore can read it, and every table of the database is in it (an unused shop has none yet).
  const tables = spawnSync(path.join(paths.pgBin, 'psql.exe'), [...common, '-d', pg.DB, '-tAX', '-c', "SELECT tablename FROM pg_tables WHERE schemaname = 'public'"], { env: pgEnv, encoding: 'utf8', windowsHide: true });
  const list = spawnSync(path.join(paths.pgBin, 'pg_restore.exe'), ['--list', file], { encoding: 'utf8', windowsHide: true, maxBuffer: 64 * 1024 * 1024 });
  const lines = (list.stdout || '').split(/\r?\n/).filter((l) => /^\d+;/.test(l));
  const inDump = new Set(lines.filter((l) => / TABLE public /.test(l)).map((l) => l.split(/ TABLE public /)[1].split(' ')[0]));
  const expected = (tables.stdout || '').split(/\r?\n/).map((t) => t.trim()).filter(Boolean);
  const missing = expected.filter((t) => !inDump.has(t));
  const bytes = fs.existsSync(file) ? fs.statSync(file).size : 0;
  if (tables.status !== 0 || list.status !== 0 || missing.length || bytes === 0) {
    if (fs.existsSync(file)) fs.renameSync(file, `${file}.failed`);
    throw new Error(`the backup could not be verified (${inDump.size}/${expected.length} tables${missing.length ? `, missing ${missing.slice(0, 5).join(', ')}` : ''}, ${bytes} bytes)`);
  }
  const sha256 = crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
  fs.writeFileSync(`${file}.json`, JSON.stringify({ sha256, sizeBytes: bytes, appVersion, schemaVersion, createdAt: createdAt.toISOString(), kind, rowCounts, totals, tables: expected.length, verified: true, shop: slug }, null, 2));
  log(`[backup] ${path.basename(file)}: ${bytes} bytes, ${lines.length} entries, all ${expected.length} tables present (pg_restore --list), sha256 ${sha256.slice(0, 12)}…`);
  return { file, bytes, entries: lines.length, tables: expected.length, sha256 };
}

module.exports = { backupNow, stopService, stopApiProcesses, pidsOfExecutable, listenerPid };
