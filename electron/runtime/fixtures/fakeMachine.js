// A simulated Windows PC for the Verify Installation tests and for the sample reports: a healthy installed MyShop
// (service, task, firewall, ports, processes, API, database, backups) that a test changes one fact at a time.
'use strict';
const assert = require('node:assert/strict');
const path = require('path');
const { runtimePaths } = require('../paths');
const { SNAPSHOT_QUERIES, SHOP_NAME_QUERY } = require('../verify');

const INSTALL = 'C:\\Program Files\\MyShop POS';
const paths = {
  ...runtimePaths({ isPackaged: true, resourcesPath: `${INSTALL}\\resources`, appPath: '', env: { ProgramData: 'C:\\ProgramData' } }),
  exeDir: INSTALL,
  exeName: 'MyShop POS.exe',
};
const VERSION = '1.2.4';
const SECRET = 'S3cr3t-Pa55w0rd-DO-NOT-LEAK'; // secret-scan: allow (canary: the tests prove it never reaches a report)
const JWT = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcdefghijklmnopqrstuvwxyz'; // secret-scan: allow (canary)

const norm = (p) => path.normalize(p).toLowerCase();
const API_PID = 4100; const SUP_PID = 4000; const PG_PID = 3900;

/** A healthy installed PC; tests change one thing and run the verifier. */
function makeMachine() {
  const m = {
    admin: true,
    crashes: [], // Application Error events for the bundled postgres.exe (null = Windows could not be asked)
    existing: new Set(),
    denied: new Set(),
    json: {},
    text: {},
    env: { JWT_SECRET: SECRET, PG_ADMIN_PASSWORD: SECRET, DB_APP_PASSWORD: SECRET },
    dirs: {},
    sc: { query: { state: 'RUNNING' }, qc: { startType: '2   AUTO_START', account: 'NT AUTHORITY\\NetworkService', binary: `"${paths.pgBin}\\pg_ctl.exe" runservice -N "MyShopPostgres" -D "${paths.pgdata}" -w` }, qfailure: 'RESET_PERIOD : 86400\nFAILURE_ACTIONS : RESTART -- Delay = 5000 milliseconds.' },
    task: { query: { state: 'Running' }, xml: `<Task><Principals><Principal><UserId>S-1-5-20</UserId></Principal></Principals><Triggers><BootTrigger/></Triggers><Settings><RestartOnFailure><Count>999</Count></RestartOnFailure><ExecutionTimeLimit>PT0S</ExecutionTimeLimit></Settings><Actions><Exec><Command>${paths.nodeExe}</Command><Arguments>"supervisor.js"</Arguments></Exec></Actions></Task>` },
    firewall: { enabled: 'True', direction: 'Inbound', action: 'Allow', profile: 'Private', protocol: 'TCP', localPort: '3001', program: paths.nodeExe },
    sysOk: true,
    listeners: { 5433: [{ pid: PG_PID, address: '127.0.0.1' }], 3001: [{ pid: API_PID, address: '127.0.0.1' }] },
    established: [],
    procs: [
      { pid: PG_PID, ppid: 1, name: 'postgres.exe', path: `${paths.pgBin}\\postgres.exe`, cmd: 'postgres', startedMs: 1000 },
      { pid: SUP_PID, ppid: 1, name: 'node.exe', path: paths.nodeExe, cmd: `"${paths.nodeExe}" "${INSTALL}\\resources\\app.asar.unpacked\\electron\\runtime\\supervisor.js" --app-version ${VERSION}`, startedMs: 2000 },
      { pid: API_PID, ppid: SUP_PID, name: 'node.exe', path: paths.nodeExe, cmd: `"${paths.nodeExe}" ${INSTALL}\\resources\\server\\dist\\api\\index.js`, startedMs: 2500 },
    ],
    http: {},
    pgReady: true,
    toolCode: 0,
    writeProbeError: null,
    free: 50 * 1024 ** 3,
    migrationsShipped: ['001-consolidated-schema.sql', '111-opening-cash.sql', '111-opening-cash.sqlite.sql'],
    migrationsApplied: ['001-consolidated-schema.sql', '111-opening-cash.sql'],
    snap: { products: 3, stockUnits: 30, sales: 12, salesTotal: 4500, customers: 5, khataEntries: 2, debitTotal: 9000, creditTotal: 9000, shop: 'Test Shop' },
    snapThrows: new Set(),
    now: Date.parse('2026-10-13T10:00:00Z'),
    bootId: 1000,
    bootTimeMs: Date.parse('2026-10-13T09:00:00Z'),
    throwIn: null,
  };
  const need = [paths.serverMain, `${paths.clientDist}\\index.html`, paths.nodeExe, `${INSTALL}\\MyShop POS.exe`, ...['initdb', 'pg_ctl', 'postgres', 'psql', 'pg_isready', 'pg_dump', 'pg_restore'].map((n) => `${paths.pgBin}\\${n}.exe`), `${paths.pgdata}\\PG_VERSION`, paths.logs, paths.backups, paths.uploads, paths.envFile, 'C:\\Windows\\System32\\vcruntime140.dll', 'C:\\Windows\\System32\\vcruntime140_1.dll', 'C:\\Windows\\System32\\msvcp140.dll'];
  need.forEach((p) => m.existing.add(norm(p)));
  m.json[norm(paths.runtimeJson)] = { pgPort: 5433, dbName: 'myshop_local', serviceMode: 'service', deviceId: 'dev-1', appVersion: VERSION, mode: 'simple', edition: 'simple' };
  m.existing.add(norm(paths.runtimeJson));
  m.dirs[norm(`${paths.serverDir}\\migrations`)] = m.migrationsShipped;
  m.dirs[norm(paths.backups)] = [];
  m.text[norm(`${paths.logs}\\server.log`)] = '2026-10-13T05:38:45.000Z MyShop service started\r\n';
  m.text[norm(`${paths.logs}\\supervisor.log`)] = '2026-10-13T05:38:27.123Z [supervisor] API started for mode simple on 127.0.0.1:3001\r\n';
  m.http['GET /api/health'] = { status: 200, json: { status: 'healthy', database: 'connected', edition: 'simple', mode: 'simple', appVersion: VERSION } };
  m.http['GET /api/setup/status'] = { status: 200, json: { provisioned: true, edition: 'simple', mode: 'simple', shopName: 'Test Shop' } };
  return m;
}

