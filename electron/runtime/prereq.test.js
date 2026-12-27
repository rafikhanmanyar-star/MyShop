// 1.2.8-uat: the Microsoft Visual C++ runtime prerequisite (prereq.js). The new-PC test (Windows 10 Pro 19045) had no runtime: initdb.exe --version exited
// 0xC0000135 and setup failed. Setup now detects the runtime, runs the bundled pinned Redistributable only when needed, and gates on the real bundled programs.
// Run: node --test electron/runtime/prereq.test.js
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const D = require('./prereq');
const { preflightTools, explainExit, STATUS_DLL_NOT_FOUND } = require('./preflight');
const { runtimePaths } = require('./paths');

const REPO = path.resolve(__dirname, '..', '..');
const { PIN, EXIT } = D;
const ALL = Object.fromEntries(PIN.requiredDlls.map((d) => [d, true]));
const reg = (major, minor, bld = 36231) => ({ Installed: 1, Major: major, Minor: minor, Bld: bld, Rbld: 0, Version: `v${major}.${minor}.${bld}.00` });
const detect = (r, dlls = ALL) => D.detectRuntime({ reg: () => r, exists: (p) => !!dlls[path.basename(p).toLowerCase()], windir: 'C:\\Windows' });
const present = (...names) => Object.fromEntries(PIN.requiredDlls.map((d) => [d, names.includes(d)]));

// ---- detection -------------------------------------------------------------------------------------------------------------------------------
test('no runtime installed (nothing in the registry, no DLL files): INSTALL', () => {
  const s = detect(null, present());
  assert.equal(s.action, 'install'); assert.equal(s.registered, false); assert.equal(s.version, null);
  assert.deepEqual(s.missingDlls.sort(), [...PIN.requiredDlls].sort());
});

test('a compatible runtime already installed (14.51, all three DLL files): SKIP', () => {
  const s = detect(reg(14, 51), present(...PIN.requiredDlls));
  assert.equal(s.action, 'skip'); assert.equal(s.version, '14.51.36231'); assert.equal(s.recentEnough, true);
});

test('a NEWER runtime is installed (14.99, even 15.0): SKIP (a newer v14 runtime serves binaries built with an older toolset)', () => {
  assert.equal(detect(reg(14, 99), present(...PIN.requiredDlls)).action, 'skip');
  assert.equal(detect(reg(15, 0), present(...PIN.requiredDlls)).action, 'skip');
});

test('the minimum is the toolset of the bundled PostgreSQL (14.44): 14.44 is enough, 14.43 and 14.40 are OLDER -> INSTALL', () => {
  assert.equal(PIN.minRuntime.major, 14); assert.equal(PIN.minRuntime.minor, 44);
  assert.equal(detect(reg(14, 44), present(...PIN.requiredDlls)).action, 'skip');
  assert.equal(detect(reg(14, 43), present(...PIN.requiredDlls)).action, 'install');
  assert.equal(detect(reg(14, 40), present(...PIN.requiredDlls)).action, 'install');
  assert.equal(detect(reg(14, 40), present(...PIN.requiredDlls)).recentEnough, false);
});

test('registered and recent enough, but a DLL file is missing: REPAIR (never "skip": the registry is only the decision)', () => {
  const s = detect(reg(14, 51), present('vcruntime140.dll', 'msvcp140.dll'));
  assert.equal(s.action, 'repair'); assert.deepEqual(s.missingDlls, ['vcruntime140_1.dll']);
});

test('Installed = 0 is not installed', () => {
  assert.equal(detect({ ...reg(14, 51), Installed: 0 }, present(...PIN.requiredDlls)).action, 'install');
});

test('the registry parser reads real `reg query` output (value names are not translated) and rejects an empty answer', () => {
  const out = '\r\nHKEY_LOCAL_MACHINE\\SOFTWARE\\Microsoft\\VisualStudio\\14.0\\VC\\Runtimes\\x64\r\n    Installed    REG_DWORD    0x1\r\n    Major    REG_DWORD    0xe\r\n    Minor    REG_DWORD    0x33\r\n    Bld    REG_DWORD    0x8d87\r\n    Rbld    REG_DWORD    0x0\r\n    Version    REG_SZ    v14.51.36231.00\r\n';
  assert.deepEqual(D.parseRegQuery(out), { Installed: 1, Major: 14, Minor: 51, Bld: 36231, Rbld: 0, Version: 'v14.51.36231.00' });
  assert.equal(D.parseRegQuery(''), null);
  assert.equal(D.readRuntimeRegistry({ spawn: () => ({ status: 1, stdout: '' }) }), null, 'key missing -> null');
});

