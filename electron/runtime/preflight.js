// Before provisioning touches anything: can the bundled programs actually start on THIS PC?
// The bundled PostgreSQL tools (and node.exe) are started with --version. When Windows cannot load one of them, the exit
// code says why — most often 0xC0000135 (a DLL is missing: the Microsoft Visual C++ runtime) — and the person gets that
// reason in plain words, in provision.log and installer.log, instead of an installation that silently stops halfway.
'use strict';
const path = require('path');
const { spawnSync } = require('child_process');

const STATUS_DLL_NOT_FOUND = 3221225781; // 0xC0000135
const STATUS_ENTRYPOINT_NOT_FOUND = 3221225785; // 0xC0000139
const STATUS_INVALID_IMAGE = 3221225595; // 0xC000007B

/** A short, human reason for a program that could not start. */
function explainExit(name, code, runtime = null) {
  if (code === STATUS_DLL_NOT_FOUND || code === STATUS_ENTRYPOINT_NOT_FOUND) {
    // 0xC0000135 / 0xC0000139 say that SOME library could not be loaded, never which one. A specific cause is named only when the
    // runtime check (prereq.detectRuntime) CONFIRMS it; otherwise the message stays general.
    const hex = `0x${(code >>> 0).toString(16).toUpperCase()}`;
    if (runtime && runtime.action && runtime.action !== 'skip') {
      const found = runtime.registered ? `version ${runtime.version}` : 'none';
      return `${name} cannot start: Microsoft Visual C++ Runtime is required (this PC has ${found}; the database needs ${runtime.minimum} or newer; error ${hex}). The MyShop installer installs it automatically; if that step did not finish, run the MyShop installer again.`;
    }
    return `${name} cannot start: a required Windows runtime could not be loaded (error ${hex}). Run the MyShop installer again; if it keeps failing, send the MyShop logs folder.`;
  }
  if (code === STATUS_INVALID_IMAGE) return `${name} cannot start: it is not compatible with this version of Windows (a 64-bit Windows is required).`;
  if (code === null || code === undefined || code === -1) return `${name} could not be started (Windows blocked it or it is missing). If an antivirus or Windows security message appeared, allow MyShop and run the installer again.`;
  return `${name} did not start correctly (exit code ${code}).`;
}

/**
 * Throws an Error with a plain-language message for the first bundled program that cannot start; returns the list of
 * checked programs otherwise. `run` and `runtimeState` are injectable for tests.
 */
function preflightTools(paths, { log = () => {}, run = spawnSync, runtimeState = null } = {}) {
  const tools = [
    ['the MyShop runtime (node.exe)', paths.nodeExe],
    ...['initdb', 'pg_ctl', 'postgres', 'psql'].map((n) => [`the database tool ${n}`, path.join(paths.pgBin, `${n}.exe`)]),
  ];
  const checked = [];
  for (const [name, exe] of tools) {
    // The first start of a freshly installed program can be slow (antivirus scans it): one longer second try before it
    // is called "blocked".
    let r = run(exe, ['--version'], { encoding: 'utf8', windowsHide: true, timeout: 60000 });
    if (r.error && /ETIMEDOUT/.test(String(r.error.code))) r = run(exe, ['--version'], { encoding: 'utf8', windowsHide: true, timeout: 120000 });
    const code = r.error ? -1 : r.status;
    if (code !== 0) {
      // `runtimeState` (a function) is asked only when a library could not be loaded: the runtime check names the cause only if it confirms it.
      let runtime = null;
      if ((code === STATUS_DLL_NOT_FOUND || code === STATUS_ENTRYPOINT_NOT_FOUND) && typeof runtimeState === 'function') { try { runtime = runtimeState(); } catch { runtime = null; } }
      const why = explainExit(name, code, runtime);
      log(`[preflight] ${exe} --version -> ${r.error ? `error ${r.error.code || r.error.message}` : `exit ${code}`}`);
      throw new Error(why);
    }
    checked.push(exe);
  }
  log(`[preflight] bundled programs start normally (${checked.length} checked)`);
  return checked;
}

module.exports = { preflightTools, explainExit, STATUS_DLL_NOT_FOUND };
