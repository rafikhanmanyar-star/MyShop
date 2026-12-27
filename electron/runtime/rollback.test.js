// 1.2.6-uat: a failed set-up is rolled back in a fixed order, and the result is VERIFIED and described honestly.
// 1.2.5 physical test: the rollback uninstaller returned -1 before cleaning anything, MyShop stayed listed in Apps, and nothing said why.
//  - The REAL MyShopRollbackReal macro (build/installer.nsh) is compiled with real makensis and run against a test folder holding fake
//    programs (fixtures/fake-program.nsi), a private ProgramData and a private registry key.
//  - removeService / endProcessesUnder run with a fake operating system and a fake clock.
// Run: node --test electron/runtime/rollback.test.js
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync, spawn } = require('child_process');
const pg = require('./postgres');

const BUILD = path.resolve(__dirname, '..', '..', 'build');
const FIX = path.join(__dirname, 'fixtures');

function findMakensis() {
  if (process.env.MAKENSIS && fs.existsSync(process.env.MAKENSIS)) return process.env.MAKENSIS;
  const base = path.join(process.env.LOCALAPPDATA || '', 'electron-builder', 'Cache', 'nsis');
  try { for (const d of fs.readdirSync(base)) { const p = path.join(base, d, 'Bin', 'makensis.exe'); if (fs.existsSync(p)) return p; } } catch { /* none */ }
  return null;
}
const MAKENSIS = findMakensis();
const skip = MAKENSIS ? false : 'makensis not found';
const compile = (script, defs, out) => {
  const r = spawnSync(MAKENSIS, ['-V2', ...Object.entries({ OUT_FILE: out, ...defs }).map(([k, v]) => `-D${k}=${v}`), script], { encoding: 'utf8' });
  assert.equal(r.status, 0, `makensis failed:\n${r.stdout}\n${r.stderr}`);
  assert.ok(!/^warning \d+:/m.test(`${r.stdout}${r.stderr}`), `makensis warnings:\n${r.stdout}`);
};

let programs = null; // compiled once: the fake app and the fake uninstaller
function fakePrograms() {
  if (programs) return programs;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'myshop-fake-prog-'));
  programs = { APP: path.join(dir, 'app.exe'), UNINST: path.join(dir, 'uninst.exe') };
  for (const who of ['APP', 'UNINST']) compile(path.join(FIX, 'fake-program.nsi'), { WHO: who }, programs[who]);
  return programs;
}

/** Runs the real rollback macro. Returns what happened: the order of the fake programs' calls, installer.log, the registration, the folders. */
function rollback({ appRc = 0, uninstRc = 0, uninstRemoves = true, lock = false } = {}) {
  const p = fakePrograms();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'myshop-rollback-'));
  const inst = path.join(root, 'My Shop (test)', 'MyShop POS');
  const pd = path.join(root, 'ProgramData');
  fs.mkdirSync(path.join(inst, 'resources'), { recursive: true });
  fs.mkdirSync(path.join(pd, 'MyShop', 'pgdata'), { recursive: true });
  fs.writeFileSync(path.join(pd, 'MyShop', 'pgdata', 'PG_VERSION'), '18\n');
  fs.copyFileSync(p.APP, path.join(inst, 'MyShop POS.exe'));
  fs.copyFileSync(p.UNINST, path.join(inst, 'Uninstall MyShop POS.exe'));
  fs.writeFileSync(path.join(inst, 'resources', 'app.asar'), 'x');
  let locker = null;
  if (lock) { // a running program keeps a file in the folder in use: Windows cannot delete it
    const ping = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'PING.EXE');
    fs.copyFileSync(ping, path.join(inst, 'resources', 'locked.exe'));
    locker = spawn(path.join(inst, 'resources', 'locked.exe'), ['-n', '40', '127.0.0.1'], { stdio: 'ignore', windowsHide: true });
  }
  const fakeLog = path.join(root, 'calls.txt'); const resultFile = path.join(root, 'result.txt');
  const exe = path.join(root, 'rollback.exe');
  compile(path.join(FIX, 'rollback-real.nsi'), { BUILD_DIR: BUILD, INST: inst, RESULT_FILE: resultFile }, exe);
  const env = { ...process.env, PROGRAMDATA: pd, MYSHOP_FAKE_LOG: fakeLog, MYSHOP_FAKE_RC_APP: String(appRc), MYSHOP_FAKE_RC_UNINST: String(uninstRc), MYSHOP_FAKE_UNINST_REMOVES: uninstRemoves ? '1' : '0' };
  const r = spawnSync(exe, ['/S'], { env, encoding: 'utf8', timeout: 120000 });
  if (locker) { try { locker.kill(); } catch { /* gone */ } }
  const read = (f) => { try { return fs.readFileSync(f, 'utf8'); } catch { return ''; } };
  return {
    exit: r.status, calls: read(fakeLog).split(/\r?\n/).filter(Boolean), log: read(path.join(pd, 'MyShop', 'logs', 'installer.log')),
    reg: (read(resultFile).match(/REG=(.*)/) || [])[1], instExists: fs.existsSync(path.join(inst, 'MyShop POS.exe')) || fs.existsSync(path.join(inst, 'resources')),
    dataKept: fs.existsSync(path.join(pd, 'MyShop', 'pgdata', 'PG_VERSION')), inst, root,
  };
}
const lines = (t) => t.split(/\r?\n/).filter(Boolean);