test('detection on THIS machine (real registry and files) answers with the right shape and the 14.44 minimum', { skip: process.platform !== 'win32' && 'Windows only' }, () => {
  const s = D.detectRuntime();
  assert.equal(s.minimum, '14.44'); assert.equal(typeof s.registered, 'boolean'); assert.ok(['skip', 'install', 'repair'].includes(s.action));
  assert.deepEqual(Object.keys(s.dlls).sort(), [...PIN.requiredDlls].sort());
});

// ---- the exit-code table ---------------------------------------------------------------------------------------------------------------------
test('exit codes: 0 and 3010 are success (3010 = restart pending); 1638 means already installed; the rest are failures that say what they are', () => {
  assert.deepEqual([D.classifyExit(0).ok, D.classifyExit(0).reboot], [true, false]);
  assert.deepEqual([D.classifyExit(3010).ok, D.classifyExit(3010).reboot], [true, true]);
  assert.equal(D.classifyExit(1638).already, true); assert.equal(D.classifyExit(1638).ok, false);
  for (const [code, word] of [[1602, /cancelled/], [1603, /fatal/], [1618, /already in progress/], [5100, /requirements/], [null, /could not be started/], [9999, /unexpected exit code 9999/]]) {
    const c = D.classifyExit(code); assert.equal(c.ok, false); assert.match(c.text, word);
  }
});

// ---- ensureRuntime: the flow, with a fake operating system -----------------------------------------------------------------------------------
const PATHS = { prereqDir: 'C:\\Program Files\\MyShop POS\\resources\\prereq', logs: path.join(os.tmpdir(), 'myshop-prereq-logs'), nodeExe: 'n', pgBin: 'p' };
const ABSENT = detect(null, present());
const GOOD = detect(reg(14, 51), present(...PIN.requiredDlls));
const OLD = detect(reg(14, 40), present(...PIN.requiredDlls));
const BROKEN = detect(reg(14, 51), present('vcruntime140.dll'));

function flow({ states, pkg = { ok: true }, exits = [0], preflight = 'ok', tail = [] } = {}) {
  const calls = []; let si = 0; let ri = 0;
  const deps = {
    detect: () => { calls.push('detect'); const s = states[Math.min(si, states.length - 1)]; si += 1; return s; },
    verifyPackage: (f) => { calls.push(`verify ${path.basename(f)}`); return pkg; },
    run: (f, a) => { calls.push(`run ${a[0]}`); const status = exits[Math.min(ri, exits.length - 1)]; ri += 1; deps.lastArgs = a; deps.lastFile = f; (deps.allArgs ||= []).push(a); return { status }; },
    preflight: () => { calls.push('preflight'); if (preflight !== 'ok') throw new Error(preflight); },
    logTail: () => tail,
  };
  const lines = [];
  return { deps, calls, lines, run: () => D.ensureRuntime(PATHS, { log: (l) => lines.push(l), deps }) };
}

test('compatible runtime already installed: the Redistributable is NOT run, the package is not even opened, no preflight', () => {
  const f = flow({ states: [GOOD] }); const r = f.run();
  assert.deepEqual([r.status, r.code], ['present', 0]);
  assert.deepEqual(f.calls, ['detect']);
  assert.match(f.lines.join('\n'), /decision: SKIP/); assert.match(f.lines.join('\n'), /Redistributable is NOT run/);
});

test('newer runtime installed: installation skipped, exit 1638 is never needed', () => {
  const f = flow({ states: [detect(reg(14, 99), present(...PIN.requiredDlls))] });
  assert.equal(f.run().status, 'present'); assert.ok(!f.calls.some((c) => c.startsWith('run')));
});

test('no runtime: the pinned package is verified, then run with /install /quiet /norestart and a log, then the REAL preflight', () => {
  const f = flow({ states: [ABSENT, GOOD], exits: [0] }); const r = f.run();
  assert.deepEqual([r.status, r.code], ['installed', 0]);
  assert.deepEqual(f.calls, ['detect', 'verify vc_redist.x64.exe', 'run /install', 'detect', 'preflight']);
  assert.deepEqual(f.deps.lastArgs.slice(0, 3), ['/install', '/quiet', '/norestart']);
  assert.equal(f.deps.lastArgs[3], '/log'); assert.match(f.deps.lastArgs[4], /vc_redist\.log$/);
  assert.equal(path.basename(f.deps.lastFile), 'vc_redist.x64.exe'); assert.match(f.deps.lastFile, /resources\\prereq\\/);
});

