// Verify Installation across the three ways a PC is used (Simple, Network Main computer, Network counter), the
// local-only networking rules, and the Windows component the database needs (Visual C++ runtime).
// Run: node --test electron/runtime/verify.modes.test.js
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const V = require('./verify');
const { paths, VERSION, norm, makeMachine, depsOf, API_PID } = require('./fixtures/fakeMachine');

const run = (m, extra = {}) => V.runVerification({ paths, appVersion: VERSION, deps: depsOf(m), options: {}, store: {}, ...extra });
const by = (r, id) => r.checks.find((c) => c.id === id);
const setMode = (m, mode, extra = {}) => { Object.assign(m.json[norm(paths.runtimeJson)], { mode, edition: mode === 'simple' ? 'simple' : 'network', ...extra }); };

function mainPc() {
  const m = makeMachine(); setMode(m, 'network-main');
  m.listeners[3001] = [{ pid: API_PID, address: '0.0.0.0' }];
  m.http['GET /api/health'] = { status: 200, json: { status: 'healthy', database: 'connected', edition: 'network', mode: 'network-main', appVersion: VERSION } };
  m.http['GET /api/setup/status'] = { status: 200, json: { provisioned: true, edition: 'network', mode: 'network-main', shopName: 'Test Shop' } };
  return m;
}
function counterPc(main = '192.168.1.5') {
  const m = makeMachine(); setMode(m, 'network-terminal', { mainHost: main });
  m.sc.qc = { startType: '4   DISABLED', account: 'NT AUTHORITY\\NetworkService', binary: m.sc.qc.binary };
  m.sc.query = { state: 'STOPPED' };
  m.listeners = {}; m.procs = []; m.task.query = null; m.firewall = null; m.http['GET /api/health'] = null;
  m.http[`GET http://${main}/api/health`] = { status: 200, json: { status: 'healthy', database: 'connected', edition: 'network', mode: 'network-main', appVersion: VERSION } };
  return m;
}

test('Network Main computer: listens on the shop LAN, firewall present, healthy -> PASS', async () => {
  const r = await run(mainPc());
  assert.equal(r.verdict, 'MYSHOP INSTALLATION: PASS', JSON.stringify(r.checks.filter((c) => c.status === V.FAIL)));
  assert.match(by(r, 'port').summary, /shop network/);
  assert.match(by(r, 'apiHealth').summary, /Network edition/);
});
test('Network Main computer that only listens on itself: FAIL (counters could not connect)', async () => {
  const m = mainPc(); m.listeners[3001] = [{ pid: API_PID, address: '127.0.0.1' }];
  const c = by(await run(m), 'port');
  assert.equal(c.status, V.FAIL); assert.match(c.summary, /counters cannot connect/);
});
test('Simple PC that is reachable from other computers: FAIL (local-only networking rule)', async () => {
  const m = makeMachine(); m.listeners[3001] = [{ pid: API_PID, address: '0.0.0.0' }];
  const c = by(await run(m), 'port');
  assert.equal(c.status, V.FAIL); assert.match(c.summary, /reachable from other computers/);
});
test('the service still reports another mode than the one chosen: WARN, not FAIL (it switches within a minute)', async () => {
  const m = makeMachine(); setMode(m, 'network-main'); m.listeners[3001] = [{ pid: API_PID, address: '0.0.0.0' }];
  assert.equal(by(await run(m), 'apiHealth').status, V.WARN);
});