test('rollback SUCCESS: the program\'s own cleanup runs FIRST, then the uninstaller; the result is verified and the registration removed; data kept', { skip }, () => {
  const r = rollback();
  assert.equal(r.exit, 0);
  assert.equal(r.calls.length, 2, r.calls.join(' | '));
  assert.match(r.calls[0], /^APP --remove-service$/, 'step 1: stop MyShop + the database service, wait, remove service/task/firewall');
  assert.match(r.calls[1], /^UNINST \/allusers \/S _\?=/, 'step 2: the uninstaller');
  const l = r.log;
  assert.ok(l.indexOf('rollback step 1') < l.indexOf('rollback step 2') && l.indexOf('rollback step 2') < l.indexOf('rollback verified'));
  assert.match(l, /rollback step 1 .*result 0/); assert.match(l, /rollback step 2 \(uninstaller\): result 0/);
  assert.match(l, /rollback verified: the program files are gone; shop data in .*MyShop was kept/);
  assert.ok(!/ROLLBACK INCOMPLETE/.test(l));
  assert.equal(r.reg, '', 'the Apps registration is removed only after the verification');
  assert.ok(!r.instExists, 'program files are gone');
  assert.ok(r.dataKept, 'business/shop data is preserved');
});

test('rollback: the uninstaller FAILS (as in 1.2.5) -> the program files it left are removed directly, verified, registration removed, data kept', { skip }, () => {
  const r = rollback({ uninstRc: 5, uninstRemoves: false });
  assert.match(r.log, /rollback step 2 \(uninstaller\): result 5/);
  assert.match(r.log, /the uninstaller left program files behind \(result 5\): removing them directly/);
  assert.match(r.log, /rollback verified/);
  assert.ok(!r.instExists); assert.equal(r.reg, ''); assert.ok(r.dataKept);
});

test('rollback: step 1 (the program\'s own cleanup) fails -> the failure is logged and the rest still runs', { skip }, () => {
  const r = rollback({ appRc: 1 });
  assert.match(r.log, /rollback step 1 .*result 1/);
  assert.match(r.log, /rollback step 2 \(uninstaller\): result 0/);
  assert.match(r.log, /rollback verified/);
  assert.equal(r.calls.length, 2);
});

test('rollback cannot finish (a program still holds a file): honest log of what remains, MyShop STAYS listed in Apps, data untouched', { skip }, () => {
  const r = rollback({ uninstRc: 5, uninstRemoves: false, lock: true });
  assert.match(r.log, /ROLLBACK INCOMPLETE: program files remain in .*MyShop POS; MyShop stays listed in Apps and can be uninstalled there\. Shop data in .*MyShop was not touched/);
  assert.ok(!/rollback verified/.test(r.log), 'it must not claim success');
  assert.equal(r.reg, '1', 'the registration is kept so it can be removed from Apps');
  assert.ok(r.instExists); assert.ok(r.dataKept);
});

test('installer.log lines are consistently zero-padded: 12:03:29, never 12:3:29', { skip }, () => {
  const r = rollback();
  const ls = lines(r.log);
  assert.ok(ls.length >= 4);
  for (const l of ls) assert.match(l, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} \[installer\] /, l);
  const src = fs.readFileSync(path.join(BUILD, 'provision-step.nsh'), 'utf8');
  for (const v of ['$R2', '$R3', '$R4', '$R5', '$R6']) assert.ok(src.includes(`IntFmt ${v} "%02d" ${v}`), `${v} is zero-padded (timing-independent check)`);
});