test('older / inadequate runtime (14.40): installs the bundled one (an upgrade)', () => {
  const f = flow({ states: [OLD, GOOD], exits: [0] });
  assert.equal(f.run().status, 'installed'); assert.ok(f.calls.includes('run /install'));
});

test('registered but a DLL file missing: /repair, not /install', () => {
  const f = flow({ states: [BROKEN, GOOD], exits: [0] });
  assert.equal(f.run().status, 'installed'); assert.ok(f.calls.includes('run /repair') && !f.calls.includes('run /install'));
});

test('exit 3010 (restart pending) and the real programs start: provisioning may continue; a restart is recommended', () => {
  const f = flow({ states: [ABSENT, GOOD], exits: [3010] }); const r = f.run();
  assert.deepEqual([r.status, r.code], ['installed-restart-pending', 0]);
  assert.match(f.lines.join('\n'), /restart is recommended/);
});

test('exit 3010 and the real programs STILL cannot start: stop cleanly with "restart required" (exit 3), before anything is provisioned', () => {
  const f = flow({ states: [ABSENT, ABSENT], exits: [3010], preflight: 'initdb cannot start' }); const r = f.run();
  assert.deepEqual([r.status, r.code], ['restart-required', EXIT.RESTART_REQUIRED]);
  assert.match(r.message, /Windows must be restarted/);
});

test('other exit codes are failures (1603, 1618, 5100, not started): classified, the log tail is copied, the preflight is NOT run, exit 1', () => {
  for (const code of [1603, 1618, 5100, null]) {
    const f = flow({ states: [ABSENT, ABSENT], exits: [code], tail: ['Error 0x80070643: Failed to install MSI package.'] }); const r = f.run();
    assert.deepEqual([r.status, r.code], ['failed', EXIT.FAILED], String(code));
    assert.match(r.message, /could not be installed/);
    assert.ok(!f.calls.includes('preflight'), 'no blind continuing');
    assert.match(f.lines.join('\n'), /vc_redist\.log \| Error 0x80070643/);
  }
});

test('exit 1638 (same or newer already installed) and the runtime IS usable: success; if it is NOT usable: one /repair', () => {
  const ok = flow({ states: [ABSENT, GOOD, GOOD], exits: [1638] });
  assert.equal(ok.run().status, 'installed');
  const bad = flow({ states: [ABSENT, ABSENT, GOOD], exits: [1638, 0] }); const r = bad.run();
  assert.equal(r.status, 'installed'); assert.deepEqual(bad.deps.allArgs.map((a) => a[0]), ['/install', '/repair']);
});

test('the installer says success but the runtime is still absent (no restart pending): FAIL, never "continue and hope"', () => {
  const f = flow({ states: [ABSENT, ABSENT], exits: [0] }); const r = f.run();
  assert.deepEqual([r.status, r.code, r.reason], ['failed', 1, 'not-effective']);
  assert.ok(!f.calls.includes('preflight'));
});

test('the runtime is installed but the REAL bundled programs still do not start (no restart pending): FAIL with the preflight reason', () => {
  const f = flow({ states: [ABSENT, GOOD], exits: [0], preflight: 'the database tool initdb cannot start' }); const r = f.run();
  assert.deepEqual([r.status, r.code, r.reason], ['failed', 1, 'preflight']);
  assert.match(r.message, /initdb cannot start/);
});

// ---- the pinned package ----------------------------------------------------------------------------------------------------------------------
test('a bundled package that is missing, the wrong size or the wrong SHA-256 is refused BEFORE it is run', () => {
  for (const [pkg, why] of [[{ ok: false, reason: 'missing', message: 'missing' }, 'package-missing'], [{ ok: false, reason: 'size', message: 'wrong size' }, 'package-size'], [{ ok: false, reason: 'sha256', message: 'sha mismatch' }, 'package-sha256']]) {
    const f = flow({ states: [ABSENT], pkg }); const r = f.run();
    assert.deepEqual([r.status, r.reason], ['failed', why]);
    assert.ok(!f.calls.some((c) => c.startsWith('run')), 'never run');
  }
});

