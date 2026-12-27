// The real probes behind verify.js: how it asks Windows about the MyShop service, the scheduled task, listening ports,
// processes, the firewall and the database. Read-only, with timeouts.
//
// Windows facts come from ONE PowerShell query, run once per verification and then served from memory
// (locale-neutral objects, UTF-8 output). The independent QA review found that the previous text parsing of `sc`,
// `netstat`, `schtasks` and `netsh`:
//   - read English labels only (a German/French Windows says ZUSTAND / ABHOEREN / ECOUTE) -> "service not installed";
//   - came back in the console code page, so a path with an accent compared unequal -> "port used by another program";
//   - asked for the process list about six times per run, from inconsistent snapshots, and read a failed query as "empty".
// If PowerShell itself is blocked or too slow, services and ports fall back to the (English-tolerant) text parsers and
// anything that needs the process list reports "could not inspect" instead of guessing.
'use strict';
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');

const run = (file, args, opts = {}) => spawnSync(file, args, { encoding: 'utf8', windowsHide: true, timeout: 20000, maxBuffer: 16 * 1024 * 1024, ...opts });

// ---- pure parsers (fallback path and product code; tolerant of translated labels) ------------------------------------------
const STATES = /\b(RUNNING|STOPPED|START_PENDING|STOP_PENDING|CONTINUE_PENDING|PAUSE_PENDING|PAUSED)\b/;
/** `sc query NAME` -> { state } | null. The state keyword is not translated; the label ("STATE") may be. */
function parseScQuery(out) {
  const m = /:\s*\d+\s+(RUNNING|STOPPED|START_PENDING|STOP_PENDING|CONTINUE_PENDING|PAUSE_PENDING|PAUSED)\b/.exec(String(out || '')) || STATES.exec(String(out || ''));
  return m ? { state: m[1] } : null;
}
/** `sc qc NAME` -> { startType, account, binary } | null. Reads values by shape, not by (translatable) label. */
function parseScQc(out) {
  const lines = String(out || '').split(/\r?\n/);
  const binLine = lines.find((l) => /\.exe/i.test(l) && /:\s*"?[A-Za-z]:\\/.test(l));
  if (!binLine) return null;
  const valueOf = (l) => l.slice(l.indexOf(':') + 1).trim();
  const start = lines.map((l) => /(AUTO_START|DEMAND_START|DISABLED|BOOT_START|SYSTEM_START)/.exec(l)).find(Boolean);
  const acct = lines.map((l) => /(NT AUTHORITY\\\w+|NT SERVICE\\\w+|LocalSystem|\.\\\w+)/i.exec(l)).find(Boolean);
  return { startType: start ? start[1] : '', account: acct ? acct[1] : '', binary: valueOf(binLine) };
}
/** `netstat -ano` -> rows. The state word may be translated, so a row with an all-zero foreign address is a listener. */
function parseNetstat(out) {
  const rows = [];
  const english = new Set(['LISTENING', 'ESTABLISHED', 'TIME_WAIT', 'CLOSE_WAIT', 'SYN_SENT', 'SYN_RECEIVED', 'FIN_WAIT_1', 'FIN_WAIT_2', 'LAST_ACK', 'CLOSING']);
  for (const line of String(out || '').split(/\r?\n/)) {
    const m = /^\s*TCP\s+(\S+)\s+(\S+)\s+(\S+)\s+(\d+)\s*$/.exec(line);
    if (!m) continue;
    const split = (s) => { const i = s.lastIndexOf(':'); return { address: s.slice(0, i).replace(/^\[|\]$/g, ''), port: Number(s.slice(i + 1)) }; };
    const l = split(m[1]); const f = split(m[2]);
    const listenShape = f.port === 0 && /^(0\.0\.0\.0|::)$/.test(f.address);
    const state = english.has(m[3]) ? m[3] : listenShape ? 'LISTENING' : 'OTHER';
    rows.push({ local: m[1], address: l.address, port: l.port, remote: f.address, remotePort: f.port, state, pid: Number(m[4]) });
  }
  return rows;
}
/** `schtasks /query /tn X /fo csv /nh` -> { state } | null */
function parseSchtasksCsv(out) {
  const first = String(out || '').split(/\r?\n/).find((l) => l.trim().startsWith('"'));
  if (!first) return null;
  const cols = first.split('","').map((c) => c.replace(/^"|"$/g, ''));
  return { state: cols[2] || 'UNKNOWN' };
}
/** `psql -tAX` output -> rows of columns split on '|' (the last column keeps any '|' of its own). */
function parsePsqlRows(out, columns) {
  return String(out || '').split(/\r?\n/).filter((l) => l.length).map((l) => {
    const parts = l.split('|');
    if (columns && parts.length > columns) return [...parts.slice(0, columns - 1), parts.slice(columns - 1).join('|')];
    return parts;
  });
}

// ---- the one Windows query ------------------------------------------------------------------------------------------------------
const SERVICE_NAME = 'MyShopPostgres';
const TASK_NAME = 'MyShop POS API';
const FIREWALL_NAME = 'MyShop POS (Network Main PC)';

// String.raw: the registry path keeps its backslashes.
const SYSTEM_SCRIPT = String.raw`
$ErrorActionPreference = 'SilentlyContinue'
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
$o = [ordered]@{}
$o.isAdmin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
$svc = Get-CimInstance Win32_Service -Filter "Name='${SERVICE_NAME}'"
$o.service = if ($svc) { [ordered]@{ state = [string]$svc.State; startMode = [string]$svc.StartMode; startName = [string]$svc.StartName; pathName = [string]$svc.PathName } } else { $null }
$fa = (Get-ItemProperty -Path 'HKLM:\SYSTEM\CurrentControlSet\Services\${SERVICE_NAME}' -Name FailureActions).FailureActions
$o.failureActions = if ($fa) { @($fa | ForEach-Object { [int]$_ }) } else { $null }
$t = Get-ScheduledTask -TaskName '${TASK_NAME}'
$o.task = if ($t) { [ordered]@{ state = [string]$t.State; xml = [string](Export-ScheduledTask -TaskName '${TASK_NAME}') } } else { $null }
$fw = Get-NetFirewallRule -DisplayName '${FIREWALL_NAME}'
$o.firewall = if ($fw) { $pf = $fw | Get-NetFirewallPortFilter; $af = $fw | Get-NetFirewallApplicationFilter; [ordered]@{ enabled = [string]$fw.Enabled; direction = [string]$fw.Direction; action = [string]$fw.Action; profile = [string]$fw.Profile; protocol = [string]$pf.Protocol; localPort = [string]$pf.LocalPort; program = [string]$af.Program } } else { $null }
$o.listeners = @(Get-NetTCPConnection -State Listen | ForEach-Object { [ordered]@{ address = [string]$_.LocalAddress; port = [int]$_.LocalPort; pid = [int]$_.OwningProcess } })
$o.established = @(Get-NetTCPConnection -State Established | ForEach-Object { [ordered]@{ remote = [string]$_.RemoteAddress; pid = [int]$_.OwningProcess } })
$o.procs = @(Get-CimInstance Win32_Process | ForEach-Object { [ordered]@{ pid = [int]$_.ProcessId; ppid = [int]$_.ParentProcessId; name = [string]$_.Name; path = [string]$_.ExecutablePath; cmd = [string]$_.CommandLine; started = $(if ($_.CreationDate) { $_.CreationDate.ToUniversalTime().ToString('o') } else { '' }) } })
$os = Get-CimInstance Win32_OperatingSystem
$o.os = [ordered]@{ caption = [string]$os.Caption; version = [string]$os.Version; build = [string]$os.BuildNumber; lastBoot = $(if ($os.LastBootUpTime) { $os.LastBootUpTime.ToUniversalTime().ToString('o') } else { '' }); totalGb = [math]::Round($os.TotalVisibleMemorySize / 1MB, 1) }
$o.otherPostgres = @(Get-Service | Where-Object { $_.Name -match 'postgres' -and $_.Name -ne '${SERVICE_NAME}' } | ForEach-Object { [ordered]@{ name = [string]$_.Name; status = [string]$_.Status } })
$o | ConvertTo-Json -Depth 6 -Compress
`.replace(/\$\{SERVICE_NAME\}/g, SERVICE_NAME).replace(/\$\{TASK_NAME\}/g, TASK_NAME).replace(/\$\{FIREWALL_NAME\}/g, FIREWALL_NAME);

/** Runs the query once; resolves to the parsed object, or null when PowerShell is blocked, fails or is too slow. */
function loadSystem({ timeoutMs = 60000 } = {}) {
  return new Promise((resolve) => {
    let done = false; let out = '';
    const finish = (v) => { if (!done) { done = true; clearTimeout(timer); resolve(v); } };
    let child;
    try {
      const encoded = Buffer.from(SYSTEM_SCRIPT, 'utf16le').toString('base64');
      child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded], { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
    } catch { return resolve(null); }
    const timer = setTimeout(() => { try { child.kill(); } catch { /* gone */ } finish(null); }, timeoutMs);
    child.stdout.on('data', (d) => { out += d.toString('utf8'); });
    child.on('error', () => finish(null));
    child.on('close', () => { try { finish(JSON.parse(out.replace(/^\uFEFF/, ''))); } catch { finish(null); } });
  });
}

/** Failure actions are a REG_BINARY: DWORD reset period, reboot message, command, count, offset; then {type, delay} pairs. Type 1 = restart. */
function restartConfigured(bytes) {
  if (!Array.isArray(bytes) || bytes.length < 20) return false;
  const u32 = (o) => ((bytes[o] | (bytes[o + 1] << 8) | (bytes[o + 2] << 16) | (bytes[o + 3] << 24)) >>> 0);
  const count = u32(12); const off = u32(16);
  for (let i = 0; i < count && off + i * 8 + 4 <= bytes.length; i++) if (u32(off + i * 8) === 1) return true;
  return false;
}
const mapState = (s) => String(s || '').trim().toUpperCase().replace(/\s+/g, '_');
const mapStart = (m) => ({ AUTO: 'AUTO_START', MANUAL: 'DEMAND_START', DISABLED: 'DISABLED', BOOT: 'BOOT_START', SYSTEM: 'SYSTEM_START' }[String(m || '').trim().toUpperCase()] || String(m || ''));
const unavailable = () => Object.assign(new Error('Windows information could not be collected (PowerShell was blocked or timed out)'), { code: 'SYS_UNAVAILABLE' });

// ---- real probes ------------------------------------------------------------------------------------------------------------------------
function realDeps({ paths, env = process.env }) {
  let sys = null; let loaded = false;
  const adminFallback = () => run('fsutil.exe', ['dirty', 'query', env.SystemDrive || 'C:']).status === 0;
  const bootMs = () => {
    const t = sys && sys.os && sys.os.lastBoot ? Date.parse(sys.os.lastBoot) : NaN;
    return Number.isFinite(t) ? t : Date.now() - os.uptime() * 1000;
  };
  const isAdminNow = () => (sys ? !!sys.isAdmin : adminFallback());
  return {
    platform: {
      now: () => Date.now(),
      sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
      windir: () => env.WINDIR || env.SystemRoot || 'C:\\Windows',
      isAdmin: () => adminFallback(),
      /** Collects the Windows facts once (asynchronously, so the "Checking…" window stays alive). */
      prepare: async () => { if (!loaded) { loaded = true; sys = await loadSystem(); } },
      systemOk: () => !!sys,
      bootTimeMs: bootMs,
      // One id per Windows start: the kernel's own boot time, not "now minus uptime" (which drifts after sleep).
      bootId: () => Math.round(bootMs() / 60000),
      machine() {
        const o = (sys && sys.os) || {};
        let free = null; try { const s = fs.statfsSync(env.SystemDrive ? `${env.SystemDrive}\\` : 'C:\\'); free = Math.round((s.bavail * s.bsize) / 1024 ** 3 * 10) / 10; } catch { /* optional */ }
        const other = ((sys && sys.otherPostgres) || []).map((s) => `${s.name} (${String(s.status).toLowerCase()})`);
        return {
          'Computer name': os.hostname(),
          Windows: `${o.caption || os.type()} ${o.version || os.release()} (build ${o.build || '?'})`,
          Architecture: os.arch(),
          Memory: `${(os.totalmem() / 1024 ** 3).toFixed(1)} GB`,
          'Free disk space (C:)': free === null ? 'unknown' : `${free} GB`,
          'Time zone / local time': `${Intl.DateTimeFormat().resolvedOptions().timeZone} / ${new Date().toString()}`,
          'Windows user': os.userInfo().username,
          'Other PostgreSQL on this PC (left untouched)': other.length ? other : sys ? 'none found' : 'could not be checked',
        };
      },
    },
    fs: {
      exists: (p) => { try { return fs.existsSync(p); } catch { return false; } },
      /** 'ok' | 'missing' | 'denied' (exists, but this Windows user may not look). */
      probe: (p) => { try { fs.statSync(p); return 'ok'; } catch (e) { return e && (e.code === 'EACCES' || e.code === 'EPERM') ? 'denied' : 'missing'; } },
      readJson: (p) => { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return null; } },
      readText: (p, maxBytes = 256 * 1024) => {
        try { const st = fs.statSync(p); const fd = fs.openSync(p, 'r'); try { const len = Math.min(st.size, maxBytes); const buf = Buffer.alloc(len); fs.readSync(fd, buf, 0, len, st.size - len); return buf.toString('utf8'); } finally { fs.closeSync(fd); } } catch { return null; }
      },
      /** .env as an object, or null when this Windows user may not read it (by design only administrators can). */
      readEnv: (p) => { try { return require('./secrets').readEnv(p); } catch (e) { return null; } },
      listDir: (p) => { try { return fs.readdirSync(p); } catch { return []; } },
      mtime: (p) => { try { return fs.statSync(p).mtimeMs; } catch { return 0; } },
      freeBytes: (p) => { try { const s = fs.statfsSync(p); return s.bavail * s.bsize; } catch { return null; } },
      /** Proves the folder is writable with a tiny file that is removed at once. Throws if it is not. */
      writeProbe: (dir) => { const f = path.join(dir, `.verify-write-test-${process.pid}-${Date.now()}.tmp`); fs.writeFileSync(f, 'ok'); fs.rmSync(f, { force: true }); },
    },
    sc: {
      query: () => {
        if (sys) return sys.service ? { state: mapState(sys.service.state) } : null;
        const r = run('sc.exe', ['query', SERVICE_NAME]); return r.status === 0 ? parseScQuery(r.stdout) : null;
      },
      qc: () => {
        if (sys) return sys.service ? { startType: mapStart(sys.service.startMode), account: sys.service.startName || '', binary: sys.service.pathName || '' } : null;
        const r = run('sc.exe', ['qc', SERVICE_NAME]); return r.status === 0 ? parseScQc(r.stdout) : null;
      },
      qfailure: () => {
        if (sys) return restartConfigured(sys.failureActions) ? 'RESTART' : '';
        const r = run('sc.exe', ['qfailure', SERVICE_NAME]); return r.status === 0 ? String(r.stdout) : null;
      },
    },
    task: {
      query: () => { if (!sys) throw unavailable(); return sys.task ? { state: sys.task.state } : (sys.isAdmin ? null : { denied: true }); },
      xml: () => { if (!sys) throw unavailable(); return sys.task ? sys.task.xml : null; },
    },
    firewall: {
      rule: () => { if (!sys) throw unavailable(); return sys.firewall ? sys.firewall : (sys.isAdmin ? null : { denied: true }); },
    },
    net: {
      listeners: (port) => {
        // A PC always listens on something (135, 445…): an EMPTY list means the cmdlet failed, not "nothing is listening".
        if (sys && sys.listeners.length) return sys.listeners.filter((l) => l.port === Number(port)).map((l) => ({ pid: l.pid, address: l.address }));
        return parseNetstat(run('netstat.exe', ['-ano']).stdout).filter((r) => r.state === 'LISTENING' && r.port === Number(port)).map((r) => ({ pid: r.pid, address: r.address }));
      },
      established: (pids) => {
        if (sys) return sys.established.filter((r) => pids.includes(r.pid)).map((r) => ({ pid: r.pid, remote: r.remote }));
        return parseNetstat(run('netstat.exe', ['-ano']).stdout).filter((r) => r.state === 'ESTABLISHED' && pids.includes(r.pid)).map((r) => ({ pid: r.pid, remote: r.remote }));
      },
    },
    proc: {
      /** Never "empty because it failed": it throws when the process list could not be read. */
      list: () => { if (!sys || !Array.isArray(sys.procs) || sys.procs.length < 5) throw unavailable(); return sys.procs.map((p) => ({ pid: p.pid, ppid: p.ppid, name: p.name, path: p.path || '', cmd: p.cmd || '', startedMs: p.started ? Date.parse(p.started) : 0 })); },
    },
    /** Application Error events for the BUNDLED postgres.exe (null when Windows could not be asked). Asynchronous: the window stays alive. */
    pgCrash: {
      recent: async (hours = 24) => { const q = await require('./pgDiagnostics').queryEventsAsync({ pgBin: paths.pgBin, hours }); return q ? q.crashes : null; },
    },
    http: {
      get: (port, p, { method = 'GET', timeout = 4000, host = '127.0.0.1' } = {}) => new Promise((resolve) => {
        let done = false; const finish = (v) => { if (!done) { done = true; resolve(v); } };
        const req = http.request({ host, port, path: p, method, timeout, headers: method === 'POST' ? { 'content-type': 'application/json', 'content-length': 2 } : {} }, (res) => {
          let body = ''; let big = false;
          res.on('data', (d) => { body += d; if (body.length > 65536) { big = true; res.destroy(); } });
          // A huge answer (some other program on the port) ends the probe with what was read: never a hang.
          res.on('close', () => finish({ status: res.statusCode, json: null, text: body.slice(0, 2000), truncated: big }));
          res.on('end', () => { let json = null; try { json = JSON.parse(body); } catch { /* not JSON */ } finish({ status: res.statusCode, json, text: body.slice(0, 2000) }); });
          res.on('error', () => finish({ status: res.statusCode, json: null, text: body.slice(0, 2000) }));
        });
        req.on('timeout', () => { req.destroy(); finish(null); });
        req.on('error', () => finish(null));
        if (method === 'POST') req.write('{}');
        req.end();
      }),
    },
    pg: {
      isReady: (port) => run(path.join(paths.pgBin, 'pg_isready.exe'), ['-h', '127.0.0.1', '-p', String(port), '-t', '3']).status === 0,
      toolVersion: (exe) => { const r = run(exe, ['--version'], { timeout: 10000 }); return { code: r.status === null ? -1 : r.status, out: String(r.stdout || r.error || '').trim() }; },
    },
    db: {
      /** Read-only query as the app role; the password stays in this process's environment only. */
      query: async (runtime, secrets, sql, { columns = 0 } = {}) => {
        const r = run(path.join(paths.pgBin, 'psql.exe'), ['-h', '127.0.0.1', '-p', String(runtime.pgPort), '-U', 'myshop_app', '-d', runtime.dbName || 'myshop_local', '-tAX', '-v', 'ON_ERROR_STOP=1', '-c', sql], { env: { ...process.env, PGPASSWORD: secrets.DB_APP_PASSWORD, PGOPTIONS: '-c default_transaction_read_only=on' } }); // secret-scan: allow (reads the password from memory; nothing is written)
        if (r.status !== 0) throw new Error(`database query failed (${String(r.stderr || r.error || '').trim().slice(0, 200)})`);
        return parsePsqlRows(r.stdout, columns);
      },
    },
  };
}

module.exports = { realDeps, loadSystem, restartConfigured, mapState, mapStart, parseScQuery, parseScQc, parseNetstat, parseSchtasksCsv, parsePsqlRows, SYSTEM_SCRIPT };
