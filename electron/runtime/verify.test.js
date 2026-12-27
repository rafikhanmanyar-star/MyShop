// Tests for "Verify Installation" (verify.js, verifyReport.js, verifyCli.js, verifyDeps.js parsers).
// Every machine fact comes from a simulated PC (makeMachine), so each failure the physical release gate met — and each
// one a person could meet — is reproduced here without a real Windows service, port or database.
// Run: node --test electron/runtime/verify.test.js
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const V = require('./verify');
const { writeReport, sanitize, renderText } = require('./verifyReport');
const { runVerifyCli } = require('./verifyCli');
const { parseScQc, parseScQuery, parseNetstat, parseSchtasksCsv, parsePsqlRows } = require('./verifyDeps');

const { INSTALL, paths, VERSION, SECRET, JWT, norm, API_PID, SUP_PID, PG_PID, makeMachine, depsOf } = require('./fixtures/fakeMachine');

const run = (m, extra = {}) => V.runVerification({ paths, appVersion: VERSION, deps: depsOf(m), options: {}, store: {}, ...extra });
const by = (r, id) => r.checks.find((c) => c.id === id);
const statuses = (r) => Object.fromEntries(r.checks.map((c) => [c.id, c.status]));

// ---- 10. all healthy -> PASS ----------------------------------------------------------------------------------------
test('all healthy: MYSHOP INSTALLATION: PASS, every check passes or is a note', async () => {
  const r = await run(makeMachine());
  assert.equal(r.verdict, 'MYSHOP INSTALLATION: PASS');
  assert.equal(r.overall, V.PASS);
  const bad = r.checks.filter((c) => ![V.PASS, V.INFO].includes(c.status));
  assert.deepEqual(bad.map((c) => `${c.id}:${c.status}`), []);
  assert.ok(r.checks.length >= 15);
  assert.equal(by(r, 'port').status, V.PASS);
});

// ---- 3. missing runtime.json: reported, dependents skipped, nothing crashes --------------------------------------------
test('missing runtime.json: FAIL, dependent checks SKIPPED with a reason, the run still finishes with a verdict', async () => {
  const m = makeMachine();
  delete m.json[norm(paths.runtimeJson)];
  m.existing.delete(norm(paths.runtimeJson));
  const r = await run(m);
  assert.equal(r.overall, V.FAIL);
  assert.equal(r.verdict, 'MYSHOP INSTALLATION: FAIL');
  assert.equal(by(r, 'runtime').status, V.FAIL);
  assert.match(by(r, 'runtime').summary, /Database setup did not complete\. MyShop cannot start\./);
  for (const id of ['secrets', 'folders', 'dbService', 'dbPort', 'dbReady', 'migrations', 'apiTask', 'firewall', 'apiHealth', 'port', 'singleApi']) {
    assert.equal(by(r, id).status, V.SKIPPED, id);
  }
  assert.match(by(r, 'dbPort').summary, /^Skipped - /);
  assert.equal(by(r, 'files').status, V.PASS, 'independent checks still run');
  assert.equal(by(r, 'collisions').status, V.PASS);
});

// ---- 4. missing service -------------------------------------------------------------------------------------------------
test('missing MyShopPostgres service: FAIL in plain words', async () => {
  const m = makeMachine(); m.sc.qc = null; m.sc.query = null;
  const r = await run(m);
  assert.equal(r.overall, V.FAIL);
  assert.equal(by(r, 'dbService').status, V.FAIL);
  assert.match(by(r, 'dbService').summary, /database service is not installed/);
});
test('database service present but wrong: not automatic / wrong account / another PostgreSQL / stopped / no restart', async () => {
  const m = makeMachine();
  m.sc.qc = { startType: '3   DEMAND_START', account: 'LocalSystem', binary: '"C:\\Program Files\\PostgreSQL\\18\\bin\\pg_ctl.exe" runservice' };
  m.sc.query = { state: 'STOPPED' }; m.sc.qfailure = 'FAILURE_ACTIONS : (none)';
  const c = by(await run(m), 'dbService');
  assert.equal(c.status, V.FAIL);
  for (const w of ['automatic', 'NetworkService', "another program than this installation's database", 'STOPPED', 'restart']) assert.match(c.detail, new RegExp(w));
});

// ---- 5. missing scheduled task ---------------------------------------------------------------------------------------
test('missing "MyShop POS API" task: FAIL', async () => {
  const m = makeMachine(); m.task.query = null;
  const r = await run(m);
  assert.equal(by(r, 'apiTask').status, V.FAIL);
  assert.match(by(r, 'apiTask').summary, /MyShop service is not installed/);
  assert.equal(r.overall, V.FAIL);
});
test('task present but wrong: disabled, not at boot, not NetworkService, other program, no restart, time limit', async () => {
  const m = makeMachine(); m.task.query = { state: 'Disabled' }; m.task.xml = '<Task><Principals><Principal><UserId>SYSTEM</UserId></Principal></Principals><Settings><ExecutionTimeLimit>PT72H</ExecutionTimeLimit></Settings><Actions><Exec><Command>C:\\x\\node.exe</Command></Exec></Actions></Task>';
  const c = by(await run(m), 'apiTask');
  assert.equal(c.status, V.FAIL);
  for (const w of ['disabled', 'NetworkService', 'at boot', "different program", 'restart after a failure', 'time limit']) assert.match(c.detail, new RegExp(w));
});