test('Network counter: no database, Main computer reachable -> PASS; checks that need a local database are hidden', async () => {
  const r = await run(counterPc());
  assert.equal(r.verdict, 'MYSHOP INSTALLATION: PASS', JSON.stringify(r.checks.filter((c) => c.status !== V.PASS && c.status !== V.INFO)));
  assert.match(by(r, 'counterDb').summary, /runs no database/);
  assert.match(by(r, 'mainReachable').summary, /192\.168\.1\.5/);
  for (const id of ['dbService', 'dbPort', 'dbReady', 'migrations', 'apiTask', 'firewall', 'apiHealth', 'port', 'singleApi', 'boundary', 'backup', 'upgrade']) assert.ok(!r.checks.some((c) => c.id === id), `${id} should not be shown on a counter`);
});
test('Network counter still running a database: FAIL', async () => {
  const m = counterPc(); m.sc.query = { state: 'RUNNING' };
  assert.equal(by(await run(m), 'counterDb').status, V.FAIL);
});
test('Network counter: Main computer not answering / wrong kind of computer / different version', async () => {
  let m = counterPc(); m.http['GET http://192.168.1.5/api/health'] = null;
  let c = by(await run(m), 'mainReachable'); assert.equal(c.status, V.FAIL); assert.match(c.hint, /Private/);
  m = counterPc(); m.http['GET http://192.168.1.5/api/health'] = { status: 200, json: { status: 'healthy', database: 'connected', edition: 'simple', mode: 'simple', appVersion: VERSION } };
  assert.equal(by(await run(m), 'mainReachable').status, V.FAIL);
  m = counterPc(); m.http['GET http://192.168.1.5/api/health'].json.appVersion = '1.2.9';
  assert.equal(by(await run(m), 'mainReachable').status, V.WARN);
  m = counterPc(); delete m.json[norm(paths.runtimeJson)].mainHost;
  assert.equal(by(await run(m), 'mainReachable').status, V.FAIL);
});
test('Network counter restart recovery: reconnects to the Main computer by itself', async () => {
  const m = counterPc(); m.bootId = 1001;
  const r = await run(m, { store: { beforeReboot: { bootId: 1000 } } });
  assert.equal(by(r, 'reboot').status, V.PASS); assert.match(by(r, 'reboot').summary, /reconnected to its Main computer/);
  m.http['GET http://192.168.1.5/api/health'] = null;
  assert.equal(by(await run(m, { store: { beforeReboot: { bootId: 1000 } } }), 'reboot').status, V.FAIL);
});

test('Visual C++ runtime missing (the database cannot be created without it): FAIL with the exact fix, even when nothing is set up yet', async () => {
  const m = makeMachine(); m.existing.delete(norm('C:\\Windows\\System32\\vcruntime140.dll'));
  delete m.json[norm(paths.runtimeJson)]; // as on the failed clean PC
  const r = await run(m);
  const c = by(r, 'winComponents');
  assert.equal(c.status, V.FAIL); assert.match(c.summary, /Windows component/); assert.match(c.hint, /Visual C\+\+ Redistributable 2015-2022 \(x64\)/);
  assert.equal(by(r, 'runtime').status, V.FAIL);
});
test('upgrade comparison uses the OLD version\'s pre-upgrade backup even when the new service made a newer one, and matches the shop by its short name', async () => {
  const m = makeMachine();
  const oldFile = 'myshop_test-shop_20261013-090000_1.2.2_pre-upgrade.dump.json';
  const newFile = 'myshop_test-shop_20261013-090500_1.2.4_pre-upgrade.dump.json'; // made by the new service itself (same version as now)
  m.dirs[norm(paths.backups)] = [oldFile, newFile];
  m.json[norm(`${paths.backups}\\${oldFile}`)] = { appVersion: '1.2.2', shop: 'test-shop', rowCounts: { sales: 12, products: 3 }, totals: { stockUnits: 30 } };
  m.json[norm(`${paths.backups}\\${newFile}`)] = { appVersion: '1.2.4', shop: 'test-shop', rowCounts: { sales: 12 } };
  const c = by(await run(m), 'upgrade');
  assert.equal(c.status, V.PASS, c.detail); assert.match(c.detail, /1\.2\.2_pre-upgrade/); assert.match(c.detail, /sales: 12 -> 12/); assert.match(c.detail, /stockUnits: 30 -> 30/);
});

// ---- the owner-facing report page (UI/UX: verdict first, a next step, a short plain summary, status never by colour alone) ----
const R = require('./verifyReport');