test('verifyPackage (real implementation, injected file system): right size and hash accepted; one wrong byte, a short file or no file refused', () => {
  const ok = D.verifyPackage('x.exe', { fsx: { existsSync: () => true, statSync: () => ({ size: PIN.sizeBytes }) }, hash: () => PIN.sha256 });
  assert.equal(ok.ok, true);
  assert.equal(D.verifyPackage('x.exe', { fsx: { existsSync: () => true, statSync: () => ({ size: PIN.sizeBytes }) }, hash: () => '0'.repeat(64) }).reason, 'sha256');
  assert.equal(D.verifyPackage('x.exe', { fsx: { existsSync: () => true, statSync: () => ({ size: PIN.sizeBytes - 1 }) }, hash: () => PIN.sha256 }).reason, 'size');
  assert.equal(D.verifyPackage('x.exe', { fsx: { existsSync: () => false } }).reason, 'missing');
});

const STAGED = path.join(REPO, 'build', 'prereq', PIN.fileName);
test('the staged package (build/prereq) is exactly the pinned artifact; a copy with one flipped byte is refused', { skip: !fs.existsSync(STAGED) && 'package not staged (node scripts/fetch-prereq.mjs)' }, () => {
  assert.equal(D.verifyPackage(STAGED).ok, true);
  const tmp = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'myshop-vcr-')), PIN.fileName);
  const b = fs.readFileSync(STAGED); b[1000] ^= 1; fs.writeFileSync(tmp, b);
  assert.equal(D.verifyPackage(tmp).reason, 'sha256');
});

