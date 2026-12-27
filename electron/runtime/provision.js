// WP-03: `MyShop POS.exe --provision` — makes this PC ready to run MyShop (elevated when installing the service).
// Idempotent and data-preserving: re-running it (Repair installation, upgrade) keeps the cluster, the database, the
// secrets and the mode; it only (re)creates what is missing and re-applies permissions and settings.
//   --provision                   service mode (elevated): ProgramData + ACLs + Windows service MyShopPostgres +
//                                 scheduled task "MyShop POS API" (the API as NetworkService, any Windows user can use it)
//   --provision --user-mode       development/tests: same layout under MYSHOP_DATA_ROOT, cluster started as the user
'use strict';
const fs = require('fs');
const { spawnSync } = require('child_process');
const realPg = require('./postgres');
const { ensureEnv, randomSecret } = require('./secrets');
const { readRuntime, writeRuntime, editionOfMode } = require('./config');
const { applyAcls, describeAcls, serviceAccess, assertServiceAccess } = require('./acl');

const FIREWALL_RULE = 'MyShop POS (Network Main PC)';
// The operating-system command runners are parameters (defaults: the real ones) so the REAL helpers can be tested without touching
// the firewall. 1.2.5 shipped a ReferenceError here (this helper still called `pg.run` after the module-level `pg` was renamed) because
// every test replaced the helper itself.
function ensureFirewallRule(paths, { run = realPg.run, spawn = spawnSync } = {}) {
  spawn('netsh.exe', ['advfirewall', 'firewall', 'delete', 'rule', `name=${FIREWALL_RULE}`], { windowsHide: true });
  run('netsh.exe', ['advfirewall', 'firewall', 'add', 'rule', `name=${FIREWALL_RULE}`, 'dir=in', 'action=allow', 'protocol=TCP', 'localport=3001',
    `program=${paths.nodeExe}`, 'profile=private', 'enable=yes']);
}
function removeFirewallRule({ spawn = spawnSync } = {}) {
  spawn('netsh.exe', ['advfirewall', 'firewall', 'delete', 'rule', `name=${FIREWALL_RULE}`], { windowsHide: true });
}

/**
 * `deps` replaces the real collaborators in tests (call-order checks): { pg, acl: {applyAcls, serviceAccess, assertServiceAccess},
 * preflight, firewall, apiTask, diagnostics, run, spawn }. Anything not given is the real module;
 * `run`/`spawn` are the operating-system command runners used by the real firewall helper.
 */
async function provision(paths, { userMode = false, appVersion = '0.0.0', log = console.log, deps = {} } = {}) {
  const pg = deps.pg || realPg;
  const acl = deps.acl || { applyAcls, serviceAccess, assertServiceAccess, describeAcls };
  const preflight = deps.preflight || ((p, o) => require('./preflight').preflightTools(p, { ...o, runtimeState: () => require('./prereq').detectRuntime() }));
  const firewall = deps.firewall || ((p) => ensureFirewallRule(p, { run: deps.run, spawn: deps.spawn }));
  const apiTask = deps.apiTask || { ensureApiTask: (...a) => require('./apiTask').ensureApiTask(...a) };
  const diagnostics = deps.diagnostics || ((p, o) => require('./pgDiagnostics').collectPgDiagnostics(p, o));
  const steps = [];
  const step = (s) => { steps.push(s); log(`[provision] ${s}`); };
  for (const d of [paths.dataRoot, paths.pgdata, paths.config, paths.backups, paths.logs, paths.uploads]) fs.mkdirSync(d, { recursive: true });
  step(`folders under ${paths.dataRoot}`);
  // Can the bundled programs start on this PC? If not, stop here with the reason in plain words (see preflight.js).
  preflight(paths, { log: (t) => log(t) });

  const existing = readRuntime(paths.runtimeJson) || {};
  // An existing installation keeps its port (the cluster is configured for it); a new one takes 5432, else 5433, else the next free.
  const port = existing.pgPort || (await pg.choosePort());
  const env = ensureEnv(paths.envFile, {
    JWT_SECRET: () => randomSecret(48),
    PG_ADMIN_PASSWORD: () => randomSecret(24),
    DB_APP_PASSWORD: () => randomSecret(24),
  });
  step(`secrets in config/.env (${env.__added.length ? 'generated: ' + env.__added.join(', ') : 'kept'})`);

  const { created } = pg.ensureCluster({ pgBin: paths.pgBin, pgdata: paths.pgdata, adminPassword: env.PG_ADMIN_PASSWORD, port, logDir: paths.logs });
  step(created ? `cluster created (PostgreSQL 18, port ${port}, 127.0.0.1 only)` : `cluster kept (port ${port})`);

  if (!userMode) {
    // The database service runs as NetworkService. It must be allowed into its data folder BEFORE it is registered and started
    // (physical gate 2026-10-13: it was started first, and PostgreSQL never became ready). The same permission model as the final
    // pass below, not a second one; applied right after initdb, and again later as defence in depth.
    if (created || acl.serviceAccess(paths).state !== 'ok') {
      acl.applyAcls(paths);
      step('permissions for the database service (NetworkService) on its data folder: granted before the service starts');
    }
    acl.assertServiceAccess(paths);
    const state = pg.ensureService({ pgBin: paths.pgBin, pgdata: paths.pgdata });
    step(`service ${pg.SERVICE}: ${state} (automatic start)`);
    firewall(paths);
    step(`firewall: inbound TCP 3001 for the MyShop service on private networks only (used by a Network Main PC)`);
  } else {
    pg.startUserMode({ pgBin: paths.pgBin, pgdata: paths.pgdata, logDir: paths.logs });
    step('cluster started in user mode (no service)');
  }
  if (!(await pg.waitReady({ pgBin: paths.pgBin, port }))) {
    // Everything a person would otherwise look up by hand, into provision.log (sanitized; no secrets, no business data).
    try { for (const l of diagnostics(paths, { port })) log(l); } catch (e) { log(`[pg-diagnostics] could not be collected: ${e && e.message ? e.message : e}`); }
    throw new Error(`PostgreSQL did not become ready on port ${port}`);
  }
  pg.ensureDatabase({ pgBin: paths.pgBin, port, adminPassword: env.PG_ADMIN_PASSWORD, appPassword: env.DB_APP_PASSWORD });
  step(`database ${pg.DB} and role ${pg.APP_ROLE}`);

  // The mode (Simple / Network Main / Counter) is chosen by the owner on the first start (WP-04), never assumed here;
  // an existing choice is kept.
  const rt = writeRuntime(paths.runtimeJson, {
    ...(existing.mode ? { mode: existing.mode, edition: editionOfMode(existing.mode) } : {}),
    pgPort: port, dbName: pg.DB, serviceMode: userMode ? 'user' : 'service', provisionedAt: new Date().toISOString(), appVersion,
  });
  step(`runtime.json: mode ${rt.mode || 'not chosen yet (first start asks)'}, port ${rt.pgPort}, device ${rt.deviceId}`);
  if (!userMode) {
    acl.applyAcls(paths);
    step('permissions: Administrators, SYSTEM full; NetworkService modify; signed-in users: config (runtime.json, counter key) and logs only; .env: Administrators, SYSTEM, NetworkService read');
    step(`scheduled task "MyShop POS API" (NetworkService, at boot, restart on failure): ${apiTask.ensureApiTask(paths, appVersion)}`);
  }
  return { steps, runtime: rt, acls: userMode ? null : acl.describeAcls(paths) };
}

module.exports = { provision, ensureFirewallRule, removeFirewallRule, FIREWALL_RULE };
