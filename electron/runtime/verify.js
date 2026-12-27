// Simple release verification ("Verify Installation"): ONE run checks everything a person used to check by hand —
// files, runtime configuration, the MyShop-managed PostgreSQL, the API, port 3001, the Windows service and task, the
// firewall, backups, the edition boundary — and returns PASS / PASS WITH ISSUES / FAIL with plain-language results.
//
// Design rules (physical gate, 2026-10-12: the old kit crashed when runtime.json was missing):
//   - every check is guarded: an unexpected error becomes a FAIL for that check, never a crash;
//   - a check that needs another check's result is SKIPPED ("Skipped - runtime configuration unavailable"), never run
//     with an empty value;
//   - all access to the machine goes through `deps` (services, tasks, ports, processes, HTTP, database), so the whole
//     thing is tested without a real PC, and a probe that throws is just a failed check;
//   - the verifier only reads. The one write is a small temporary file in the backups folder (removed at once) to prove
//     that the folder is writable; existing backups are never opened for writing.
// This module has no Electron dependency and no secrets in its results (the database password is used in memory only).
'use strict';
const path = require('path');

const PASS = 'PASS';
const WARN = 'WARN';
const FAIL = 'FAIL';
const SKIPPED = 'SKIPPED';
const INFO = 'INFO';

const SERVICE = 'MyShopPostgres';
const TASK = 'MyShop POS API';
const FIREWALL_RULE = 'MyShop POS (Network Main PC)';
const APP_ROLE = 'myshop_app';
const DB = 'myshop_local';
const API_PORT_DEFAULT = 3001;

const VERDICT = { PASS: 'MYSHOP INSTALLATION: PASS', WARN: 'MYSHOP INSTALLATION: PASS WITH ISSUES', FAIL: 'MYSHOP INSTALLATION: FAIL' };

/** The routes that must NOT exist in Simple / Network (same list as server/api/app.edition.test.ts). */
const CLOUD_ONLY_PATHS = [
  ['GET', '/api/mobile/shop/demo', 'Mobile ordering'],
  ['GET', '/api/rider/me', 'Rider management'],
  ['POST', '/api/platform/auth/login', 'Platform administration'],
  ['GET', '/api/shop/order-center', 'Order centre'],
  ['GET', '/api/shop/mobile-orders', 'Mobile app orders'],
  ['GET', '/api/shop/voice-orders', 'Voice orders (Cloud flow)'],
  ['GET', '/api/shop/forecast', 'Cloud forecasting'],
  ['GET', '/api/shop/customer-feedback', 'Customer feedback (Cloud)'],
  ['GET', '/api/auth/organizations', 'Choosing an organisation / tenant'],
];

const REQUIRED_FILES = (paths) => [
  ['MyShop program', path.join(paths.exeDir || '', paths.exeName || 'MyShop POS.exe')],
  ['MyShop service files', paths.serverMain],
  ['MyShop screens', path.join(paths.clientDist, 'index.html')],
  ['Bundled Node runtime', paths.nodeExe],
  ...['initdb', 'pg_ctl', 'postgres', 'psql', 'pg_isready', 'pg_dump', 'pg_restore'].map((n) => [`Bundled database tool (${n})`, path.join(paths.pgBin, `${n}.exe`)]),
];

const lower = (s) => String(s || '').toLowerCase();
const NEEDS_ADMIN = 'Run "Verify Installation" and allow the Windows permission prompt.';
const isAdmin = (deps) => { try { return !!deps.platform.isAdmin(); } catch { return false; } };
/** A Network counter keeps no shop data and runs no database or API of its own (WP-05-6). */
const isCounter = (s) => !!(s && s.runtime && s.runtime.mode === 'network-terminal');
const notCounter = (s) => !isCounter(s);
const sameFile = (a, b) => lower(path.normalize(String(a || ''))) === lower(path.normalize(String(b || '')));
const inside = (child, parent) => lower(path.normalize(String(child || ''))).startsWith(lower(path.normalize(String(parent || ''))) + path.sep);
const pad = (n) => String(n).padStart(2, '0');

function apiPortOf(runtime) {
  const p = parseInt(runtime && runtime.apiPort, 10);
  return Number.isFinite(p) && p > 0 ? p : API_PORT_DEFAULT;
}

/** Splits the command line of a node.exe process so the API and the supervisor can be told apart. */
const isApiProcess = (p, paths) => sameFile(p.path, paths.nodeExe) && /dist[\\/]api[\\/]index\.js/i.test(p.cmd || '');
const isSupervisorProcess = (p, paths) => sameFile(p.path, paths.nodeExe) && /supervisor\.js/i.test(p.cmd || '');

// ---- the checks ------------------------------------------------------------------------------------------------------
// Each: { id, group, title, requires?, run(ctx) -> { status, summary, detail?, hint? } }.
// `summary` is for the owner (plain words); `detail` is for "View technical details".
const ok = (summary, detail) => ({ status: PASS, summary, detail });
const warn = (summary, detail, hint) => ({ status: WARN, summary, detail, hint });
const fail = (summary, detail, hint) => ({ status: FAIL, summary, detail, hint });
const info = (summary, detail) => ({ status: INFO, summary, detail });