// ---- 6. database unavailable --------------------------------------------------------------------------------------------
test('database not answering: FAIL; the update check is skipped, not crashed', async () => {
  const m = makeMachine(); m.pgReady = false;
  const r = await run(m);
  assert.equal(by(r, 'dbReady').status, V.FAIL);
  assert.equal(by(r, 'migrations').status, V.SKIPPED);
  assert.equal(r.overall, V.FAIL);
});
test('database not listening at all, or reachable from other computers: FAIL', async () => {
  let m = makeMachine(); m.listeners[5433] = [];
  assert.equal(by(await run(m), 'dbPort').status, V.FAIL);
  m = makeMachine(); m.listeners[5433] = [{ pid: PG_PID, address: '0.0.0.0' }];
  const c = by(await run(m), 'dbPort');
  assert.equal(c.status, V.FAIL); assert.match(c.summary, /reachable from other computers/);
});
test('port 5433 held by a different PostgreSQL: FAIL and MyShop does not touch it', async () => {
  const m = makeMachine(); m.procs.find((p) => p.pid === PG_PID).path = 'C:\\Program Files\\PostgreSQL\\18\\bin\\postgres.exe';
  const c = by(await run(m), 'dbPort');
  assert.equal(c.status, V.FAIL); assert.match(c.summary, /different PostgreSQL/); assert.match(c.hint, /did not touch it/);
});
test('database updates missing: FAIL naming them', async () => {
  const m = makeMachine(); m.migrationsApplied = ['001-consolidated-schema.sql'];
  const c = by(await run(m), 'migrations');
  assert.equal(c.status, V.FAIL); assert.match(c.detail, /111-opening-cash\.sql/);
});
for (const [edition,mode] of [['simple','simple'],['network','network-main'],['cloud','cloud']]) {
  test('Session 01 migration scope '+edition, async () => {
    const m=makeMachine();
    Object.assign(m.json[norm(paths.runtimeJson)],{edition,mode});
    const cloud=['089-tenant-isolation.sql','090-platform-company.sql'];
    const common=['114-posting-safeguards.sql','115-count-reviews.sql','116-request-demand.sql'];
    m.migrationsShipped.push(...cloud,...common);
    m.migrationsApplied.push(...common);
    const c=by(await run(m),'migrations');
    assert.equal(c.status,edition==='cloud'?V.FAIL:V.PASS);
    if(edition==='cloud'){
      for(const file of cloud)assert.ok(c.detail.includes(file));
      m.migrationsApplied.push(...cloud);
    }
    for (const file of common){
      m.migrationsApplied=m.migrationsApplied.filter(x=>x!==file);
      const check=by(await run(m),'migrations');
      assert.equal(check.status,V.FAIL);assert.ok(check.detail.includes(file));
      m.migrationsApplied.push(file);
    }
  });
}
test('sqlite migration files are not required to be applied', async () => {
  const m = makeMachine(); // shipped list includes a *.sqlite.sql that was never applied
  assert.equal(by(await run(m), 'migrations').status, V.PASS);
});

// ---- 7. API unavailable -------------------------------------------------------------------------------------------------
test('API not answering and nothing on port 3001: FAIL with plain words; boundary check skipped', async () => {
  const m = makeMachine(); m.http['GET /api/health'] = null; m.listeners[3001] = []; m.procs = m.procs.filter((p) => p.pid !== API_PID);
  const r = await run(m);
  assert.equal(by(r, 'apiHealth').status, V.FAIL); assert.match(by(r, 'apiHealth').summary, /not answering/);
  assert.equal(by(r, 'port').status, V.FAIL);
  assert.equal(by(r, 'singleApi').status, V.FAIL);
  assert.equal(by(r, 'boundary').status, V.SKIPPED);
  assert.equal(r.overall, V.FAIL);
});
test('API unhealthy / database disconnected / wrong edition / older service still running: FAIL', async () => {
  const set = (j) => { const m = makeMachine(); m.http['GET /api/health'] = { status: 200, json: { status: 'healthy', database: 'connected', edition: 'simple', mode: 'simple', appVersion: VERSION, ...j } }; return m; };
  assert.equal(by(await run(set({ status: 'degraded' })), 'apiHealth').status, V.FAIL);
  assert.equal(by(await run(set({ database: 'disconnected' })), 'apiHealth').status, V.FAIL);
  assert.match(by(await run(set({ edition: 'cloud' })), 'apiHealth').summary, /not the Standalone edition/);
  assert.match(by(await run(set({ appVersion: '1.2.2' })), 'apiHealth').summary, /older MyShop service/);
});

