// Installer success semantics, tested with REAL compiled NSIS installers run silently (/S):
//   - provisioning succeeds and the check succeeds  -> exit 0, "success" reached, installer.log says so;
//   - provisioning fails / the check fails / the program cannot even start -> exit 2, the files are rolled back,
//     the reason is in installer.log, and nothing waits for a person (the physical gate's silent run must never hang).
// build/provision-step.nsh is the code under test (the same macro build/installer.nsh uses); the commands are stubs.
// installer.nsh itself is compile-checked with its electron-builder symbols stubbed, and scanned for silent-safe dialogs.
// Needs makensis (electron-builder caches one at %LOCALAPPDATA%\electron-builder\Cache\nsis); skipped, loudly, without it.
//
// KNOWN LIMIT (measured, code review of this branch): nsExec's /TIMEOUT is honoured when the installer is launched from Node
// (as here) but IGNORED when the same installer is launched from PowerShell or cmd. The two "time limit" tests below
// therefore prove the NSIS side only for this launch method; the guarantee that a hung program ends is the app's own
// watchdog (runtime/watchdog.js, tested separately), which the installer waits on.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const REPO = path.resolve(__dirname, '..', '..');
const BUILD = path.join(REPO, 'build');
const FIX = path.join(__dirname, 'fixtures');

function findMakensis() {
  if (process.env.MAKENSIS && fs.existsSync(process.env.MAKENSIS)) return process.env.MAKENSIS;
  const base = path.join(process.env.LOCALAPPDATA || '', 'electron-builder', 'Cache', 'nsis');
  try {
    for (const d of fs.readdirSync(base)) { const p = path.join(base, d, 'Bin', 'makensis.exe'); if (fs.existsSync(p)) return p; }
  } catch { /* none */ }
  return null;
}
const MAKENSIS = process.platform === 'win32' ? findMakensis() : null;
const skip = MAKENSIS ? false : 'makensis not found (set MAKENSIS or build once with electron-builder)';

function compile(script, defs, out) {
  const args = ['-V2', ...Object.entries({ BUILD_DIR: BUILD, OUT_FILE: out, ...defs }).map(([k, v]) => `-D${k}=${v}`), script];
  const r = spawnSync(MAKENSIS, args, { encoding: 'utf8' });
  assert.equal(r.status, 0, `makensis failed:\n${r.stdout}\n${r.stderr}`);
  assert.ok(!/^warning \d+:/m.test(`${r.stdout}${r.stderr}`), `makensis warnings:\n${r.stdout}`);
}

/** Compiles the stub installer for a scenario and runs it with /S in a private ProgramData; returns what it left behind. */
function runScenario(name, provisionCmd, verifyCmd, { spaces = false, reuse = null, defs = {} } = {}) {
  // `spaces`: the whole installation lives under a folder with spaces and brackets (like "C:\Program Files (x86)\My Shop").
  // `reuse`: run the same installer folder again (a reinstall over an existing installation and its ProgramData).
  const dir = reuse ? reuse.dir : fs.mkdtempSync(path.join(os.tmpdir(), `myshop-nsis-${name}-`));
  const home = spaces ? path.join(dir, 'My Shop (test) folder') : dir;
  fs.mkdirSync(home, { recursive: true });
  const exe = path.join(home, 'setup.exe');
  compile(path.join(FIX, 'provision-step-test.nsi'), { PROVISION_CMD: provisionCmd, VERIFY_CMD: verifyCmd, ...defs }, exe);
  const programData = path.join(home, 'programdata'); fs.mkdirSync(programData, { recursive: true });
  const t0 = Date.now();
  const r = spawnSync(exe, ['/S'], { env: { ...process.env, PROGRAMDATA: programData }, timeout: 90000 });
  const target = path.join(home, 'target');
  const log = path.join(programData, 'MyShop', 'logs', 'installer.log');
  return {
    dir, home, programData, target,
    code: r.status, timedOut: r.error && r.error.code === 'ETIMEDOUT', seconds: (Date.now() - t0) / 1000,
    installed: fs.existsSync(path.join(target, 'files-installed.marker')),
    success: fs.existsSync(path.join(target, 'success.marker')),
    rolledBack: fs.existsSync(path.join(target, 'rolled-back.marker')),
    log: fs.existsSync(log) ? fs.readFileSync(log, 'utf8') : '',
  };
}

