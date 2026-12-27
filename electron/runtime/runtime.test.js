// WP-03 unit tests: `node --test electron/runtime` (no database, no service, no elevation).
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');

const { runtimePaths } = require('./paths');
const { ensureEnv, readEnv, randomSecret } = require('./secrets');
const { readRuntime, writeRuntime, editionOfMode } = require('./config');
const pg = require('./postgres');
const { ApiProcess, apiEnv, BACKOFF_MS, rotatingLog } = require('./apiProcess');
const { bootStandalone, BootProblem, apiPortOf } = require('./boot');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'myshop-rt-'));

test('paths: packaged uses resources and %ProgramData%\\MyShop', () => {
  const p = runtimePaths({ isPackaged: true, resourcesPath: 'C:\\App\\resources', appPath: 'x', env: { ProgramData: 'C:\\ProgramData' } });
  assert.equal(p.nodeExe, path.join('C:\\App\\resources', 'node', 'node.exe'));
  assert.equal(p.pgBin, path.join('C:\\App\\resources', 'pgsql', 'bin'));
  assert.equal(p.serverMain, path.join('C:\\App\\resources', 'server', 'dist', 'api', 'index.js'));
  assert.equal(p.dataRoot, path.join('C:\\ProgramData', 'MyShop'));
  assert.equal(p.envFile, path.join('C:\\ProgramData', 'MyShop', 'config', '.env'));
  for (const k of ['pgdata', 'backups', 'logs', 'uploads']) assert.equal(p[k], path.join('C:\\ProgramData', 'MyShop', k));
});

test('paths: development uses build/runtime; MYSHOP_DATA_ROOT overrides the data folder', () => {
  const p = runtimePaths({ isPackaged: false, appPath: 'C:\\repo', env: { MYSHOP_DATA_ROOT: 'D:\\t\\data', ProgramData: 'C:\\ProgramData' } });
  assert.equal(p.nodeExe, path.join('C:\\repo', 'build', 'runtime', 'node', 'node.exe'));
  assert.equal(p.dataRoot, path.resolve('D:\\t\\data'));
});

test('secrets: generated once, never overwritten, missing keys added', () => {
  const d = tmp();
  const f = path.join(d, 'config', '.env');
  const first = ensureEnv(f, { A: () => randomSecret(8), B: () => randomSecret(8) });
  assert.deepEqual(first.__added.sort(), ['A', 'B']);
  const again = ensureEnv(f, { A: () => 'changed', B: () => 'changed', C: 'new' });
  assert.deepEqual(again.__added, ['C']);
  const now = readEnv(f);
  assert.equal(now.A, first.A);
  assert.equal(now.B, first.B);
  assert.equal(now.C, 'new');
  assert.ok(first.A.length >= 10 && /^[A-Za-z0-9_-]+$/.test(first.A));
});

test('config: runtime.json keeps deviceId/createdAt; mode → edition', () => {
  const f = path.join(tmp(), 'runtime.json');
  const a = writeRuntime(f, { mode: 'simple', pgPort: 5432 });
  const b = writeRuntime(f, { pgPort: 5433 });
  assert.equal(b.deviceId, a.deviceId);
  assert.equal(b.createdAt, a.createdAt);
  assert.equal(readRuntime(f).pgPort, 5433);
  assert.equal(readRuntime(f).mode, 'simple');
  assert.equal(editionOfMode('simple'), 'simple');
  assert.equal(editionOfMode('network-main'), 'network');
  assert.equal(editionOfMode('network-terminal'), 'network');
  assert.equal(editionOfMode('cloud'), 'cloud');
  assert.equal(editionOfMode(undefined), 'simple');
});

test('postgres: port choice skips a busy port', async () => {
  const s = net.createServer();
  await new Promise((r) => s.listen(0, '127.0.0.1', r));
  const busy = s.address().port;
  try {
    assert.equal(await pg.portFree(busy), false);
    const chosen = await pg.choosePort([busy, busy + 1]);
    assert.notEqual(chosen, busy);
  } finally {
    s.close();
  }
});