// ---- 8. port 3001 held by something else --------------------------------------------------------------------------------
test('port 3001 used by an unrelated program: clear FAIL naming it (no netstat needed)', async () => {
  const m = makeMachine();
  m.listeners[3001] = [{ pid: 777, address: '127.0.0.1' }];
  m.procs = m.procs.filter((p) => p.pid !== API_PID); m.procs.push({ pid: 777, ppid: 1, name: 'chrome.exe', path: 'C:\\Program Files\\Chrome\\chrome.exe', cmd: 'chrome', startedMs: 1 });
  const r = await run(m);
  const c = by(r, 'port');
  assert.equal(c.status, V.FAIL);
  assert.match(c.summary, /Port 3001 is used by another program, not MyShop/);
  assert.match(c.detail, /pid 777 chrome\.exe/);
  assert.equal(r.overall, V.FAIL);
});
test('EADDRINUSE earlier in the logs: WARN when MyShop works now (PASS WITH ISSUES), FAIL when it does not', async () => {
  let m = makeMachine(); m.text[norm(`${paths.logs}\\server.log`)] = 'Error: listen EADDRINUSE: address already in use 127.0.0.1:3001\r\nError: listen EADDRINUSE: address already in use 127.0.0.1:3001\r\n';
  m.text[norm(`${paths.logs}\\supervisor.log`)] = '2026-10-12T05:38:45.187Z [api] The MyShop service stopped; restarting in 1 s…\r\n';
  let r = await run(m);
  assert.equal(by(r, 'collisions').status, V.WARN); assert.match(by(r, 'collisions').summary, /2 time\(s\)/); assert.match(by(r, 'collisions').detail, /2026-10-12T05:38:45/);
  assert.equal(r.overall, V.WARN); assert.equal(r.verdict, 'MYSHOP INSTALLATION: PASS WITH ISSUES');
  m.http['GET /api/health'] = null; m.listeners[3001] = [];
  r = await run(m);
  assert.equal(by(r, 'collisions').status, V.FAIL);
});

// ---- 9. duplicate MyShop API --------------------------------------------------------------------------------------------
test('two MyShop API processes: clear FAIL, nothing is stopped', async () => {
  const m = makeMachine();
  m.procs.push({ pid: 4200, ppid: 1, name: 'node.exe', path: paths.nodeExe, cmd: `"${paths.nodeExe}" ${INSTALL}\\resources\\server\\dist\\api\\index.js`, startedMs: 9000 });
  const c = by(await run(m), 'singleApi');
  assert.equal(c.status, V.FAIL); assert.match(c.summary, /More than one copy of the MyShop service/); assert.match(c.detail, /4100, 4200/);
});
test('two supervisors: FAIL', async () => {
  const m = makeMachine();
  m.procs.push({ pid: 4001, ppid: 1, name: 'node.exe', path: paths.nodeExe, cmd: `"${paths.nodeExe}" supervisor.js`, startedMs: 9000 });
  assert.equal(by(await run(m), 'singleApi').status, V.FAIL);
});

// ---- guards: no probe may crash the run -----------------------------------------------------------------------------------
test('a probe that throws becomes a FAIL for that check only; the run completes', async () => {
  for (const where of ['sc', 'proc', 'http']) {
    const m = makeMachine(); m.throwIn = where;
    const r = await run(m);
    assert.ok(['FAIL'].includes(r.overall), where);
    assert.ok(r.checks.some((c) => c.status === V.FAIL && /could not be completed/.test(c.summary)), where);
    assert.ok(r.checks.some((c) => c.status === V.PASS), `${where}: unrelated checks still pass`);
  }
});
test('a check that returns nothing is a FAIL, not a crash', async () => {
  const saved = V.CHECKS[0].run; V.CHECKS[0].run = async () => undefined;
  try { const r = await run(makeMachine()); assert.equal(by(r, 'files').status, V.FAIL); } finally { V.CHECKS[0].run = saved; }
});

// ---- administrator-only facts ---------------------------------------------------------------------------------------------
test('without administrator rights: what Windows hides is "not checked" (PASS WITH ISSUES), never a false FAIL', async () => {
  const m = makeMachine(); m.admin = false;
  m.task.query = { denied: true }; m.firewall = { denied: true };
  m.procs.forEach((p) => { if (/node/.test(p.name)) { p.path = ''; p.cmd = ''; } });
  m.writeProbeError = 'EACCES: permission denied';
  m.denied.add(norm(`${paths.pgdata}\\PG_VERSION`)); m.denied.add(norm(paths.backups)); // protected folders: this Windows user may not look inside
  const r = await run(m);
  assert.equal(r.overall, V.WARN, JSON.stringify(statuses(r)));
  for (const id of ['secrets', 'folders', 'migrations', 'apiTask', 'firewall', 'port', 'singleApi', 'backup']) assert.equal(by(r, id).status, V.WARN, id);
  const missing = makeMachine(); missing.existing.delete(norm(paths.uploads));
  assert.equal(by(await run(missing), 'folders').status, V.FAIL, 'a folder that is really missing is still a FAIL');
  assert.match(by(r, 'secrets').hint, /permission prompt/);
});