/** A stub "MyShop POS.exe" in a path with spaces: exits with the code written in code.txt next to it. */
function stubWithSpaces(code) {
  const dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'myshop-stub-')), 'Program Files (x86)', 'MyShop POS');
  fs.mkdirSync(dir, { recursive: true });
  const f = path.join(dir, 'MyShop POS.cmd');
  fs.writeFileSync(f, `@echo off\r\nexit /b ${code}\r\n`);
  return f;
}

test('silent install, provisioning and check succeed: exit 0, success reached, logged', { skip }, () => {
  const r = runScenario('ok', 'cmd.exe /c exit 0', 'cmd.exe /c exit 0');
  assert.equal(r.code, 0); assert.ok(r.success); assert.ok(!r.rolledBack);
  assert.match(r.log, /installation succeeded/);
  assert.match(r.log, /set-up finished with result: 0/);
});

test('silent install, provisioning FAILS: non-zero exit, nothing reported as installed, rolled back, reason logged, no hang', { skip }, () => {
  const r = runScenario('prov-fails', 'cmd.exe /c exit 1', 'cmd.exe /c exit 0');
  assert.ok(!r.timedOut, 'a silent install must never wait for a person');
  assert.notEqual(r.code, 0); assert.equal(r.code, 2);
  assert.ok(!r.success); assert.ok(r.rolledBack);
  assert.match(r.log, /FAILED: set-up result 1/); assert.match(r.log, /rolled back/); assert.match(r.log, /error \(code 2\)/);
  assert.ok(!/installation succeeded/.test(r.log));
  // The dialog may promise only what exists: no installation check ran, so no install-verify report is mentioned.
  assert.match(r.log, /message shown: diagnostics folder only \(no installation check ran\)/);
  assert.ok(!/installation check report/.test(r.log));
});

test('silent install, provisioning worked but the installation check FAILS: non-zero exit and rollback', { skip }, () => {
  const r = runScenario('verify-fails', 'cmd.exe /c exit 0', 'cmd.exe /c exit 1');
  assert.equal(r.code, 2); assert.ok(!r.success); assert.ok(r.rolledBack);
  assert.match(r.log, /installation check finished with result: 1/); assert.match(r.log, /FAILED: set-up result 0, installation check result 1/);
  assert.match(r.log, /message shown: diagnostics folder and installation check report/, 'the check ran, so its report may be mentioned');
});

test('silent install, the program cannot even start (the physical gate case: no provision.log at all): non-zero exit', { skip }, () => {
  const r = runScenario('exe-missing', 'C:\\no\\such\\missing.exe --provision', 'cmd.exe /c exit 0');
  assert.equal(r.code, 2); assert.ok(!r.success); assert.ok(r.rolledBack);
  assert.match(r.log, /set-up finished with result: error/);
  assert.match(r.log, /installation check result not run/);
  assert.match(r.log, /message shown: diagnostics folder only/);
});

test('failure dialog (static): "install-verify" is mentioned only in the branch where the installation check actually ran', () => {
  const whole = fs.readFileSync(path.join(BUILD, 'provision-step.nsh'), 'utf8');
  // only the provisioning macro (1.2.8 added a separate prerequisite macro with its own two dialogs: see prereqInstaller.test.js)
  const src = whole.slice(whole.indexOf('!macro MyShopProvisionOrFail'));
  const boxes = [...src.matchAll(/MessageBox MB_OK\|MB_ICONSTOP "([^"]*NOT installed[^"]*)"/g)].map((m) => m[1]);
  assert.equal(boxes.length, 2, 'one message for "check ran", one for "no check ran"');
  const withReport = boxes.filter((b) => /install-verify/.test(b));
  assert.equal(withReport.length, 1);
  assert.match(src, /\$\{If\} \$msRc == 0\s+!insertmacro MyShopLog "message shown: diagnostics folder and installation check report"[\s\S]*?install-verify/, 'the report is named only when the set-up step succeeded and the check ran');
  for (const b of boxes) assert.match(b, /Diagnostic information was saved in:\$\\r\$\\n\$msPD\\MyShop\\logs/, 'every variant names the log folder, which always exists');
  assert.ok(!/A report was saved/.test(src), 'the 1.2.4 wording is gone');
});

test('the real installer.nsh compiles with the electron-builder symbols stubbed', { skip }, () => {
  const out = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'myshop-nsis-real-')), 'compile-only.exe');
  compile(path.join(FIX, 'installer-real-compile.nsi'), {}, out);
  assert.ok(fs.statSync(out).size > 10000);
});

