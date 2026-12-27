// Windows prerequisite: the Microsoft Visual C++ v14 runtime (x64) that the bundled PostgreSQL needs.
//
// Physical new-PC test (1.2.6-uat / 1.2.7-uat, Windows 10 Pro 19045): `initdb.exe --version` exited 0xC0000135 (DLL not found). The PC has no
// VC++ runtime: HKLM ...\VC\Runtimes\x64 absent and vcruntime140.dll / vcruntime140_1.dll / msvcp140.dll absent from System32. The same code was
// the original 1.2.2 clean-PC failure. The package ships none of the three DLLs and Windows does not either (the Universal CRT it does).
//
// This module runs BEFORE provisioning (`MyShop POS.exe --prerequisites`, called by the installer):
//   1. detect: registry (documented key/values, 64-bit view) AND the three real DLL files. Compatible runtime present -> SKIP, the
//      Redistributable is not run (and exit 1638 is never used as the normal path);
//   2. otherwise run the BUNDLED, pinned, unmodified Microsoft package, offline: `vc_redist.x64.exe /install /quiet /norestart /log <file>`
//      (`/repair` when the registry says installed but a DLL is missing), after verifying its size and SHA-256 against electron/runtime/prereq.pin.json;
//   3. exit 0 = success, 3010 = success + restart pending, anything else = a classified failure (never "continue and hope");
//   4. registry detection is only the DECISION. The gate is the real packaged PostgreSQL preflight (initdb.exe --version and the other bundled programs).
//      After 3010, if the real programs still cannot start: stop cleanly (exit 3, "restart required") BEFORE any cluster, service or secret exists.
// Loose DLLs are never copied anywhere. All collaborators are injectable (tests), nothing here touches the network.
'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');
const PIN = require('./prereq.pin.json').vcRedist;

/** `MyShop POS.exe --prerequisites` exit codes (the installer reads them). */
const EXIT = { OK: 0, FAILED: 1, RESTART_REQUIRED: 3 };
const REG_KEY = 'HKLM\\SOFTWARE\\Microsoft\\VisualStudio\\14.0\\VC\\Runtimes\\x64';

/** `reg query KEY` -> { Installed, Major, Minor, Bld, Rbld, Version } (numbers / string). Value NAMES are not translated by Windows. */
function parseRegQuery(out) {
  const o = {};
  for (const line of String(out || '').split(/\r?\n/)) {
    const m = /^\s+(\w+)\s+REG_(DWORD|SZ)\s+(.*?)\s*$/.exec(line);
    if (!m) continue;
    o[m[1]] = m[2] === 'DWORD' ? parseInt(m[3], 16) : m[3];
  }
  return Object.keys(o).length ? o : null;
}

/** The registry values of the installed x64 v14 runtime, or null when the key does not exist. */
function readRuntimeRegistry({ spawn = spawnSync } = {}) {
  const r = spawn('reg.exe', ['query', REG_KEY, '/reg:64'], { encoding: 'utf8', windowsHide: true, timeout: 30000 });
  if (!r || r.error || r.status !== 0) return null;
  return parseRegQuery(r.stdout);
}

/**
 * Is a compatible runtime installed? action: 'skip' | 'install' (absent, or older than the minimum) | 'repair' (registered and recent enough,
 * but one of the DLL files is missing). `reg`, `exists`, `windir` are injectable.
 */
function detectRuntime({ reg = readRuntimeRegistry, exists = fs.existsSync, windir = process.env.WINDIR || process.env.SystemRoot || 'C:\\Windows', min = PIN.minRuntime } = {}) {
  let r = null; try { r = reg(); } catch { r = null; }
  const registered = !!(r && Number(r.Installed) === 1);
  const version = r && r.Major !== undefined ? `${r.Major}.${r.Minor}.${r.Bld}` : null;
  const recentEnough = registered && (Number(r.Major) > min.major || (Number(r.Major) === min.major && Number(r.Minor) >= min.minor));
  const dlls = Object.fromEntries(PIN.requiredDlls.map((d) => [d, !!exists(path.join(windir, 'System32', d))]));
  const missingDlls = Object.keys(dlls).filter((d) => !dlls[d]);
  let action = 'install';
  if (recentEnough && !missingDlls.length) action = 'skip';
  else if (recentEnough) action = 'repair';
  return { registered, version, recentEnough, dlls, missingDlls, action, minimum: `${min.major}.${min.minor}` };
}