// ---- the service shutdown is waited for (fake operating system, fake clock) --------------------------------------------------------------
function fakeOs({ states, procs = [[]], kill = [] } = {}) {
  const calls = []; let clock = 0; let si = 0; let pi = 0;
  return {
    calls,
    io: {
      now: () => clock,
      sleep: (ms) => { clock += ms; calls.push(`sleep ${ms}`); },
      serviceState: () => { const s = states[Math.min(si, states.length - 1)]; si += 1; return s; },
      spawn: (file, args) => { calls.push(`${path.basename(file)} ${(args || []).join(' ')}`); return { status: 0, stdout: '' }; },
      run: (file, args) => { calls.push(`${path.basename(file)} ${(args || []).join(' ')}`); return ''; },
      processesUnder: () => { const l = procs[Math.min(pi, procs.length - 1)]; pi += 1; return l; },
    },
    kill,
  };
}
const PGBIN = 'C:\\Program Files\\MyShop POS\\resources\\pgsql\\bin';

test('removeService WAITS: sc stop, then until STOPPED, then until the database programs exit, and only then unregister', () => {
  const f = fakeOs({ states: ['RUNNING', 'STOP_PENDING', 'STOP_PENDING', 'STOP_PENDING', 'STOPPED', 'MISSING'], procs: [[{ pid: 11, name: 'postgres.exe' }], [{ pid: 11, name: 'postgres.exe' }], []] });
  const out = []; const res = pg.removeService({ pgBin: PGBIN, log: (t) => out.push(t), io: f.io });
  const c = f.calls;
  const stop = c.findIndex((x) => /^sc\.exe stop MyShopPostgres$/.test(x));
  const unreg = c.findIndex((x) => /^pg_ctl\.exe unregister -N MyShopPostgres$/.test(x));
  assert.ok(stop >= 0 && unreg > stop, c.join(' > '));
  assert.ok(c.slice(stop, unreg).filter((x) => x.startsWith('sleep')).length >= 3, 'it slept (waited) between the stop and the unregister');
  assert.ok(!c.some((x) => /taskkill/.test(x)), 'nothing was ended: everything exited by itself');
  assert.equal(res, 'MISSING');
  assert.match(out.join('\n'), /MyShopPostgres stopped after \d+ s/);
  assert.match(out.join('\n'), /no database program of this installation is running any more/);
});

test('removeService: a database program that will not exit is ended (only the ones under THIS installation) and reported; then unregister', () => {
  const stuck = [{ pid: 4242, name: 'postgres.exe' }];
  const f = fakeOs({ states: ['RUNNING', 'STOPPED', 'STOPPED', 'MISSING'], procs: [stuck, stuck, stuck, stuck, []] });
  const out = []; pg.removeService({ pgBin: PGBIN, log: (t) => out.push(t), io: { ...f.io, exitTimeoutMs: 3000 } });
  const kills = f.calls.filter((x) => /^taskkill\.exe/.test(x));
  assert.deepEqual(kills, ['taskkill.exe /PID 4242 /T /F']);
  assert.match(out.join('\n'), /database programs still running after 3 s: postgres\.exe \(pid 4242\); ending them \(they belong to this installation\)/);
  assert.match(out.join('\n'), /\bended\b/);
  assert.ok(f.calls.findIndex((x) => /taskkill/.test(x)) < f.calls.findIndex((x) => /unregister/.test(x)), 'ended before the unregister');
});

test('removeService honest diagnostics: a service that never stops and programs that survive are named; it still unregisters', () => {
  const stuck = [{ pid: 7, name: 'postgres.exe' }];
  const f = fakeOs({ states: ['RUNNING', 'STOP_PENDING'], procs: [stuck] });
  const out = []; pg.removeService({ pgBin: PGBIN, log: (t) => out.push(t), io: { ...f.io, stopTimeoutMs: 2000, exitTimeoutMs: 2000 } });
  const t = out.join('\n');
  assert.match(t, /MyShopPostgres is still STOP_PENDING after 2 s/);
  assert.match(t, /STILL RUNNING after ending them: postgres\.exe \(pid 7\)/);
  assert.ok(f.calls.some((x) => /unregister/.test(x)));
});

