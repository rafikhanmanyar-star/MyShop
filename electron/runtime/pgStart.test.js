// 1.2.5-uat: the database service must be allowed into its data folder BEFORE it is started (physical gate 2026-10-13: the
// order was initdb -> start service -> wait -> apply permissions, and MyShopPostgres never became ready), a failed start explains
// itself in provision.log, a crash of the bundled postgres.exe is its own signal, and an unrelated PostgreSQL on 5432 is left alone.
// Run: node --test electron/runtime/pgStart.test.js
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');
const realAcl = require('./acl');
const { provision } = require('./provision');
const pgModule = require('./postgres');
const D = require('./pgDiagnostics');
const V = require('./verify');
const { paths: vpaths, VERSION, makeMachine, depsOf } = require('./fixtures/fakeMachine');

// ---- SDDL samples: the exact shapes icacls /save writes on Windows -----------------------------------------------------------------
const SYS = '(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)';
const sddl = (aces) => `pgdata\r\nD:PAI${aces}${SYS}\r\n`;

test('SDDL: the real data-folder entry (A;OICI;0x1301bf;;;NS) is modify access inherited by everything inside', () => {
  const a = realAcl.networkServiceAccessFromSddl(sddl('(A;OICI;0x1301bf;;;NS)'));
  assert.deepEqual(a, { present: true, modify: true, inherits: true, denied: false });
});

test('SDDL: other spellings of "enough" are accepted (full control, S-1-5-20, generic-all, inherited from the parent)', () => {
  for (const ace of ['(A;OICI;FA;;;NS)', '(A;OICI;0x1301bf;;;S-1-5-20)', '(A;OICI;GA;;;NS)', '(A;OICIID;0x1301bf;;;NS)', '(A;OICI;0x1f01ff;;;NS)']) {
    const a = realAcl.networkServiceAccessFromSddl(sddl(ace));
    assert.ok(a.modify && a.inherits, ace);
  }
});

test('SDDL: read-only, not inherited by files, other accounts, Everyone, and an explicit deny are all NOT enough', () => {
  const g = (ace) => realAcl.networkServiceAccessFromSddl(sddl(ace));
  assert.equal(g('(A;OICI;0x1200a9;;;NS)').modify, false, 'read & execute only');
  assert.equal(g('(A;;FA;;;NS)').inherits, false, 'applies to the folder only, not to the files PostgreSQL creates');
  assert.equal(g('(A;OICI;FA;;;BU)').present, false, 'Users are not NetworkService');
  assert.equal(g('(A;OICI;FA;;;WD)').present, false, 'Everyone is not NetworkService (the developer PC works only because of it)');
  assert.equal(g('(D;OICI;FA;;;NS)').denied, true);
  assert.equal(g('').present, false);
});

test('serviceAccess: ok / missing / unreadable; an unreadable folder is "could not inspect", never a failure', () => {
  const p = { pgdata: 'C:\\D\\pgdata', dataRoot: 'C:\\D' };
  const read = (map) => (t) => (t in map ? map[t] : null);
  const good = read({ 'C:\\D\\pgdata': sddl('(A;OICI;0x1301bf;;;NS)'), 'C:\\D': sddl('(A;OICI;0x1301bf;;;NS)') });
  assert.equal(realAcl.serviceAccess(p, { read: good }).state, 'ok');
  assert.equal(realAcl.serviceAccess(p, { read: read({}) }).state, 'unreadable');
  assert.doesNotThrow(() => realAcl.assertServiceAccess(p, { read: read({}) }));
  const none = read({ 'C:\\D\\pgdata': sddl('(A;OICI;0x1200a9;;;BU)'), 'C:\\D': sddl('') });
  assert.equal(realAcl.serviceAccess(p, { read: none }).state, 'missing');
  assert.throws(() => realAcl.assertServiceAccess(p, { read: none }), /NetworkService\) has no access to the database folder .*stopped before starting the database service/);
  const noRoot = read({ 'C:\\D\\pgdata': sddl('(A;OICI;0x1301bf;;;NS)'), 'C:\\D': sddl('(A;OICI;0x1200a9;;;BU)') });
  assert.equal(realAcl.serviceAccess(p, { read: noRoot }).state, 'missing', 'it also needs to be able to enter the MyShop folder');
});

