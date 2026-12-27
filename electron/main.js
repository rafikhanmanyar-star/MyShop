const { app, BrowserWindow, dialog, ipcMain, session, shell } = require('electron');
const path = require('path');
const { spawn } = require('child_process');
const fs = require('fs');
const http = require('http');

let mainWindow = null;
let bootWindow = null;
// WP-05 Shop Network: device headers for requests to the Main PC's origin only; heartbeat, beacon, discovery.
let deviceHeaderRule = null;
let deviceHeadersInstalled = false;
let stopHeartbeat = null;
let stopBeacon = null;
let stopDiscovery = null;
let pairingTimer = null;
let apiProcess = null;
let standalonePaths = null;
let autoUpdater = null;
let updateCheckIntervalId = null;
let lastNotifiedUpdateVersion = null;

function sendUpdateStatus(...args) {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('update-status', ...args);
  }
}
const PORT = 3001;
const isDev = process.argv.includes('--dev');

async function clearRendererCacheOnVersionChange() {
  try {
    const userDataDir = app.getPath('userData');
    const markerFile = path.join(userDataDir, 'renderer-version.txt');
    const currentVersion = app.getVersion();
    let previousVersion = null;
    if (fs.existsSync(markerFile)) {
      previousVersion = (fs.readFileSync(markerFile, 'utf-8') || '').trim() || null;
    }
    if (previousVersion !== currentVersion) {
      const ses = session.defaultSession;
      if (ses) {
        await ses.clearCache();
        await ses.clearStorageData({
          storages: ['serviceworkers', 'cachestorage'],
        });
      }
      fs.writeFileSync(markerFile, currentVersion, 'utf-8');
      console.log(`[Cache] Cleared renderer cache for app version ${currentVersion}`);
    }
  } catch (err) {
    console.warn('[Cache] Failed to clear renderer cache on version change:', err);
  }
}

function detectCloudMode() {
  if (process.argv.includes('--cloud')) return true;
  if (app.isPackaged) {
    const serverDistPath = path.join(process.resourcesPath, 'server', 'dist', 'api', 'index.js');
    return !fs.existsSync(serverDistPath);
  }
  return false;
}

// Development/tests only: a second shell on the same PC (e.g. a counter next to a Main PC) needs its own profile.
if (process.env.MYSHOP_USER_DATA_DIR && !app.isPackaged) app.setPath('userData', process.env.MYSHOP_USER_DATA_DIR);
const isCloud = detectCloudMode();
const isStandalone = !isCloud && !isDev;
if (isCloud && app.isPackaged) {
  try {
    autoUpdater = require('electron-updater').autoUpdater;
  } catch (_) { }
}
const MANUAL_UPDATE_MESSAGE =
  'Automatic update checks are off in this edition. To update, run the newer MyShop POS setup file (for example from a USB stick); your shop data is kept.';

function getClientDistPath() {
  if (app.isPackaged) {
    return path.join(process.resourcesPath, 'client', 'dist');
  }
  return path.join(app.getAppPath(), 'client', 'dist');
}

// ── WP-03 standalone runtime (Simple / Network): bundled node.exe + PostgreSQL 18 service, data in %ProgramData%\MyShop.
function getStandalonePaths() {
  if (!standalonePaths) {
    const { runtimePaths } = require('./runtime/paths');
    standalonePaths = runtimePaths({ isPackaged: app.isPackaged, resourcesPath: process.resourcesPath, appPath: app.getAppPath() });
  }
  return standalonePaths;
}

function sendBoot(channel, payload) {
  if (bootWindow && !bootWindow.isDestroyed()) bootWindow.webContents.send(channel, payload);
}

function createBootWindow() {
  bootWindow = new BrowserWindow({
    width: 620, height: 460, resizable: true, show: false, title: 'MyShop POS', autoHideMenuBar: true,
    webPreferences: { nodeIntegration: false, contextIsolation: true, sandbox: true, preload: path.join(__dirname, 'ui', 'bootPreload.js') },
  });
  bootWindow.loadFile(path.join(__dirname, 'ui', 'boot.html'));
  bootWindow.once('ready-to-show', () => bootWindow && bootWindow.show());
  bootWindow.on('closed', () => {
    bootWindow = null;
    if (!mainWindow) app.quit();
  });
  return new Promise((resolve) => bootWindow.webContents.once('did-finish-load', resolve));
}

async function showBootProblem(err) {
  const { diagnostics } = require('./runtime/boot');
  let diag = '';
  try { diag = await diagnostics(getStandalonePaths()); } catch (e) { diag = String(e && e.message ? e.message : e); }
  const p = err && err.code
    ? { title: err.title, detail: err.detail, canRepair: !!err.canRepair, canChangeMain: !!err.canChangeMain, canPairAgain: !!err.canPairAgain, diag }
    : { title: 'MyShop could not start', detail: err && err.message ? err.message : String(err), canRepair: false, diag };
  // The problem window first: closing the shop window while no other window exists would quit the app.
  if (!bootWindow) await createBootWindow();
  if (mainWindow && !mainWindow.isDestroyed()) {
    const w = mainWindow;
    mainWindow = null;
    w.destroy();
  }
  sendBoot('boot-problem', p);
}