test('owner summary is a handful of plain lines, each with a glyph AND a word; technical checks are collapsed', async () => {
  const r = await run(makeMachine());
  const lines = R.ownerSummary(r);
  assert.ok(lines.length >= 5 && lines.length <= 7, `${lines.length} lines`);
  assert.deepEqual(lines.map((l) => l.title).slice(0, 5), ['Application installed', 'Local database', 'MyShop service', 'Backup', 'Standalone edition']);
  assert.ok(lines.every((l) => l.status === V.PASS));
  const html = R.renderHtml(r);
  assert.match(html, /<h1 class="verdict pass" role="status">MYSHOP INSTALLATION: PASS<\/h1>/);
  assert.match(html, /<details class="tech"><summary>Technical details \(\d+ checks\)/);
  assert.match(html, /<span class="word">OK<\/span>/, 'a visible word, not only a coloured dot');
  assert.match(html, /class="mark" aria-hidden="true"/, 'the glyph is decorative for screen readers; the word carries the meaning');
  assert.match(html, /prefers-color-scheme:dark/);
  assert.match(R.renderText(r).split(/\r?\n/).slice(0, 2).join('|'), /^MYSHOP INSTALLATION: PASS\|Next step: Everything MyShop needs is working/);
});
test('FAIL page: verdict, ONE direct next-step sentence from the failing check, plain problem list, no jargon', async () => {
  const m = makeMachine(); delete m.json[norm(paths.runtimeJson)];
  const r = await run(m);
  assert.match(R.nextAction(r), /^Run the MyShop installer again, or open MyShop and choose Repair installation\. If it still fails, send this whole report folder to support\. Do not use this PC for sales yet\.$/);
  const html = R.renderHtml(r);
  assert.match(html, /<h1 class="verdict fail" role="status">MYSHOP INSTALLATION: FAIL<\/h1>/);
  assert.match(html, /<span class="word">Problem<\/span>/); assert.match(html, /<span class="word">Not checked<\/span>/);
  assert.ok(!/What needs attention/.test(html), 'a problem already said in the summary is not repeated');
  const two = makeMachine(); two.listeners[3001] = [{ pid: 777, address: '127.0.0.1' }]; two.http['GET /api/health'] = null;
  two.procs = two.procs.filter((p) => p.pid !== API_PID).concat([{ pid: 777, ppid: 1, name: 'node.exe', path: 'C:\\other\\node.exe', cmd: 'node x', startedMs: 1 }]);
  assert.match(R.renderHtml(await run(two)), /What needs attention/, 'a second, different problem in the same area is listed');
  const visible = html.replace(/<details[\s\S]*?<\/details>/g, ''); // what the owner sees without expanding anything
  assert.ok(!/runtime\.json|pgPort|ParameterArgument|Get-NetTCPConnection|EADDRINUSE|PID|pid /.test(visible.replace(/<style>[\s\S]*?<\/style>/, '')), 'no developer words outside the collapsed technical details');
  assert.ok(R.ownerSummary(r).some((l) => l.status === V.FAIL && /Database setup did not complete/.test(l.text)));
});
test('PASS WITH ISSUES next step tells the owner they may continue', async () => {
  const m = makeMachine(); m.text[norm(`${paths.logs}\\server.log`)] = 'Error: listen EADDRINUSE: address already in use\r\n';
  const r = await run(m);
  assert.equal(r.overall, V.WARN); assert.match(R.nextAction(r), /may continue/);
});
test('sanitize also removes e-mail addresses and long numbers (phone / card style), but keeps timestamps, ports and short ids', () => {
  const s = R.sanitize('customer ali@example.com phone 03001234567 card 4111111111111111 at 2026-10-13T05:38:45.187Z port 3001 pid 4100 backup 20261012-233000');
  assert.ok(!/ali@example|03001234567|4111111111111111/.test(s), s);
  assert.match(s, /2026-10-13T05:38:45\.187Z/); assert.match(s, /port 3001 pid 4100/); assert.match(s, /20261012-233000/);
});

// ---- security: the elevated copy cannot be steered, and its state cannot be tampered with by an ordinary user ----
const fs = require('fs'); const os = require('os'); const nodePath = require('path');
const { runVerifyCli } = require('./verifyCli');
const tmp = () => fs.mkdtempSync(nodePath.join(os.tmpdir(), 'myshop-sec-'));