test('postgres: the database URL is local and encodes the password', () => {
  const u = new URL(pg.databaseUrl({ port: 5433, appPassword: 'a/b+c=' }));
  assert.equal(u.hostname, '127.0.0.1');
  assert.equal(u.port, '5433');
  assert.equal(u.pathname, '/myshop_local');
  assert.equal(decodeURIComponent(u.password), 'a/b+c=');
});

test('apiEnv: local database only; cloud-only settings from the parent are dropped', () => {
  const saved = { ...process.env };
  process.env.DATABASE_URL = 'postgres://x:y@dpg-example.render.com/db';
  process.env.REMOTE_UPLOADS_ORIGIN = 'https://example.invalid';
  process.env.NODE_OPTIONS = '--inspect';
  try {
    const paths = runtimePaths({ isPackaged: true, resourcesPath: 'R', appPath: 'x', env: { ProgramData: 'C:\\PD' } });
    const e = apiEnv({ paths, env: { JWT_SECRET: 'j', DB_APP_PASSWORD: 'p' }, runtime: { mode: 'simple', edition: 'simple', pgPort: 5432 }, port: 3001, appVersion: '9.9.9' });
    assert.match(e.DATABASE_URL, /^postgres:\/\/myshop_app:p@127\.0\.0\.1:5432\/myshop_local$/);
    assert.equal(e.REMOTE_UPLOADS_ORIGIN, undefined);
    assert.equal(e.NODE_OPTIONS, undefined);
    assert.equal(e.MYSHOP_EDITION, 'simple');
    assert.equal(e.MYSHOP_BIND_HOST, '127.0.0.1');
    assert.equal(e.PG_BIN_DIR, paths.pgBin);
    assert.equal(e.BACKUP_DIR, paths.backups);
    assert.equal(e.NODE_ENV, 'production');
    const main = apiEnv({ paths, env: { JWT_SECRET: 'j', DB_APP_PASSWORD: 'p' }, runtime: { mode: 'network-main', edition: 'network', pgPort: 5432 }, port: 3001 });
    assert.equal(main.MYSHOP_EDITION, 'network');
    assert.equal(main.MYSHOP_BIND_HOST, '0.0.0.0');
  } finally {
    for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
    Object.assign(process.env, saved);
  }
});

test('apiProcess: back-off is 1, 2, 5, 10, 10 s; restarts a crashing API then gives up after 5 tries', async () => {
  assert.deepEqual(BACKOFF_MS, [1000, 2000, 5000, 10000, 10000]);
  const d = tmp();
  const crash = path.join(d, 'crash.js');
  fs.writeFileSync(crash, "fs=require('fs');fs.appendFileSync(process.env.COUNT_FILE,'x');process.exit(3);");
  const count = path.join(d, 'count.txt');
  const paths = { nodeExe: process.execPath, serverMain: crash, dataRoot: d, logs: path.join(d, 'logs') };
  const statuses = [];
  const gaveUp = await new Promise((resolve) => {
    const api = new ApiProcess({ paths, port: 1, envFor: () => ({ ...process.env, COUNT_FILE: count }), backoffMs: [5, 5, 5, 5, 5], onStatus: (t) => statuses.push(t), onGiveUp: resolve });
    api.start();
  });
  assert.match(gaveUp, /stopped 5 times in a row/);
  assert.equal(fs.readFileSync(count, 'utf8').length, 6, 'first start + 5 restarts');
  assert.ok(fs.readFileSync(path.join(d, 'logs', 'server.log'), 'utf8').includes('[exit] code=3'));
  assert.ok(statuses.some((t) => t.includes('restarting')));
});

test('apiProcess: stop() does not restart', async () => {
  const d = tmp();
  const idle = path.join(d, 'idle.js');
  fs.writeFileSync(idle, 'setInterval(() => {}, 1000);');
  const paths = { nodeExe: process.execPath, serverMain: idle, dataRoot: d, logs: path.join(d, 'logs') };
  let gaveUp = false;
  const api = new ApiProcess({ paths, port: 1, envFor: () => process.env, backoffMs: [5], onGiveUp: () => { gaveUp = true; } });
  const child = api.start();
  await new Promise((r) => setTimeout(r, 200));
  api.stop();
  await new Promise((r) => child.once('exit', r));
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(api.child, null);
  assert.equal(gaveUp, false);
});