function showModePicker(opts = {}) {
  if (bootWindow && !bootWindow.isDestroyed()) {
    bootWindow.setSize(1060, 760);
    bootWindow.center();
  }
  sendBoot('boot-choose-mode', opts);
  if (!stopDiscovery) {
    const found = new Map();
    stopDiscovery = require('./runtime/lan').listenForMains((m) => {
      found.set(m.address, m);
      sendBoot('boot-discovered', [...found.values()]);
    });
  }
}

function installDeviceHeaders(origin, headers) {
  deviceHeaderRule = { origin, headers };
  if (deviceHeadersInstalled) return;
  deviceHeadersInstalled = true;
  session.defaultSession.webRequest.onBeforeSendHeaders({ urls: ['http://*/*'] }, (details, cb) => {
    const rule = deviceHeaderRule;
    if (rule && details.url.startsWith(rule.origin + '/')) Object.assign(details.requestHeaders, rule.headers);
    cb({ requestHeaders: details.requestHeaders });
  });
}

// The counter key belongs to the machine, not to a Windows user: every user of this counter PC sells as this counter.
// It lives in %ProgramData%\MyShop\config\counter.key (administrators, SYSTEM, NetworkService and users signed in
// at this PC; never in runtime.json, never sent anywhere but to the Main computer).
const counterKeyFile = () => path.join(getStandalonePaths().config, 'counter.key');
function saveDeviceToken(token, terminalName) {
  fs.writeFileSync(counterKeyFile(), token, { encoding: 'utf8' });
  require('./runtime/config').writeRuntime(getStandalonePaths().runtimeJson, { terminalName, pairedAt: new Date().toISOString(), deviceTokenEnc: null });
}
function readDeviceToken() {
  try { return fs.readFileSync(counterKeyFile(), 'utf8').trim() || null; } catch { return null; }
}
function forgetDeviceToken() {
  fs.rmSync(counterKeyFile(), { force: true });
  require('./runtime/config').writeRuntime(getStandalonePaths().runtimeJson, { terminalName: null });
}

/** Counter not paired yet: ask the Main PC, show the code, wait for the owner's approval. */
async function startPairing(rt) {
  const lan = require('./runtime/lan');
  const { MAIN_PORT } = require('./runtime/terminal');
  if (pairingTimer) { clearInterval(pairingTimer); pairingTimer = null; }
  const req = await lan.requestPairing(rt.mainHost, MAIN_PORT, { deviceId: rt.deviceId, appVersion: app.getVersion() });
  if (!req.ok) return showBootProblem({ code: 'PAIR_FAILED', title: 'The Main computer did not accept the request', detail: req.reason, canChangeMain: true });
  const base = { code: req.code, mainHost: rt.mainHost, deviceName: require('os').hostname() };
  sendBoot('boot-pairing', { ...base, state: 'waiting' });
  pairingTimer = setInterval(async () => {
    const st = await lan.pairStatus(rt.mainHost, MAIN_PORT, req.requestId, rt.deviceId);
    if (st.status === 'approved' && st.deviceToken) {
      clearInterval(pairingTimer); pairingTimer = null;
      try { saveDeviceToken(st.deviceToken, st.terminalName); } catch (e) { return showBootProblem({ code: 'PAIR_FAILED', title: 'This counter could not keep its key', detail: e.message, canPairAgain: true }); }
      bootStandaloneShop();
    } else if (st.status === 'rejected' || st.status === 'expired' || st.status === 'gone' || st.status === 'collected') {
      clearInterval(pairingTimer); pairingTimer = null;
      sendBoot('boot-pairing', { ...base, state: st.status === 'rejected' ? 'rejected' : 'expired' });
    } else {
      sendBoot('boot-pairing', { ...base, state: st.status === 'unreachable' ? 'unreachable' : 'waiting' });
    }
  }, 2000);
}