// ---- Windows integration, edition and Cloud ---------------------------------------------------------------------------------
test('firewall rule: only a Network Main computer needs it: missing is a note on Simple but a FAIL on a Main computer; a wrong rule is a WARN on Simple and a FAIL on Main', async () => {
  let m = makeMachine(); m.firewall = null;
  assert.equal(by(await run(m), 'firewall').status, V.INFO);
  assert.equal((await run(m)).overall, V.PASS, 'a missing optional rule never costs Simple its PASS');
  m = makeMachine(); m.firewall = null; m.json[norm(paths.runtimeJson)].mode = 'network-main';
  assert.equal(by(await run(m), 'firewall').status, V.FAIL);
  m = makeMachine(); m.firewall.profile = 'Public';
  assert.equal(by(await run(m), 'firewall').status, V.WARN);
  m = makeMachine(); m.firewall.profile = 'Public'; m.json[norm(paths.runtimeJson)].mode = 'network-main';
  assert.equal(by(await run(m), 'firewall').status, V.FAIL);
});
test('firewall rule that exists but does not protect: switched off, blocking, outgoing, another port, all profiles, another program', async () => {
  for (const [patch, word] of [[{ enabled: 'False' }, 'switched off'], [{ action: 'Block' }, 'blocks'], [{ direction: 'Outbound' }, 'incoming'], [{ localPort: '8080' }, 'port 3001'], [{ profile: 'Any' }, 'private networks'], [{ program: 'C:\\x\\other.exe' }, 'MyShop program']]) {
    const m = makeMachine(); Object.assign(m.firewall, patch); m.json[norm(paths.runtimeJson)].mode = 'network-main'; // on a Main computer a bad rule is a FAIL
    const c = by(await run(m), 'firewall');
    assert.equal(c.status, V.FAIL, JSON.stringify(patch)); assert.match(c.detail, new RegExp(word));
  }
});
test('a task whose settings say Enabled=false is a FAIL even when its state text is unreadable', async () => {
  const m = makeMachine(); m.task.query = { state: 'Listo' }; m.task.xml = m.task.xml.replace('<Settings>', '<Settings><Enabled>false</Enabled>');
  const c = by(await run(m), 'apiTask'); assert.equal(c.status, V.FAIL); assert.match(c.detail, /disabled/);
});

// ---- QA review: what the verifier must do when it cannot see, cannot identify, or sees something odd ------------------------------
test('Windows information unavailable (PowerShell blocked / timed out): "could not inspect" WARNs, never FAIL; HTTP-based checks still run', async () => {
  const m = makeMachine(); m.sysOk = false;
  const r = await run(m);
  for (const id of ['dbPort', 'apiTask', 'firewall', 'port', 'singleApi']) assert.equal(by(r, id).status, V.WARN, id);
  assert.match(by(r, 'port').summary, /could not look at this PC/i);
  assert.equal(by(r, 'apiHealth').status, V.PASS); assert.equal(by(r, 'boundary').status, V.PASS);
  assert.notEqual(r.overall, V.FAIL);
});
test('a listener whose owner cannot be identified is "not checked", never "another program" and never a PASS', async () => {
  const m = makeMachine(); m.procs = m.procs.filter((p) => p.pid !== API_PID && p.pid !== PG_PID);
  const r = await run(m);
  assert.equal(by(r, 'port').status, V.WARN); assert.equal(by(r, 'dbPort').status, V.WARN);
  assert.match(by(r, 'port').summary, /could not be identified/);
});
test('an API with no supervisor (started by hand) is a WARN: it will not come back after a restart', async () => {
  const m = makeMachine(); m.procs = m.procs.filter((p) => p.pid !== SUP_PID);
  const c = by(await run(m), 'singleApi'); assert.equal(c.status, V.WARN); assert.match(c.summary, /not come back after a restart/);
});
test('a slow service gets three tries before it counts as "not answering"', async () => {
  const m = makeMachine(); const d = depsOf(m); let calls = 0; const orig = d.http.get;
  d.http.get = async (...a) => (a[1] === '/api/health' && ++calls < 3 ? null : orig(...a));
  const r = await V.runVerification({ paths, appVersion: VERSION, deps: d, options: {}, store: {} });
  assert.equal(by(r, 'apiHealth').status, V.PASS); assert.equal(calls, 3);
});
test('accented / non-ASCII install paths compare correctly (a Windows user or folder like "Dükkan")', async () => {
  const exe = 'D:\\Dükkan\\MyShop POS\\resources'; const p2 = { ...paths, nodeExe: `${exe}\\node\\node.exe`, pgBin: `${exe}\\pgsql\\bin`, serverMain: `${exe}\\server\\dist\\api\\index.js` };
  const m = makeMachine(); m.procs = m.procs.map((p) => (p.name === 'node.exe' ? { ...p, path: p2.nodeExe, cmd: p.cmd.split(paths.nodeExe).join(p2.nodeExe) } : p));
  m.procs.find((p) => p.name === 'postgres.exe').path = `${p2.pgBin}\\postgres.exe`;
  const r = await V.runVerification({ paths: p2, appVersion: VERSION, deps: depsOf(m), options: {}, store: {} });
  assert.equal(by(r, 'port').status, V.PASS, by(r, 'port').summary); assert.equal(by(r, 'singleApi').status, V.PASS); assert.equal(by(r, 'dbPort').status, V.PASS);
});