// ---- ordering: initdb -> grant -> register/start the service -> wait ----------------------------------------------------------------
function tmpPaths() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'myshop-order-'));
  return {
    dataRoot: root, pgdata: path.join(root, 'pgdata'), config: path.join(root, 'config'), backups: path.join(root, 'backups'), logs: path.join(root, 'logs'), uploads: path.join(root, 'uploads'),
    runtimeJson: path.join(root, 'config', 'runtime.json'), envFile: path.join(root, 'config', '.env'),
    nodeExe: path.join(root, 'bin', 'node.exe'), pgBin: path.join(root, 'pgsql', 'bin'),
  };
}
function harness({ created = true, ready = true, access = 'ok', userMode = false, diagnostics } = {}) {
  const rec = [];
  const p = tmpPaths();
  const deps = {
    preflight: () => rec.push('preflight'),
    pg: {
      SERVICE: 'MyShopPostgres', DB: 'myshop', APP_ROLE: 'myshop_app',
      choosePort: async () => { rec.push('choosePort'); return 5433; },
      ensureCluster: () => { rec.push('initdb'); return { created }; },
      ensureService: () => { rec.push('register+start service'); return 'START_PENDING'; },
      startUserMode: () => rec.push('start (user mode)'),
      waitReady: async () => { rec.push('wait ready'); return ready; },
      ensureDatabase: () => rec.push('create database'),
    },
    acl: {
      applyAcls: () => rec.push('apply ACL'),
      serviceAccess: () => { rec.push('check ACL'); return { state: access, detail: 'test' }; },
      assertServiceAccess: () => { rec.push('assert ACL'); if (access === 'missing') throw new Error('The database service account (NetworkService) has no access to the database folder'); },
      describeAcls: () => 'acl text',
    },
    firewall: () => rec.push('firewall'),
    apiTask: { ensureApiTask: () => { rec.push('api task'); return 'created'; } },
    ...(diagnostics ? { diagnostics } : { diagnostics: () => ['[pg-diagnostics] test'] }),
  };
  const lines = [];
  return { rec, p, deps, lines, run: () => provision(p, { userMode, appVersion: '0.0.0', log: (l) => lines.push(l), deps }) };
}
const at = (rec, name, from = 0) => rec.indexOf(name, from);

test('ORDER: initdb -> permissions for NetworkService -> register/start the service -> wait for PostgreSQL -> database', async () => {
  const h = harness();
  await h.run();
  const r = h.rec;
  const initdb = at(r, 'initdb'); const grant = at(r, 'apply ACL'); const assertAcl = at(r, 'assert ACL'); const start = at(r, 'register+start service'); const wait = at(r, 'wait ready');
  assert.ok(initdb >= 0 && grant > initdb, `the grant comes after initdb: ${r.join(' > ')}`);
  assert.ok(assertAcl > grant && assertAcl < start, `the access is verified before the service starts: ${r.join(' > ')}`);
  assert.ok(grant < start, 'REGRESSION GUARD: the old order was start service -> apply permissions');
  assert.ok(start < wait && wait < at(r, 'create database'));
  assert.equal(r.filter((x) => x === 'apply ACL').length, 2, 'the final permission pass is kept as defence in depth');
  assert.ok(at(r, 'apply ACL', start) > start, 'the final pass runs after the database exists');
  assert.match(h.lines.join('\n'), /permissions for the database service \(NetworkService\) on its data folder: granted before the service starts/);
});

test('ORDER: an existing cluster whose folder is already accessible is not re-permissioned early, but the access is still verified before the start', async () => {
  const h = harness({ created: false, access: 'ok' });
  await h.run();
  const r = h.rec;
  assert.ok(at(r, 'assert ACL') > 0 && at(r, 'assert ACL') < at(r, 'register+start service'));
  assert.equal(r.filter((x) => x === 'apply ACL').length, 1, 'only the final pass');
});

test('ORDER: an existing cluster that LOST the access (unreadable or missing entry) is repaired before the service starts', async () => {
  const h = harness({ created: false, access: 'unreadable' });
  await h.run();
  assert.ok(at(h.rec, 'apply ACL') > at(h.rec, 'initdb') && at(h.rec, 'apply ACL') < at(h.rec, 'register+start service'));
});

test('pre-start validation: if NetworkService still has no access, the service is NEVER registered or started and nothing waits 120 s', async () => {
  const h = harness({ created: true, access: 'missing' });
  await assert.rejects(h.run(), /NetworkService\) has no access to the database folder/);
  assert.ok(!h.rec.includes('register+start service'));
  assert.ok(!h.rec.includes('wait ready'));
  assert.ok(!h.rec.includes('create database'));
});