const sha256File = (file) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');

/** The bundled package must be EXACTLY the pinned artifact before it is ever run. */
function verifyPackage(file, { fsx = fs, hash = sha256File } = {}) {
  if (!fsx.existsSync(file)) return { ok: false, reason: 'missing', message: `The bundled Microsoft Visual C++ package is missing (${file}).` };
  const size = fsx.statSync(file).size;
  if (size !== PIN.sizeBytes) return { ok: false, reason: 'size', message: `The bundled Microsoft Visual C++ package has the wrong size (${size}, expected ${PIN.sizeBytes}). It was not run.` };
  const got = hash(file);
  if (got !== PIN.sha256) return { ok: false, reason: 'sha256', message: 'The bundled Microsoft Visual C++ package does not match its pinned SHA-256. It was not run.' };
  return { ok: true };
}

/** Runs the package; returns { status } (status null = it could not be started). */
function runPackage(file, args, { spawn = spawnSync, timeoutMs = 15 * 60 * 1000 } = {}) {
  const r = spawn(file, args, { encoding: 'utf8', windowsHide: true, timeout: timeoutMs });
  if (!r || r.error) return { status: null, error: r && r.error ? String(r.error.code || r.error.message) : 'no result' };
  return { status: r.status };
}

/** Meaning of the Redistributable's exit code. ok = the runtime is (or will be) installed; reboot = Windows reports a restart is needed. */
function classifyExit(code) {
  switch (code) {
    case 0: return { ok: true, reboot: false, text: 'success' };
    case 3010: return { ok: true, reboot: true, text: 'success; Windows reports a restart is required (ERROR_SUCCESS_REBOOT_REQUIRED)' };
    case 1641: return { ok: true, reboot: true, text: 'success; a restart was initiated (ERROR_SUCCESS_REBOOT_INITIATED)' };
    case 1638: return { ok: false, already: true, reboot: false, text: 'another, same or newer version is already installed (ERROR_PRODUCT_VERSION)' };
    case 1602: return { ok: false, reboot: false, text: 'the installation was cancelled (ERROR_INSTALL_USEREXIT)' };
    case 1603: return { ok: false, reboot: false, text: 'fatal error during installation (ERROR_INSTALL_FAILURE)' };
    case 1618: return { ok: false, reboot: false, text: 'another installation is already in progress (ERROR_INSTALL_ALREADY_RUNNING)' };
    case 1619: case 1620: return { ok: false, reboot: false, text: 'the installation package could not be opened' };
    case 5100: return { ok: false, reboot: false, text: 'this PC does not meet the requirements of the package (for example an unsupported Windows version)' };
    case null: case undefined: return { ok: false, reboot: false, text: 'the package could not be started' };
    default: return { ok: false, reboot: false, text: `unexpected exit code ${code}` };
  }
}

function readLogTail(file, lines = 25) {
  try { return fs.readFileSync(file, 'utf8').split(/\r?\n/).filter(Boolean).slice(-lines); } catch { return []; }
}

const fail = (reason, message, extra) => ({ status: 'failed', code: EXIT.FAILED, reason, message, ...extra });

/**
 * Makes sure a compatible runtime is installed and that the real bundled programs start. Returns { status, code, message? }:
 *   present | installed | installed-restart-pending  (code 0: provisioning may begin)
 *   restart-required (code 3)  /  failed (code 1): nothing was provisioned; the installer must stop and roll back.
 * `deps` replaces the operating system in tests: detect, verifyPackage, run, preflight, logTail.
 */