test('the uninstaller pass of the real installer.nsh compiles with NO warning (electron-builder fails the build on any warning)', { skip }, () => {
  const out = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'myshop-nsis-unpass-')), 'uninstaller-pass.exe');
  compile(path.join(FIX, 'installer-real-uninstaller-pass.nsi'), {}, out);
  assert.ok(fs.statSync(out).size > 10000);
});

// ---- static rules on the real script (run everywhere, no makensis needed) ---------------------------------------------------
const nsh = fs.readFileSync(path.join(BUILD, 'installer.nsh'), 'utf8');
const step = fs.readFileSync(path.join(BUILD, 'provision-step.nsh'), 'utf8');

test('installer.nsh runs provisioning only through the fatal step, and verifies the installation', () => {
  assert.match(nsh, /!insertmacro MyShopProvisionOrFail/);
  assert.match(nsh, /--provision/); assert.match(nsh, /--verify --install-check/);
  assert.equal((nsh.match(/--provision/g) || []).length, 2, 'only the comment and the one call to MyShopProvisionOrFail mention --provision');
  assert.ok(!/nsExec::ExecToLog[^\n]*--provision/.test(nsh), 'no direct, non-fatal provisioning call');
});
test('the failure path sets a non-zero exit code, aborts, rolls back and never blocks a silent install', () => {
  assert.match(step, /SetErrorLevel 2/); assert.match(step, /Abort /); assert.match(step, /\/SD IDOK/);
  assert.match(step, /!insertmacro \$\{ROLLBACK_MACRO\}/);
  assert.match(step, /installer\.log/);
});
test('every dialog in the installer scripts has a silent default (/SD): /S can never wait for a person', () => {
  for (const [name, text] of [['installer.nsh', nsh], ['provision-step.nsh', step]]) {
    const boxes = text.split(/\r?\n/).filter((l) => /^\s*MessageBox\b/.test(l));
    assert.ok(boxes.length > 0, name);
    for (const l of boxes) assert.match(l, /\/SD (IDOK|IDNO|IDYES)/, `${name}: ${l.trim().slice(0, 80)}`);
  }
});
test('the rollback never deletes shop data, and the Start Menu check entry is installed and removed', () => {
  const rb = nsh.slice(nsh.indexOf('MyShopRollbackReal'), nsh.indexOf('!macro customInstall'));
  // The only recursive removal is of the PROGRAM folder, guarded by "this is a MyShop program folder"; the data folder is never named in one.
  const recursive = rb.split(/\r?\n/).filter((l) => /RMDir \/r/.test(l));
  assert.deepEqual(recursive.map((l) => l.trim()), ['RMDir /r "$INSTDIR"']);
  assert.ok(!/RMDir[^\n]*(ProgramData|\$msPD)/.test(rb), 'rollback must not remove the data folder');
  assert.match(rb, /\$\{If\} \$\{FileExists\} "\$INSTDIR\\\$\{APP_EXECUTABLE_FILENAME\}"\s+\$\{OrIf\} \$\{FileExists\} "\$INSTDIR\\resources\\app\.asar"\s+!insertmacro MyShopLog[^\n]*\s+SetOutPath \$TEMP\s+RMDir \/r "\$INSTDIR"/, 'direct removal only inside a recognisable MyShop program folder (its program or its app package is there)');
  assert.match(nsh, /CreateShortCut "\$SMPROGRAMS\\Verify MyShop Installation\.lnk"/);
  assert.match(nsh, /Delete "\$SMPROGRAMS\\Verify MyShop Installation\.lnk"/);
});

// ---- paths with spaces, reinstall, failure after an earlier success ------------------------------------------------------------
test('installation folder AND program path with spaces/brackets: quoted correctly, exit 0, then exit 2 when the program fails', { skip }, () => {
  const okExe = stubWithSpaces(0); const badExe = stubWithSpaces(1);
  const a = runScenario('spaces-ok', `"${okExe}" --provision`, `"${okExe}" --verify --install-check`, { spaces: true });
  assert.equal(a.code, 0, a.log); assert.ok(a.success); assert.match(a.home, /My Shop \(test\) folder/);
  const b = runScenario('spaces-bad', `"${badExe}" --provision`, `"${okExe}" --verify`, { spaces: true });
  assert.equal(b.code, 2, b.log); assert.ok(b.rolledBack); assert.match(b.log, /set-up finished with result: 1/);
});