const CHECKS = [
  {
    id: 'files', group: 'Installation', title: 'Program files',
    async run({ paths, deps }) {
      const missing = REQUIRED_FILES(paths).filter(([, f]) => !deps.fs.exists(f));
      if (missing.length) return fail('Some MyShop program files are missing.', missing.map(([n, f]) => `${n}: ${f}`).join('\n'), 'Run the MyShop installer again. Your shop data is kept.');
      return ok('All MyShop program files are in place.', `Install folder: ${paths.exeDir}`);
    },
  },
  {
    id: 'runtime', group: 'Installation', title: 'Runtime configuration', label: 'runtime configuration',
    async run({ paths, deps, state }) {
      const rt = deps.fs.readJson(paths.runtimeJson);
      if (!rt) return fail('Database setup did not complete. MyShop cannot start.', `Missing or unreadable: ${paths.runtimeJson}`, 'Run the MyShop installer again, or open MyShop and choose Repair installation.');
      const port = Number(rt.pgPort);
      const problems = [];
      if (!Number.isInteger(port) || port < 1024 || port > 65535) problems.push(`database port is not valid (${rt.pgPort})`);
      if (rt.dbName !== DB) problems.push(`database name is "${rt.dbName}", expected "${DB}"`);
      if (!['service', 'user'].includes(rt.serviceMode)) problems.push(`service mode is "${rt.serviceMode}"`);
      if (!rt.deviceId) problems.push('this PC has no device identity');
      if (problems.length) return fail('The MyShop setup information on this PC is incomplete.', problems.join('\n'), 'Open MyShop and choose Repair installation.');
      state.runtime = rt;
      return ok(`MyShop is set up on this PC${rt.mode ? ` (${rt.mode})` : ' (use not chosen yet: the first start asks)'}.`, `database port ${port}, serviceMode ${rt.serviceMode}, version ${rt.appVersion || '?'}`);
    },
  },
  {
    // Binary evidence (PE import tables of the bundled PostgreSQL 18.6): initdb, pg_ctl, postgres, psql, pg_dump and libpq
    // import VCRUNTIME140.dll, and initdb/postgres load the ICU libraries, which need MSVCP140.dll and VCRUNTIME140_1.dll.
    // The package supplies none of the three. Without them the database cannot be created (initdb exits 0xC0000135), so
    // say so before anything else is blamed. Microsoft's supported source is the Redistributable, not loose DLLs.
    id: 'winComponents', group: 'Installation', title: 'Windows components', requires: ['files'], applies: (s) => !isCounter(s),
    async run({ paths, deps }) {
      const win = (deps.platform.windir && deps.platform.windir()) || 'C:\\Windows';
      const need = ['vcruntime140.dll', 'vcruntime140_1.dll', 'msvcp140.dll'];
      const where = (f) => [path.join(win, 'System32', f), path.join(paths.pgBin, f)].find((p) => deps.fs.exists(p));
      const missing = need.filter((f) => !where(f));
      if (!missing.length) return ok('The Microsoft Visual C++ runtime that the database needs is present.', need.map((f) => where(f)).join('\n'));
      return fail('A Windows component that the MyShop database needs is missing on this PC.', `Not found in ${path.join(win, 'System32')} or next to the bundled database tools: ${missing.join(', ')}`, 'Install "Microsoft Visual C++ Redistributable 2015-2022 (x64)" from Microsoft, then run the MyShop installer again.');
    },
  },
  {
    id: 'secrets', group: 'Installation', title: 'Settings and secrets', requires: ['runtime'],
    async run({ paths, deps, state }) {
      if (!deps.fs.exists(paths.envFile)) return fail('MyShop\'s private settings file is missing.', `Missing: ${paths.envFile}`, 'Open MyShop and choose Repair installation.');
      const env = deps.fs.readEnv(paths.envFile);
      if (env === null) return warn('Not checked: only an administrator can read MyShop\'s private settings.', 'config\\.env exists but this Windows user cannot read it (by design).', NEEDS_ADMIN);
      const missing = ['JWT_SECRET', 'PG_ADMIN_PASSWORD', 'DB_APP_PASSWORD'].filter((k) => !env[k]);
      if (missing.length) return fail('MyShop\'s private settings are incomplete.', `Missing keys: ${missing.join(', ')} (values are never shown)`, 'Open MyShop and choose Repair installation.');
      state.secrets = env;
      return ok('Private settings are in place.', 'JWT_SECRET, PG_ADMIN_PASSWORD, DB_APP_PASSWORD present (values hidden)');
    },
  },
  {
    id: 'folders', group: 'Installation', title: 'Data folders', label: 'data folders', requires: ['runtime'],
    async run({ paths, deps }) {
      const need = [['database files', path.join(paths.pgdata, 'PG_VERSION')], ['logs', paths.logs], ['backups', paths.backups], ['uploads', paths.uploads]];
      // 'denied' = the folder exists but this Windows user may not look inside it (pgdata and backups, by design).
      const probe = (p) => (deps.fs.probe ? deps.fs.probe(p) : deps.fs.exists(p) ? 'ok' : 'missing');
      const states = need.map(([n, p]) => [n, p, probe(p)]);
      const missing = states.filter(([, , s]) => s === 'missing');
      if (missing.length) return fail('Some MyShop data folders are missing.', missing.map(([n, p]) => `${n}: ${p}`).join('\n'), 'Open MyShop and choose Repair installation.');
      const denied = states.filter(([, , s]) => s === 'denied');
      if (denied.length) return warn('Not checked: only an administrator can look inside MyShop\'s protected data folders.', denied.map(([n, p]) => `${n}: ${p} (access denied)`).join('\n'), NEEDS_ADMIN);
      return ok('Shop data folders are in place.', `Data folder: ${paths.dataRoot}`);
    },
  },
  {
    id: 'dbService', applies: notCounter, group: 'Local database', title: 'Database service', requires: ['runtime'],
    async run({ paths, deps, state }) {
      if (state.runtime.serviceMode === 'user') return info('Development data folder (no Windows service).', 'serviceMode is "user"');
      const qc = deps.sc.qc(SERVICE);
      if (!qc) return fail('The MyShop database service is not installed.', `Windows service ${SERVICE} was not found.`, 'Run the MyShop installer again.');
      const problems = [];
      if (!/AUTO_START/i.test(qc.startType || '')) problems.push(`start type is "${qc.startType}", expected automatic`);
      if (!/NETWORK\s*SERVICE/i.test(qc.account || '')) problems.push(`runs as "${qc.account}", expected NT AUTHORITY\\NetworkService`);
      if (!lower(qc.binary).includes(lower(path.join(paths.pgBin, 'pg_ctl.exe')))) problems.push(`it starts another program than this installation's database (${qc.binary})`);
      const running = deps.sc.query(SERVICE);
      if (!running || running.state !== 'RUNNING') problems.push(`it is ${running ? running.state : 'not running'}`);
      const failure = deps.sc.qfailure(SERVICE) || '';
      if (!/RESTART/i.test(failure)) problems.push('it does not restart itself after a failure');
      if (problems.length) return fail('The local database is not running correctly.', problems.join('\n'), 'Open MyShop and choose Repair installation.');
      return ok('The local database service is running.', `${SERVICE}: automatic start, NetworkService, restarts after failure`);
    },
  },
  {
    // A crash of the bundled postgres.exe is its own signal (physical gate 2026-10-13: ucrtbase.dll, 0xc0000409). It is reported
    // here whether or not the database happens to be running again, and never treated as a permissions problem.
    id: 'dbCrash', applies: notCounter, group: 'Local database', title: 'Database program stability', label: 'database program', requires: ['runtime'],
    async run({ deps }) {
      if (!deps.pgCrash) return info('Windows crash history was not checked.', 'no crash probe on this machine');
      const crashes = await deps.pgCrash.recent(24);
      if (crashes === null || crashes === undefined) return info('Windows crash history could not be read.', 'Application Error events for the bundled postgres.exe could not be queried');
      if (!crashes.length) return ok('The database program has not crashed.', 'no Application Error events for the bundled postgres.exe in the last 24 hours');
      const lines = crashes.slice(0, 5).map((c) => `${c.time}: crashed in ${c.module || 'unknown module'}, exception code ${c.exception || '?'}${c.offset ? `, offset ${String(c.offset).replace(/^0x0+(?=[0-9a-f])/i, '0x')}` : ''}`);
      return warn(`The database program crashed ${crashes.length} time(s) in the last 24 hours.`, lines.join('\n'), 'Send this report to support. Do not change anything yourself.');
    },
  },
  {
    id: 'dbPort', applies: notCounter, group: 'Local database', title: 'Database port', label: 'database port', requires: ['runtime'],
    async run({ paths, deps, state }) {
      const port = Number(state.runtime.pgPort);
      const ls = deps.net.listeners(port);
      if (!ls.length) return fail(`The database is not listening on port ${port}.`, `Nothing is listening on ${port}.`, 'Open MyShop and choose Repair installation.');
      const open = ls.filter((l) => !/^127\.0\.0\.1$|^::1$/.test(l.address));
      if (open.length) return fail('The database is reachable from other computers.', `Listening on ${open.map((l) => l.address).join(', ')}:${port}; it must be local only (127.0.0.1).`, 'Open MyShop and choose Repair installation.');
      const procs = deps.proc.list();
      const owner = procs.find((p) => p.pid === ls[0].pid);
      // Never assume "it must be MyShop's": a listener whose owner cannot be identified is "not checked", not a PASS.
      if (!owner || (!owner.path && !isAdmin(deps))) return warn(`The database listens on this PC only (port ${port}); who owns the port could not be checked${isAdmin(deps) ? '' : ' without an administrator'}.`, `127.0.0.1:${port}, pid ${ls[0].pid} (${owner ? 'path hidden from this Windows user' : 'process not found'})`, NEEDS_ADMIN);
      if (!inside(owner.path, paths.pgBin)) return fail(`Port ${port} is used by a different PostgreSQL, not MyShop's.`, `${owner.name} (${owner.path}), pid ${owner.pid}`, 'MyShop did not touch it. Run the MyShop installer again so MyShop can choose a free port.');
      return ok(`The database listens on this PC only (port ${port}).`, `127.0.0.1:${port}, pid ${ls[0].pid}${owner ? ` ${owner.name}` : ''}`);
    },
  },
  {
    id: 'dbReady', applies: notCounter, group: 'Local database', title: 'Database answers', label: 'database', requires: ['dbPort'],
    async run({ deps, state }) {
      const port = Number(state.runtime.pgPort);
      if (!deps.pg.isReady(port)) return fail('The database is running but not answering.', `pg_isready on 127.0.0.1:${port} failed.`, 'Wait a minute and verify again; if it persists, open MyShop and choose Repair installation.');
      return ok('The database answers.', `pg_isready 127.0.0.1:${port} ok`);
    },
  },
  {
    id: 'migrations', applies: notCounter, group: 'Local database', title: 'Database is up to date', requires: ['dbReady'],
    async run({ paths, deps, state }) {
      if (!state.secrets) return warn('Not checked: needs an administrator.', 'The database password is only readable by administrators.', NEEDS_ADMIN);
      const shipped = deps.fs.listDir(path.join(paths.serverDir, 'migrations')).filter((f) => /\.sql$/.test(f) && !/\.sqlite\.sql$/.test(f));
      const applied = await deps.db.query(state.runtime, state.secrets, 'SELECT name FROM schema_migrations');
      const have = new Set(applied.map((r) => r[0]));
      // The standalone runner explicitly excludes these two platform jobs.
      // Unknown and Cloud runtimes retain the full shipped-file check.
      const {mode, edition} = state.runtime;
      const local = (mode==='simple' && (!edition || edition==='simple' || edition==='standalone')) ||
        (mode==='network-main' && (!edition || edition==='network' || edition==='standalone'));
      const required = shipped.filter(f=>!local || !['089-tenant-isolation.sql','090-platform-company.sql'].includes(f));
      const missing = required.filter((f) => !have.has(f));
      if (!required.length) return warn('Could not read the list of database updates shipped with MyShop.', `No migrations found in ${path.join(paths.serverDir, 'migrations')}`);
      if (missing.length) return fail('The database has not finished updating.', `Missing: ${missing.join(', ')}`, 'Start MyShop once and verify again; if it persists, contact support with this report.');
      return ok('The database is up to date.', `${required.length} applicable updates, all applied`);
    },
  },
  {
    id: 'apiTask', applies: notCounter, group: 'Windows integration', title: 'MyShop service (starts with Windows)', requires: ['runtime'],
    async run({ paths, deps }) {
      const t = deps.task.query(TASK);
      if (t && t.denied) return warn('Not checked: only an administrator can see the MyShop service task.', 'schtasks answered "access denied"', NEEDS_ADMIN);
      if (!t) return fail('The MyShop service is not installed.', `The scheduled task "${TASK}" was not found.`, 'Run the MyShop installer again.');
      const xml = deps.task.xml(TASK) || '';
      const problems = [];
      if (/disabled/i.test(t.state) || /<Enabled>\s*false\s*<\/Enabled>/i.test(xml)) problems.push('it is disabled');
      if (!/S-1-5-20|NETWORK\s*SERVICE/i.test(xml)) problems.push('it does not run as NetworkService');
      if (!/<BootTrigger[\s>/]/i.test(xml)) problems.push('it does not start at boot');
      if (!lower(xml).includes(lower(paths.nodeExe).replace(/&/g, '&amp;'))) problems.push('it starts a different program than this installation\'s');
      if (!/<RestartOnFailure>/i.test(xml)) problems.push('it does not restart after a failure');
      if (!/<ExecutionTimeLimit>PT0S</i.test(xml)) problems.push('it has a time limit');
      if (problems.length) return fail('The MyShop service is not set up correctly.', problems.join('\n'), 'Open MyShop and choose Repair installation.');
      return ok('The MyShop service starts with Windows and restarts itself if it stops.', `task "${TASK}": ${t.state}, NetworkService, at boot, restart on failure`);
    },
  },
  {
    id: 'firewall', applies: notCounter, group: 'Windows integration', title: 'Network firewall rule', requires: ['runtime'],
    async run({ paths, deps, state }) {
      // A structured rule { enabled, direction, action, profile, protocol, localPort, program } from Windows' own firewall API.
      const rule = deps.firewall.rule(FIREWALL_RULE);
      const mainPc = state.runtime.mode === 'network-main';
      if (rule && rule.denied) return warn('Not checked: only an administrator can read the firewall rule.', 'the firewall answered "access denied"', NEEDS_ADMIN);
      // Only a Network Main computer needs this rule (counters connect through it). Simple listens on this PC only, so a missing
      // or odd rule there is a note, never something the owner must act on.
      if (!rule) return mainPc ? fail('The firewall rule for this Main computer is missing: counters cannot connect.', `Rule "${FIREWALL_RULE}" not found.`, 'Open MyShop and choose Repair installation.') : info('There is no network firewall rule, and none is needed: this PC is not a Network Main computer.', `Rule "${FIREWALL_RULE}" not found.`);
      const problems = [];
      if (String(rule.enabled).toLowerCase() !== 'true') problems.push('it is switched off');
      if (String(rule.direction).toLowerCase() !== 'inbound') problems.push('it is not an incoming-connections rule');
      if (String(rule.action).toLowerCase() !== 'allow') problems.push('it blocks instead of allowing');
      if (String(rule.protocol).toUpperCase() !== 'TCP' || String(rule.localPort) !== '3001') problems.push('it is not for TCP port 3001');
      const profile = String(rule.profile).toLowerCase();
      if (!/private/.test(profile) || /public|domain|any/.test(profile)) problems.push('it is not limited to private networks');
      if (!sameFile(rule.program, paths.nodeExe)) problems.push('it is not limited to the MyShop program');
      if (problems.length) return (mainPc ? fail : warn)('The firewall rule is wrong.', problems.join('\n'), 'Open MyShop and choose Repair installation.');
      return ok('The firewall allows MyShop on private networks only.', 'TCP 3001, inbound, allow, private profile, MyShop program');
    },
  },
  {
    id: 'apiHealth', applies: notCounter, group: 'MyShop service', title: 'MyShop service answers', label: 'MyShop service', requires: ['runtime'],
    async run({ paths, deps, state, appVersion }) {
      const port = apiPortOf(state.runtime);
      // A slow or just-started service (antivirus scan, right after boot) gets a few tries before it counts as "not answering".
      let r = null;
      for (let i = 0; i < 3 && !r; i++) {
        r = await deps.http.get(port, '/api/health');
        if (!r && i < 2 && deps.platform.sleep) await deps.platform.sleep(3000);
      }
      if (!r) return fail('MyShop is not answering on this PC.', `No answer from http://127.0.0.1:${port}/api/health`, 'Wait a minute and verify again. If it persists, open MyShop and choose Repair installation.');
      const b = r.json || {};
      state.health = b;
      if (r.status !== 200 || b.status !== 'healthy') return fail('MyShop is running but not healthy.', `status ${r.status}, health "${b.status}", database "${b.database}"`, 'Wait a minute and verify again. If it persists, contact support with this report.');
      if (b.database !== 'connected') return fail('MyShop cannot reach its database.', `database "${b.database}"`, 'Open MyShop and choose Repair installation.');
      if (!['simple', 'network'].includes(b.edition)) return fail(`This is not the Standalone edition (it reports "${b.edition}").`, `edition "${b.edition}"`, 'Reinstall MyShop POS.');
      if (appVersion && b.appVersion && b.appVersion !== appVersion) return fail('An older MyShop service is still running.', `service reports ${b.appVersion}, installed ${appVersion}`, 'Restart the PC, then verify again.');
      if (state.runtime.mode && b.mode && b.mode !== state.runtime.mode) return warn(`MyShop is switching to the way this PC was set up (${state.runtime.mode}); it still reports ${b.mode}.`, `runtime.json mode ${state.runtime.mode}, service mode ${b.mode}`, 'Wait a minute and verify again.');
      return ok(`MyShop is running and healthy (${b.edition === 'network' ? 'Network' : 'Standalone / Simple'} edition, version ${b.appVersion || appVersion}).`, `http://127.0.0.1:${port}/api/health -> ${JSON.stringify({ status: b.status, database: b.database, edition: b.edition, mode: b.mode, appVersion: b.appVersion })}`);
    },
  },
  {
    id: 'port', applies: notCounter, group: 'MyShop service', title: 'Port 3001', requires: ['runtime'],
    async run({ paths, deps, state }) {
      const port = apiPortOf(state.runtime);
      const ls = deps.net.listeners(port);
      if (!ls.length) return fail(`Nothing is listening on port ${port}, so MyShop cannot answer.`, `No listener on ${port}.`, 'Wait a minute and verify again; then open MyShop and choose Repair installation.');
      const procs = deps.proc.list();
      const owners = [...new Set(ls.map((l) => l.pid))].map((pid) => procs.find((p) => p.pid === pid) || { pid, name: '?', path: '', unknown: true });
      // An owner that cannot be identified is never reported as "another program" — it is "not checked".
      if (owners.some((p) => p.unknown || !p.path)) return warn(`Port ${port} is in use, but who is using it could not be identified${isAdmin(deps) ? '' : ' (only an administrator can see it)'}.`, owners.map((p) => `pid ${p.pid} ${p.name}`).join('\n'), NEEDS_ADMIN);
      const foreign = owners.filter((p) => !sameFile(p.path, paths.nodeExe));
      if (foreign.length) return fail(`Port ${port} is used by another program, not MyShop.`, foreign.map((p) => `pid ${p.pid} ${p.name} ${p.path}`).join('\n'), 'Close that program (or restart the PC), then verify again. MyShop did not touch it.');
      if (owners.length > 1) return fail(`More than one program is listening on port ${port}.`, owners.map((p) => `pid ${p.pid} ${p.name}`).join('\n'), 'Restart the PC, then verify again.');
      // Local-only networking: Simple talks to this PC only; a Network Main computer serves the shop LAN.
      const lan = ls.some((l) => !/^127\.0\.0\.1$|^::1$/.test(l.address));
      const mode = state.runtime.mode || 'simple';
      if (mode === 'network-main' && !lan) return fail('This Main computer only listens on itself, so counters cannot connect.', `listening on ${ls.map((l) => l.address).join(', ')} only`, 'Open MyShop and choose Repair installation.');
      if (mode !== 'network-main' && lan) return fail('MyShop is reachable from other computers, but this PC is not a Main computer.', `listening on ${ls.map((l) => l.address).join(', ')}`, 'Open MyShop and choose Repair installation.');
      return ok(`Port ${port} is used by MyShop only (${lan ? 'shop network' : 'this PC only'}).`, `pid ${owners[0].pid} ${owners[0].path}; address ${ls.map((l) => l.address).join(', ')}`);
    },
  },
  {
    id: 'singleApi', applies: notCounter, group: 'MyShop service', title: 'One MyShop service only', requires: ['runtime'],
    async run({ paths, deps }) {
      const procs = deps.proc.list();
      const hidden = procs.filter((p) => /^node\.exe$/i.test(p.name) && !p.path);
      const apis = procs.filter((p) => isApiProcess(p, paths));
      const sups = procs.filter((p) => isSupervisorProcess(p, paths));
      if (apis.length > 1 || sups.length > 1) return fail('More than one copy of the MyShop service is running.', `API processes: ${apis.map((p) => p.pid).join(', ')}; supervisors: ${sups.map((p) => p.pid).join(', ')}`, 'Restart the PC, then verify again. MyShop did not stop anything.');
      if (hidden.length && !isAdmin(deps) && apis.length <= 1) return warn('MyShop service processes were found, but only an administrator can tell them apart.', `${hidden.length} node.exe process(es) with hidden details`, NEEDS_ADMIN);
      if (!apis.length) return fail('The MyShop service is not running.', `No MyShop API process (supervisors: ${sups.length}).`, 'Wait a minute and verify again; then open MyShop and choose Repair installation.');
      // Windows starts the supervisor (the scheduled task) and the supervisor starts the API. An API with no supervisor was
      // started by hand and will not come back after a restart.
      if (!sups.length) return warn('MyShop is running, but it was not started by Windows\' own service, so it will not come back after a restart.', `API pid ${apis[0].pid}; no supervisor process`, 'Restart the PC, then verify again.');
      return ok('Exactly one MyShop service is running.', `API pid ${apis[0].pid}; supervisor pid ${sups[0].pid}`);
    },
  },
  {
    id: 'collisions', applies: notCounter, group: 'MyShop service', title: 'Earlier port conflicts',
    async run({ paths, deps, state }) {
      const files = ['server.log', 'supervisor.log'];
      let count = 0; let last = ''; const where = []; let readable = 0;
      for (const f of files) {
        const raw = deps.fs.readText(path.join(paths.logs, f), 512 * 1024);
        if (raw !== null && raw !== undefined) readable += 1;
        const text = raw || '';
        const lines = text.split(/\r?\n/);
        const n = lines.filter((l) => /EADDRINUSE/.test(l)).length;
        if (n) { count += n; where.push(`${f}: ${n}`); }
        const t = lines.filter((l) => /^\d{4}-\d\d-\d\dT/.test(l) && /restarting|stopped/.test(l)).pop();
        if (t) last = t.slice(0, 24);
      }
      if (!count) last = '';
      if (!readable) return info('MyShop has not written any logs yet, so there is no port history to check.', 'server.log and supervisor.log not found or not readable');
      if (!count) return ok('MyShop has never reported that its port was busy.', 'EADDRINUSE: 0 in server.log and supervisor.log');
      const working = state.health && state.health.status === 'healthy';
      const detail = `EADDRINUSE lines: ${count} (${where.join(', ')})${last ? `; last service restart ${last}` : ''}`;
      // A conflict from long ago (no service restart for a week) must not make every later report "PASS WITH ISSUES".
      const lastMs = last ? Date.parse(last) : NaN;
      if (working && Number.isFinite(lastMs) && deps.platform.now() - lastMs > 7 * 24 * 3600 * 1000) return info(`An old port conflict (${last.slice(0, 10)}) is in the logs; there has been none since.`, detail);
      if (working) return warn(`MyShop found its port busy ${count} time(s) earlier, but it is working now.`, detail, 'If this keeps happening, send this report to support.');
      return fail(`MyShop could not use its port: another program had it (${count} time(s)).`, detail, 'Restart the PC, then verify again.');
    },
  },
  {
    // WP-05-6: a counter runs no database. Its MyShopPostgres service must be stopped and Disabled.
    id: 'counterDb', applies: isCounter, group: 'Network counter', title: 'No database on this counter', requires: ['runtime'],
    async run({ deps }) {
      const qc = deps.sc.qc(SERVICE); const q = deps.sc.query(SERVICE);
      if (!qc) return ok('This counter has no database service (nothing to run).', 'MyShopPostgres is not installed');
      const running = q && q.state === 'RUNNING';
      const disabled = /DISABLED/i.test(qc.startType || '');
      if (running || !disabled) return fail('This counter is still running a database it does not need.', `state ${q ? q.state : '?'}, start type ${qc.startType}`, 'Wait a minute (MyShop switches it off by itself) and verify again.');
      return ok('The counter runs no database (stopped and disabled), as intended.', 'MyShopPostgres: stopped, disabled');
    },
  },
  {
    id: 'mainReachable', applies: isCounter, group: 'Network counter', title: 'Main computer answers', requires: ['runtime'],
    async run({ deps, state, appVersion }) {
      const host = state.runtime.mainHost;
      if (!host) return fail('This counter has not been connected to a Main computer.', 'runtime.json has no mainHost', 'Open MyShop and choose the Main computer.');
      // runtime.json can be edited by any Windows user: contact only something that is shaped like a computer name or address.
      if (!require('./terminal').validMainHost(String(host))) return fail('The saved Main computer is not a valid computer name or address.', `mainHost "${String(host).slice(0, 60)}" was rejected`, 'Open MyShop and choose the Main computer again.');
      const r = await deps.http.get(3001, '/api/health', { host });
      if (!r) return fail(`The Main computer (${host}) is not answering.`, `No answer from http://${host}:3001/api/health`, 'Check that the Main computer is on, on the same network (set to Private), and that MyShop is running there.');
      const b = r.json || {};
      if (r.status !== 200 || b.status !== 'healthy') return fail(`The Main computer (${host}) answers but is not healthy.`, `status ${r.status}, health "${b.status}", database "${b.database}"`, 'Run "Verify Installation" on the Main computer.');
      if (b.edition !== 'network' || b.mode !== 'network-main') return fail(`${host} is not a Shop Network Main computer.`, `it reports edition "${b.edition}", mode "${b.mode}"`, 'Choose the right computer in MyShop.');
      state.mainOk = true;
      const differs = appVersion && b.appVersion && b.appVersion !== appVersion;
      if (differs) return warn(`The Main computer (${host}) answers, but runs a different MyShop version (${b.appVersion}; this counter ${appVersion}).`, JSON.stringify({ edition: b.edition, mode: b.mode, appVersion: b.appVersion }), 'Install the same MyShop version on both computers.');
      return ok(`The Main computer (${host}) is reachable and healthy.`, JSON.stringify({ status: b.status, edition: b.edition, mode: b.mode, appVersion: b.appVersion }));
    },
  },
  {
    id: 'noCloud', group: 'Application', title: 'No Internet connection needed',
    async run({ paths, deps }) {
      const procs = deps.proc.list().filter((p) => isApiProcess(p, paths) || isSupervisorProcess(p, paths) || inside(p.path, paths.exeDir) || inside(p.path, paths.pgBin));
      const pids = procs.map((p) => p.pid);
      const outside = deps.net.established(pids).filter((c) => !/^(127\.|::1$|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|169\.254\.|fe80:|0\.0\.0\.0)/i.test(c.remote));
      if (outside.length) return warn('MyShop is talking to the Internet, which Standalone does not need.', outside.map((c) => `pid ${c.pid} -> ${c.remote}`).join('\n'), 'Tell support which addresses are listed.');
      return ok('MyShop uses no Internet connection.', 'No MyShop process has a connection outside this PC or the shop network.');
    },
  },
  {
    id: 'shop', applies: notCounter, group: 'Application', title: 'Shop and sign-in', requires: ['apiHealth'],
    async run({ paths, deps, state }) {
      const port = apiPortOf(state.runtime);
      const r = await deps.http.get(port, '/api/setup/status');
      if (!r || r.status !== 200 || !r.json) return warn('Could not read the shop set-up status.', `status ${r && r.status}`);
      const j = r.json;
      if (j.edition && state.health && j.edition !== state.health.edition) return fail('MyShop reports two different editions.', `setup/status ${j.edition}, health ${state.health.edition}`);
      // The shop's name is business information: the report says only whether a shop exists.
      return ok(j.provisioned ? 'The shop is set up. Sign-in needs no organisation or tenant choice.' : 'No shop has been created yet; the first start asks for it.', JSON.stringify({ provisioned: j.provisioned, edition: j.edition, mode: j.mode }));
    },
  },
  {
    id: 'boundary', applies: notCounter, group: 'Application', title: 'Standalone has no Cloud-only features', requires: ['apiHealth'],
    async run({ deps, state }) {
      const port = apiPortOf(state.runtime);
      const exposed = []; const unreachable = [];
      for (const [method, p, label] of CLOUD_ONLY_PATHS) {
        let r = null;
        try { r = await deps.http.get(port, p, { method }); } catch (e) { r = null; }
        if (!r) { unreachable.push(label); continue; }
        if (r.status !== 404) exposed.push(`${label} (${method} ${p} -> ${r.status})`);
      }
      if (exposed.length) return fail('Cloud-only features are reachable in this Standalone installation.', exposed.join('\n'), 'This is a product defect: send this report to support.');
      if (unreachable.length) return warn('Could not test some Cloud-only features.', unreachable.join(', '));
      return ok('Platform administration, tenants, mobile orders, riders, voice orders and multi-store are not available (as intended).', `${CLOUD_ONLY_PATHS.length} routes answered "not found"`);
    },
  },
  {
    id: 'backup', applies: notCounter, group: 'Backup', title: 'Backup system', requires: ['folders'],
    async run({ paths, deps }) {
      const problems = [];
      for (const t of ['pg_dump', 'pg_restore']) {
        const r = deps.pg.toolVersion(path.join(paths.pgBin, `${t}.exe`));
        if (!r || r.code !== 0) problems.push(`${t} cannot start (exit ${r ? r.code : 'none'})`);
      }
      let writable = true; let needsAdmin = false;
      try { deps.fs.writeProbe(paths.backups); } catch (e) { writable = false; needsAdmin = /EACCES|EPERM|denied/i.test(String(e && e.message)); if (!needsAdmin) problems.push(`the backup folder is not writable (${e.message})`); }
      const free = deps.fs.freeBytes(paths.backups);
      if (free !== null && free < 1024 ** 3) problems.push(`less than 1 GB free for backups (${Math.round(free / 1024 ** 2)} MB)`);
      if (problems.length) return fail('Backups would not work.', problems.join('\n'), 'Free some disk space, or open MyShop and choose Repair installation.');
      const names = deps.fs.listDir(paths.backups).filter((f) => /\.dump$/.test(f));
      if (!writable && needsAdmin) return warn('Backup tools are ready; the backup folder could not be tested without an administrator.', `${names.length} backup file(s) listed`, NEEDS_ADMIN);
      return ok('The backup system is ready (a test file was written and removed; no existing backup was touched).', `pg_dump and pg_restore start; folder writable; ${names.length} backup file(s) present`);
    },
  },
  {
    id: 'upgrade', applies: notCounter, group: 'Upgrade', title: 'Upgrade data preservation', requires: ['dbReady'],
    async run({ paths, deps, state, appVersion, store }) {
      // The installer's pre-upgrade backup is made by the OLD version, and the new service makes one of its own: compare
      // with the newest one that was made by a different version than the one running now.
      const sidecars = deps.fs.listDir(paths.backups).filter((f) => /_pre-upgrade\.dump\.json$/.test(f)).sort().reverse();
      let name = null; let meta = null;
      for (const f of sidecars) { const j = deps.fs.readJson(path.join(paths.backups, f)); if (j && j.appVersion && j.appVersion !== appVersion) { name = f; meta = j; break; } }
      if (!meta) return { status: SKIPPED, notApplicable: true, summary: 'No upgrade to compare.' };
      if ((store.upgradeCompared || []).includes(name)) return { status: SKIPPED, notApplicable: true, summary: 'Upgrade already compared.' };
      if (!state.secrets) return warn('Not checked: needs an administrator.', 'The database password is only readable by administrators.', NEEDS_ADMIN);
      const now = await snapshot(deps, state.runtime, state.secrets);
      const before = { sales: meta.rowCounts && meta.rowCounts.sales, products: meta.rowCounts && meta.rowCounts.products, khataEntries: meta.rowCounts && meta.rowCounts.khataEntries, customers: meta.rowCounts && meta.rowCounts.customers, ...(meta.totals || {}) };
      const lines = []; const bad = [];
      for (const k of Object.keys(before)) {
        if (before[k] === undefined || before[k] === null || now[k] === undefined || now[k] === null) continue;
        const a = Number(before[k]); const b = Number(now[k]);
        lines.push(`${k}: ${a} -> ${b}`);
        if (b < a - 1e-9) bad.push(`${k} went down (${a} -> ${b})`);
      }
      // Backups store a short name for the shop ("test-shop"); compare it the way backups make it.
      const slug = (s) => String(s || 'shop').trim().toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 30) || 'shop';
      if (meta.shop && now.shop && String(meta.shop) !== String(now.shop) && String(meta.shop) !== slug(now.shop)) bad.push(`shop identity changed ("${meta.shop}" -> "${now.shop}")`);
      if (bad.length) return fail('Some shop data is missing after the upgrade.', `${bad.join('\n')}\nCompared with ${name}`, 'Do not use this PC for sales. Restore the pre-upgrade backup (Settings -> Backup) and contact support.');
      state.upgradeComparedName = name;
      return ok(`All shop data survived the upgrade from ${meta.appVersion} to ${appVersion}.`, `Compared with ${name}\n${lines.join('\n')}`);
    },
  },
  {
    // Not evaluated while installing: the installer has just (re)started the service itself, so a restart marker left from an
    // earlier "before restart" run would compare against a process that was started seconds ago.
    id: 'reboot', applies: (s, o) => !(o && o.installCheck), group: 'Restart', title: 'Restart recovery',
    async run({ paths, deps, state, store, options }) {
      const bootId = deps.platform.bootId();
      const pending = store.beforeReboot;
      if (options.beforeReboot) {
        state.markBeforeReboot = { at: new Date(deps.platform.now()).toISOString(), bootId };
        return info('Restart verification pending: restart Windows, sign in, then run "Verify Installation" again.', `boot id ${bootId}`);
      }
      if (!pending) return { status: SKIPPED, notApplicable: true, summary: 'No restart test pending.' };
      if (pending.bootId === bootId) return info('Restart verification pending: Windows has not been restarted since it was requested.', `boot id ${bootId}`);
      if (isCounter(state)) {
        // A counter runs no service; recovery means it can reach its Main computer again without anyone fixing it.
        if (state.mainOk) { state.rebootChecked = true; return ok('This counter reconnected to its Main computer after the restart.', 'Main computer answers'); }
        return fail('This counter could not reach its Main computer after the restart.', 'mainReachable did not pass', 'Check that the Main computer is on and on the same network, then verify again.');
      }
      const up = state.health && state.health.status === 'healthy';
      const sup = deps.proc.list().find((p) => isSupervisorProcess(p, paths));
      const bootMs = deps.platform.bootTimeMs();
      const startedByWindows = sup && sup.startedMs && sup.startedMs >= bootMs - 60000;
      if (up && startedByWindows) { state.rebootChecked = true; return ok('MyShop came back by itself after the restart (no one had to open it).', `supervisor pid ${sup.pid} started ${new Date(sup.startedMs).toISOString()} after boot ${new Date(bootMs).toISOString()}`); }
      return fail('MyShop did not recover by itself after the restart.', `healthy: ${!!up}; supervisor started after boot: ${!!startedByWindows}`, 'Open MyShop and choose Repair installation, then verify again.');
    },
  },
];

