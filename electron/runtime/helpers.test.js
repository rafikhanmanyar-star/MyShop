// REAL helpers, with only the operating-system command runner replaced (1.2.5-uat shipped "ReferenceError: pg is not defined" in
// ensureFirewallRule because every test replaced that helper). Nothing here changes the firewall, a service or a port.
// Run: node --test electron/runtime/helpers.test.js
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const prov = require('./provision');
const pg = require('./postgres');

const paths = { nodeExe: 'C:\\Program Files\\MyShop POS\\resources\\node\\node.exe', pgBin: 'C:\\Program Files\\MyShop POS\\resources\\pgsql\\bin' };

// ---- ensureFirewallRule: the REAL implementation ----------------------------------------------------------------------------------------
test('ensureFirewallRule (real implementation): no undefined variable, deletes the old rule first, then adds inbound TCP 3001 for the MyShop runtime on private networks only', () => {
  const calls = [];
  prov.ensureFirewallRule(paths, { spawn: (f, a, o) => { calls.push(['spawn', f, a, o]); return { status: 0 }; }, run: (f, a) => { calls.push(['run', f, a]); return ''; } });
  assert.equal(calls.length, 2, 'exactly two netsh calls, both through the injected runners (no real firewall change)');
  const [del, add] = calls;
  assert.equal(del[0], 'spawn'); assert.equal(del[1], 'netsh.exe');
  assert.deepEqual(del[2], ['advfirewall', 'firewall', 'delete', 'rule', 'name=MyShop POS (Network Main PC)']);
  assert.equal(add[0], 'run'); assert.equal(add[1], 'netsh.exe');
  assert.deepEqual(add[2], ['advfirewall', 'firewall', 'add', 'rule', 'name=MyShop POS (Network Main PC)', 'dir=in', 'action=allow', 'protocol=TCP', 'localport=3001', `program=${paths.nodeExe}`, 'profile=private', 'enable=yes']);
  assert.ok(!add[2].some((x) => /profile=(public|any|domain)/.test(x)), 'private networks only');
});

test('ensureFirewallRule: a failing netsh add raises the command error (a clean failure, not an undefined variable); the old rule was already removed', () => {
  const calls = [];
  assert.throws(
    () => prov.ensureFirewallRule(paths, { spawn: () => { calls.push('delete'); return { status: 0 }; }, run: () => { calls.push('add'); throw new Error('netsh.exe advfirewall firewall add rule failed (1): Access is denied'); } }),
    (e) => e instanceof Error && !(e instanceof ReferenceError) && /Access is denied/.test(e.message),
  );
  assert.deepEqual(calls, ['delete', 'add']);
});

test('ensureFirewallRule: a failing "delete" of a rule that does not exist yet is ignored (first install), the add still runs', () => {
  const calls = [];
  prov.ensureFirewallRule(paths, { spawn: () => { calls.push('delete'); return { status: 1 }; }, run: () => { calls.push('add'); return ''; } });
  assert.deepEqual(calls, ['delete', 'add']);
});

test('ensureFirewallRule with NO injected runner still resolves its default runners (the 1.2.5 defect was exactly an unresolved default)', () => {
  const src = fs.readFileSync(path.join(__dirname, 'provision.js'), 'utf8');
  const fn = src.slice(src.indexOf('function ensureFirewallRule'), src.indexOf('function removeFirewallRule'));
  assert.match(fn, /run = realPg\.run, spawn = spawnSync/);
  assert.ok(!/\bpg\./.test(fn), 'the helper does not use a module-level name that does not exist');
});

test('removeFirewallRule (real implementation): one delete call through the injected runner', () => {
  const calls = [];
  prov.removeFirewallRule({ spawn: (f, a) => { calls.push([f, a]); return { status: 0 }; } });
  assert.deepEqual(calls, [['netsh.exe', ['advfirewall', 'firewall', 'delete', 'rule', 'name=MyShop POS (Network Main PC)']]]);
});