test('logs: server.log rotates at 5 MB; 5 files in all (server.log + .1 to .4)', () => {
  const f = path.join(tmp(), 'server.log');
  const log = rotatingLog(f);
  const big = 'x'.repeat(5 * 1024 * 1024 + 1);
  for (let i = 0; i < 7; i++) { log(big); log('after\n'); }
  const files = fs.readdirSync(path.dirname(f)).sort();
  assert.deepEqual(files, ['server.log', 'server.log.1', 'server.log.2', 'server.log.3', 'server.log.4']);
});

test('boot: an unprovisioned PC gets NOT_PROVISIONED with Repair', async () => {
  const d = tmp();
  const paths = runtimePaths({ isPackaged: false, appPath: d, env: { MYSHOP_DATA_ROOT: path.join(d, 'data') } });
  await assert.rejects(bootStandalone(paths, {}), (e) => e instanceof BootProblem && e.code === 'NOT_PROVISIONED' && e.canRepair === true);
});

test('boot: missing bundled files are reported plainly (reinstall, data kept)', async () => {
  const d = tmp();
  const paths = runtimePaths({ isPackaged: false, appPath: d, env: { MYSHOP_DATA_ROOT: path.join(d, 'data') } });
  writeRuntime(paths.runtimeJson, { mode: 'simple', pgPort: 5432, serviceMode: 'user' });
  ensureEnv(paths.envFile, { JWT_SECRET: 'j', DB_APP_PASSWORD: 'p' });
  await assert.rejects(bootStandalone(paths, {}), (e) => e.code === 'FILES_MISSING' && /data is kept/.test(e.detail));
});

test('boot: API port comes from MYSHOP_API_PORT, then runtime.json, then 3001', () => {
  assert.equal(apiPortOf(null, {}), 3001);
  assert.equal(apiPortOf({ apiPort: 3055 }, {}), 3055);
  assert.equal(apiPortOf({ apiPort: 3055 }, { MYSHOP_API_PORT: '3077' }), 3077);
});

test('service permissions: interactive users may start MyShopPostgres, nothing more', () => {
  const def = 'D:(A;;CCLCSWRPWPDTLOCRRC;;;SY)(A;;CCDCLCSWRPWPDTLOCRSDRCWDWO;;;BA)(A;;CCLCSWLOCRRC;;;IU)(A;;CCLCSWLOCRRC;;;SU)S:(AU;FA;CCDCLCSWRPWPDTLOCRSDRCWDWO;;;WD)';
  const next = pg.withInteractiveStart(def);
  assert.match(next, /\(A;;CCLCSWLOCRRCRP;;;IU\)/);
  assert.doesNotMatch(next.match(/\(A;;[A-Z]*;;;IU\)/)[0], /WP|DT|SD|WD|WO|DC/);
  assert.equal(pg.withInteractiveStart(next), next, 'idempotent');
  assert.ok(next.endsWith('S:(AU;FA;CCDCLCSWRPWPDTLOCRSDRCWDWO;;;WD)'), 'audit part kept');
  assert.equal(pg.withInteractiveStart('D:(A;;CCLCSWRPWPDTLOCRRC;;;SY)'), 'D:(A;;CCLCSWRPWPDTLOCRRC;;;SY)(A;;CCLCSWRPLOCRRC;;;IU)');
});