function ensureRuntime(paths, { log = () => {}, deps = {} } = {}) {
  const d = {
    detect: () => detectRuntime(), verifyPackage: (f) => verifyPackage(f), run: (f, a) => runPackage(f, a),
    preflight: (p, o) => require('./preflight').preflightTools(p, o), logTail: readLogTail, ...deps,
  };
  const s0 = d.detect();
  log(`[prereq] Visual C++ runtime: ${s0.registered ? `installed ${s0.version}` : 'not installed'}${s0.missingDlls.length ? `; missing files: ${s0.missingDlls.join(', ')}` : ''}; the bundled PostgreSQL needs ${s0.minimum} or newer; decision: ${s0.action.toUpperCase()}`);
  if (s0.action === 'skip') {
    log('[prereq] a compatible runtime is already installed: the Redistributable is NOT run');
    return { status: 'present', code: EXIT.OK };
  }

  const file = path.join(paths.prereqDir, PIN.fileName);
  const pkg = d.verifyPackage(file);
  if (!pkg.ok) { log(`[prereq] ${pkg.message}`); return fail(`package-${pkg.reason}`, pkg.message); }

  const logFile = path.join(paths.logs, 'vc_redist.log');
  try { fs.mkdirSync(paths.logs, { recursive: true }); } catch { /* the log is best effort */ }
  const run = (mode) => {
    const args = [mode, '/quiet', '/norestart', '/log', logFile];
    log(`[prereq] running the bundled Microsoft ${PIN.name} ${PIN.version} (pinned sha256 ${PIN.sha256.slice(0, 12)}…): ${PIN.fileName} ${args.join(' ')} — offline, nothing is downloaded`);
    const r = d.run(file, args);
    const c = classifyExit(r.status);
    log(`[prereq] ${PIN.fileName} exit code ${r.status === null ? '(not started)' : r.status}: ${c.text}`);
    return { r, c };
  };

  let { r, c } = run(s0.action === 'repair' ? '/repair' : '/install');
  let rebootPending = !!c.reboot;
  if (c.already && s0.action === 'install' && d.detect().action !== 'skip') {
    // "a same or newer version is installed" but the runtime is still not usable: repair it once.
    ({ r, c } = run('/repair'));
    rebootPending = rebootPending || !!c.reboot;
  } else if (c.already) c = { ...c, ok: true }; // already installed and usable: nothing more to do
  if (!c.ok) {
    const tail = d.logTail(logFile);
    const message = `Microsoft Visual C++ Runtime could not be installed (${c.text}).`;
    log(`[prereq] ${message}`);
    for (const l of tail) log(`[prereq]   vc_redist.log | ${String(l).slice(0, 220)}`);
    return fail(`exit-${r.status === null ? 'not-started' : r.status}`, message, { exitCode: r.status });
  }

  const s1 = d.detect();
  log(`[prereq] after the installation: ${s1.registered ? `installed ${s1.version}` : 'not installed'}${s1.missingDlls.length ? `; missing files: ${s1.missingDlls.join(', ')}` : ''}; decision: ${s1.action.toUpperCase()}`);
  if (s1.action !== 'skip' && !rebootPending) {
    const message = 'Microsoft Visual C++ Runtime still is not usable after its installer reported success.';
    log(`[prereq] ${message}`);
    return fail('not-effective', message);
  }

  // THE gate: the real packaged programs (initdb.exe --version, pg_ctl, postgres, psql, node) must start. Registry detection is only a decision.
  try {
    d.preflight(paths, { log });
  } catch (e) {
    const detail = e && e.message ? e.message : String(e);
    if (rebootPending) {
      const message = 'Windows must be restarted to finish installing a required component (Microsoft Visual C++ Runtime). Restart Windows, then run the MyShop setup again.';
      log(`[prereq] the bundled programs still cannot start and a restart is pending: ${message}`);
      return { status: 'restart-required', code: EXIT.RESTART_REQUIRED, message };
    }
    log(`[prereq] the bundled programs cannot start even after the runtime installation: ${detail}`);
    return fail('preflight', detail);
  }
  if (rebootPending) log('[prereq] the bundled programs start normally although Windows reports a restart is pending: provisioning may continue; a restart is recommended');
  return { status: rebootPending ? 'installed-restart-pending' : 'installed', code: EXIT.OK };
}

module.exports = { ensureRuntime, detectRuntime, verifyPackage, classifyExit, parseRegQuery, readRuntimeRegistry, runPackage, EXIT, PIN, REG_KEY };
