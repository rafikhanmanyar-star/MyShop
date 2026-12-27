// "PostgreSQL did not become ready": collect, automatically, what a person would otherwise dig out of Event Viewer and
// PowerShell by hand (physical gate 2026-10-13), and write it into provision.log. Read-only; nothing here changes the PC.
//   - the MyShopPostgres service: state, account, start type, Windows exit code, path
//   - the configured data folder and port, and whether the service account has the permissions it needs on that folder
//   - the tail of the PostgreSQL log (if one exists)
//   - recent Service Control Manager events about MyShopPostgres
//   - recent Application Error / Windows Error Reporting entries for the BUNDLED postgres.exe (a crash is a separate
//     signal from a permission problem: it is reported as such and never "fixed" by touching permissions again)
// Every line passes the report sanitizer (passwords, connection strings, tokens, e-mail addresses).
'use strict';
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const SERVICE_NAME = 'MyShopPostgres';
const LOG_TAIL_LINES = 40;

// String.raw: the script keeps its backslashes. Tokens are replaced below (the path is quoted for a PowerShell string).
const EVENTS_SCRIPT = String.raw`
$ErrorActionPreference = 'SilentlyContinue'
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
$pgBin = '__PGBIN__'
$since = (Get-Date).AddHours(-__HOURS__)
$o = [ordered]@{}
$svc = Get-CimInstance Win32_Service -Filter "Name='__SERVICE__'"
$o.service = if ($svc) { [ordered]@{ state = [string]$svc.State; startMode = [string]$svc.StartMode; startName = [string]$svc.StartName; pathName = [string]$svc.PathName; exitCode = [int]$svc.ExitCode; serviceExitCode = [int]$svc.ServiceSpecificExitCode; processId = [int]$svc.ProcessId } } else { $null }
$o.scm = @(Get-WinEvent -FilterHashtable @{ LogName = 'System'; ProviderName = 'Service Control Manager'; StartTime = $since } -MaxEvents 300 | Where-Object { $_.Message -match '__SERVICE__' } | Select-Object -First 12 | ForEach-Object { [ordered]@{ time = $_.TimeCreated.ToUniversalTime().ToString('o'); id = [int]$_.Id; message = (($_.Message -replace '\s+', ' ').Trim()) } })
$o.crashes = @(Get-WinEvent -FilterHashtable @{ LogName = 'Application'; ProviderName = 'Application Error'; StartTime = $since } -MaxEvents 400 | Where-Object { $_.Id -eq 1000 -and $_.Properties.Count -ge 11 -and ([string]$_.Properties[10].Value).StartsWith($pgBin, [System.StringComparison]::OrdinalIgnoreCase) } | Select-Object -First 10 | ForEach-Object { [ordered]@{ time = $_.TimeCreated.ToUniversalTime().ToString('o'); app = [string]$_.Properties[0].Value; module = [string]$_.Properties[3].Value; exception = [string]$_.Properties[6].Value; offset = [string]$_.Properties[7].Value; pid = [string]$_.Properties[8].Value; appPath = [string]$_.Properties[10].Value } })
$o.wer = @(Get-WinEvent -FilterHashtable @{ LogName = 'Application'; ProviderName = 'Windows Error Reporting'; StartTime = $since } -MaxEvents 400 | Where-Object { $_.Message -match 'postgres\.exe' } | Select-Object -First 5 | ForEach-Object { [ordered]@{ time = $_.TimeCreated.ToUniversalTime().ToString('o'); id = [int]$_.Id; message = (($_.Message -replace '\s+', ' ').Trim()) } })
$o | ConvertTo-Json -Depth 6 -Compress
`;