// ---- installation-time check: only things that mean "the installation does not work" may undo an installation -------------------------
test('install-check: only the fatal list can FAIL; a stopped Main computer, low disk or a stale restart marker never roll back a working install', async () => {
  const m = makeMachine(); m.free = 100 * 1024 ** 2; // low disk would FAIL a normal verification
  const normal = await run(m); assert.equal(by(normal, 'backup').status, V.FAIL);
  const inst = await run(m, { options: { installCheck: true }, store: { beforeReboot: { bootId: 999 } } });
  assert.equal(by(inst, 'backup').status, V.WARN); assert.match(by(inst, 'backup').summary, /does not stop the installation/);
  assert.ok(!inst.checks.some((c) => c.id === 'reboot'), 'the restart marker is ignored while installing');
  assert.notEqual(inst.overall, V.FAIL);
  const bad = makeMachine(); bad.http['GET /api/health'] = null; bad.listeners[3001] = []; bad.procs = bad.procs.filter((p) => p.pid !== API_PID);
  const failed = await run(bad, { options: { installCheck: true } });
  assert.equal(failed.overall, V.FAIL, 'a service that does not answer still fails the installation');
  for (const id of ['files', 'winComponents', 'runtime', 'dbService', 'dbPort', 'dbReady', 'apiTask', 'apiHealth', 'port', 'singleApi']) assert.ok(V.INSTALL_FATAL.has(id), id);
  for (const id of ['backup', 'reboot', 'upgrade', 'mainReachable', 'collisions', 'noCloud', 'boundary', 'firewall', 'shop', 'migrations']) assert.ok(!V.INSTALL_FATAL.has(id), id);
});
test('install-check on a Network counter whose Main computer is off does not fail the installation', async () => {
  const m = makeMachine(); setModeCounter(m);
  const r = await run(m, { options: { installCheck: true } });
  assert.equal(by(r, 'mainReachable').status, V.WARN); assert.notEqual(r.overall, V.FAIL);
});
function setModeCounter(m) {
  Object.assign(m.json[norm(paths.runtimeJson)], { mode: 'network-terminal', edition: 'network', mainHost: '192.168.1.5' });
  m.sc.qc = { ...m.sc.qc, startType: 'DISABLED' }; m.sc.query = { state: 'STOPPED' }; m.listeners = {}; m.procs = []; m.http['GET /api/health'] = null; m.http['GET http://192.168.1.5/api/health'] = null;
}

// ---- upgrade snapshot: one unreadable figure must not turn the whole comparison into a failure --------------------------------
test('upgrade snapshot: a table that does not exist gives null for that figure only; the rest still compares', async () => {
  const m = makeMachine(); m.snapThrows.add('stockUnits'); m.snapThrows.add('creditTotal');
  const side = 'myshop_test-shop_20261013-090000_1.2.2_pre-upgrade.dump.json';
  m.dirs[norm(paths.backups)] = [side]; m.json[norm(`${paths.backups}\\${side}`)] = { appVersion: '1.2.2', shop: 'test-shop', rowCounts: { sales: 12, products: 3 }, totals: { stockUnits: 30, creditTotal: 9000 } };
  const c = by(await run(m), 'upgrade');
  assert.equal(c.status, V.PASS, c.detail); assert.match(c.detail, /sales: 12 -> 12/); assert.ok(!/stockUnits/.test(c.detail), 'the unreadable figure is skipped, not compared');
  const snap = await V.snapshot(depsOf(m), {}, m.env);
  assert.equal(snap.stockUnits, null); assert.equal(snap.sales, 12); assert.equal(snap.shop, 'Test Shop');
});
test('Cloud-only features reachable in Standalone: FAIL naming them', async () => {
  const m = makeMachine(); m.http['GET /api/rider/me'] = { status: 401, json: {} }; m.http['GET /api/auth/organizations'] = { status: 200, json: [] };
  const c = by(await run(m), 'boundary');
  assert.equal(c.status, V.FAIL); assert.match(c.detail, /Rider management/); assert.match(c.detail, /organisation \/ tenant/);
});
test('edition boundary: every Cloud-only route is probed and "not found" passes', async () => {
  const seen = []; const m = makeMachine(); const d = depsOf(m); const orig = d.http.get;
  d.http.get = async (port, p, o) => { seen.push(`${(o && o.method) || 'GET'} ${p}`); return orig(port, p, o); };
  const r = await V.runVerification({ paths, appVersion: VERSION, deps: d, options: {}, store: {} });
  assert.equal(by(r, 'boundary').status, V.PASS);
  for (const [method, p] of V.CLOUD_ONLY_PATHS) assert.ok(seen.includes(`${method} ${p}`), p);
  for (const need of ['/api/platform/auth/login', '/api/mobile/shop/demo', '/api/shop/order-center', '/api/shop/voice-orders', '/api/auth/organizations']) assert.ok(V.CLOUD_ONLY_PATHS.some(([, p]) => p === need), need);
});
test('Internet use: a connection to a public address is a WARN; LAN and loopback are fine', async () => {
  const m = makeMachine(); m.established = [{ pid: API_PID, remote: '192.168.1.20' }, { pid: API_PID, remote: '127.0.0.1' }];
  assert.equal(by(await run(m), 'noCloud').status, V.PASS);
  m.established.push({ pid: API_PID, remote: '52.1.2.3' });
  assert.equal(by(await run(m), 'noCloud').status, V.WARN);
});

// ---- backup --------------------------------------------------------------------------------------------------------------------
test('backup check: tools and a writable, roomy folder pass; a broken tool or a full disk fail; nothing existing is touched', async () => {
  const m = makeMachine(); m.dirs[norm(paths.backups)] = ['myshop_x_20261012-233000_1.2.3_auto.dump', 'myshop_x_20261012-233000_1.2.3_auto.dump.json'];
  const r = await run(m);
  assert.equal(by(r, 'backup').status, V.PASS); assert.match(by(r, 'backup').detail, /1 backup file/);
  m.toolCode = 3221225781; assert.equal(by(await run(m), 'backup').status, V.FAIL);
  const m2 = makeMachine(); m2.free = 100 * 1024 ** 2; assert.equal(by(await run(m2), 'backup').status, V.FAIL);
  const m3 = makeMachine(); m3.writeProbeError = 'ENOSPC: no space left'; assert.equal(by(await run(m3), 'backup').status, V.FAIL);
});

