// WP-03: the bundled PostgreSQL 18 (brief §3, AD-3). One cluster in %ProgramData%\MyShop\pgdata, reachable on
// 127.0.0.1 only (the database is never exposed to the LAN; Network counters reach the API, WP-05), password
// authentication (scram-sha-256) for the superuser `myshop_admin` and the app role `myshop_app`, database `myshop_local`.
// Service mode: Windows service `MyShopPostgres` (auto start) — registered elevated by `--provision`.
// User mode: `pg_ctl start` without a service — development and tests only (no elevation).
'use strict';
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');
const { execFileSync, spawnSync } = require('child_process');

const SERVICE = 'MyShopPostgres';
const ADMIN = 'myshop_admin';
const APP_ROLE = 'myshop_app';
const DB = 'myshop_local';
const exe = (pgBin, name) => path.join(pgBin, `${name}.exe`);

function portFree(port, host = '127.0.0.1') {
  return new Promise((resolve) => {
    const s = net.createServer();
    s.once('error', () => resolve(false));
    s.once('listening', () => s.close(() => resolve(true)));
    s.listen(port, host);
  });
}

/** 5432, else 5433, else the next free port up to 5499. */
async function choosePort(preferred = [5432, 5433], probe = portFree) {
  for (const p of preferred) if (await probe(p)) return p;
  for (let p = 5434; p < 5500; p++) if (await probe(p)) return p;
  throw new Error('No free port for PostgreSQL between 5432 and 5499');
}

function run(file, args, opts = {}) {
  // A time limit on every external program: initdb and friends must never hang the installer for ever.
  const r = spawnSync(file, args, { encoding: 'utf8', windowsHide: true, timeout: 600000, ...opts });
  if (r.status !== 0) {
    const err = new Error(`${path.basename(file)} ${args.join(' ')} failed (${r.status}): ${(r.stderr || r.stdout || r.error || '').toString().trim().slice(0, 600)}`);
    err.stdout = r.stdout; err.stderr = r.stderr; err.status = r.status;
    throw err;
  }
  return r.stdout;
}

/** initdb once; afterwards only the settings below are (re)applied. */
function ensureCluster({ pgBin, pgdata, adminPassword, port, logDir }) {
  const created = !fs.existsSync(path.join(pgdata, 'PG_VERSION'));
  if (created) {
    fs.mkdirSync(pgdata, { recursive: true });
    const pw = path.join(os.tmpdir(), `myshop-pw-${process.pid}-${Date.now()}`);
    fs.writeFileSync(pw, adminPassword, { mode: 0o600 });
    try {
      run(exe(pgBin, 'initdb'), ['-D', pgdata, '-U', ADMIN, `--pwfile=${pw}`, '--auth=scram-sha-256', '--encoding=UTF8', '--locale=C']);
    } finally {
      fs.rmSync(pw, { force: true });
    }
  }
  // 127.0.0.1 only; small memory footprint for a shop PC; logs in %ProgramData%\MyShop\logs.
  const settings = {
    listen_addresses: "'127.0.0.1'", port: String(port), max_connections: '40', shared_buffers: "'128MB'",
    logging_collector: 'on', log_directory: `'${(logDir || path.join(pgdata, 'log')).replace(/\\/g, '/')}'`,
    log_filename: "'postgres-%a.log'", log_truncate_on_rotation: 'on', log_rotation_age: "'1d'",
  };
  const auto = path.join(pgdata, 'postgresql.auto.conf');
  const kept = (fs.existsSync(auto) ? fs.readFileSync(auto, 'utf8') : '').split(/\r?\n/).filter((l) => l && !Object.keys(settings).some((k) => l.startsWith(`${k} `) || l.startsWith(`${k}=`)));
  fs.writeFileSync(auto, [...kept, ...Object.entries(settings).map(([k, v]) => `${k} = ${v}`)].join('\n') + '\n');
  // Only loopback, only password authentication.
  fs.writeFileSync(path.join(pgdata, 'pg_hba.conf'), [
    '# MyShop: loopback only, password (scram-sha-256) only',
    'host    all    all    127.0.0.1/32    scram-sha-256',
    'host    all    all    ::1/128         scram-sha-256',
    '',
  ].join('\n'));
  return { created };
}