function depsOf(m) {
  const guard = (name) => { if (m.throwIn === name) throw new Error(`simulated crash in ${name}`); };
  const sysGuard = () => { if (!m.sysOk) throw Object.assign(new Error('Windows information could not be collected'), { code: 'SYS_UNAVAILABLE' }); };
  return {
    platform: { now: () => m.now, sleep: async () => {}, prepare: async () => {}, systemOk: () => m.sysOk, windir: () => 'C:\\Windows', isAdmin: () => m.admin, bootTimeMs: () => m.bootTimeMs, bootId: () => m.bootId, machine: () => ({ 'Computer name': 'TESTPC', Windows: 'Windows 11 (simulated)' }) },
    fs: {
      exists: (p) => m.existing.has(norm(p)),
      probe: (p) => (m.denied.has(norm(p)) ? 'denied' : m.existing.has(norm(p)) ? 'ok' : 'missing'),
      readJson: (p) => m.json[norm(p)] || null,
      readText: (p) => (m.text[norm(p)] === undefined ? null : m.text[norm(p)]),
      readEnv: () => (m.admin ? m.env : null),
      listDir: (p) => m.dirs[norm(p)] || [],
      mtime: () => 1,
      freeBytes: () => m.free,
      writeProbe: () => { if (m.writeProbeError) throw new Error(m.writeProbeError); },
    },
    sc: { query: () => { guard('sc'); return m.sc.query; }, qc: () => { guard('sc'); return m.sc.qc; }, qfailure: () => m.sc.qfailure },
    // The Windows-wide query (task, firewall, process list) can be "unavailable" as a whole, like PowerShell being blocked.
    task: { query: () => { sysGuard(); return m.task.query; }, xml: () => { sysGuard(); return m.task.xml; } },
    firewall: { rule: () => { sysGuard(); return m.firewall; } },
    net: { listeners: (port) => m.listeners[port] || [], established: () => m.established },
    pgCrash: { recent: async () => m.crashes },
    proc: { list: () => { guard('proc'); sysGuard(); return m.procs; } },
    http: { get: async (port, p, { method = 'GET', host } = {}) => { guard('http'); const k = host ? `${method} http://${host}${p}` : `${method} ${p}`; if (m.http[k] === null) return null; return m.http[k] || { status: 404, json: { error: 'Not found' } }; } },
    pg: { isReady: () => m.pgReady, toolVersion: () => ({ code: m.toolCode, out: 'pg 18.6' }) },
    db: {
      query: async (rt, secrets, sql) => {
        assert.ok(secrets && secrets.DB_APP_PASSWORD, 'the database is only queried with the secrets in memory');
        if (/schema_migrations/.test(sql)) return m.migrationsApplied.map((n) => [n]);
        const key = Object.keys(SNAPSHOT_QUERIES).find((k) => SNAPSHOT_QUERIES[k] === sql);
        if (key) { if (m.snapThrows.has(key)) throw new Error(`relation for ${key} does not exist`); return [[String(m.snap[key])]]; }
        if (sql === SHOP_NAME_QUERY) { if (m.snapThrows.has('shop')) throw new Error('tenants missing'); return [[m.snap.shop]]; }
        throw new Error(`unexpected query in the simulated database: ${sql}`);
      },
    },
  };
}


module.exports = { INSTALL, paths, VERSION, SECRET, JWT, norm, API_PID, SUP_PID, PG_PID, makeMachine, depsOf };