// ---- restart recovery ----------------------------------------------------------------------------------------------------------
test('restart recovery: marker before, PASS after Windows restarted and MyShop came back by itself', async () => {
  const m = makeMachine();
  const before = await run(m, { options: { beforeReboot: true } });
  assert.equal(by(before, 'reboot').status, V.INFO); assert.match(by(before, 'reboot').summary, /Restart verification pending/);
  const store = { beforeReboot: before.state.markBeforeReboot };
  assert.equal(by(await run(m, { store }), 'reboot').status, V.INFO, 'same boot: still pending');
  m.bootId = 1001; m.bootTimeMs = Date.parse('2026-10-13T10:05:00Z'); m.procs.find((p) => p.pid === SUP_PID).startedMs = m.bootTimeMs + 30000;
  const after = await run(m, { store });
  assert.equal(by(after, 'reboot').status, V.PASS); assert.equal(after.state.rebootChecked, true);
  assert.match(by(after, 'reboot').summary, /came back by itself/);
});
test('restart recovery: FAIL when the service did not start by itself after the restart', async () => {
  const m = makeMachine(); m.bootId = 1002; m.bootTimeMs = Date.parse('2026-10-13T10:05:00Z'); // supervisor still has its pre-boot start time
  const r = await run(m, { store: { beforeReboot: { bootId: 1000 } } });
  assert.equal(by(r, 'reboot').status, V.FAIL);
});
test('no restart test pending: the check is hidden, not shown as skipped noise', async () => {
  const r = await run(makeMachine());
  assert.ok(!r.checks.some((c) => c.id === 'reboot')); assert.ok(r.hidden.includes('reboot'));
});

// ---- upgrade data preservation ------------------------------------------------------------------------------------------------
test('upgrade preservation: compares counts and totals with the pre-upgrade backup; PASS when nothing is lost', async () => {
  const m = makeMachine();
  m.dirs[norm(paths.backups)] = ['myshop_test-shop_20261013-090000_1.2.2_pre-upgrade.dump', 'myshop_test-shop_20261013-090000_1.2.2_pre-upgrade.dump.json'];
  m.json[norm(`${paths.backups}\\myshop_test-shop_20261013-090000_1.2.2_pre-upgrade.dump.json`)] = { appVersion: '1.2.2', shop: 'Test Shop', rowCounts: { sales: 12, products: 3, khataEntries: 2, customers: 5 }, totals: { stockUnits: 30, salesTotal: 4500, debitTotal: 9000 } };
  const r = await run(m);
  assert.equal(by(r, 'upgrade').status, V.PASS); assert.match(by(r, 'upgrade').summary, /1\.2\.2 to 1\.2\.4/);
  assert.ok(r.state.upgradeComparedName);
  const again = await run(m, { store: { upgradeCompared: [r.state.upgradeComparedName] } });
  assert.ok(!again.checks.some((c) => c.id === 'upgrade'), 'already compared: not repeated');
});
test('upgrade preservation: FAIL when sales, stock or the shop identity went missing', async () => {
  const m = makeMachine();
  const side = `${paths.backups}\\myshop_test-shop_20261013-090000_1.2.2_pre-upgrade.dump.json`;
  m.dirs[norm(paths.backups)] = ['myshop_test-shop_20261013-090000_1.2.2_pre-upgrade.dump.json'];
  m.json[norm(side)] = { appVersion: '1.2.2', shop: 'Another Shop', rowCounts: { sales: 20, products: 3 }, totals: { stockUnits: 99 } };
  const c = by(await run(m), 'upgrade');
  assert.equal(c.status, V.FAIL);
  for (const w of ['sales went down \\(20 -> 12\\)', 'stockUnits went down \\(99 -> 30\\)', 'shop identity changed']) assert.match(c.detail, new RegExp(w));
});
test('no upgrade happened: the check is hidden', async () => {
  assert.ok(!(await run(makeMachine())).checks.some((c) => c.id === 'upgrade'));
});

// ---- report: one folder, nothing secret ---------------------------------------------------------------------------------------
function tmpdir() { return fs.mkdtempSync(path.join(os.tmpdir(), 'myshop-verify-')); }
function readAll(dir) { const out = []; (function walk(d) { for (const f of fs.readdirSync(d)) { const p = path.join(d, f); fs.statSync(p).isDirectory() ? walk(p) : out.push([p, fs.readFileSync(p, 'utf8')]); } })(dir); return out; }