const buildScript = ({ pgBin, hours }) => EVENTS_SCRIPT
  .replace(/__PGBIN__/g, String(pgBin || '').replace(/'/g, "''"))
  .replace(/__HOURS__/g, String(Number(hours) || 3))
  .replace(/__SERVICE__/g, SERVICE_NAME);

/** Same query, asynchronous (the Verify window must stay alive while Windows is asked). Resolves to the object or null. */
function queryEventsAsync({ pgBin, hours = 24, timeoutMs = 60000 } = {}) {
  return new Promise((resolve) => {
    let done = false; let out = '';
    const finish = (v) => { if (!done) { done = true; clearTimeout(timer); resolve(v); } };
    let child;
    try {
      const encoded = Buffer.from(buildScript({ pgBin, hours }), 'utf16le').toString('base64');
      child = require('child_process').spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded], { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
    } catch { return resolve(null); }
    const timer = setTimeout(() => { try { child.kill(); } catch { /* gone */ } finish(null); }, timeoutMs);
    child.stdout.on('data', (d) => { out += d.toString('utf8'); });
    child.on('error', () => finish(null));
    child.on('close', () => { try { finish(normalizeEvents(JSON.parse(out.replace(/^﻿/, '')))); } catch { finish(null); } });
  });
}

/** Runs the one read-only Windows query. Returns the parsed object, or null (PowerShell blocked, too slow, no output). */
function queryEvents({ pgBin, hours = 3, timeoutMs = 60000, spawn = spawnSync } = {}) {
  const script = buildScript({ pgBin, hours });
  try {
    const encoded = Buffer.from(script, 'utf16le').toString('base64');
    const r = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded], { encoding: 'utf8', windowsHide: true, timeout: timeoutMs, maxBuffer: 8 * 1024 * 1024 });
    if (!r || r.error || !r.stdout) return null;
    return normalizeEvents(JSON.parse(String(r.stdout).replace(/^﻿/, '')));
  } catch { return null; }
}

const asArray = (v) => (Array.isArray(v) ? v : v ? [v] : []);
const hex = (c) => { const t = String(c || '').trim(); return t ? `0x${t.replace(/^0x/i, '').toLowerCase()}` : ''; };
function normalizeEvents(o) {
  if (!o || typeof o !== 'object') return null;
  return {
    service: o.service || null,
    scm: asArray(o.scm),
    crashes: asArray(o.crashes).map((c) => ({ ...c, exception: hex(c.exception) })),
    wer: asArray(o.wer),
  };
}

/** Crash events for the bundled postgres.exe in the last `hours`. [] when none or when Windows could not be asked. */
function recentCrashes({ pgBin, hours = 24, spawn } = {}) {
  const q = queryEvents({ pgBin, hours, spawn });
  return q ? q.crashes : null;
}

// Fault offsets arrive zero-padded to 16 digits; the report sanitizer would take that for a long number and hide it.
const shortOffset = (o) => hex(o).replace(/^0x0+(?=[0-9a-f])/, '0x');

function describeCrash(c) {
  return `${c.time}: ${c.app || 'postgres.exe'} crashed in ${c.module || 'unknown module'}, exception code ${c.exception || '?'}${c.offset ? `, offset ${shortOffset(c.offset)}` : ''}`;
}

/** The last lines of the newest PostgreSQL log, or null when no PostgreSQL log exists. */
function readLogTail(paths, lines = LOG_TAIL_LINES) {
  const dirs = [paths.logs, paths.pgdata && path.join(paths.pgdata, 'log')].filter(Boolean);
  let newest = null;
  for (const d of dirs) {
    let names = [];
    try { names = fs.readdirSync(d); } catch { continue; }
    for (const n of names) {
      if (!/^postgres.*\.log$/i.test(n)) continue;
      const f = path.join(d, n);
      try { const st = fs.statSync(f); if (st.isFile() && (!newest || st.mtimeMs > newest.mtimeMs)) newest = { file: f, mtimeMs: st.mtimeMs, size: st.size }; } catch { /* vanished */ }
    }
  }
  if (!newest) return null;
  try {
    const fd = fs.openSync(newest.file, 'r');
    try {
      const len = Math.min(newest.size, 64 * 1024);
      const buf = Buffer.alloc(len);
      fs.readSync(fd, buf, 0, len, newest.size - len);
      const all = buf.toString('utf8').split(/\r?\n/).filter((l) => l.length);
      return { file: newest.file, lines: all.slice(-lines) };
    } finally { fs.closeSync(fd); }
  } catch { return { file: newest.file, lines: [] }; }
}