test('counter: the Main computer must answer as a healthy Shop Network Main PC', async () => {
  const { probeMain, validMainHost } = require('./terminal');
  assert.equal(validMainHost('192.168.1.10'), true);
  assert.equal(validMainHost('MAIN-PC'), true);
  assert.equal(validMainHost('http://x'), false);
  assert.equal(validMainHost(''), false);
  const http = require('http');
  let answer = { status: 'healthy', edition: 'network', mode: 'network-main', appVersion: '1.2.0' };
  const srv = http.createServer((req, res) => { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(answer)); });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const port = srv.address().port;
  try {
    assert.deepEqual(await probeMain('127.0.0.1', { port }), { ok: true, edition: 'network', mode: 'network-main', appVersion: '1.2.0' });
    answer = { status: 'healthy', edition: 'simple', mode: 'simple' };
    assert.match((await probeMain('127.0.0.1', { port })).reason, /Simple POS, not a Shop Network Main computer/);
    answer = { status: 'healthy', edition: 'network', mode: 'network-terminal' };
    assert.equal((await probeMain('127.0.0.1', { port })).ok, false);
    answer = { status: 'degraded', edition: 'network', mode: 'network-main' };
    assert.match((await probeMain('127.0.0.1', { port })).reason, /database is not ready/);
  } finally {
    srv.close();
  }
  const free = await pg.choosePort([port]);
  assert.match((await probeMain('127.0.0.1', { port: free, timeoutMs: 1500 })).reason, /Cannot reach|No answer/);
});

test('provision: a new installation does not assume its use (the first start asks)', () => {
  const src = fs.readFileSync(path.join(__dirname, 'provision.js'), 'utf8');
  assert.doesNotMatch(src, /existing\.mode \|\| 'simple'/);
});

test('discovery: a counter lists Main PC beacons and ignores anything else (loopback datagram, no broadcast)', async () => {
  const lan = require('./lan');
  const dgram = require('dgram');
  const found = [];
  const stop = lan.listenForMains((m) => found.push(m));
  await new Promise((r) => setTimeout(r, 300));
  const s = dgram.createSocket('udp4');
  const send = (obj) => new Promise((r) => s.send(Buffer.from(typeof obj === 'string' ? obj : JSON.stringify(obj)), lan.BEACON_PORT, '127.0.0.1', r));
  await send('not json');
  await send({ app: 'other', v: 1, port: 3001 });
  await send({ app: 'myshop', v: 1, shopName: 'Karim General Store', host: 'MAIN-PC', port: 3001, deviceId: 'd1' });
  await new Promise((r) => setTimeout(r, 300));
  s.close();
  stop();
  assert.equal(found.length, 1);
  assert.deepEqual(found[0], { address: '127.0.0.1', host: 'MAIN-PC', port: 3001, shopName: 'Karim General Store', deviceId: 'd1' });
});

test('device headers: the token is sent only when there is one (the Main PC sends its id only)', () => {
  const { deviceHeaders } = require('./lan');
  assert.deepEqual(deviceHeaders('id-1'), { 'X-MyShop-Device-Id': 'id-1' });
  assert.deepEqual(deviceHeaders('id-1', 'tok'), { 'X-MyShop-Device-Id': 'id-1', 'X-MyShop-Device-Token': 'tok' });
});

test('multi-user: the API task runs as NetworkService at boot, restarts after a failure, never times out', () => {
  const { taskXml, supervisorPath } = require('./apiTask');
  const paths = runtimePaths({ isPackaged: true, resourcesPath: 'C:\\Program Files\\MyShop POS & Co\\resources', appPath: 'x', env: { ProgramData: 'C:\\ProgramData' } });
  const xml = taskXml(paths, '1.2.0');
  assert.match(xml, /<UserId>S-1-5-20<\/UserId>/);
  assert.match(xml, /<RunLevel>LeastPrivilege<\/RunLevel>/);
  assert.match(xml, /<BootTrigger><Enabled>true<\/Enabled><\/BootTrigger>/);
  assert.match(xml, /<RestartOnFailure><Interval>PT1M<\/Interval><Count>999<\/Count><\/RestartOnFailure>/);
  assert.match(xml, /<ExecutionTimeLimit>PT0S<\/ExecutionTimeLimit>/);
  assert.match(xml, /<DisallowStartIfOnBatteries>false<\/DisallowStartIfOnBatteries>/);
  assert.ok(xml.includes('MyShop POS &amp; Co\\resources\\node\\node.exe'), 'paths are XML-escaped');
  assert.ok(xml.includes('app.asar.unpacked\\electron\\runtime\\supervisor.js') && xml.includes('--app-version 1.2.0'));
  assert.equal(supervisorPath(paths), 'C:\\Program Files\\MyShop POS & Co\\resources\\app.asar.unpacked\\electron\\runtime\\supervisor.js');
  assert.ok(xml.includes('<WorkingDirectory>C:\\ProgramData\\MyShop</WorkingDirectory>'));
});