test('report folder: REPORT.html + REPORT.txt + results.json + logs + windows, verdict first, no secrets anywhere', async () => {
  const m = makeMachine();
  m.text[norm(`${paths.logs}\\provision.log`)] = `[provision] database myshop_local\r\nDATABASE_URL=postgres://myshop_app:${SECRET}@127.0.0.1:5433/myshop_local\r\nJWT_SECRET=${SECRET}\r\nAuthorization: Bearer ${JWT}\r\nsession ${JWT}\r\npassword: ${SECRET}\r\n`;
  m.text[norm(`${paths.logs}\\server.log`)] = `started with PGPASSWORD=${SECRET} --pwfile=C:\\tmp\\pw\r\n`;
  const r = await run(m);
  const out = tmpdir();
  const dir = writeReport({ result: r, paths, deps: depsOf(m), outBase: out, now: new Date(2026, 9, 13, 10, 15, 0) });
  assert.equal(path.basename(dir), '2026-10-13-101500');
  for (const f of ['REPORT.html', 'REPORT.txt', 'results.json', 'logs\\provision.log', 'logs\\server.log', 'logs\\installer.log', 'windows\\task.xml', 'windows\\firewall.txt', 'windows\\processes.txt', 'windows\\service-MyShopPostgres.txt']) assert.ok(fs.existsSync(path.join(dir, f)), f);
  assert.equal(fs.readFileSync(path.join(dir, 'REPORT.txt'), 'utf8').split(/\r?\n/)[0], 'MYSHOP INSTALLATION: PASS');
  assert.match(fs.readFileSync(path.join(dir, 'REPORT.html'), 'utf8'), /MYSHOP INSTALLATION: PASS/);
  for (const [file, text] of readAll(dir)) { assert.ok(!text.includes(SECRET), `secret in ${file}`); assert.ok(!text.includes(JWT), `jwt in ${file}`); assert.ok(!/\.env/.test(path.basename(file)), 'no .env file'); }
  assert.match(fs.readFileSync(path.join(dir, 'logs', 'provision.log'), 'utf8'), /postgres:\/\/\*\*\*/);
  assert.match(fs.readFileSync(path.join(dir, 'logs', 'installer.log'), 'utf8'), /not found/);
});
test('report is written even when the machine probes crash, and says FAIL on the first line', async () => {
  const m = makeMachine(); delete m.json[norm(paths.runtimeJson)]; m.throwIn = 'sc';
  const r = await run(m);
  const deps = depsOf(m);
  const out = tmpdir();
  const dir = writeReport({ result: r, paths, deps, outBase: out });
  assert.equal(fs.readFileSync(path.join(dir, 'REPORT.txt'), 'utf8').split(/\r?\n/)[0], 'MYSHOP INSTALLATION: FAIL');
  assert.ok(fs.existsSync(path.join(dir, 'windows', 'service-MyShopPostgres.txt')), 'a failed Windows query leaves a note, not a missing report');
  assert.match(fs.readFileSync(path.join(dir, 'REPORT.html'), 'utf8'), /View technical details/);
  assert.match(fs.readFileSync(path.join(dir, 'REPORT.html'), 'utf8'), /Database setup did not complete\. MyShop cannot start\./);
});
test('report text is plain language: no PowerShell or parameter names in the summaries', async () => {
  const m = makeMachine(); delete m.json[norm(paths.runtimeJson)];
  const r = await run(m);
  for (const c of r.checks) assert.ok(!/Get-NetTCPConnection|LocalPort|runtime\.json DbPort|ParameterArgument/.test(c.summary), c.summary);
});
test('sanitize removes connection strings, tokens, passwords and key=value secrets; keeps ordinary words', () => {
  const s = sanitize(`postgresql://u:p@h/db  password=abc token: xyz api_key="k k" Bearer abc.def.ghi ${JWT}  the password is in the vault`);
  assert.ok(!/u:p@h|abc\b|xyz|k k|abc\.def|eyJ/.test(s), s);
  assert.match(s, /the password is in the vault/);
});