function icaclsSummary(target, run = spawnSync) {
  try {
    const r = run('icacls.exe', [target], { encoding: 'utf8', windowsHide: true, timeout: 30000 });
    const text = String((r && (r.stdout || r.stderr)) || '').trim();
    if (!text) return null;
    return text.split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !/^Successfully processed/i.test(l)).slice(0, 12);
  } catch { return null; }
}

/**
 * The lines to append to provision.log. `deps` is injectable (tests): events(), access(), logTail(), icacls().
 * Never throws: a failing probe becomes a line saying so.
 */
function collectPgDiagnostics(paths, { port, deps = {} } = {}) {
  const { sanitize } = require('./verifyReport');
  const events = deps.events || (() => queryEvents({ pgBin: paths.pgBin }));
  const access = deps.access || (() => require('./acl').serviceAccess(paths));
  const logTail = deps.logTail || (() => readLogTail(paths));
  const icacls = deps.icacls || (() => icaclsSummary(paths.pgdata));
  const out = [];
  const add = (t) => out.push(`[pg-diagnostics] ${t}`);
  const safe = (fn, fallback) => { try { return fn(); } catch { return fallback; } };

  add(`PostgreSQL did not become ready. What follows is saved automatically (no passwords or business data) so nobody has to open Event Viewer.`);
  add(`data folder: ${paths.pgdata}; port: ${port}`);

  const ev = safe(events, null);
  if (!ev) add('Windows event and service information could not be collected (PowerShell blocked or too slow).');
  const svc = ev && ev.service;
  if (ev) {
    if (svc) add(`service ${SERVICE_NAME}: ${String(svc.state || '?').toUpperCase()}; account ${svc.startName || '?'}; start type ${svc.startMode || '?'}; Windows exit code ${svc.exitCode}${svc.serviceExitCode ? `; service-specific exit code ${svc.serviceExitCode}` : ''}`);
    else add(`service ${SERVICE_NAME}: MISSING (already removed, or it was never registered)`);
  }

  const acc = safe(access, { state: 'unreadable', detail: 'the permissions could not be checked' });
  add(`permissions: NetworkService access to the data folder = ${acc.state.toUpperCase()} (${acc.detail})`);
  const acl = safe(icacls, null);
  if (acl && acl.length) for (const l of acl) add(`  acl | ${l}`); else add('  acl | the data folder permissions could not be listed');

  const tail = safe(logTail, null);
  if (!tail) add('PostgreSQL log: no PostgreSQL log file exists (the database program never got as far as writing one).');
  else {
    add(`PostgreSQL log: ${tail.file} (last ${tail.lines.length} lines)`);
    for (const l of tail.lines) add(`  log | ${l.slice(0, 300)}`);
  }

  if (ev) {
    if (!ev.scm.length) add('service events (last hours): none for MyShopPostgres');
    else for (const e of ev.scm) add(`service event ${e.id} at ${e.time}: ${String(e.message || '').slice(0, 300)}`);
    if (!ev.crashes.length && !ev.wer.length) add('crash events for the bundled postgres.exe: none');
    for (const c of ev.crashes) add(`CRASH ${describeCrash(c)}`);
    for (const w of ev.wer) add(`Windows Error Reporting ${w.id} at ${w.time}: ${String(w.message || '').slice(0, 300)}`);
    if (ev.crashes.length || ev.wer.length) {
      add(acc.state === 'ok'
        ? 'CLASSIFY SEPARATELY: the bundled postgres.exe crashed although the data folder permissions are correct. This is a PostgreSQL 18.6 / package / Windows compatibility problem, not a permission problem. Do not change permissions again; send this log.'
        : 'the bundled postgres.exe crashed; the data folder permissions above are not confirmed correct, so the permissions come first. If the crash repeats with correct permissions it is a separate PostgreSQL / Windows compatibility problem.');
    }
  }
  return out.map((l) => sanitize(l));
}

module.exports = { collectPgDiagnostics, queryEvents, queryEventsAsync, recentCrashes, describeCrash, readLogTail, icaclsSummary, normalizeEvents, EVENTS_SCRIPT };