async function bootCounter(rt) {
  const { probeMain, MAIN_PORT } = require('./runtime/terminal');
  sendBoot('boot-status', `Connecting to the Main computer ${rt.mainHost}…`);
  let last = null;
  for (let i = 0; i < 5; i++) {
    last = await probeMain(rt.mainHost);
    if (last.ok) break;
    await new Promise((r) => setTimeout(r, 2000));
  }
  if (!last.ok) {
    return showBootProblem({ code: 'MAIN_UNREACHABLE', title: 'The Main computer is not reachable', detail: last.reason, canChangeMain: true });
  }
  const token = readDeviceToken();
  if (!token) return startPairing(rt);
  const lan = require('./runtime/lan');
  const me = await lan.whoAmI(rt.mainHost, MAIN_PORT, rt.deviceId, token);
  if (me.state === 'revoked') {
    return showBootProblem({ code: 'COUNTER_REMOVED', title: 'This counter was removed', detail: `The owner removed this counter on the Main computer (${rt.mainHost}). Pair it again to sell here.`, canPairAgain: true, canChangeMain: true });
  }
  if (me.state !== 'ok') return showBootProblem({ code: 'MAIN_UNREACHABLE', title: 'The Main computer is not reachable', detail: `No answer from ${rt.mainHost}.`, canChangeMain: true });
  require('./runtime/config').writeRuntime(getStandalonePaths().runtimeJson, { lastRunVersion: app.getVersion(), lastStartedAt: new Date().toISOString(), mainVersion: last.appVersion, terminalName: me.terminalName });
  const origin = `http://${rt.mainHost}:${MAIN_PORT}`;
  installDeviceHeaders(origin, lan.deviceHeaders(rt.deviceId, token));
  if (stopHeartbeat) stopHeartbeat();
  stopHeartbeat = lan.startHeartbeat(rt.mainHost, MAIN_PORT, rt.deviceId, token, app.getVersion(), () => {
    if (stopHeartbeat) { stopHeartbeat(); stopHeartbeat = null; }
    showBootProblem({ code: 'COUNTER_REMOVED', title: 'This counter was removed', detail: 'The owner removed this counter on the Main computer. Pair it again to sell here.', canPairAgain: true, canChangeMain: true });
  });
  await clearRendererCacheOnVersionChange();
  createWindow(origin);
  setupUpdaterIPC();
}

async function bootStandaloneShop() {
  const { bootStandalone } = require('./runtime/boot');
  if (!bootWindow) await createBootWindow();
  sendBoot('boot-status', 'Starting…');
  if (apiProcess) { apiProcess.stop(); apiProcess = null; }
  const rt = require('./runtime/config').readRuntime(getStandalonePaths().runtimeJson);
  // WP-04: a set-up PC whose use was not chosen yet asks first (Simple / Network Main / Counter).
  if (rt && rt.pgPort && !rt.mode) return showModePicker();
  if (rt && rt.mode === 'network-terminal') return bootCounter(rt);
  try {
    const r = await bootStandalone(getStandalonePaths(), {
      appVersion: app.getVersion(),
      onStatus: (t) => sendBoot('boot-status', t),
      onGiveUp: (why) => { apiProcess = null; showBootProblem({ code: 'API_GAVE_UP', title: 'The MyShop service keeps stopping', detail: why + ' See server.log in the logs folder.', canRepair: false }); },
    });
    apiProcess = r.api;
    if (r.runtime.mode === 'network-main') startMainPcNetwork(r.port, r.runtime);
    await clearRendererCacheOnVersionChange();
    createWindow(r.port);
    setupUpdaterIPC();
  } catch (err) {
    console.error('[boot]', err);
    await showBootProblem(err);
  }
}

/** Network Main PC: its own requests carry its device id (trusted on loopback); announce it on the shop LAN. */
async function startMainPcNetwork(port, rt) {
  const lan = require('./runtime/lan');
  installDeviceHeaders(`http://localhost:${port}`, lan.deviceHeaders(rt.deviceId));
  if (stopBeacon) stopBeacon();
  if (process.env.MYSHOP_LAN_BEACON === 'off') return; // tests on a developer PC do not announce on its LAN
  const status = await lan.request('GET', '127.0.0.1', port, '/api/setup/status');
  stopBeacon = lan.startBeacon({ shopName: status.body && status.body.shopName, port, deviceId: rt.deviceId, appVersion: app.getVersion() });
}

/** Re-runs this program elevated (UAC) with these arguments; resolves to its exit code (1223 or -1 = permission not given). */
function runElevatedWith(extraArgs) {
  return require('./runtime/elevate').runElevated(process.execPath, [...(app.isPackaged ? [] : [app.getAppPath()]), ...extraArgs]);
}

/** Repair installation: re-run the idempotent provisioning elevated (UAC), then start again. */
function runElevatedProvision() {
  return runElevatedWith(['--provision']);
}