function serviceState(name = SERVICE) {
  const r = spawnSync('sc.exe', ['query', name], { encoding: 'utf8', windowsHide: true });
  if (r.status !== 0) return 'MISSING';
  // The state keyword (RUNNING, STOPPED…) is read wherever it is: the label in front of it is translated on a non-English Windows.
  const q = require('./verifyDeps').parseScQuery(r.stdout);
  return q ? q.state : 'UNKNOWN';
}

/** Elevated: register the Windows service (NetworkService account, auto start) and start it. Idempotent. */
function serviceBinaryPath(name = SERVICE) {
  const r = spawnSync('sc.exe', ['qc', name], { encoding: 'utf8', windowsHide: true });
  const q = require('./verifyDeps').parseScQc(r.stdout);
  return q ? q.binary : null;
}

function ensureService({ pgBin, pgdata, name = SERVICE }) {
  // Reinstalled to another folder: the service must run this installation's PostgreSQL.
  const bin = serviceBinaryPath(name);
  if (bin && !bin.toLowerCase().includes(path.join(pgBin, 'pg_ctl.exe').toLowerCase())) removeService({ pgBin, name });
  if (serviceState(name) === 'MISSING') {
    run(exe(pgBin, 'pg_ctl'), ['register', '-N', name, '-U', 'NT AUTHORITY\\NetworkService', '-D', pgdata, '-S', 'auto', '-w']);
    spawnSync('sc.exe', ['description', name, 'MyShop POS database (PostgreSQL 18, this PC only)'], { windowsHide: true });
    spawnSync('sc.exe', ['failure', name, 'reset=', '86400', 'actions=', 'restart/5000/restart/10000/restart/30000'], { windowsHide: true });
  }
  allowInteractiveStart(name);
  allowNetworkServiceControl(name);
  if (serviceState(name) !== 'RUNNING') run('sc.exe', ['start', name]);
  return serviceState(name);
}

/**
 * Interactive users (the cashier's ordinary Windows account) may START the service, so MyShop can start its own
 * database if it was stopped. Nothing else: stop, change and delete stay with administrators and SYSTEM.
 */
function withInteractiveStart(sddl) {
  const iu = /\(A;;([A-Z]*);;;IU\)/;
  const m = sddl.match(iu);
  if (m) return m[1].includes('RP') ? sddl : sddl.replace(iu, `(A;;${m[1]}RP;;;IU)`);
  const s = sddl.indexOf('S:');
  const ace = '(A;;CCLCSWRPLOCRRC;;;IU)';
  return s >= 0 ? sddl.slice(0, s) + ace + sddl.slice(s) : sddl + ace;
}
function allowInteractiveStart(name = SERVICE) {
  const cur = (spawnSync('sc.exe', ['sdshow', name], { encoding: 'utf8', windowsHide: true }).stdout || '').trim();
  if (!cur.startsWith('D:')) return false;
  const next = withInteractiveStart(cur);
  if (next !== cur) run('sc.exe', ['sdset', name, next]);
  return true;
}

/**
 * WP-05-6: NetworkService (the MyShop POS API supervisor) may start, stop and change the start type of the database
 * service, so a counter can switch it off and Simple / a Main computer keep it on. Not delete, change permissions or
 * take ownership (those stay with administrators and SYSTEM).
 */
