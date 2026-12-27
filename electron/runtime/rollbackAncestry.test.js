// 1.2.8-uat: the rollback cleanup must never end itself, its parent installer/uninstaller, or any ancestor (found on the new PC: in 1.2.6/1.2.7 the cleanup ended
// "Uninstall MyShop POS.exe" — the parent, running from the installation folder because rollback passes _?= — and, with taskkill /T, itself; the uninstaller
// then returned 1 on every rollback). The exclusion set comes from the REAL process ancestry, never from a file name.
// Run: node --test electron/runtime/rollbackAncestry.test.js
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');
const pg = require('./postgres');

const DIR = 'C:\\Program Files\\MyShop POS';
const P = (rel) => `${DIR}\\${rel}`;
// installer (20) -> uninstaller from the INSTALL FOLDER (30, an arbitrary name is not relied on) -> the cleanup CLI (40)
const TABLE = [
  { pid: 4, ppid: 0, name: 'System', path: '' },
  { pid: 10, ppid: 4, name: 'explorer.exe', path: 'C:\\Windows\\explorer.exe' },
  { pid: 20, ppid: 10, name: 'MyShop-POS-Setup.exe', path: 'D:\\Downloads\\MyShop-POS-Setup.exe' },
  { pid: 30, ppid: 20, name: 'Uninstall MyShop POS.exe', path: P('Uninstall MyShop POS.exe') },
  { pid: 40, ppid: 30, name: 'MyShop POS.exe', path: P('MyShop POS.exe') },
  { pid: 41, ppid: 40, name: 'MyShop POS.exe', path: P('MyShop POS.exe') }, // a helper of the cleanup itself
  { pid: 50, ppid: 4, name: 'Uninstall MyShop POS.exe', path: P('Uninstall MyShop POS.exe') }, // ANOTHER uninstaller: unrelated, not an ancestor
  { pid: 60, ppid: 4, name: 'MyShop POS.exe', path: P('MyShop POS.exe') }, // the person's own open MyShop window
  { pid: 70, ppid: 4, name: 'postgres.exe', path: P('resources\\pgsql\\bin\\postgres.exe') },
  { pid: 80, ppid: 4, name: 'notepad.exe', path: 'C:\\Windows\\notepad.exe' },
  { pid: 81, ppid: 4, name: 'x', path: '' }, { pid: 82, ppid: 4, name: 'y', path: '' },
];

function run(table, selfPid = 40) {
  const killed = []; const out = [];
  const res = pg.endProcessesUnder(DIR, { exceptPid: selfPid, log: (t) => out.push(t), io: { processTable: () => table, spawn: (f, a) => { killed.push(Number(a[1])); return { status: 0 }; } } });
  return { killed, out: out.join('\n'), res };
}

test('protectedPids: self, EVERY ancestor (any name, anywhere), and everything self started', () => {
  assert.deepEqual([...pg.protectedPids(TABLE, 40)].sort((a, b) => a - b), [4, 10, 20, 30, 40, 41]);
});

test('the parent uninstaller (running from inside the installation folder) and the installer above it are spared; unrelated locking programs are ended', () => {
  const { killed, out } = run(TABLE);
  assert.ok(!killed.includes(30), 'the parent uninstaller survives');
  assert.ok(!killed.includes(40) && !killed.includes(41), 'itself and its helper survive');
  assert.ok(!killed.includes(20) && !killed.includes(10), 'the installer and every ancestor survive');
  assert.deepEqual(killed.sort((a, b) => a - b), [50, 60, 70], 'the unrelated uninstaller, the open window and PostgreSQL are still handled');
  assert.ok(!killed.includes(80), 'a program outside the installation folder is never touched');
  assert.match(out, /running THIS cleanup \(spared\): Uninstall MyShop POS\.exe \(pid 30\)/);
});

test('NOT a file-name whitelist: an uninstaller with the same name that is not an ancestor IS ended; an ancestor with any other name is NOT', () => {
  const t = TABLE.map((p) => (p.pid === 30 ? { ...p, name: 'totally-different-name.exe', path: P('totally-different-name.exe') } : p));
  const { killed } = run(t);
  assert.ok(!killed.includes(30), 'the real parent is spared whatever it is called');
  assert.ok(killed.includes(50), 'the look-alike that is not an ancestor is ended');
});

test('REGRESSION: the 1.2.6/1.2.7 rule (spare only the own pid and its children) would have selected the parent uninstaller; the new rule does not', () => {
  const legacy = TABLE.filter((p) => p.path && p.path.toLowerCase().startsWith(`${DIR}\\`.toLowerCase())).filter((p) => p.pid !== 40 && p.ppid !== 40).map((p) => p.pid);
  assert.ok(legacy.includes(30), 'the old rule ended the parent');
  assert.ok(!run(TABLE).killed.includes(30));
});