test('pre-start validation with the REAL checker: a data folder without a NetworkService entry stops provisioning before the service', async () => {
  const h = harness({ created: true });
  const none = () => sddl('(A;OICI;0x1200a9;;;BU)');
  h.deps.acl.serviceAccess = (p) => realAcl.serviceAccess(p, { read: none });
  h.deps.acl.assertServiceAccess = (p) => realAcl.assertServiceAccess(p, { read: none });
  await assert.rejects(h.run(), /has no access to the database folder/);
  assert.ok(!h.rec.includes('register+start service'));
});

test('default wiring: every collaborator provision() uses when nothing is injected really exists (a missing import broke the first draft)', () => {
  const src = fs.readFileSync(path.join(__dirname, 'provision.js'), 'utf8');
  const imported = /const \{([^}]*)\} = require\('\.\/acl'\)/.exec(src)[1].split(',').map((x) => x.trim());
  for (const name of ['applyAcls', 'describeAcls', 'serviceAccess', 'assertServiceAccess']) {
    assert.ok(imported.includes(name), `provision.js imports ${name} from acl.js`);
    assert.equal(typeof realAcl[name], 'function', `acl.js exports ${name}`);
  }
  assert.equal(typeof require('./pgDiagnostics').collectPgDiagnostics, 'function');
});

test('development user mode (no service, no NetworkService) touches no permissions before the start', async () => {
  const h = harness({ userMode: true });
  await h.run();
  assert.ok(!h.rec.includes('apply ACL') && !h.rec.includes('assert ACL') && !h.rec.includes('register+start service'));
  assert.ok(h.rec.includes('start (user mode)'));
});

// ---- not ready -> diagnostics in provision.log -------------------------------------------------------------------------------------
test('readiness timeout: the diagnostics are written to the log, then the same plain error is raised', async () => {
  const h = harness({ ready: false, diagnostics: (p, o) => D.collectPgDiagnostics(p, { ...o, deps: { events: () => null, access: () => ({ state: 'ok', detail: 'fine' }), logTail: () => null, icacls: () => null } }) });
  await assert.rejects(h.run(), /PostgreSQL did not become ready on port 5433/);
  const text = h.lines.join('\n');
  assert.match(text, /\[pg-diagnostics\] PostgreSQL did not become ready/);
  assert.match(text, /data folder: .*pgdata; port: 5433/);
  assert.ok(!h.rec.includes('create database'));
});

test('readiness timeout: a failing diagnostics collector never hides the real error', async () => {
  const h = harness({ ready: false, diagnostics: () => { throw new Error('collector broke'); } });
  await assert.rejects(h.run(), /PostgreSQL did not become ready on port 5433/);
  assert.match(h.lines.join('\n'), /\[pg-diagnostics\] could not be collected: collector broke/);
});

const dpaths = () => { const p = tmpPaths(); fs.mkdirSync(p.logs, { recursive: true }); fs.mkdirSync(p.pgdata, { recursive: true }); return p; };
const ev = (over = {}) => ({ service: { state: 'STOPPED', startName: 'NT AUTHORITY\\NetworkService', startMode: 'Auto', exitCode: 1067, serviceExitCode: 0 }, scm: [], crashes: [], wer: [], ...over });
const collect = (p, deps) => D.collectPgDiagnostics(p, { port: 5433, deps: { access: () => ({ state: 'ok', detail: 'NetworkService has modify access' }), icacls: () => ['C:\\x\\pgdata NT AUTHORITY\\NETWORK SERVICE:(OI)(CI)(M)'], logTail: () => null, events: () => ev(), ...deps } }).join('\n');

test('diagnostics: service state, account, start type, Windows exit code, data folder, port and the permission summary', () => {
  const t = collect(dpaths(), {});
  assert.match(t, /service MyShopPostgres: STOPPED; account NT AUTHORITY\\NetworkService; start type Auto; Windows exit code 1067/);
  assert.match(t, /permissions: NetworkService access to the data folder = OK/);
  assert.match(t, /acl \| .*NETWORK SERVICE:\(OI\)\(CI\)\(M\)/);
  assert.match(t, /port: 5433/);
});

test('diagnostics: no PostgreSQL log exists -> says so (the real tail reader on an empty log folder)', () => {
  const p = dpaths();
  fs.writeFileSync(path.join(p.logs, 'provision.log'), 'not a postgres log\n');
  assert.equal(D.readLogTail(p), null, 'provision.log is not a PostgreSQL log');
  const t = D.collectPgDiagnostics(p, { port: 5433, deps: { access: () => ({ state: 'ok', detail: 'x' }), icacls: () => null, events: () => ev() } }).join('\n');
  assert.match(t, /PostgreSQL log: no PostgreSQL log file exists/);
});