let bootIpcReady = false;
function setupBootIPC() {
  if (bootIpcReady) return;
  bootIpcReady = true;
  ipcMain.handle('boot-retry', () => bootStandaloneShop());
  ipcMain.handle('boot-repair', async () => {
    const cur = require('./runtime/config').readRuntime(getStandalonePaths().runtimeJson);
    if (cur && cur.serviceMode === 'user') {
      // Development data folder (MYSHOP_DATA_ROOT, user mode): repair in place, never a Windows service.
      try { await require('./runtime/provision').provision(getStandalonePaths(), { userMode: true, appVersion: app.getVersion(), log: console.log }); }
      catch (e) { return showBootProblem({ code: 'REPAIR_FAILED', title: 'Repair did not finish', detail: e.message, canRepair: true }); }
      return bootStandaloneShop();
    }
    const code = await runElevatedProvision();
    if (code !== 0) {
      return showBootProblem({ code: 'REPAIR_FAILED', title: 'Repair did not finish', detail: code === 1223 || code === -1 ? 'Windows permission was not given.' : `Provisioning ended with code ${code}. See provision.log in the logs folder.`, canRepair: true });
    }
    return bootStandaloneShop();
  });
  ipcMain.handle('boot-choose-mode', async (_e, choice) => {
    const { writeRuntime, editionOfMode } = require('./runtime/config');
    const mode = choice && choice.mode;
    if (!['simple', 'network-main', 'network-terminal'].includes(mode)) return { error: 'Choose how this PC will be used.' };
    const paths = getStandalonePaths();
    if (mode === 'network-terminal') {
      const { probeMain, validMainHost, MAIN_PORT } = require('./runtime/terminal');
      const host = String(choice.mainHost || '').trim();
      if (!validMainHost(host)) return { error: 'Type the Main computer’s name or IP address.' };
      const probe = await probeMain(host);
      if (!probe.ok) return { error: probe.reason };
      // WP-05-5: a paired counter moves to another Main computer only with the owner's username and password, checked
      // (and audited) by that Main computer. A first set-up needs none: pairing is approved on the Main computer.
      const current = require('./runtime/config').readRuntime(paths.runtimeJson) || {};
      const paired = fs.existsSync(counterKeyFile());
      if (current.mode === 'network-terminal' && current.mainHost && paired && host.toLowerCase() !== String(current.mainHost).toLowerCase()) {
        const username = String(choice.ownerUsername || '').trim();
        const password = String(choice.ownerPassword || '');
        if (!username || !password) return { error: "Moving this counter to another Main computer needs the owner's username and password.", needsOwner: true };
        const r = await require('./runtime/lan').request('POST', host, MAIN_PORT, '/api/lan/confirm-main-change', {
          body: { username, password, deviceId: current.deviceId, fromHost: current.mainHost },
        });
        if (r.status !== 200) return { error: (r.body && r.body.error) || 'The Main computer did not confirm the change.', needsOwner: true };
      }
      writeRuntime(paths.runtimeJson, { mode, edition: 'network', mainHost: host, modeChosenAt: new Date().toISOString() });
    } else {
      writeRuntime(paths.runtimeJson, { mode, edition: editionOfMode(mode), modeChosenAt: new Date().toISOString() });
    }
    if (stopDiscovery) { stopDiscovery(); stopDiscovery = null; }
    if (bootWindow && !bootWindow.isDestroyed()) { bootWindow.setSize(620, 460); bootWindow.center(); }
    setImmediate(() => bootStandaloneShop());
    return { ok: true };
  });
  // A counter that was removed (or whose key was lost) asks the Main computer again.
  ipcMain.handle('boot-pair-again', () => {
    forgetDeviceToken();
    return bootStandaloneShop();
  });
  // A counter whose Main computer moved: only the address can be changed here (not the use of this PC).
  ipcMain.handle('boot-change-main', () => {
    const rt = require('./runtime/config').readRuntime(getStandalonePaths().runtimeJson) || {};
    if (rt.mode !== 'network-terminal') return;
    showModePicker({ counterOnly: true, mainHost: rt.mainHost || '' });
  });
  ipcMain.handle('boot-open-logs', () => shell.openPath(getStandalonePaths().logs));
  ipcMain.handle('boot-quit', () => app.quit());
}

const CLI_COMMANDS = ['--provision', '--prerequisites', '--backup-now', '--stop-service', '--remove-service', '--verify'];
const isCliCommand = CLI_COMMANDS.some((c) => process.argv.includes(c));
// A command-line run (often elevated: the installer, or the Start Menu check after a permission prompt) must not create or
// lock files in the person's own Electron profile — an elevated process would leave files the normal app cannot write
// later. It gets a private profile folder in the temp directory instead.
if (isCliCommand) { try { app.setPath('userData', path.join(app.getPath('temp'), 'MyShop POS CLI')); } catch (_) { /* keep the default profile */ } }

/**
 * Installer / Repair commands (elevated), no window:
 *   --provision [--user-mode]                    set up or repair this PC (idempotent; keeps data and secrets)
 *   --backup-now [--reason=pre-upgrade]           verified backup; a non-zero exit stops an upgrade
 *   --stop-service                                upgrade: stop the MyShop API and MyShopPostgres so files can be replaced
 *   --remove-service                              uninstall: remove MyShopPostgres; %ProgramData%\MyShop is kept
 * Everything is logged to %ProgramData%\MyShop\logs\provision.log (no secrets).
 */