function withNetworkServiceControl(sddl) {
  const ns = /\(A;;([A-Z]*);;;NS\)/;
  const need = ['CC', 'LC', 'SW', 'RP', 'WP', 'DC', 'LO', 'CR', 'RC'];
  const m = sddl.match(ns);
  if (m) {
    const have = m[1].match(/../g) || []; // two-letter rights, read in pairs (never as substrings)
    const missing = need.filter((r) => !have.includes(r));
    return missing.length ? sddl.replace(ns, `(A;;${m[1]}${missing.join('')};;;NS)`) : sddl;
  }
  const ace = `(A;;${need.join('')};;;NS)`;
  const s = sddl.indexOf('S:');
  return s >= 0 ? sddl.slice(0, s) + ace + sddl.slice(s) : sddl + ace;
}
function allowNetworkServiceControl(name = SERVICE) {
  const cur = (spawnSync('sc.exe', ['sdshow', name], { encoding: 'utf8', windowsHide: true }).stdout || '').trim();
  if (!cur.startsWith('D:')) return false;
  const next = withNetworkServiceControl(cur);
  if (next !== cur) run('sc.exe', ['sdset', name, next]);
  return true;
}

const sleepMs = (ms) => { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); };

/**
 * Processes whose program file lives under `dir` (this installation's own programs; another PostgreSQL installation is never
 * under it). null when Windows could not be asked. `spawn` is injectable (tests).
 */
function processesUnder(dir, { spawn = spawnSync } = {}) {
  const prefix = String(dir).endsWith(path.sep) ? String(dir) : `${dir}${path.sep}`;
  const ps = `$d='${prefix.replace(/'/g, "''")}'; Get-CimInstance Win32_Process | Where-Object { $_.ExecutablePath -and $_.ExecutablePath.StartsWith($d, [System.StringComparison]::OrdinalIgnoreCase) } | ForEach-Object { "$($_.ProcessId)|$($_.ParentProcessId)|$($_.Name)" }`;
  const r = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], { encoding: 'utf8', windowsHide: true, timeout: 60000 });
  if (!r || r.error || r.status !== 0) return null;
  return String(r.stdout || '').split(/\r?\n/).filter(Boolean).map((l) => { const [pid, ppid, ...n] = l.split('|'); return { pid: Number(pid), ppid: Number(ppid), name: n.join('|') }; });
}

/**
 * The order a rollback / uninstall / upgrade needs (1.2.5: a rollback returned -1 and left MyShop listed in Apps; PostgreSQL had
 * been started a moment before): stop the service, WAIT until it is really stopped, WAIT until this installation's database programs
 * have exited (they hold installed files), end any that will not (only ones under this installation's folder), and only then unregister.
 * Everything is reported through `log`. `io` replaces the operating system in tests.
 */
function removeService({ pgBin, name = SERVICE, log = () => {}, io = {} } = {}) {
  const state = io.serviceState || serviceState;
  const spawn = io.spawn || spawnSync;
  const runner = io.run || run;
  const sleep = io.sleep || sleepMs;
  const now = io.now || Date.now;
  const stopMs = io.stopTimeoutMs === undefined ? 90000 : io.stopTimeoutMs;
  const exitMs = io.exitTimeoutMs === undefined ? 45000 : io.exitTimeoutMs;
  const dbDir = path.dirname(pgBin); // the installation pgsql folder (pgBin is its bin subfolder)
  const procs = io.processesUnder || ((d) => processesUnder(d, { spawn }));
  const names = (l) => l.map((p) => `${p.name} (pid ${p.pid})`).join(', ');

  if (state(name) === 'MISSING') { log(`${name} is not registered (already removed)`); return 'MISSING'; }
  spawn('sc.exe', ['stop', name], { windowsHide: true });
  const t0 = now();
  let st = state(name);
  while (st !== 'STOPPED' && st !== 'MISSING' && now() - t0 < stopMs) { sleep(500); st = state(name); }
  log(st === 'STOPPED' || st === 'MISSING' ? `${name} stopped after ${Math.round((now() - t0) / 1000)} s` : `${name} is still ${st} after ${Math.round(stopMs / 1000)} s`);

  let left = procs(dbDir);
  const t1 = now();
  while (left && left.length && now() - t1 < exitMs) { sleep(1000); left = procs(dbDir); }
  if (left === null) log('could not check whether database programs are still running');
  else if (!left.length) log('no database program of this installation is running any more');
  else {
    log(`database programs still running after ${Math.round(exitMs / 1000)} s: ${names(left)}; ending them (they belong to this installation)`);
    for (const p of left) spawn('taskkill.exe', ['/PID', String(p.pid), '/T', '/F'], { windowsHide: true });
    sleep(2000);
    const again = procs(dbDir);
    log(again && again.length ? `STILL RUNNING after ending them: ${names(again)}` : 'ended');
  }
  runner(exe(pgBin, 'pg_ctl'), ['unregister', '-N', name]);
  return state(name);
}