test('diagnostics: the PostgreSQL log tail is the newest log\'s last 40 lines, and secrets in it are redacted', () => {
  const p = dpaths();
  const lines = Array.from({ length: 100 }, (_, i) => `2026-10-13 11:32:${String(i % 60).padStart(2, '0')} LOG: line ${i}`);
  lines.push('FATAL: could not open file "global/pg_control": Permission denied');
  lines.push('LOG: connection string postgres://myshop_app:Sup3rS3cretPw@127.0.0.1:5433/myshop password=hunter22 Authorization: Bearer abc.def.ghi'); // secret-scan: allow
  fs.writeFileSync(path.join(p.logs, 'postgres-Tue.log'), lines.join('\n'));
  const old = path.join(p.logs, 'postgres-Mon.log'); fs.writeFileSync(old, 'OLD LOG LINE\n'); fs.utimesSync(old, new Date(2020, 1, 1), new Date(2020, 1, 1));
  const t = D.collectPgDiagnostics(p, { port: 5433, deps: { access: () => ({ state: 'missing', detail: 'x' }), icacls: () => null, events: () => ev() } }).join('\n');
  assert.match(t, /postgres-Tue\.log \(last 40 lines\)/);
  assert.match(t, /Permission denied/);
  assert.ok(!/OLD LOG LINE/.test(t), 'the newest log is read');
  assert.ok(!/line 50\b/.test(t), 'only the tail');
  for (const secret of ['Sup3rS3cretPw', 'hunter22', 'abc.def.ghi']) assert.ok(!t.includes(secret), `${secret} must not appear`);
});

test('diagnostics: the service was already removed (rollback) -> reported as MISSING, no exit code line, no crash', () => {
  const t = collect(dpaths(), { events: () => ev({ service: null }) });
  assert.match(t, /service MyShopPostgres: MISSING \(already removed, or it was never registered\)/);
});

test('diagnostics: an Application Error for the bundled postgres.exe (ucrtbase.dll, 0xc0000409) is reported as a CRASH and classified separately', () => {
  const crash = { time: '2026-10-13T06:33:10.000Z', app: 'postgres.exe', module: 'ucrtbase.dll', exception: '0xc0000409', offset: '0x000000000007e61e' };
  const t = collect(dpaths(), { events: () => ev({ crashes: [crash, { ...crash, time: '2026-10-13T06:33:40.000Z' }] }) });
  assert.match(t, /CRASH 2026-10-13T06:33:10\.000Z: postgres\.exe crashed in ucrtbase\.dll, exception code 0xc0000409, offset 0x7e61e/);
  assert.match(t, /CLASSIFY SEPARATELY: .*permissions are correct.*not a permission problem. Do not change permissions again/);
  const wrong = collect(dpaths(), { access: () => ({ state: 'missing', detail: 'NetworkService has no permission entry' }), events: () => ev({ crashes: [crash] }) });
  assert.match(wrong, /permissions come first/);
  assert.ok(!/CLASSIFY SEPARATELY/.test(wrong), 'a crash with wrong permissions is not yet a separate classification');
});

test('diagnostics: service-control-manager events and Windows Error Reporting entries are included and sanitized', () => {
  const t = collect(dpaths(), { events: () => ev({
    scm: [{ id: 7034, time: '2026-10-13T06:33:11.000Z', message: 'The MyShopPostgres service terminated unexpectedly. password=hunter22' }],
    wer: [{ id: 1001, time: '2026-10-13T06:33:12.000Z', message: 'Faulting application postgres.exe user admin@shop.example' }],
  }) });
  assert.match(t, /service event 7034 at 2026-10-13T06:33:11\.000Z: The MyShopPostgres service terminated unexpectedly/);
  assert.match(t, /Windows Error Reporting 1001/);
  assert.ok(!t.includes('hunter22') && !t.includes('admin@shop.example'));
});

test('diagnostics: no crash events -> says "none"; Windows could not be asked -> says so and still lists permissions and log', () => {
  assert.match(collect(dpaths(), {}), /crash events for the bundled postgres\.exe: none/);
  const t = collect(dpaths(), { events: () => null });
  assert.match(t, /Windows event and service information could not be collected/);
  assert.match(t, /permissions: NetworkService access/);
});