/** One read-only query per figure, so a table or column that does not exist gives null for THAT figure only. */
const SNAPSHOT_QUERIES = {
  products: 'SELECT count(*) FROM shop_products',
  stockUnits: 'SELECT COALESCE(SUM(quantity_on_hand),0) FROM shop_inventory',
  sales: 'SELECT count(*) FROM shop_sales',
  salesTotal: 'SELECT COALESCE(SUM(grand_total),0) FROM shop_sales',
  customers: 'SELECT count(*) FROM contacts',
  khataEntries: 'SELECT count(*) FROM khata_ledger',
  debitTotal: 'SELECT COALESCE(SUM(debit),0) FROM ledger_entries',
  creditTotal: 'SELECT COALESCE(SUM(credit),0) FROM ledger_entries',
};
const SHOP_NAME_QUERY = "SELECT COALESCE(NULLIF(company_name,''), name) FROM tenants ORDER BY created_at ASC LIMIT 1";

/** Reads the shop's headline numbers (read-only). A figure that cannot be read is null, never an exception. */
async function snapshot(deps, runtime, secrets) {
  const out = {};
  for (const [key, sql] of Object.entries(SNAPSHOT_QUERIES)) {
    try { const rows = await deps.db.query(runtime, secrets, sql); const v = rows[0] && rows[0][0]; out[key] = v === undefined || v === '' ? null : Number(v); } catch { out[key] = null; }
    if (Number.isNaN(out[key])) out[key] = null;
  }
  try { const rows = await deps.db.query(runtime, secrets, SHOP_NAME_QUERY); out.shop = (rows[0] && rows[0][0]) || null; } catch { out.shop = null; }
  return out;
}