async function runCliCommand() {
  const argv = process.argv;
  if (!isCliCommand) return false;
  const argValue = (name) => (argv.find((x) => x.startsWith(`${name}=`)) || '').slice(name.length + 1);
  let code = 0;
  let log = (t) => console.log(t);
  // A hung command must never leave a hidden process behind that an installer (or the owner) waits for for ever
  // (NSIS' own time limit is not reliable when the installer is started from a console: see runtime/watchdog.js).
  const { watchdogMs, startWatchdog } = require('./runtime/watchdog');
  const stopWatchdog = startWatchdog({ ms: watchdogMs(argv), log: (t) => log(t), exit: (c) => app.exit(c) });
  try {
    // Everything, including finding the data folder and opening the log, is inside the try: a failure here must still end
    // in app.exit(code) (found by the independent QA review: it used to leave a windowless Electron running).
    const paths = getStandalonePaths();
    try { fs.mkdirSync(paths.logs, { recursive: true }); } catch (_) { /* logging is best-effort */ }
    const logFile = path.join(paths.logs, 'provision.log');
    log = (t) => { try { fs.appendFileSync(logFile, `${new Date().toISOString()} ${t}\n`); } catch (_) { } console.log(t); };
    log(`[cli] MyShop POS ${app.getVersion()}: ${argv.filter((x) => x.startsWith('--')).join(' ')}`);
    if (argv.includes('--backup-now')) {
      const { backupNow } = require('./runtime/maintenance');
      await backupNow(paths, { reason: argValue('--reason') || 'manual', appVersion: app.getVersion(), log });
    } else if (argv.includes('--stop-service')) {
      require('./runtime/maintenance').stopService(paths, log);
    } else if (argv.includes('--verify')) {
      const { runVerifyCli } = require('./runtime/verifyCli');
      const { realDeps } = require('./runtime/verifyDeps');
      const vp = { ...paths, exeDir: path.dirname(process.execPath), exeName: path.basename(process.execPath) };
      let wait = null;
      if (argv.includes('--open') && !argv.includes('--elevated')) {
        // A person started this from the Start Menu: say that something is happening (the checks take about half a minute).
        try {
          wait = new BrowserWindow({ width: 460, height: 140, resizable: false, minimizable: false, maximizable: false, title: 'MyShop', autoHideMenuBar: true, webPreferences: { sandbox: true } });
          wait.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent('<body style="font-family:Segoe UI,Arial;margin:24px;color:#1b2430"><h3 style="margin:0 0 8px">Checking your MyShop installation…</h3>This takes about half a minute. A report will open when it is done.</body>'));
        } catch (_) { wait = null; }
      }
      const r = await runVerifyCli({
        argv, paths: vp, appVersion: app.getVersion(), deps: realDeps({ paths: vp }), log,
        defaultOut: path.join(app.getPath('documents'), 'MyShop Diagnostics'),
        openPath: (f) => shell.openPath(f),
        relaunchElevated: runElevatedWith,
      });
      if (wait && !wait.isDestroyed()) wait.close();
      code = r.code;
    } else if (argv.includes('--prerequisites')) {
      // Run by the installer BEFORE --provision: makes sure the Microsoft Visual C++ runtime the bundled PostgreSQL needs is installed (offline, from the
      // pinned package inside the installer) and that the real bundled programs start. Exit 0 = go on, 3 = Windows must restart first, 1 = failed.
      const r = require('./runtime/prereq').ensureRuntime(paths, { log });
      log(`[prereq] result: ${r.status}${r.message ? ` - ${r.message}` : ''}`);
      code = r.code;
    } else if (argv.includes('--remove-service')) {
      // Every step is tried even if an earlier one fails (a leftover task would restart a deleted program every minute);
      // the exit code is non-zero when any step failed.
      const pg = require('./runtime/postgres');
      const step = (name, fn) => { try { log(`[remove-service] ${name}: ${fn()}`); } catch (e) { code = 1; log(`[error] ${name}: ${e && e.message ? e.message : e}`); } };
      // The order a rollback needs: 1. stop the API; 2. stop PostgreSQL cleanly and WAIT until the service and its programs have
      // really stopped; 3. remove the service, the firewall rule and the task; 4. report (and end) anything of THIS installation that
      // still keeps installed files locked, so the uninstaller that follows can remove them. Each stage logs what it found.
      step('MyShop API processes', () => `${require('./runtime/maintenance').stopApiProcesses(paths, log).length} stopped`);
      step(pg.SERVICE, () => `${pg.removeService({ pgBin: paths.pgBin, log: (t) => log(`[remove-service]   ${t}`) })} (shop data in ${paths.dataRoot} is kept)`);
      step('firewall rule', () => { require('./runtime/provision').removeFirewallRule(); return 'removed'; });
      step(`task "${require('./runtime/apiTask').TASK}"`, () => require('./runtime/apiTask').removeApiTask(paths));
      // Only an installed copy: a development run (electron.exe inside node_modules) must never end other Electron programs.
      if (app.isPackaged) step('installed files in use', () => { const r = pg.endProcessesUnder(path.dirname(process.execPath), { exceptPid: process.pid, log: (t) => log(`[remove-service]   ${t}`) }); return r === null ? 'not checked' : `${r.length} program(s) ended`; });
    } else {
      const { provision } = require('./runtime/provision');
      const r = await provision(paths, { userMode: argv.includes('--user-mode'), appVersion: app.getVersion(), log });
      log(`[provision] done: mode ${r.runtime.mode}, PostgreSQL port ${r.runtime.pgPort}`);
      if (r.acls) log(`[provision] permissions:\n${r.acls}`);
    }
  } catch (err) {
    code = 1;
    try { log(`[error] ${err && err.stack ? err.stack : err}`); } catch (_) { /* nothing more to do */ }
  }
  stopWatchdog();
  app.exit(code);
  return true;
}