test('--out outside the allowed folders is ignored (an elevated run never writes where a caller points it)', async () => {
  const m = makeMachine(); const home = tmp(); const hostile = nodePath.join(tmp(), 'x'); // outside the default folder
  const defaultOut = nodePath.join(home, 'Documents', 'MyShop Diagnostics');
  const lines = [];
  const r = await runVerifyCli({ argv: ['--verify', '--no-elevate', '--out', 'C:\\Windows\\System32\\evil'], paths: { ...paths, dataRoot: tmp(), logs: nodePath.join(home, 'logs') }, appVersion: VERSION, deps: depsOf(m), log: (l) => lines.push(l), defaultOut });
  assert.ok(r.dir.startsWith(defaultOut), r.dir); assert.ok(!fs.existsSync('C:\\Windows\\System32\\evil'));
  assert.match(lines.join('\n'), /not an allowed place/);
  const ok = await runVerifyCli({ argv: ['--verify', '--no-elevate', '--out', nodePath.join(home, 'logs', 'install-verify')], paths: { ...paths, dataRoot: tmp(), logs: nodePath.join(home, 'logs') }, appVersion: VERSION, deps: depsOf(m), defaultOut });
  assert.ok(ok.dir.startsWith(nodePath.join(home, 'logs', 'install-verify')), 'the installer\'s own folder under the logs folder is allowed');
  assert.ok(hostile);
});
test('the state file is written to the data folder, never to the config folder every Windows user may change', async () => {
  const m = makeMachine(); const data = tmp(); const cfg = tmp();
  await runVerifyCli({ argv: ['--verify', '--no-elevate', '--out', tmp()], paths: { ...paths, dataRoot: data, config: cfg }, appVersion: VERSION, deps: depsOf(m), defaultOut: tmp() });
  assert.ok(fs.existsSync(nodePath.join(data, 'verify-state.json'))); assert.ok(!fs.existsSync(nodePath.join(cfg, 'verify-state.json')));
});
test('restart marker that cannot be recorded (no administrator rights) is reported as a WARN, not promised', async () => {
  const m = makeMachine(); const blocker = tmp(); const file = nodePath.join(blocker, 'a-file'); fs.writeFileSync(file, 'x');
  const r = await runVerifyCli({ argv: ['--verify', '--no-elevate', '--before-reboot', '--out', tmp()], paths: { ...paths, dataRoot: nodePath.join(file, 'cannot-be-a-folder') }, appVersion: VERSION, deps: depsOf(m), defaultOut: tmp() });
  const c = r.result.checks.find((x) => x.id === 'reboot');
  assert.equal(c.status, V.WARN); assert.match(c.hint, /permission prompt/); assert.equal(r.result.overall, V.WARN);
});
test('a counter\'s Main-computer address from a user-writable file is validated before anything is contacted', async () => {
  const m = counterPc('http://evil/x?y'); delete m.http['GET http://http://evil/x?y/api/health'];
  const c = by(await run(m), 'mainReachable');
  assert.equal(c.status, V.FAIL); assert.match(c.summary, /not a valid computer name or address/);
});