test('a deeper chain: grandparent and great-grandparent inside the installation folder are spared too', () => {
  const t = [
    { pid: 1, ppid: 0, name: 'System', path: '' }, { pid: 2, ppid: 1, name: 'g3.exe', path: P('g3.exe') }, { pid: 3, ppid: 2, name: 'g2.exe', path: P('g2.exe') },
    { pid: 4, ppid: 3, name: 'g1.exe', path: P('g1.exe') }, { pid: 5, ppid: 4, name: 'me.exe', path: P('me.exe') }, { pid: 6, ppid: 1, name: 'locker.exe', path: P('locker.exe') },
    { pid: 7, ppid: 1, name: 'a', path: '' }, { pid: 8, ppid: 1, name: 'b', path: '' },
  ];
  assert.deepEqual(run(t, 5).killed, [6]);
});

test('a broken process table (a loop, a missing self) cannot hang or spare nothing: it terminates', () => {
  const loop = [{ pid: 1, ppid: 2, name: 'a', path: '' }, { pid: 2, ppid: 1, name: 'b', path: '' }, { pid: 3, ppid: 1, name: 'c', path: P('c.exe') }, { pid: 4, ppid: 1, name: 'd', path: '' }, { pid: 5, ppid: 1, name: 'e', path: '' }, { pid: 6, ppid: 1, name: 'f', path: '' }];
  assert.ok(pg.protectedPids(loop, 1).has(1) && pg.protectedPids(loop, 1).has(2));
  assert.ok(pg.protectedPids(loop, 999).has(999), 'a self that is not in the table is still protected');
});

test('Windows could not be asked: null ("could not check"), never "nothing is running"; a near-empty answer is not trusted', () => {
  assert.equal(pg.endProcessesUnder(DIR, { io: { processTable: () => null } }), null);
  assert.equal(pg.processTable({ spawn: () => ({ status: 1, stdout: '' }) }), null);
  assert.equal(pg.processTable({ spawn: () => ({ status: 0, stdout: '4|0|System|\r\n' }) }), null);
});

// ---- REAL Windows processes ------------------------------------------------------------------------------------------------------------------
test('REAL process tree: an uninstaller that runs from INSIDE the installation folder survives the cleanup it launched, while an unrelated locking process is ended', { skip: process.platform !== 'win32' && 'Windows only', timeout: 120000 }, async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'myshop-ancestry-'));
  const inst = path.join(root, 'Program Files', 'MyShop POS'); fs.mkdirSync(path.join(inst, 'resources'), { recursive: true });
  const link = (from, to) => { try { fs.linkSync(from, to); } catch { fs.copyFileSync(from, to); } };
  const uninst = path.join(inst, 'Uninstall MyShop POS.exe'); const cli = path.join(inst, 'MyShop POS.exe'); const locker = path.join(inst, 'resources', 'locker.exe');
  link(process.execPath, uninst); link(process.execPath, cli);
  fs.copyFileSync(path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'PING.EXE'), locker);
  const lockerProc = spawn(locker, ['-n', '120', '127.0.0.1'], { stdio: 'ignore', windowsHide: true });
  const cliScript = path.join(root, 'cli.js'); const parentScript = path.join(root, 'parent.js');
  const outFile = path.join(root, 'cli-out.txt'); const aliveFile = path.join(root, 'parent-alive.txt');
  fs.writeFileSync(cliScript, `const pg = require(${JSON.stringify(path.join(__dirname, 'postgres.js'))});\nconst lines = [];\nconst r = pg.endProcessesUnder(${JSON.stringify(inst)}, { log: (t) => lines.push(t) });\nrequire('fs').writeFileSync(${JSON.stringify(outFile)}, JSON.stringify({ lines, ended: r && r.map((p) => p.name) }));\n`);
  fs.writeFileSync(parentScript, `const { spawnSync } = require('child_process');\nconst r = spawnSync(${JSON.stringify(cli)}, [${JSON.stringify(cliScript)}], { stdio: 'ignore' });\nrequire('fs').writeFileSync(${JSON.stringify(aliveFile)}, 'parent alive after the cleanup; cleanup exit ' + r.status);\n`);
  try {
    assert.ok(lockerProc.pid, 'the locker started');
    // the "uninstaller" (inside the installation folder) launches the cleanup and waits for it, exactly like the real uninstaller does
    const parent = spawnSync(uninst, [parentScript], { stdio: 'ignore', timeout: 90000 });
    assert.equal(parent.status, 0, 'the uninstaller process ended normally (it was not killed)');
    assert.ok(fs.existsSync(aliveFile), 'the parent survived and finished its work after the cleanup');
    assert.match(fs.readFileSync(aliveFile, 'utf8'), /cleanup exit 0/);
    const o = JSON.parse(fs.readFileSync(outFile, 'utf8'));
    assert.deepEqual(o.ended, ['locker.exe'], JSON.stringify(o));
    assert.match(o.lines.join('\n'), /\(spared\): .*Uninstall MyShop POS\.exe/);
    await new Promise((r) => setTimeout(r, 1500));
    const alive = spawnSync('tasklist.exe', ['/FI', `PID eq ${lockerProc.pid}`, '/FO', 'CSV', '/NH'], { encoding: 'utf8' }).stdout;
    assert.ok(!alive.includes(`"${lockerProc.pid}"`), 'the unrelated locking process was ended');
  } finally {
    try { lockerProc.kill(); } catch { /* gone */ }
    await new Promise((r) => setTimeout(r, 500));
    try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* temp */ }
  }
});