function createWindow(target = PORT) {
  const preloadPath = path.join(__dirname, 'preload.js');
  const win = new BrowserWindow({
    width: 1280,
    height: 800,
    minWidth: 900,
    minHeight: 600,
    focusable: true,
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: false,
      preload: preloadPath,
      backgroundThrottling: false,
    },
    show: false,
  });
  mainWindow = win;

  win.on('blur', () => {
    if (process.env.ELECTRON_FOCUS_DEBUG) console.log('[BrowserWindow] blur');
  });
  win.on('focus', () => {
    if (process.env.ELECTRON_FOCUS_DEBUG) console.log('[BrowserWindow] focus');
  });

  if (isCloud) {
    const clientPath = getClientDistPath();
    const indexPath = path.join(clientPath, 'index.html');
    // file:// loads must use relative asset URLs (./assets/...) from `npm run build:cloud`.
    // A plain client `vite build` emits /assets/... which resolves to the drive root and 404s.
    win.loadFile(indexPath);
  } else {
    win.loadURL(typeof target === 'string' ? target : `http://localhost:${target}`);
  }

  win.once('ready-to-show', () => {
    win.show();
    if (bootWindow && !bootWindow.isDestroyed()) bootWindow.destroy();
  });
  win.on('closed', () => {
    mainWindow = null;
    if (apiProcess) {
      apiProcess.stop();
      apiProcess = null;
    }
  });
}

/**
 * WP-21 Z-slip (WP-11 extends it to receipts): print without a dialog, and always answer { ok, reason, printer }.
 * - A file "printer" (Microsoft Print to PDF, XPS, OneNote, Fax) would wait on a hidden Save dialog and stall the app:
 *   refused, with a reason, before anything is sent.
 * - No printer, or no answer within the time limit: ok false, never reported as printed.
 */
async function installedPrinters() {
  try {
    return mainWindow && !mainWindow.isDestroyed() ? await mainWindow.webContents.getPrintersAsync() : [];
  } catch (_) { return []; }
}
// WP-11: this PC's printer settings (per machine; %ProgramData%\MyShop\config\device.json in Simple/Network).
const deviceConfigDir = () => (isStandalone ? getStandalonePaths().config : app.getPath('userData'));
async function printDocumentGuarded(html, printerName, timeoutMs = 20000) {
  const printersMod = require('./runtime/printers');
  // This PC's printer wins over the shop-wide name the page sends.
  const wanted = printersMod.readDeviceSettings(deviceConfigDir()).receiptPrinter || printerName;
  const picked = printersMod.pickPrinter(await installedPrinters(), wanted);
  if (!picked.target) return { ok: false, reason: picked.reason, printer: picked.printer };
  const target = picked.target;
  const timed = new Promise((resolve) => setTimeout(() => resolve('timeout'), timeoutMs));
  const done = printReceiptSilent(html, target.name);
  const r = await Promise.race([done, timed]);
  if (r === 'timeout') return { ok: false, reason: `The printer "${target.name}" did not answer within ${Math.round(timeoutMs / 1000)} s.`, printer: target.name };
  return r ? { ok: true, reason: null, printer: target.name } : { ok: false, reason: `The printer "${target.name}" reported an error.`, printer: target.name };
}

// 1.2.14: prints are sent one after the other (two receipts in a row never share the spooler at the same moment), each with the page
// geometry of its own document. See runtime/printJob.js for why the page size is now explicit.
let printChain = Promise.resolve();
function printReceiptSilent(html, printerName) {
  const run = () => printReceiptSilentNow(html, printerName);
  const p = printChain.then(run, run);
  printChain = p.then(() => undefined, () => undefined);
  return p;
}

function appendPrintLog(line) {
  try {
    const dir = isStandalone ? getStandalonePaths().logs : app.getPath('userData');
    fs.mkdirSync(dir, { recursive: true });
    fs.appendFileSync(path.join(dir, 'print.log'), line + '\n');
  } catch (_) { /* a log must never stop a print */ }
}