// ---- provision() with the REAL firewall step: success continues to the readiness check; failure stops cleanly ---------------------------
function harness({ firewallFails = false, ready = true } = {}) {
  const rec = []; const root = fs.mkdtempSync(path.join(os.tmpdir(), 'myshop-fw-'));
  const p = { dataRoot: root, pgdata: path.join(root, 'pgdata'), config: path.join(root, 'config'), backups: path.join(root, 'backups'), logs: path.join(root, 'logs'), uploads: path.join(root, 'uploads'), runtimeJson: path.join(root, 'config', 'runtime.json'), envFile: path.join(root, 'config', '.env'), nodeExe: paths.nodeExe, pgBin: paths.pgBin };
  const deps = {
    preflight: () => rec.push('preflight'),
    pg: {
      SERVICE: 'MyShopPostgres', DB: 'myshop', APP_ROLE: 'myshop_app',
      choosePort: async () => 5433, ensureCluster: () => ({ created: true }), ensureService: () => { rec.push('start service'); return 'START_PENDING'; },
      waitReady: async () => { rec.push('READINESS CHECK'); return ready; }, ensureDatabase: () => rec.push('create database'),
    },
    acl: { applyAcls: () => rec.push('apply ACL'), serviceAccess: () => ({ state: 'ok' }), assertServiceAccess: () => rec.push('assert ACL'), describeAcls: () => '' },
    apiTask: { ensureApiTask: () => { rec.push('api task'); return 'created'; } },
    diagnostics: () => ['[pg-diagnostics] test'],
    // the REAL ensureFirewallRule runs; only the operating-system runners are replaced
    spawn: (f, a) => { rec.push(`netsh ${a[2]} (delete)`); return { status: 0 }; },
    run: (f, a) => { rec.push(`netsh ${a[2]} (add)`); if (firewallFails) throw new Error('netsh.exe advfirewall firewall add rule failed (1): The requested operation requires elevation'); return ''; },
  };
  const lines = [];
  return { rec, lines, p, run: () => prov.provision(p, { userMode: false, appVersion: '0.0.0', log: (l) => lines.push(l), deps }) };
}

test('provision with the REAL firewall helper: the firewall step succeeds, THEN the readiness check actually runs, then the database, runtime.json and the API task', async () => {
  const h = harness();
  const r = await h.run();
  const i = (x) => h.rec.indexOf(x);
  assert.ok(i('start service') < i('netsh delete (delete)') && i('netsh add (add)') < i('READINESS CHECK'), h.rec.join(' > '));
  assert.ok(i('READINESS CHECK') < i('create database') && i('create database') < i('api task'));
  assert.ok(h.lines.some((l) => /firewall: inbound TCP 3001/.test(l)));
  assert.ok(fs.existsSync(h.p.runtimeJson), 'runtime.json was written');
  assert.equal(r.runtime.pgPort, 5433);
});

test('provision with the REAL firewall helper: a failing firewall step ends provisioning with the command error - not a ReferenceError - and nothing after it runs', async () => {
  const h = harness({ firewallFails: true });
  await assert.rejects(h.run(), (e) => !(e instanceof ReferenceError) && /requires elevation/.test(e.message));
  assert.ok(!h.rec.includes('READINESS CHECK') && !h.rec.includes('create database') && !h.rec.includes('api task'));
});

test('provision with the REAL firewall helper: readiness is reached, and when PostgreSQL is NOT ready the diagnostics are written and the plain error is raised', async () => {
  const h = harness({ ready: false });
  await assert.rejects(h.run(), /PostgreSQL did not become ready on port 5433/);
  assert.ok(h.rec.includes('READINESS CHECK'));
  assert.ok(h.lines.some((l) => /\[pg-diagnostics\] test/.test(l)));
  assert.ok(!h.rec.includes('create database'));
});

// ---- waitReady (real implementation) with a fake pg_isready and a fake clock -------------------------------------------------------------
test('waitReady (real implementation): asks pg_isready for 127.0.0.1 on the chosen port until it answers; false after the time limit', async () => {
  const asked = []; let clock = 0; const answers = [2, 2, 0];
  const io = { now: () => clock, sleepAsync: async (ms) => { clock += ms; }, spawn: (f, a) => { asked.push([path.basename(f), a.join(' ')]); return { status: answers.shift() }; } };
  assert.equal(await pg.waitReady({ pgBin: paths.pgBin, port: 5433, io }), true);
  assert.equal(asked.length, 3);
  assert.deepEqual(asked[0], ['pg_isready.exe', '-h 127.0.0.1 -p 5433 -t 2']);
  clock = 0;
  const never = { now: () => clock, sleepAsync: async (ms) => { clock += ms; }, spawn: () => ({ status: 2 }) };
  assert.equal(await pg.waitReady({ pgBin: paths.pgBin, port: 5433, timeoutMs: 5000, io: never }), false);
  assert.ok(clock >= 5000);
});

// ---- real read-only helpers against this machine ---------------------------------------------------------------------------------------------
test('serviceState (real implementation, read-only sc query) says MISSING for a service that does not exist', { skip: process.platform !== 'win32' && 'Windows only' }, () => {
  assert.equal(pg.serviceState('MyShopNoSuchServiceForTests'), 'MISSING');
});

test('choosePort (real implementation): the unrelated PostgreSQL on 5432 is skipped and left alone; MyShop takes the next port', async () => {
  const net = require('net');
  const taken = net.createServer(); await new Promise((r) => taken.listen(0, '127.0.0.1', r));
  const first = taken.address().port;
  const next = await new Promise((r) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });
  try {
    assert.equal(await pg.choosePort([first, next]), next);
    assert.equal(taken.listening, true, 'the other program keeps its port');
  } finally { taken.close(); }
});