test('multi-user: Windows users get config and logs only; .env is closed to them', () => {
  const src = fs.readFileSync(path.join(__dirname, 'acl.js'), 'utf8');
  const envLine = src.split('\n').find((l) => l.includes('paths.envFile, [') );
  assert.ok(envLine && envLine.includes('networkService}:R') && !envLine.includes('interactive') && !envLine.includes('users'));
  assert.match(src, /paths\.config, \['\/grant', `\$\{SID\.interactive\}:\(OI\)\(CI\)M`\]/);
  assert.match(src, /paths\.logs, \['\/grant', `\$\{SID\.interactive\}:\(OI\)\(CI\)RX`\]/);
  assert.doesNotMatch(src, /paths\.(pgdata|backups|uploads), \['\/grant'/);
});

// ── WP-11: printers ──
const printers = require('./printers');
test('printers: file printers are recognised; paper printers are not', () => {
  assert.equal(printers.isFilePrinter({ name: 'Microsoft Print to PDF' }), true);
  assert.equal(printers.isFilePrinter({ name: 'Microsoft XPS Document Writer' }), true);
  assert.equal(printers.isFilePrinter({ name: 'OneNote (Desktop)' }), true);
  assert.equal(printers.isFilePrinter({ name: 'Fax' }), true);
  assert.equal(printers.isFilePrinter({ name: 'Generic', options: { 'printer-location': 'FILE:' } }), true);
  assert.equal(printers.isFilePrinter({ name: 'Send To X', options: { portName: 'nul:' } }), true);
  assert.equal(printers.isFilePrinter({ name: 'XP-80C' }), false);
  assert.equal(printers.isFilePrinter({ name: 'EPSON TM-T88VI Receipt' }), false);
});
test('printers: pick the named printer, else the default; never a file printer; say why', () => {
  const list = [{ name: 'Microsoft Print to PDF', isDefault: true }, { name: 'XP-80C', isDefault: false }];
  assert.equal(printers.pickPrinter(list, 'XP-80C').target.name, 'XP-80C');
  assert.match(printers.pickPrinter(list, '').reason, /saves to a file/);
  assert.match(printers.pickPrinter(list, 'TM-T20').reason, /not installed/);
  assert.match(printers.pickPrinter([], '').reason, /No default printer/);
  assert.deepEqual(printers.describePrinters(list).map((p) => [p.name, p.isFile]), [['Microsoft Print to PDF', true], ['XP-80C', false]]);
});
test('printers: this PC\'s settings round-trip and are normalised', () => {
  const dir = tmp();
  assert.deepEqual(printers.readDeviceSettings(dir), { receiptPrinter: null, paperWidth: 80, copies: 1, printMethod: 'dialog', printMethodChosen: false });
  // A PC that ran 1.2.14 has 'silent' stored without ever choosing it: it must get the dialog.
  assert.equal(printers.normaliseDevice({ receiptPrinter: 'XP-80C', printMethod: 'silent' }).printMethod, 'dialog');
  assert.equal(printers.normaliseDevice({ printMethod: 'silent', printMethodChosen: true }).printMethod, 'silent');
  const saved = { receiptPrinter: 'XP-80C', paperWidth: 58, copies: 5, printMethod: 'dialog', printMethodChosen: false };
  assert.deepEqual(printers.writeDeviceSettings(dir, { receiptPrinter: ' XP-80C ', paperWidth: 58, copies: 9 }), saved);
  assert.deepEqual(printers.readDeviceSettings(dir), saved); // choosing a printer is not choosing a print method
  assert.deepEqual(printers.writeDeviceSettings(dir, { receiptPrinter: '' }), { ...saved, receiptPrinter: null });
  // Silent printing is a choice a person makes; it survives other saves.
  assert.equal(printers.writeDeviceSettings(dir, { printMethod: 'silent' }).printMethod, 'silent');
  assert.equal(printers.writeDeviceSettings(dir, { paperWidth: 80 }).printMethod, 'silent');
  assert.equal(printers.writeDeviceSettings(dir, { printMethod: 'dialog' }).printMethod, 'dialog');
  assert.equal(printers.writeDeviceSettings(dir, { printMethod: 'whatever' }).printMethod, 'dialog');
  fs.writeFileSync(path.join(dir, 'device.json'), '{broken');
  assert.deepEqual(printers.readDeviceSettings(dir), { receiptPrinter: null, paperWidth: 80, copies: 1, printMethod: 'dialog', printMethodChosen: false });
});

test('WP-05-6: a counter stops and disables the database service; Simple / Main keep it automatic and running', () => {
  const { dbServiceActions } = require('./counterDb');
  const S = 'MyShopPostgres';
  assert.deepEqual(dbServiceActions('network-terminal', 'RUNNING', 'auto'), [['stop', S], ['config', S, 'start=', 'disabled']]);
  assert.deepEqual(dbServiceActions('network-terminal', 'STOPPED', 'disabled'), [], 'already off: nothing to do');
  assert.deepEqual(dbServiceActions('network-terminal', 'STOPPED', 'auto'), [['config', S, 'start=', 'disabled']]);
  assert.deepEqual(dbServiceActions('simple', 'STOPPED', 'disabled'), [['config', S, 'start=', 'auto'], ['start', S]]);
  assert.deepEqual(dbServiceActions('network-main', 'RUNNING', 'auto'), []);
  assert.deepEqual(dbServiceActions('network-main', 'START_PENDING', 'auto'), []);
  assert.deepEqual(dbServiceActions('network-terminal', 'MISSING', 'missing'), [], 'user mode / no service: nothing');
  assert.deepEqual(dbServiceActions(null, 'RUNNING', 'auto'), [], 'not set up yet: nothing');
});

test('WP-05-6: applyDbService runs the sc.exe steps and logs what changed (Windows mocked)', () => {
  const { applyDbService } = require('./counterDb');
  const calls = [];
  const sc = (_exe, args) => {
    calls.push(args.join(' '));
    if (args[0] === 'query') return { status: 0, stdout: 'STATE              : 4  RUNNING' };
    if (args[0] === 'qc') return { status: 0, stdout: 'START_TYPE         : 2   AUTO_START' };
    return { status: 0, stdout: '' };
  };
  const line = applyDbService('network-terminal', { sc });
  assert.deepEqual(calls.slice(2), ['stop MyShopPostgres', 'config MyShopPostgres start= disabled']);
  assert.match(line, /stop: ok; config disabled: ok/);
});

test('WP-05-6: NetworkService (the supervisor) may start, stop and change the start type of MyShopPostgres, nothing more', () => {
  const def = 'D:(A;;CCLCSWRPWPDTLOCRRC;;;SY)(A;;CCDCLCSWRPWPDTLOCRSDRCWDWO;;;BA)(A;;CCLCSWLOCRRC;;;IU)S:(AU;FA;CCDCLCSWRPWPDTLOCRSDRCWDWO;;;WD)';
  const next = pg.withNetworkServiceControl(def);
  const ace = next.match(/\(A;;([A-Z]*);;;NS\)/)[1];
  for (const r of ['RP', 'WP', 'DC']) assert.ok(ace.includes(r), `NS has ${r}`);
  for (const r of ['SD', 'WD', 'WO']) assert.ok(!ace.includes(r), `NS lacks ${r} (delete, change permissions, take ownership)`);
  assert.equal(pg.withNetworkServiceControl(next), next, 'idempotent');
  assert.ok(next.endsWith('S:(AU;FA;CCDCLCSWRPWPDTLOCRSDRCWDWO;;;WD)'), 'audit part kept');
});
