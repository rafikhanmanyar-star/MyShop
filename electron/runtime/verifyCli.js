// `MyShop POS.exe --verify [--open] [--out <folder>] [--install-check] [--before-reboot] [--no-elevate]`
//   - the Start Menu entry "Verify MyShop Installation" runs `--verify --open`;
//   - the installer runs `--verify --install-check --out <ProgramData>\MyShop\logs\install-verify` right after provisioning
//     and treats a non-zero exit code as a failed installation;
//   - `--before-reboot` records that the owner is about to restart Windows; the next run reports "Restart recovery".
// Exit code: 0 = PASS or PASS WITH ISSUES, 1 = FAIL. It always writes a report and always prints the verdict.
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { runVerification, FAIL, WARN, apiPortOf } = require('./verify');
const { writeReport } = require('./verifyReport');

const flag = (argv, name) => argv.includes(name);
const valueOf = (argv, name) => { const i = argv.indexOf(name); return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : null; };

/**
 * --out is honoured only inside the folders a report may live in (the person's DocumentsMyShop Diagnostics, MyShop's own
 * logs folder, or the temp folder). The elevated copy must not be steerable into writing files anywhere else.
 */
function resolveOut(argv, { defaultOut, paths }) {
  const wanted = valueOf(argv, '--out');
  if (!wanted) return { out: defaultOut, ignored: null };
  const norm = (p) => path.resolve(String(p)).toLowerCase();
  const target = norm(wanted);
  const roots = [defaultOut, paths.logs, os.tmpdir()].filter(Boolean).map(norm);
  const okRoot = roots.some((r) => target === r || target.startsWith(r + path.sep));
  return okRoot ? { out: path.resolve(wanted), ignored: null } : { out: defaultOut, ignored: wanted };
}

function readStore(file) { try { return JSON.parse(fs.readFileSync(file, 'utf8')) || {}; } catch { return {}; } }
function writeStore(file, store) {
  try { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, JSON.stringify(store, null, 2)); return true; } catch { return false; }
}

async function waitHealthy(deps, port, seconds) {
  const until = Date.now() + seconds * 1000;
  for (;;) {
    let r = null; try { r = await deps.http.get(port, '/api/health'); } catch { r = null; }
    if (r && r.status === 200 && r.json && r.json.status === 'healthy') return true;
    if (Date.now() > until) return false;
    await new Promise((res) => setTimeout(res, 2000));
  }
}

/**
 * @param {object} o
 * @param {string[]} o.argv  process arguments
 * @param {object} o.paths   runtime paths (paths.js) + exeDir / exeName
 * @param {string} o.appVersion
 * @param {object} o.deps    verifyDeps.realDeps() or a test double
 * @param {(m:string)=>void} o.log  line logger (provision.log + stdout)
 * @param {string} o.defaultOut  e.g. Documents\MyShop Diagnostics
 * @param {(file:string)=>void} [o.openPath]  opens the report for the person
 * @param {(args:string[])=>Promise<number>} [o.relaunchElevated]  UAC re-run; resolves to the child's exit code
 * @returns {Promise<{ code:number, dir:string|null, result:object }>}
 */
async function runVerifyCli({ argv, paths, appVersion, deps, log = () => {}, defaultOut, openPath, relaunchElevated, waitSeconds = 120 }) {
  const installCheck = flag(argv, '--install-check');
  const rest = argv.filter((a) => a !== '--elevated');
  let elevated = false;
  try { elevated = deps.platform.isAdmin(); } catch { elevated = false; }
  if (!elevated && !installCheck && !flag(argv, '--no-elevate') && !flag(argv, '--elevated') && relaunchElevated) {
    log('[verify] asking Windows for administrator permission so every check can run');
    const code = await relaunchElevated([...rest.slice(rest.indexOf('--verify')), '--elevated']);
    if (code === 0 || code === 1) return { code, dir: null, result: null };
    log(`[verify] permission was not given (code ${code}); checking without it`);
  }
  const { out: outBase, ignored } = resolveOut(argv, { defaultOut, paths });
  if (ignored) log('[verify] the requested report folder is not an allowed place; using the default one');
  // The state file lives in MyShop's data folder (writable by administrators only), not in the folder every Windows user
  // may change: an elevated run must not write into a place an ordinary user can redirect.
  const storeFile = path.join(paths.dataRoot, 'verify-state.json');
  const store = readStore(storeFile);
  if (installCheck) {
    const rt = deps.fs.readJson(paths.runtimeJson);
    // A Network counter runs no service of its own: there is nothing local to wait for.
    if (rt && rt.mode === 'network-terminal') log('[verify] this PC is a Network counter: nothing to wait for');
    else { log(`[verify] waiting up to ${waitSeconds}s for MyShop to answer`); await waitHealthy(deps, apiPortOf(rt), waitSeconds); }
  }
  const result = await runVerification({ paths, appVersion, deps, store, options: { beforeReboot: flag(argv, '--before-reboot'), installCheck } });
  result.machine = { ...(result.machine || {}), 'Administrator permission': elevated ? 'yes' : 'no (some checks could not run)' };

  // What this run changes in the small state file (only the reboot marker and the compared upgrades).
  const next = { ...store, lastRun: { at: result.finishedAt, overall: result.overall, appVersion } };
  if (result.state.markBeforeReboot) next.beforeReboot = result.state.markBeforeReboot;
  if (result.state.rebootChecked) delete next.beforeReboot;
  if (result.state.upgradeComparedName) next.upgradeCompared = [...(store.upgradeCompared || []), result.state.upgradeComparedName];
  const saved = writeStore(storeFile, next);
  if (!saved && result.state.markBeforeReboot) {
    // The marker could not be recorded (no administrator rights): say so instead of promising a restart test that cannot happen.
    const c = result.checks.find((x) => x.id === 'reboot');
    if (c) Object.assign(c, { status: WARN, summary: 'The restart test could not be recorded (it needs administrator permission).', hint: 'Run "Verify MyShop Installation (before restart)" again and allow the Windows permission prompt.' });
    if (result.overall === 'PASS') { result.overall = WARN; result.verdict = require('./verify').VERDICT.WARN; }
  }

  let dir = null;
  try { dir = writeReport({ result, paths, deps, outBase }); } catch (e) { log(`[verify] could not write the report folder: ${e && e.message}`); }
  log(result.verdict);
  for (const c of result.checks) log(`[verify] ${c.status.padEnd(7)} ${c.title}: ${c.summary}`);
  if (dir) log(`[verify] report: ${dir}`);
  if (flag(argv, '--open') && dir && openPath) { try { openPath(path.join(dir, 'REPORT.html')); } catch { /* optional */ } }
  return { code: result.overall === FAIL ? 1 : 0, dir, result };
}

module.exports = { runVerifyCli, WARN };
