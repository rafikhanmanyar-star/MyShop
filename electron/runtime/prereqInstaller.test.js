// 1.2.8-uat: the installer runs the prerequisite step BEFORE provisioning (build/provision-step.nsh MyShopPrerequisiteOrFail, called first by customInstall in
// build/installer.nsh). Real compiled stub installers run with /S: a failed or restart-required prerequisite must stop setup, roll back, exit non-zero and
// provision NOTHING. Run: node --test electron/runtime/prereqInstaller.test.js
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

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

/** A stub program (.cmd): appends a line to marker file `name` next to itself and exits with `code`. */
function stub(dir, name, code) {
  const f = path.join(dir, `${name}.cmd`);
  fs.writeFileSync(f, `@echo off\r\necho ran> "%~dp0${name}.marker"\r\nexit /b ${code}\r\n`);
  return f;
}

/** prereq: exit code of the stub, or a command line. Returns what happened. */
function scenario(label, { prereq, defs = {} }) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), `myshop-prereq-${label}-`));
  const prov = stub(home, 'provision', 0); const verify = stub(home, 'verify', 0);
  const prereqCmd = typeof prereq === 'number' ? `"${stub(home, 'prereq', prereq)}"` : prereq;
  const exe = path.join(home, 'setup.exe');
  const args = ['-V2', `-DBUILD_DIR=${BUILD}`, `-DOUT_FILE=${exe}`, `-DPROVISION_CMD="${prov}"`, `-DVERIFY_CMD="${verify}"`, `-DPREREQ_CMD=${prereqCmd}`, ...Object.entries(defs).map(([k, v]) => `-D${k}=${v}`), path.join(FIX, 'provision-step-test.nsi')];
  const c = spawnSync(MAKENSIS, args, { encoding: 'utf8' });
  assert.equal(c.status, 0, `makensis failed:\n${c.stdout}\n${c.stderr}`);
  assert.ok(!/^warning \d+:/m.test(`${c.stdout}${c.stderr}`), `makensis warnings:\n${c.stdout}`);
  const pd = path.join(home, 'programdata'); fs.mkdirSync(pd, { recursive: true });
  const t0 = Date.now();
  const r = spawnSync(exe, ['/S'], { env: { ...process.env, PROGRAMDATA: pd }, timeout: 120000 });
  const target = path.join(home, 'target'); const logf = path.join(pd, 'MyShop', 'logs', 'installer.log');
  return {
    code: r.status, timedOut: !!(r.error && r.error.code === 'ETIMEDOUT'), seconds: (Date.now() - t0) / 1000,
    prereqRan: fs.existsSync(path.join(home, 'prereq.marker')), provisioned: fs.existsSync(path.join(home, 'provision.marker')), verified: fs.existsSync(path.join(home, 'verify.marker')),
    success: fs.existsSync(path.join(target, 'success.marker')), rolledBack: fs.existsSync(path.join(target, 'rolled-back.marker')),
    log: fs.existsSync(logf) ? fs.readFileSync(logf, 'utf8') : '',
  };
}

test('prerequisite in place (exit 0): provisioning and the check follow; the order is logged; exit 0', { skip }, () => {
  const r = scenario('ok', { prereq: 0 });
  assert.equal(r.code, 0); assert.ok(r.success && r.prereqRan && r.provisioned && r.verified); assert.ok(!r.rolledBack);
  const l = r.log;
  assert.ok(l.indexOf('checking the Windows components') < l.indexOf('the Windows components MyShop needs are in place') && l.indexOf('are in place') < l.indexOf('setting up the local database'), l);
  assert.match(l, /prerequisite step finished with result: 0/); assert.match(l, /installation succeeded/);
});

test('prerequisite FAILS (exit 1): NO provisioning, no check, rolled back, exit 2, the right dialog, the reason logged, nothing waits for a person', { skip }, () => {
  const r = scenario('fail', { prereq: 1 });
  assert.ok(!r.timedOut); assert.equal(r.code, 2);
  assert.ok(r.prereqRan); assert.ok(!r.provisioned, 'provisioning must not start'); assert.ok(!r.verified); assert.ok(!r.success); assert.ok(r.rolledBack);
  assert.match(r.log, /prerequisite step finished with result: 1/);
  assert.match(r.log, /FAILED: a required Windows component is not in place \(result 1\); nothing was provisioned/);
  assert.match(r.log, /message shown: prerequisite failed/); assert.match(r.log, /rolled back; setup is ending with an error \(code 2\)/);
  assert.ok(!/setting up the local database/.test(r.log));
});

test('prerequisite needs a RESTART (exit 3): nothing is provisioned, rolled back, exit 2, the restart message is the one shown', { skip }, () => {
  const r = scenario('restart', { prereq: 3 });
  assert.equal(r.code, 2); assert.ok(r.prereqRan && !r.provisioned && !r.success && r.rolledBack);
  assert.match(r.log, /prerequisite step finished with result: 3/); assert.match(r.log, /message shown: restart required/);
  assert.ok(!/message shown: prerequisite failed/.test(r.log));
});

test('the prerequisite program cannot even be started (missing file): fatal, no provisioning, exit 2', { skip }, () => {
  const r = scenario('missing', { prereq: '"C:\\no\\such\\MyShop POS.exe" --prerequisites' });
  assert.equal(r.code, 2); assert.ok(!r.provisioned && r.rolledBack);
  assert.match(r.log, /prerequisite step finished with result: error/);
});

test('a hung prerequisite step is stopped by its time limit: fatal, no provisioning, no hang', { skip }, () => {
  const r = scenario('hung', { prereq: 'cmd.exe /c ping -n 40 127.0.0.1 >nul', defs: { MYSHOP_PREREQ_TIMEOUT: 2000 } });
  assert.ok(!r.timedOut, 'the installer itself must not hang'); assert.equal(r.code, 2); assert.ok(!r.provisioned && r.rolledBack);
  assert.match(r.log, /prerequisite step finished with result: timeout/);
});

test('installer.nsh runs the prerequisite step BEFORE provisioning, through the fatal macro, with the real --prerequisites command', () => {
  const nsh = fs.readFileSync(path.join(BUILD, 'installer.nsh'), 'utf8');
  const from = nsh.indexOf('!macro customInstall'); const to = nsh.slice(from).search(/!macro customUnInstall\r?\n/);
  assert.ok(from >= 0 && to > 0);
  const install = nsh.slice(from, from + to);
  const p = install.indexOf('MyShopPrerequisiteOrFail'); const v = install.indexOf('MyShopProvisionOrFail');
  assert.ok(p > 0 && v > p, 'prerequisite first, then provisioning');
  assert.match(install, /MyShopPrerequisiteOrFail '"\$INSTDIR\\\$\{APP_EXECUTABLE_FILENAME\}" --prerequisites' MyShopRollbackReal/);
  const step = fs.readFileSync(path.join(BUILD, 'provision-step.nsh'), 'utf8');
  const macro = step.slice(step.indexOf('!macro MyShopPrerequisiteOrFail'), step.indexOf('; PROVISION_CMD / VERIFY_CMD'));
  assert.match(macro, /SetErrorLevel 2/); assert.match(macro, /Abort /); assert.match(macro, /\/SD IDOK/g);
  assert.equal((macro.match(/MessageBox/g) || []).length, 2, 'two dialogs: restart required / could not install');
  assert.ok(!/MessageBox[^\n]*install-verify/.test(macro), 'it never promises a report that does not exist');
});