// ---- QA review: secret shapes the first sanitizer missed, and what else must stay out of a report ---------------------------------------
test('sanitize: JSON-quoted secrets, PostgreSQL statement logs, Authorization headers of any scheme, --token style arguments', () => {
  const cases = [
    ['{"password":"hunter2","JWT_SECRET":"abc.def","DB_APP_PASSWORD": "x y"}', /hunter2|abc\.def|x y/],
    ["STATEMENT:  ALTER ROLE myshop_app LOGIN PASSWORD 'S3cr3t'", /S3cr3t/],
    ["CREATE ROLE x LOGIN PASSWORD 'it''s a secret'", /secret'|it''s/],
    ['Authorization: Basic dXNlcjpwYXNzd29yZA==', /dXNlcjpwYXNzd29yZA/],
    ['node app.js --token abc123 --api-key=zz99', /abc123|zz99/],
  ];
  for (const [text, leak] of cases) assert.ok(!leak.test(R.sanitize(text)), `${text} -> ${R.sanitize(text)}`);
  assert.equal(R.sanitize('the password is in the vault'), 'the password is in the vault');
});
test('results.json stays valid JSON after redaction, and no secret or shop name reaches any file of a report', async () => {
  const { SECRET, JWT } = require('./fixtures/fakeMachine');
  const m = makeMachine();
  m.text[norm(`${paths.logs}\\supervisor.log`)] = `{"password":"${SECRET}","note":"x"}\r\nSTATEMENT: ALTER ROLE r PASSWORD '${SECRET}'\r\nAuthorization: Basic ${Buffer.from(SECRET).toString('base64')}\r\nstart --token ${SECRET}\r\n`;
  m.text[norm(`${paths.logs}\\postgres-Mon.log`)] = `ERROR: bad ${JWT}\r\n`; m.dirs[norm(paths.logs)] = ['postgres-Mon.log'];
  const r = await run(m);
  const dir = R.writeReport({ result: r, paths, deps: depsOf(m), outBase: tmp() });
  const all = []; (function walk(d) { for (const f of fs.readdirSync(d)) { const p = nodePath.join(d, f); fs.statSync(p).isDirectory() ? walk(p) : all.push([p, fs.readFileSync(p, 'utf8')]); } })(dir);
  for (const [f, t] of all) { assert.ok(!t.includes(SECRET) && !t.includes(JWT) && !t.includes(Buffer.from(SECRET).toString('base64')), f); assert.ok(!/Test Shop/.test(t), `shop name in ${f}`); }
  JSON.parse(fs.readFileSync(nodePath.join(dir, 'results.json'), 'utf8'));
});
test('processes.txt lists MyShop\'s own processes only; other programs\' command lines are not copied', async () => {
  const m = makeMachine(); m.procs.push({ pid: 901, ppid: 1, name: 'node.exe', path: 'C:\\Users\\x\\app\\node.exe', cmd: 'node server.js --private-flag', startedMs: 1 }, { pid: 902, ppid: 1, name: 'chrome.exe', path: 'C:\\Chrome\\chrome.exe', cmd: 'chrome --profile secret', startedMs: 1 });
  const dir = R.writeReport({ result: await run(m), paths, deps: depsOf(m), outBase: tmp() });
  const t = fs.readFileSync(nodePath.join(dir, 'windows', 'processes.txt'), 'utf8');
  assert.match(t, /supervisor\.js/); assert.ok(!/private-flag|chrome|profile secret/.test(t)); assert.match(t, /1 other node\/postgres process/);
});
test('the privacy line says exactly what a report contains (no overclaim)', async () => {
  const html = R.renderHtml(await run(makeMachine()));
  assert.match(html, /computer name, Windows user, program paths/); assert.match(html, /no passwords, database credentials, e-mail addresses or customer records/);
});

test('Visual C++ runtime shipped next to the database tools also counts (all three files)', async () => {
  const m = makeMachine();
  for (const f of ['vcruntime140.dll', 'vcruntime140_1.dll', 'msvcp140.dll']) { m.existing.delete(norm(`C:\\Windows\\System32\\${f}`)); m.existing.add(norm(`${paths.pgBin}\\${f}`)); }
  assert.equal(by(await run(m), 'winComponents').status, V.PASS);
});
test('a loose vcruntime140.dll alone is NOT enough: the ICU libraries also need vcruntime140_1.dll and msvcp140.dll (binary evidence)', async () => {
  const m = makeMachine(); m.existing.delete(norm('C:\\Windows\\System32\\vcruntime140_1.dll')); m.existing.delete(norm('C:\\Windows\\System32\\msvcp140.dll'));
  const c = by(await run(m), 'winComponents');
  assert.equal(c.status, V.FAIL); assert.match(c.detail, /vcruntime140_1\.dll, msvcp140\.dll/); assert.ok(!/vcruntime140\.dll,/.test(c.detail.split(': ')[1]), 'the file that is present is not listed as missing');
});

// ---- code review: a long-gone port conflict, and a Windows query that "succeeds" with nothing in it ------------------------------
test('an old port conflict (no service restart for a week) is a note, not PASS WITH ISSUES; a recent one is still a WARN', async () => {
  const m = makeMachine();
  m.text[norm(`${paths.logs}\\server.log`)] = 'Error: listen EADDRINUSE: address already in use 127.0.0.1:3001\r\n';
  m.text[norm(`${paths.logs}\\supervisor.log`)] = '2026-09-30T05:38:45.187Z [api] The MyShop service stopped; restarting in 1 s…\r\n'; // 13 days before the simulated "now"
  const r = await run(m);
  assert.equal(by(r, 'collisions').status, V.INFO); assert.match(by(r, 'collisions').summary, /old port conflict \(2026-09-30\)/); assert.equal(r.overall, V.PASS);
  m.text[norm(`${paths.logs}\\supervisor.log`)] = '2026-10-12T05:38:45.187Z [api] The MyShop service stopped; restarting in 1 s…\r\n';
  assert.equal(by(await run(m), 'collisions').status, V.WARN);
});