// While installing, only these checks may fail the installation (and so roll it back). Everything else is still checked
// and reported, but as "attention", never as a reason to undo a working installation: a counter whose Main computer is
// switched off, a full disk, a stale restart marker, an upgrade figure that could not be compared.
const INSTALL_FATAL = new Set(['files', 'winComponents', 'runtime', 'dbService', 'dbPort', 'dbReady', 'apiTask', 'apiHealth', 'port', 'singleApi']);

/**
 * Runs every check once, guarded. Returns { overall, verdict, checks[], machine, appVersion, startedAt, finishedAt }.
 * `store` is the small persisted state (reboot marker, compared upgrades); the caller saves what the run changed.
 */
async function runVerification({ paths, appVersion, deps, options = {}, store = {} }) {
  const startedAt = new Date(deps.platform.now()).toISOString();
  const ctx = { paths, appVersion, deps, options, store, state: {} };
  const byId = {};
  const checks = [];
  // Collect the Windows facts once, asynchronously (the real probes cache them; test doubles have nothing to prepare).
  try { if (deps.platform.prepare) await deps.platform.prepare(); } catch { /* each probe reports "could not inspect" itself */ }
  for (const c of CHECKS) {
    let r;
    if (c.applies && !c.applies(ctx.state, options)) {
      const na = { id: c.id, group: c.group, title: c.title, status: SKIPPED, notApplicable: true, summary: 'Not needed for this use of the PC.' };
      byId[c.id] = na; checks.push(na);
      continue;
    }
    const unmet = (c.requires || []).map((id) => byId[id]).filter((d) => d && (d.status === FAIL || d.status === SKIPPED));
    if (unmet.length) {
      const dep = CHECKS.find((x) => x.id === unmet[0].id);
      r = { status: SKIPPED, summary: `Skipped - ${dep.label || lower(dep.title)} unavailable.`, skippedBecause: dep.id };
    } else {
      try { r = await c.run(ctx); } catch (e) {
        // Windows would not tell us (PowerShell blocked / too slow): that is "could not inspect", never "broken".
        r = e && e.code === 'SYS_UNAVAILABLE'
          ? warn('Could not look at this PC\'s Windows services and processes (Windows PowerShell was blocked or too slow).', String(e.message), 'Verify again in a minute; if it repeats, send this report to support.')
          : fail('This check could not be completed.', `unexpected error: ${e && e.stack ? e.stack : e}`, 'Send this report to support.');
      }
      if (!r || !r.status) r = fail('This check could not be completed.', 'the check returned nothing');
    }
    if (options.installCheck && !INSTALL_FATAL.has(c.id) && r.status === FAIL) r = { ...r, status: WARN, summary: `${r.summary} (This does not stop the installation.)`, downgraded: true };
    const full = { id: c.id, group: c.group, title: c.title, ...r };
    byId[c.id] = full;
    checks.push(full);
  }
  const shown = checks.filter((c) => !c.notApplicable);
  const overall = shown.some((c) => c.status === FAIL) ? FAIL : shown.some((c) => c.status === WARN) ? WARN : PASS;
  let machine;
  try { machine = deps.platform.machine(); } catch (e) { machine = { error: String(e && e.message) }; }
  return { overall, verdict: VERDICT[overall], appVersion, startedAt, finishedAt: new Date(deps.platform.now()).toISOString(), machine, checks: shown, hidden: checks.filter((c) => c.notApplicable).map((c) => c.id), state: { markBeforeReboot: ctx.state.markBeforeReboot, rebootChecked: !!ctx.state.rebootChecked, upgradeComparedName: ctx.state.upgradeComparedName || null } };
}

module.exports = { runVerification, snapshot, SNAPSHOT_QUERIES, SHOP_NAME_QUERY, INSTALL_FATAL, CHECKS, CLOUD_ONLY_PATHS, VERDICT, PASS, WARN, FAIL, SKIPPED, INFO, SERVICE, TASK, FIREWALL_RULE, APP_ROLE, DB, apiPortOf, isApiProcess, isSupervisorProcess, pad };