function printReceiptSilentNow(html, printerName) {
  return new Promise((resolve) => {
    const printJob = require('./runtime/printJob');
    const tmpFile = path.join(app.getPath('temp'), `receipt-${Date.now()}.html`);
    try {
      fs.writeFileSync(tmpFile, html, 'utf-8');
    } catch (err) {
      console.error('Failed to write temp receipt file:', err);
      return resolve(false);
    }

    // The document declares the paper it was laid out for (<meta name="myshop-paper-width-mm">); the print window is exactly that wide so
    // the text wraps as it will on paper. Documents without the tag (A4 statements) keep the old 300 px window and no page size.
    const paperWidthMm = printJob.readPaperWidthMm(html);
    const win = new BrowserWindow({
      width: paperWidthMm ? printJob.mmToPx(paperWidthMm) : 300,
      height: 600,
      useContentSize: true,
      show: false,
      webPreferences: { nodeIntegration: false, contextIsolation: true },
    });

    const startedAt = Date.now();
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      try { fs.unlinkSync(tmpFile); } catch (_) { }
      // Hidden print window can steal keyboard focus from the main window; restore it.
      if (mainWindow && !mainWindow.isDestroyed()) {
        if (!mainWindow.isVisible()) mainWindow.show();
        mainWindow.focus();
        mainWindow.webContents.focus();
      }
      resolve(result);
    };

    win.on('closed', () => finish(false));

    win.loadFile(tmpFile).then(() => {
      // Need enough time for Chromium to calculate layout before printing
      setTimeout(async () => {
        let contentHeightPx = 0;
        try {
          // fonts first (the bundled receipt font changes line widths), then the height of what is actually there: the body box, not the
          // window: documentElement.scrollHeight is never smaller than the (hidden) window and would print that blank paper
          contentHeightPx = Number(await win.webContents.executeJavaScript(
            '(async () => { try { await Promise.race([document.fonts.ready, new Promise((r) => setTimeout(r, 2500))]); } catch (e) {} ' +
            'const r = document.body.getBoundingClientRect(); const cs = getComputedStyle(document.body); ' +
            'return Math.ceil(r.bottom + window.scrollY + (parseFloat(cs.marginBottom) || 0)); })()'
          )) || 0;
        } catch (measureErr) {
          console.error('Receipt measure failed (printing with the driver default page):', measureErr);
        }
        let opts = printJob.buildPrintOptions({ deviceName: printerName, paperWidthMm, contentHeightPx });
        const logJob = (ok, error) => appendPrintLog(printJob.describeJob({ printer: opts.deviceName, paperWidthMm, contentHeightPx, options: opts, ms: Date.now() - startedAt, ok, error }));
        const send = () => win.webContents.print(opts, (success, err) => {
          logJob(!!success && !err, err ? String(err) : null);
          win.close();
          finish(success && !err);
        });

        try {
          send();
        } catch (printErr) {
          const why = String(printErr && printErr.message ? printErr.message : printErr);
          console.error("Print Error:", printErr);
          logJob(false, why);
          if (opts.pageSize) {
            // Electron refused the page size (it throws for a size it cannot use): never lose the receipt - print it once the way v1.1.33
            // did (no page size; the driver's default form), and say so in print.log.
            opts = printJob.buildPrintOptions({ deviceName: printerName });
            appendPrintLog(JSON.stringify({ at: new Date().toISOString(), fallback: 'retry without page size', because: why }));
            try { send(); return; } catch (retryErr) {
              console.error("Print Error (retry):", retryErr);
              logJob(false, String(retryErr && retryErr.message ? retryErr.message : retryErr));
            }
          }
          win.close();
          finish(false);
        }
      }, 1500);
    }).catch((err) => {
      console.error('Receipt load failed:', err);
      win.close();
      finish(false);
    });
  });
}

