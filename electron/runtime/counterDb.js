'use strict';
// WP-05-6 (owner decision 2026-09-29): a Shop Network counter does not run PostgreSQL. It keeps no shop data (the Main
// computer holds it), so the supervisor stops the bundled database service there and sets it to Disabled; on Simple
// or a Main computer it keeps the service on Automatic and running. The (empty) database files made at install are
// never deleted: a PC chosen as a counter by mistake may hold a shop's data.
const { spawnSync } = require('child_process');

const SERVICE = 'MyShopPostgres';

/** START_TYPE from `sc qc`: 'auto' | 'demand' | 'disabled' | 'missing' | 'unknown'. */
function serviceStartType(name = SERVICE, sc = spawnSync) {
  const r = sc('sc.exe', ['qc', name], { encoding: 'utf8', windowsHide: true });
  if (r.status !== 0) return 'missing';
  // The start-type KEYWORD is read (AUTO_START, DEMAND_START, DISABLED); the label in front of it is translated on a non-English Windows.
  const q = require('./verifyDeps').parseScQc(r.stdout);
  const t = q ? q.startType : '';
  return !t ? 'unknown' : t === 'AUTO_START' ? 'auto' : t === 'DEMAND_START' ? 'demand' : t === 'DISABLED' ? 'disabled' : 'unknown';
}

/** RUNNING / STOPPED / … / MISSING, from `sc query`. */
function serviceRunState(name = SERVICE, sc = spawnSync) {
  const r = sc('sc.exe', ['query', name], { encoding: 'utf8', windowsHide: true });
  if (r.status !== 0) return 'MISSING';
  const q = require('./verifyDeps').parseScQuery(r.stdout);
  return q ? q.state : 'UNKNOWN';
}

/**
 * What to do with the database service for this use of the PC (pure; tested).
 * Returns the list of `sc.exe` argument lists to run, in order (empty = nothing to change).
 */
function dbServiceActions(mode, state, startType, name = SERVICE) {
  if (state === 'MISSING' || startType === 'missing' || !mode) return [];
  if (mode === 'network-terminal') {
    const out = [];
    if (state !== 'STOPPED') out.push(['stop', name]);
    if (startType !== 'disabled') out.push(['config', name, 'start=', 'disabled']);
    return out;
  }
  // Simple or the Main computer: the shop's database runs here.
  const out = [];
  if (startType !== 'auto') out.push(['config', name, 'start=', 'auto']);
  if (state !== 'RUNNING' && state !== 'START_PENDING') out.push(['start', name]);
  return out;
}

/** Applies dbServiceActions; returns a short line for the log when something changed (else null). */
function applyDbService(mode, { name = SERVICE, sc = spawnSync } = {}) {
  const acts = dbServiceActions(mode, serviceRunState(name, sc), serviceStartType(name, sc), name);
  if (!acts.length) return null;
  const done = acts.map((a) => {
    const r = sc('sc.exe', a, { encoding: 'utf8', windowsHide: true });
    return `${a[0]}${a[0] === 'config' ? ' ' + a[3] : ''}: ${r.status === 0 ? 'ok' : `failed (${(r.stdout || r.stderr || '').trim().split(/\r?\n/).pop()})`}`;
  });
  return `[db-service] ${name} for ${mode}: ${done.join('; ')}`;
}

module.exports = { SERVICE, serviceStartType, serviceRunState, dbServiceActions, applyDbService };