// ---- the command line ---------------------------------------------------------------------------------------------------------------
test('CLI: --verify writes one report, returns 0 for PASS and 1 for FAIL, and records its state', async () => {
  const m = makeMachine(); const cfg = tmpdir(); const out = tmpdir();
  const p = { ...paths, dataRoot: cfg };
  const logs = []; let opened = null;
  let r = await runVerifyCli({ argv: ['--verify', '--open', '--out', out], paths: p, appVersion: VERSION, deps: depsOf(m), log: (l) => logs.push(l), defaultOut: tmpdir(), openPath: (f) => { opened = f; } });
  assert.equal(r.code, 0); assert.match(opened, /REPORT\.html$/); assert.equal(logs[0], 'MYSHOP INSTALLATION: PASS');
  assert.ok(fs.existsSync(path.join(cfg, 'verify-state.json')));
  delete m.json[norm(paths.runtimeJson)];
  r = await runVerifyCli({ argv: ['--verify', '--out', out], paths: p, appVersion: VERSION, deps: depsOf(m), log: () => {}, defaultOut: tmpdir() });
  assert.equal(r.code, 1); assert.equal(r.result.verdict, 'MYSHOP INSTALLATION: FAIL');
});
test('CLI: not an administrator -> asks Windows once; if permission is refused it still checks and reports', async () => {
  const m = makeMachine(); m.admin = false; const cfg = tmpdir();
  const p = { ...paths, dataRoot: cfg }; let args = null;
  let r = await runVerifyCli({ argv: ['--verify', '--open'], paths: p, appVersion: VERSION, deps: depsOf(m), defaultOut: tmpdir(), relaunchElevated: async (a) => { args = a; return 0; } });
  assert.equal(r.code, 0); assert.deepEqual(args, ['--verify', '--open', '--elevated']); assert.equal(r.dir, null, 'the elevated copy writes the report');
  r = await runVerifyCli({ argv: ['--verify'], paths: p, appVersion: VERSION, deps: depsOf(m), defaultOut: tmpdir(), relaunchElevated: async () => 1223 });
  assert.ok(r.dir && fs.existsSync(path.join(r.dir, 'REPORT.html'))); assert.equal(r.result.machine['Administrator permission'], 'no (some checks could not run)');
});
test('CLI: installer mode waits for the service to answer, then fails the install when it never does', async () => {
  const m = makeMachine(); m.http['GET /api/health'] = null; m.listeners[3001] = []; m.procs = m.procs.filter((p) => p.pid !== API_PID);
  const t0 = Date.now();
  const r = await runVerifyCli({ argv: ['--verify', '--install-check', '--out', tmpdir()], paths: { ...paths, dataRoot: tmpdir() }, appVersion: VERSION, deps: depsOf(m), defaultOut: tmpdir(), waitSeconds: 1 });
  assert.equal(r.code, 1); assert.ok(Date.now() - t0 >= 900);
});
test('CLI: restart marker round trip through the state file (before, then after a restart)', async () => {
  const m = makeMachine(); const cfg = tmpdir(); const p = { ...paths, dataRoot: cfg };
  await runVerifyCli({ argv: ['--verify', '--before-reboot', '--no-elevate', '--out', tmpdir()], paths: p, appVersion: VERSION, deps: depsOf(m), defaultOut: tmpdir() });
  assert.ok(JSON.parse(fs.readFileSync(path.join(cfg, 'verify-state.json'), 'utf8')).beforeReboot);
  m.bootId = 1001; m.bootTimeMs = Date.parse('2026-10-13T10:05:00Z'); m.procs.find((x) => x.pid === SUP_PID).startedMs = m.bootTimeMs + 20000;
  const r = await runVerifyCli({ argv: ['--verify', '--no-elevate', '--out', tmpdir()], paths: p, appVersion: VERSION, deps: depsOf(m), defaultOut: tmpdir() });
  assert.match(r.result.checks.find((c) => c.id === 'reboot').summary, /came back by itself/);
  assert.equal(JSON.parse(fs.readFileSync(path.join(cfg, 'verify-state.json'), 'utf8')).beforeReboot, undefined);
});

// ---- parsers (real Windows output shapes) ----------------------------------------------------------------------------------------
test('sc qc parser reads start type, account and the service program (the old inline regex never matched)', () => {
  const out = `[SC] QueryServiceConfig SUCCESS\r\n\r\nSERVICE_NAME: MyShopPostgres\r\n        TYPE               : 10  WIN32_OWN_PROCESS  \r\n        START_TYPE         : 2   AUTO_START\r\n        ERROR_CONTROL      : 1   NORMAL\r\n        BINARY_PATH_NAME   : "C:\\Program Files\\MyShop POS\\resources\\pgsql\\bin\\pg_ctl.exe" runservice -N "MyShopPostgres" -D "C:\\ProgramData\\MyShop\\pgdata" -w\r\n        SERVICE_START_NAME : NT AUTHORITY\\NetworkService\r\n`;
  const q = parseScQc(out);
  assert.match(q.startType, /AUTO_START/); assert.match(q.account, /NetworkService/); assert.match(q.binary, /^"C:\\Program Files\\MyShop POS\\resources\\pgsql\\bin\\pg_ctl\.exe" runservice/);
  assert.equal(parseScQc('FAILED 1060'), null);
  assert.deepEqual(parseScQuery('        STATE              : 4  RUNNING \r\n'), { state: 'RUNNING' });
  assert.equal(parseScQuery(''), null);
});
test('netstat parser reads IPv4 and IPv6 listeners and established connections', () => {
  const out = `  Proto  Local Address          Foreign Address        State           PID\r\n  TCP    127.0.0.1:3001         0.0.0.0:0              LISTENING       3276\r\n  TCP    [::1]:5433             [::]:0                 LISTENING       8052\r\n  TCP    0.0.0.0:445            0.0.0.0:0              LISTENING       4\r\n  TCP    127.0.0.1:50673        127.0.0.1:5433         ESTABLISHED     3276\r\n  TCP    192.168.1.5:50700      52.1.2.3:443           ESTABLISHED     3276\r\n  UDP    0.0.0.0:123            *:*                                    1000\r\n`;
  const rows = parseNetstat(out);
  assert.equal(rows.length, 5);
  assert.deepEqual(rows.filter((r) => r.state === 'LISTENING' && r.port === 3001).map((r) => [r.address, r.pid]), [['127.0.0.1', 3276]]);
  assert.equal(rows.find((r) => r.port === 5433 && r.state === 'LISTENING').address, '::1');
  assert.equal(rows.find((r) => r.state === 'ESTABLISHED' && r.remotePort === 443).remote, '52.1.2.3');
});
test('schtasks and psql parsers', () => {
  assert.deepEqual(parseSchtasksCsv('"\\MyShop POS API","At system start up","Running"\r\n'), { state: 'Running' });
  assert.equal(parseSchtasksCsv('ERROR: The system cannot find the file specified.'), null);
  assert.deepEqual(parsePsqlRows('3|30|12|4500.00|5|2|9000.00|9000.00|Shop | Name\r\n', 9), [['3', '30', '12', '4500.00', '5', '2', '9000.00', '9000.00', 'Shop | Name']]);
});