/** Every process: [{ pid, ppid, name, path }] (one query), or null when Windows could not be asked. `spawn` is injectable (tests). */
function processTable({ spawn = spawnSync } = {}) {
  const ps = '$p = Get-CimInstance Win32_Process; $p | ForEach-Object { "$($_.ProcessId)|$($_.ParentProcessId)|$($_.Name)|$($_.ExecutablePath)" }';
  const r = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], { encoding: 'utf8', windowsHide: true, timeout: 60000 });
  if (!r || r.error || r.status !== 0) return null;
  const rows = String(r.stdout || '').split(/\r?\n/).filter(Boolean).map((l) => { const [pid, ppid, name, ...rest] = l.split('|'); return { pid: Number(pid), ppid: Number(ppid), name, path: rest.join('|') }; });
  return rows.length > 5 ? rows : null; // a near-empty answer is "could not read", not "nothing runs"
}

/**
 * The processes a cleanup must NEVER end: the running process itself, every ANCESTOR (parent, grandparent, ... — the installer or uninstaller that
 * started this command and is waiting for it, wherever it lives and whatever it is called) and everything it started. Built from the real process
 * table. 1.2.6/1.2.7: the cleanup ended "Uninstall MyShop POS.exe" (the parent, running from the installation folder during a rollback) and, with
 * taskkill /T, itself; the uninstaller then reported 1 and the rollback had to fall back to deleting files.
 */
function protectedPids(table, selfPid = process.pid) {
  const byPid = new Map(table.map((p) => [p.pid, p]));
  const keep = new Set([selfPid]);
  for (let cur = byPid.get(selfPid), guard = 0; cur && cur.ppid && !keep.has(cur.ppid) && guard < 64; guard += 1) { keep.add(cur.ppid); cur = byPid.get(cur.ppid); }
  const children = new Map();
  for (const p of table) { if (!children.has(p.ppid)) children.set(p.ppid, []); children.get(p.ppid).push(p.pid); }
  const queue = [selfPid];
  while (queue.length) for (const c of children.get(queue.shift()) || []) if (!keep.has(c)) { keep.add(c); queue.push(c); }
  return keep;
}

/**
 * Ends programs of THIS installation (their file is under `dir`) that would keep installed files locked — except this process, its ancestors and
 * its descendants (see protectedPids). Returns what it ended, or null when Windows could not be asked.
 */
function endProcessesUnder(dir, { exceptPid = process.pid, log = () => {}, io = {} } = {}) {
  const spawn = io.spawn || spawnSync;
  const table = (io.processTable || (() => processTable({ spawn })))();
  if (table === null || table === undefined) { log('could not check for programs that keep installed files in use'); return null; }
  const prefix = (String(dir).endsWith(path.sep) ? String(dir) : `${dir}${path.sep}`).toLowerCase();
  const keep = protectedPids(table, exceptPid);
  const spared = table.filter((p) => p.path && p.path.toLowerCase().startsWith(prefix) && keep.has(p.pid));
  const others = table.filter((p) => p.path && p.path.toLowerCase().startsWith(prefix) && !keep.has(p.pid));
  if (spared.length) log(`programs of this installation that are running THIS cleanup (spared): ${spared.map((p) => `${p.name} (pid ${p.pid})`).join(', ')}`);
  if (!others.length) { log('no other program keeps installed files in use'); return []; }
  log(`programs keeping installed files in use: ${others.map((p) => `${p.name} (pid ${p.pid})`).join(', ')}; ending them`);
  for (const p of others) spawn('taskkill.exe', ['/PID', String(p.pid), '/T', '/F'], { windowsHide: true });
  return others;
}

