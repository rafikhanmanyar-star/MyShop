// Writes sample "Verify Installation" report folders from simulated PCs, for the owner documentation:
//   node electron/runtime/fixtures/make-sample-reports.js <output folder>
// 1-pass                            a healthy installed PC
// 2-pass-with-issues                an earlier port conflict that has cleared
// 3-fail-install-did-not-provision  EXACTLY what the 2026-10-12 physical gate found: files installed, nothing set up
// 4-fail-port-3001-taken            another program owns port 3001
'use strict';
const path = require('path');
const { paths, VERSION, norm, makeMachine, depsOf, API_PID } = require('./fakeMachine');
const V = require('../verify');
const { writeReport } = require('../verifyReport');

const out = path.resolve(process.argv[2] || 'simple-verify-samples');
const scenarios = [
  ['1-pass', () => makeMachine()],
  ['2-pass-with-issues', () => {
    const m = makeMachine();
    m.text[norm(`${paths.logs}\\server.log`)] = 'Error: listen EADDRINUSE: address already in use 127.0.0.1:3001\r\n';
    m.text[norm(`${paths.logs}\\supervisor.log`)] = '2026-10-12T05:38:45.187Z [api] The MyShop service stopped; restarting in 1 s…\r\n';
    return m;
  }],
  ['3-fail-install-did-not-provision', () => {
    const m = makeMachine();
    delete m.json[norm(paths.runtimeJson)];
    [paths.runtimeJson, paths.envFile, `${paths.pgdata}\\PG_VERSION`, paths.logs, paths.backups, paths.uploads].forEach((p) => m.existing.delete(norm(p)));
    m.sc.qc = null; m.sc.query = null; m.task.query = null; m.firewall = null;
    m.http['GET /api/health'] = null; m.listeners = {}; m.procs = []; m.text = {};
    return m;
  }],
  ['4-fail-port-3001-taken', () => {
    const m = makeMachine();
    m.listeners[3001] = [{ pid: 777, address: '127.0.0.1' }];
    m.procs = m.procs.filter((p) => p.pid !== API_PID);
    m.procs.push({ pid: 777, ppid: 1, name: 'node.exe', path: 'C:\\dev\\other-app\\node.exe', cmd: 'node server.js', startedMs: 1 });
    m.http['GET /api/health'] = null;
    return m;
  }],
];
(async () => {
  for (const [name, build] of scenarios) {
    const m = build(); m.now = Date.parse('2026-10-13T10:15:00Z');
    const result = await V.runVerification({ paths, appVersion: VERSION, deps: depsOf(m), options: {}, store: {} });
    const dir = writeReport({ result, paths, deps: depsOf(m), outBase: path.join(out, name), now: new Date(2026, 9, 13, 10, 15, 0) });
    console.log(`${name}: ${result.verdict}  -> ${dir}`);
  }
})();