test('reinstall over an existing installation: succeeds again; a later failure rolls back but the shop data folder is untouched', { skip }, () => {
  const first = runScenario('reinstall', 'cmd.exe /c exit 0', 'cmd.exe /c exit 0');
  assert.equal(first.code, 0);
  const data = path.join(first.programData, 'MyShop', 'pgdata'); fs.mkdirSync(data, { recursive: true });
  fs.writeFileSync(path.join(data, 'PG_VERSION'), '18'); fs.writeFileSync(path.join(first.programData, 'MyShop', 'shop-data.txt'), 'items, sales');
  const second = runScenario('reinstall', 'cmd.exe /c exit 0', 'cmd.exe /c exit 0', { reuse: first });
  assert.equal(second.code, 0); assert.equal((second.log.match(/installation succeeded/g) || []).length, 2, 'both installs are in installer.log');
  const failed = runScenario('reinstall', 'cmd.exe /c exit 3', 'cmd.exe /c exit 0', { reuse: first });
  assert.equal(failed.code, 2); assert.ok(failed.rolledBack);
  assert.equal(fs.readFileSync(path.join(first.programData, 'MyShop', 'shop-data.txt'), 'utf8'), 'items, sales', 'shop data untouched by the failed reinstall');
  assert.ok(fs.existsSync(path.join(data, 'PG_VERSION')));
  assert.match(failed.log, /FAILED: set-up result 3/);
});

// ---- a hung program must fail the installation, and a failed OLD uninstaller must never raise a dialog ---------------------------
test('hung provisioning is stopped by its time limit: non-zero exit, reason logged, rolled back, no hang', { skip }, () => {
  const r = runScenario('hung', 'ping -n 60 127.0.0.1', 'cmd.exe /c exit 0', { defs: { MYSHOP_PROVISION_TIMEOUT: '3000' } });
  assert.ok(!r.timedOut, 'the installer ended by itself');
  assert.equal(r.code, 2); assert.ok(r.rolledBack); assert.match(r.log, /set-up finished with result: timeout/);
  assert.ok(r.seconds < 40, `took ${r.seconds}s`);
});
test('hung installation check is stopped by its time limit too', { skip }, () => {
  const r = runScenario('hung-verify', 'cmd.exe /c exit 0', 'ping -n 60 127.0.0.1', { defs: { MYSHOP_VERIFY_TIMEOUT: '3000' } });
  assert.equal(r.code, 2); assert.match(r.log, /installation check finished with result: timeout/);
});
test('installer.nsh replaces electron-builder\'s upgrade-failure dialog (which has no /SD) with a silent log + exit code', () => {
  assert.match(nsh, /!macro customUnInstallCheck\b/); assert.match(nsh, /!macro customUnInstallCheckCurrentUser\b/);
  for (const name of ['customUnInstallCheck', 'customUnInstallCheckCurrentUser']) {
    const body = nsh.slice(nsh.indexOf(`!macro ${name}`), nsh.indexOf('!macroend', nsh.indexOf(`!macro ${name}`)));
    assert.ok(!/MessageBox/.test(body), `${name} must not show a dialog`);
    assert.match(body, /SetErrorLevel/); assert.match(body, /Quit/);
  }
  const tpl = path.join(REPO, 'node_modules', 'app-builder-lib', 'templates', 'nsis', 'include', 'installUtil.nsh');
  if (fs.existsSync(tpl)) assert.match(fs.readFileSync(tpl, 'utf8'), /!ifmacrodef customUnInstallCheck\b/, 'the electron-builder hook this relies on still exists');
});
test('the rollback keeps MyShop listed when its uninstaller failed (so it is never silently half-removed)', () => {
  const rb = nsh.slice(nsh.indexOf('!macro MyShopRollbackReal'), nsh.indexOf('!macro customUnInstallCheck'));
  // The registration is removed only on the branch where the program files are really gone; otherwise the log says what remains.
  assert.match(rb, /\$\{If\} \$\{FileExists\} "\$INSTDIR\\\$\{APP_EXECUTABLE_FILENAME\}"\s+\$\{OrIf\} \$\{FileExists\} "\$INSTDIR\\resources\\\*\.\*"\s+!insertmacro MyShopLog "ROLLBACK INCOMPLETE[^\n]*stays listed in Apps[\s\S]*\$\{Else\}[\s\S]*DeleteRegKey[\s\S]*rollback verified/);
  assert.ok(rb.indexOf('DeleteRegKey') > rb.indexOf('ROLLBACK INCOMPLETE'), 'no registry key is removed before the verification');
  assert.match(rb, /\/TIMEOUT=/);
});