/** Development / tests: start the cluster as the current user (no service, no elevation). */
function startUserMode({ pgBin, pgdata, logDir }) {
  const status = spawnSync(exe(pgBin, 'pg_ctl'), ['status', '-D', pgdata], { encoding: 'utf8', windowsHide: true });
  if (status.status === 0) return 'RUNNING';
  fs.mkdirSync(logDir, { recursive: true });
  // No pipes: the postmaster inherits pg_ctl's handles, and spawnSync would wait for them to close (forever).
  const r = spawnSync(exe(pgBin, 'pg_ctl'), ['start', '-D', pgdata, '-w', '-t', '60', '-l', path.join(logDir, 'postgres-start.log')], { stdio: 'ignore', windowsHide: true });
  if (r.status !== 0) throw new Error(`pg_ctl start failed (${r.status}); see ${path.join(logDir, 'postgres-start.log')}`);
  return 'RUNNING';
}
function stopUserMode({ pgBin, pgdata }) {
  spawnSync(exe(pgBin, 'pg_ctl'), ['stop', '-D', pgdata, '-m', 'fast', '-w'], { windowsHide: true });
}

// 120 s: the very first start of a new cluster on a slow disk (or behind antivirus) can take longer than a minute.
async function waitReady({ pgBin, port, timeoutMs = 120000, io = {} }) {
  const spawn = io.spawn || spawnSync;
  const now = io.now || Date.now;
  const pause = io.sleepAsync || ((ms) => new Promise((res) => setTimeout(res, ms)));
  const until = now() + timeoutMs;
  for (;;) {
    const r = spawn(exe(pgBin, 'pg_isready'), ['-h', '127.0.0.1', '-p', String(port), '-t', '2'], { encoding: 'utf8', windowsHide: true });
    if (r.status === 0) return true;
    if (now() > until) return false;
    await pause(1000);
  }
}

/** The app role and database; the app role's password is set from config/.env (idempotent). */
function ensureDatabase({ pgBin, port, adminPassword, appPassword }) {
  const env = { ...process.env, PGPASSWORD: adminPassword };
  const q = (sql, db = 'postgres') => run(exe(pgBin, 'psql'), ['-h', '127.0.0.1', '-p', String(port), '-U', ADMIN, '-d', db, '-tAX', '-v', 'ON_ERROR_STOP=1', '-c', sql], { env }).trim();
  const lit = (s) => `'${String(s).replace(/'/g, "''")}'`;
  if (!q(`SELECT 1 FROM pg_roles WHERE rolname = ${lit(APP_ROLE)}`)) q(`CREATE ROLE ${APP_ROLE} LOGIN PASSWORD ${lit(appPassword)}`);
  else q(`ALTER ROLE ${APP_ROLE} LOGIN PASSWORD ${lit(appPassword)}`);
  if (!q(`SELECT 1 FROM pg_database WHERE datname = ${lit(DB)}`)) q(`CREATE DATABASE ${DB} OWNER ${APP_ROLE} ENCODING 'UTF8' TEMPLATE template0`);
  q(`REVOKE ALL ON DATABASE ${DB} FROM PUBLIC`);
  return { database: DB, role: APP_ROLE };
}

const databaseUrl = ({ port, appPassword }) => `postgres://${APP_ROLE}:${encodeURIComponent(appPassword)}@127.0.0.1:${port}/${DB}`;

module.exports = { withInteractiveStart, allowInteractiveStart, withNetworkServiceControl, allowNetworkServiceControl, serviceBinaryPath, SERVICE, ADMIN, APP_ROLE, DB, portFree, choosePort, ensureCluster, serviceState, ensureService, removeService, processesUnder, processTable, protectedPids, endProcessesUnder, startUserMode, stopUserMode, waitReady, ensureDatabase, databaseUrl, run };