let updaterIpcReady = false;
function setupUpdaterIPC() {
  if (updaterIpcReady) return;
  updaterIpcReady = true;
  ipcMain.handle('get-app-version', () => app.getVersion());
  // WP-10 About: show the server log in Explorer (standalone: %ProgramData%\MyShop\logs\server.log).
  ipcMain.handle('open-logs-folder', () => {
    const dir = isStandalone ? getStandalonePaths().logs : path.dirname(app.getPath('exe'));
    const log = path.join(dir, isStandalone ? 'server.log' : 'server_logs.txt');
    if (fs.existsSync(log)) shell.showItemInFolder(log);
    else return shell.openPath(dir);
  });
  ipcMain.handle('print-receipt-silent', (_event, { html, printerName }) =>
    printReceiptSilent(html, printerName || undefined)
  );
  ipcMain.handle('list-printers', async () => require('./runtime/printers').describePrinters(await installedPrinters()));
  ipcMain.handle('get-device-settings', () => require('./runtime/printers').readDeviceSettings(deviceConfigDir()));
  ipcMain.handle('set-device-settings', (_event, patch) => require('./runtime/printers').writeDeviceSettings(deviceConfigDir(), patch));
  ipcMain.handle('print-document-guarded', (_event, { html, printerName, timeoutMs }) =>
    printDocumentGuarded(html, printerName || undefined, Number(timeoutMs) > 0 ? Math.min(Number(timeoutMs), 60000) : 20000)
  );
  // WP-04: this PC's identity for the first-run wizard (the first terminal is this PC). Standalone only.
  ipcMain.handle('get-device-info', () => {
    if (!isStandalone) return null;
    const rt = require('./runtime/config').readRuntime(getStandalonePaths().runtimeJson) || {};
    return { deviceId: rt.deviceId || null, deviceName: require('os').hostname(), mode: rt.mode || null };
  });
  ipcMain.handle('get-update-channel', () => (isCloud ? 'cloud' : 'manual'));
  ipcMain.handle('check-for-updates', async () => {
    if (!isCloud) {
      sendUpdateStatus({ status: 'unavailable', message: MANUAL_UPDATE_MESSAGE });
      return;
    }
    if (!app.isPackaged || !autoUpdater) {
      sendUpdateStatus({ status: 'unavailable', message: 'Updates only work in the installed app.' });
      return;
    }
    try {
      sendUpdateStatus({ status: 'checking' });
      await autoUpdater.checkForUpdates();
    } catch (err) {
      sendUpdateStatus({ status: 'error', message: err && err.message ? err.message : String(err) });
    }
  });
  ipcMain.handle('start-update-download', () => {
    if (autoUpdater) return autoUpdater.downloadUpdate();
  });
  ipcMain.handle('quit-and-install', () => {
    if (autoUpdater) autoUpdater.quitAndInstall(false, true);
  });

  if (autoUpdater) {
    autoUpdater.autoDownload = false;
    autoUpdater.on('update-available', (info) => {
      sendUpdateStatus({ status: 'available', version: info.version });
      if (info.version && info.version !== lastNotifiedUpdateVersion) {
        lastNotifiedUpdateVersion = info.version;
        const win = mainWindow && !mainWindow.isDestroyed() ? mainWindow : null;
        dialog.showMessageBox(win, {
          type: 'info',
          title: 'Update available',
          message: `MyShop ${info.version} is available.`,
          detail: 'Would you like to download and install it now?',
          buttons: ['Download and install', 'Later'],
          defaultId: 0,
          cancelId: 1,
        }).then(({ response }) => {
          if (response === 0) autoUpdater.downloadUpdate();
          if (mainWindow && !mainWindow.isDestroyed()) {
            mainWindow.focus();
            mainWindow.webContents.focus();
          }
        });
      }
    });
    autoUpdater.on('update-not-available', () => {
      sendUpdateStatus({ status: 'not-available' });
    });
    autoUpdater.on('download-progress', (p) => {
      sendUpdateStatus({ status: 'downloading', percent: p.percent });
    });
    autoUpdater.on('update-downloaded', () => {
      sendUpdateStatus({ status: 'downloaded' });
    });
    autoUpdater.on('error', (err) => {
      sendUpdateStatus({ status: 'error', message: err && err.message ? err.message : String(err) });
    });
  }
}

// Simple / Network: one shell per PC (a second one would start a second API). Cloud keeps its previous behaviour.
if (isStandalone && !isCliCommand && !app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => {
    const w = mainWindow || bootWindow;
    if (w && !w.isDestroyed()) {
      if (w.isMinimized()) w.restore();
      w.focus();
    }
  });
}

app.whenReady().then(async () => {
  if (await runCliCommand()) return;
  try {
    if (isStandalone) {
      setupBootIPC();
      await bootStandaloneShop();
      return;
    }
    if (isDev) {
      await new Promise((resolve, reject) => {
        const maxAttempts = 60;
        let attempts = 0;
        const check = () => {
          const req = http.get(`http://127.0.0.1:${PORT}/api/health`, (res) => {
            let body = '';
            res.on('data', (chunk) => { body += chunk; });
            res.on('end', () => {
              try { JSON.parse(body); resolve(); } catch { retry(); }
            });
          });
          req.on('error', retry);
          req.setTimeout(3000, () => { req.destroy(); retry(); });

          function retry() {
            if (++attempts >= maxAttempts) reject(new Error('Server not ready. Run "npm run dev:server" first.'));
            else setTimeout(check, 500);
          }
        };
        setTimeout(check, 500);
      });
    }
    // Cloud mode: no local server, client talks directly to Render API
    await clearRendererCacheOnVersionChange();
    createWindow();
    setupUpdaterIPC();
    if (autoUpdater && app.isPackaged) {
      const oneMinuteMs = 60 * 1000;
      updateCheckIntervalId = setInterval(() => {
        if (mainWindow && !mainWindow.isDestroyed()) {
          autoUpdater.checkForUpdates().catch(() => { });
        }
      }, oneMinuteMs);
    }
  } catch (err) {
    console.error('Failed to start:', err);
    const message = err && err.message ? err.message : String(err);
    dialog.showErrorBox('MyShop failed to start', message + '\n\nFrom project root run: npm run build then npm run electron');
    app.quit();
  }
});

app.on('window-all-closed', () => {
  if (updateCheckIntervalId) {
    clearInterval(updateCheckIntervalId);
    updateCheckIntervalId = null;
  }
  if (apiProcess) {
    apiProcess.stop();
    apiProcess = null;
  }
  app.quit();
});

app.on('before-quit', () => {
  for (const stop of [stopHeartbeat, stopBeacon, stopDiscovery]) { try { if (stop) stop(); } catch (_) { } }
  if (pairingTimer) clearInterval(pairingTimer);
  if (apiProcess) {
    apiProcess.stop();
    apiProcess = null;
  }
});