test('diagnostics never expose a database password, DATABASE_URL, JWT secret or the .env contents', () => {
  const p = dpaths();
  fs.writeFileSync(path.join(p.logs, 'postgres-Wed.log'), 'DATABASE_URL=postgres://myshop_app:Zx9Secret@127.0.0.1:5433/myshop\nJWT_SECRET=abcdefghijklmnopqrstuvwxyz0123456789\nPGPASSWORD=Zx9Secret // secret-scan: allow\n');
  const t = collect(p, {});
  for (const s of ['Zx9Secret', 'abcdefghijklmnopqrstuvwxyz0123456789']) assert.ok(!t.includes(s), s);
});

test('normalizeEvents: one event instead of a list becomes a list; exception codes are written 0x...', () => {
  const n = D.normalizeEvents({ service: null, scm: { id: 1 }, crashes: { exception: 'c0000409' }, wer: null });
  assert.equal(n.scm.length, 1);
  assert.equal(n.crashes[0].exception, '0xc0000409');
  assert.deepEqual(n.wer, []);
  assert.equal(D.normalizeEvents(null), null);
});

test('the Windows event query is valid PowerShell and answers on this machine (read-only; the service and crash lists may be empty)', { skip: process.platform !== 'win32' && 'Windows only' }, () => {
  const q = D.queryEvents({ pgBin: 'C:\\no\\such\\folder\\pgsql\\bin', hours: 1 });
  assert.ok(q, 'PowerShell ran the script and returned JSON');
  assert.ok(Array.isArray(q.scm) && Array.isArray(q.crashes) && Array.isArray(q.wer));
  assert.equal(q.crashes.length, 0, 'no crash belongs to a folder that does not exist');
});

// ---- a crash is its own signal in the Verify report ---------------------------------------------------------------------------------
const run = (m) => V.runVerification({ paths: vpaths, appVersion: VERSION, deps: depsOf(m), options: {}, store: {} });
const by = (r, id) => r.checks.find((c) => c.id === id);

test('Verify: no crash -> PASS; crashes -> a warning that names the module and the code and says not to fix it by hand; unknown -> a note', async () => {
  let r = await run(makeMachine());
  assert.equal(by(r, 'dbCrash').status, V.PASS);
  assert.equal(r.verdict, 'MYSHOP INSTALLATION: PASS');
  const m = makeMachine();
  m.crashes = [{ time: '2026-10-13T06:33:10.000Z', module: 'ucrtbase.dll', exception: '0xc0000409', offset: '0x7e61e' }];
  r = await run(m);
  const c = by(r, 'dbCrash');
  assert.equal(c.status, V.WARN);
  assert.match(c.summary || c.message || JSON.stringify(c), /crashed 1 time/);
  assert.match(JSON.stringify(c), /ucrtbase\.dll.*0xc0000409/);
  assert.equal(r.verdict, 'MYSHOP INSTALLATION: PASS WITH ISSUES');
  const n = makeMachine(); n.crashes = null;
  assert.equal(by(await run(n), 'dbCrash').status, V.INFO);
});

// ---- coexistence with an unrelated PostgreSQL ---------------------------------------------------------------------------------------
test('port choice: 5432 taken by an unrelated PostgreSQL -> MyShop takes 5433, then the next free ports; nothing of the other PostgreSQL is touched', async () => {
  const busy = new Set([5432]);
  const probe = async (p) => !busy.has(p);
  assert.equal(await pgModule.choosePort([5432, 5433], probe), 5433);
  busy.add(5433);
  assert.equal(await pgModule.choosePort([5432, 5433], probe), 5434);
  busy.clear();
  assert.equal(await pgModule.choosePort([5432, 5433], probe), 5432, 'nothing there: the normal port');
});

test('port choice with a REAL listener: a program holding the preferred port is skipped without being touched', async () => {
  const srv = net.createServer(); await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const taken = srv.address().port;
  const free = await new Promise((r) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });
  try {
    assert.equal(await pgModule.choosePort([taken, free]), free);
    assert.ok(srv.listening, 'the other program is still listening');
  } finally { srv.close(); }
});

test('provision uses the free port and never touches another PostgreSQL service (no register/stop of anything but MyShopPostgres)', async () => {
  const h = harness();
  h.deps.pg.choosePort = async () => { h.rec.push('choosePort'); return 5433; };
  const rt = await h.run();
  assert.equal(rt.runtime.pgPort, 5433);
  const src = fs.readFileSync(path.join(__dirname, 'provision.js'), 'utf8') + fs.readFileSync(path.join(__dirname, 'postgres.js'), 'utf8');
  assert.ok(!/postgresql-x64/i.test(src), 'no other PostgreSQL service is named in the provisioning code');
});