test('removeService: the service was already removed -> says so, touches nothing', () => {
  const f = fakeOs({ states: ['MISSING'] });
  const out = []; assert.equal(pg.removeService({ pgBin: PGBIN, log: (t) => out.push(t), io: f.io }), 'MISSING');
  assert.deepEqual(f.calls, []);
  assert.match(out.join('\n'), /MyShopPostgres is not registered \(already removed\)/);
});

test('removeService: Windows cannot be asked about processes -> says so and still unregisters (never claims the programs are gone)', () => {
  const f = fakeOs({ states: ['RUNNING', 'STOPPED', 'MISSING'], procs: [null] });
  const out = []; pg.removeService({ pgBin: PGBIN, log: (t) => out.push(t), io: f.io });
  assert.match(out.join('\n'), /could not check whether database programs are still running/);
  assert.ok(!/no database program of this installation/.test(out.join('\n')));
});

test('processesUnder / endProcessesUnder: parses the Windows answer, never ends the CLI itself or its children, and works on a real folder', () => {
  const fake = (stdout, status = 0) => () => ({ status, stdout });
  const list = pg.processesUnder('C:\\Program Files\\MyShop POS', { spawn: fake('100|4|MyShop POS.exe\r\n101|100|MyShop POS.exe\r\n102|4|postgres.exe\r\n') });
  assert.deepEqual(list.map((p) => [p.pid, p.ppid, p.name]), [[100, 4, 'MyShop POS.exe'], [101, 100, 'MyShop POS.exe'], [102, 4, 'postgres.exe']]);
  assert.equal(pg.processesUnder('C:\\x', { spawn: fake('', 1) }), null, 'a failed query is "could not check", not "nothing running"');
  const table = [
    { pid: 4, ppid: 0, name: 'System', path: '' }, { pid: 90, ppid: 4, name: 'explorer.exe', path: 'C:\\Windows\\explorer.exe' },
    { pid: 100, ppid: 90, name: 'MyShop POS.exe', path: 'C:\\Program Files\\MyShop POS\\MyShop POS.exe' },
    { pid: 101, ppid: 100, name: 'MyShop POS.exe', path: 'C:\\Program Files\\MyShop POS\\MyShop POS.exe' },
    { pid: 102, ppid: 4, name: 'postgres.exe', path: 'C:\\Program Files\\MyShop POS\\resources\\pgsql\\bin\\postgres.exe' },
    { pid: 103, ppid: 4, name: 'other.exe', path: 'C:\\Other\\other.exe' }, { pid: 104, ppid: 4, name: 'a.exe', path: '' }, { pid: 105, ppid: 4, name: 'b.exe', path: '' },
  ];
  const killed = []; const out = [];
  const ended = pg.endProcessesUnder('C:\\Program Files\\MyShop POS', { exceptPid: 100, log: (t) => out.push(t), io: { processTable: () => table, spawn: (f2, a2) => { killed.push(a2.join(' ')); return { status: 0 }; } } });
  assert.deepEqual(killed, ['/PID 102 /T /F'], 'pid 100 (itself) and 101 (its child) are spared; the unrelated program elsewhere is not touched');
  assert.equal(ended.length, 1);
  assert.match(out.join('\n'), /programs keeping installed files in use: postgres\.exe \(pid 102\); ending them/);
  assert.equal(pg.endProcessesUnder('C:\\x', { io: { processTable: () => null } }), null);
  assert.deepEqual(pg.endProcessesUnder('C:\\x', { io: { processTable: () => table } }), []);
  // the real PowerShell query against a folder that has no programs: valid script, empty answer
  const real = pg.processesUnder(path.join(os.tmpdir(), 'myshop-no-such-install'));
  assert.deepEqual(real, []);
});

test('--remove-service runs its stages in the required order (stop API, stop PostgreSQL and wait, service/firewall/task, files in use), development runs excluded', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
  const at = (s) => { const i = src.indexOf(s); assert.ok(i > 0, s); return i; };
  const a = at("step('MyShop API processes'"); const b = at('step(pg.SERVICE'); const c = at("step('firewall rule'"); const d = at('step(`task "'); const e = at("step('installed files in use'");
  assert.ok(a < b && b < c && c < d && d < e);
  assert.match(src.slice(d, e + 20), /app\.isPackaged/, 'a development run (electron.exe in node_modules) never ends other programs');
});