test('the pin is complete: exact version, size, SHA-256, signer, the official Microsoft source, and the 14.44 minimum with its reason', () => {
  assert.match(PIN.version, /^14\.\d+\.\d+\.\d+$/); assert.match(PIN.sha256, /^[0-9a-f]{64}$/); assert.ok(PIN.sizeBytes > 10 * 1024 * 1024);
  assert.equal(PIN.architecture, 'x64'); assert.equal(PIN.signer, 'Microsoft Corporation'); assert.equal(PIN.fileName, 'vc_redist.x64.exe');
  assert.match(PIN.officialSource, /aka\.ms\/vc14\/vc_redist\.x64\.exe/);
  assert.match(PIN.downloadUrl, /^https:\/\/download\.visualstudio\.microsoft\.com\//);
  assert.ok(PIN.downloadUrl.toLowerCase().includes(PIN.sha256), 'Microsoft\'s own URL carries the file hash: the pin and the URL agree');
  assert.match(PIN.minRuntime.why, /toolset/); assert.deepEqual(PIN.requiredDlls.sort(), ['msvcp140.dll', 'vcruntime140.dll', 'vcruntime140_1.dll']);
  assert.match(PIN.licenseBasis, /validly licensed Visual Studio user/);
});

test('the build stages and verifies the SAME pin: fetch-prereq reads prereq.pin.json, afterPack checks the hash, the resource is shipped, the chains run it', () => {
  const fetchSrc = fs.readFileSync(path.join(REPO, 'scripts', 'fetch-prereq.mjs'), 'utf8');
  assert.match(fetchSrc, /prereq\.pin\.json/); assert.match(fetchSrc, /SHA-256 mismatch/); assert.match(fetchSrc, /Valid/);
  assert.match(fs.readFileSync(path.join(REPO, 'scripts', 'afterPack-standalone.cjs'), 'utf8'), /pinned SHA-256/);
  const cfg = JSON.parse(fs.readFileSync(path.join(REPO, 'electron-builder.standalone.json'), 'utf8'));
  assert.ok(cfg.extraResources.some((r) => r.to === 'prereq' && r.filter.includes('vc_redist.x64.exe')));
  const pkg = JSON.parse(fs.readFileSync(path.join(REPO, 'package.json'), 'utf8'));
  for (const n of ['pack:standalone', 'dist:win:standalone']) assert.match(pkg.scripts[n], /fetch-runtime\.mjs --verify && node scripts\/fetch-prereq\.mjs && electron-builder/);
  assert.ok(!fs.readdirSync(path.join(REPO, 'build')).some((f) => /vcruntime|msvcp/i.test(f)), 'no loose runtime DLLs in the build inputs');
});

// ---- offline ---------------------------------------------------------------------------------------------------------------------------------
test('the runtime installation works with the Internet disconnected: the module never touches the network and the command line has no URL', () => {
  const src = fs.readFileSync(path.join(__dirname, 'prereq.js'), 'utf8').split(/\r?\n/).filter((l) => !/^\s*(\/\/|\*)/.test(l)).join('\n');
  assert.ok(!/require\(['"](http|https|net|dns|tls|dgram)['"]\)/.test(src) && !/\bfetch\(/.test(src), 'no network module is even loaded');
  const net = require('net'); const dns = require('dns'); const saved = { connect: net.Socket.prototype.connect, lookup: dns.lookup, fetch: globalThis.fetch };
  const attempts = [];
  net.Socket.prototype.connect = function blocked(...a) { attempts.push(['connect', a[0]]); throw new Error('Internet disconnected'); };
  dns.lookup = function blockedLookup(h, ...r) { attempts.push(['dns', h]); throw new Error('Internet disconnected'); };
  globalThis.fetch = () => { attempts.push(['fetch']); throw new Error('Internet disconnected'); };
  try {
    const f = flow({ states: [ABSENT, GOOD], exits: [0] }); const r = f.run();
    assert.equal(r.status, 'installed');
    assert.ok(f.deps.lastArgs.every((a) => !/^https?:/i.test(a)), 'no URL on the command line');
  } finally { net.Socket.prototype.connect = saved.connect; dns.lookup = saved.lookup; globalThis.fetch = saved.fetch; }
  assert.deepEqual(attempts, [], 'no network attempt was made');
});

// ---- the real packaged programs are the gate -------------------------------------------------------------------------------------------------
const DEV = runtimePaths({ isPackaged: false, resourcesPath: null, appPath: REPO, env: {} });
const haveRuntime = fs.existsSync(path.join(DEV.pgBin, 'initdb.exe')) && fs.existsSync(DEV.nodeExe);
test('after the prerequisite step the REAL initdb.exe --version (and node, pg_ctl, postgres, psql) preflight is the gate', { skip: !haveRuntime && 'bundled runtime not present (build/runtime)' }, () => {
  const lines = []; const f = flow({ states: [ABSENT, GOOD], exits: [0] });
  f.deps.preflight = (p, o) => preflightTools(p, o); // the real function, real programs
  const r = D.ensureRuntime({ ...DEV, logs: PATHS.logs, prereqDir: PATHS.prereqDir }, { log: (l) => lines.push(l), deps: f.deps });
  assert.equal(r.status, 'installed');
  assert.match(lines.join('\n'), /bundled programs start normally \(5 checked\)/);
});

test('the preflight names the Visual C++ runtime only when the runtime check CONFIRMS it; an exit code alone gives a general message', () => {
  const general = explainExit('the database tool initdb', STATUS_DLL_NOT_FOUND);
  assert.match(general, /a required Windows runtime could not be loaded \(error 0xC0000135\)/);
  assert.ok(!/vcruntime|Visual C\+\+|Redistributable/i.test(general), 'no DLL or product is inferred from the code');
  const confirmed = explainExit('the database tool initdb', STATUS_DLL_NOT_FOUND, ABSENT);
  assert.match(confirmed, /Microsoft Visual C\+\+ Runtime is required/); assert.match(confirmed, /needs 14\.44 or newer/);
  assert.ok(!/a required Windows runtime could not be loaded/.test(confirmed));
  assert.match(explainExit('x', STATUS_DLL_NOT_FOUND, GOOD), /a required Windows runtime could not be loaded/, 'runtime present: stay general');
  assert.match(explainExit('x', STATUS_DLL_NOT_FOUND, OLD), /Microsoft Visual C\+\+ Runtime is required/, 'older than the minimum counts as not good enough');
  const t = () => preflightTools({ nodeExe: 'n', pgBin: 'C:\\pg' }, { run: (exe) => (/initdb/.test(exe) ? { status: STATUS_DLL_NOT_FOUND } : { status: 0 }), runtimeState: () => ABSENT });
  assert.throws(t, /Microsoft Visual C\+\+ Runtime is required/);
  assert.throws(() => preflightTools({ nodeExe: 'n', pgBin: 'C:\\pg' }, { run: (exe) => (/initdb/.test(exe) ? { status: STATUS_DLL_NOT_FOUND } : { status: 0 }), runtimeState: () => { throw new Error('registry blocked'); } }), /a required Windows runtime could not be loaded/);
});
