// verifyDeps.js: the real probes. Translated Windows output, non-ASCII text, failure-actions decoding, a real read-only run of
// the single Windows query, and HTTP probes that must never hang (found by the independent QA review).
// Run: node --test electron/runtime/verifyDeps.test.js
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const { spawnSync } = require('child_process');
const D = require('./verifyDeps');

const win = process.platform === 'win32';

test('sc query: the state keyword is read even when the label is translated (German/French/Spanish/Turkish)', () => {
  for (const line of ['        STATE              : 4  RUNNING ', '        ZUSTAND            : 4  RUNNING', '        ÉTAT               : 4  RUNNING', '        ESTADO             : 4  RUNNING', '        DURUM              : 1  STOPPED']) {
    assert.ok(D.parseScQuery(line), line);
  }
  assert.equal(D.parseScQuery('        ZUSTAND            : 4  RUNNING').state, 'RUNNING');
  assert.equal(D.parseScQuery('        DURUM              : 1  STOPPED').state, 'STOPPED');
  assert.equal(D.parseScQuery('nothing useful'), null);
});

test('sc qc: values are read by shape, not by (translatable) label', () => {
  const de = `[SC] QueryServiceConfig ERFOLG\r\n\r\nDIENSTNAME: MyShopPostgres\r\n        TYP                : 10  WIN32_OWN_PROCESS\r\n        STARTTYP           : 2   AUTO_START\r\n        FEHLERSTEUERUNG    : 1   NORMAL\r\n        BINÄRPFADNAME      : "C:\\Program Files\\MyShop POS\\resources\\pgsql\\bin\\pg_ctl.exe" runservice -N "MyShopPostgres" -D "C:\\ProgramData\\MyShop\\pgdata" -w\r\n        DIENSTSTARTNAME    : NT AUTHORITY\\NetworkService\r\n`;
  const q = D.parseScQc(de);
  assert.match(q.startType, /AUTO_START/); assert.match(q.account, /NetworkService/); assert.match(q.binary, /pg_ctl\.exe" runservice/);
});

test('netstat: a translated state word does not hide a listener (an all-zero foreign address is a listener)', () => {
  const de = `  Proto  Lokale Adresse         Remoteadresse          Status           PID\r\n  TCP    127.0.0.1:3001         0.0.0.0:0              ABHÖREN         3276\r\n  TCP    [::1]:5433             [::]:0                 ABHÖREN         8052\r\n  TCP    127.0.0.1:50673        127.0.0.1:5433         HERGESTELLT     3276\r\n`;
  const fr = `  TCP    127.0.0.1:3001         0.0.0.0:0              ÉCOUTE          3276\r\n`;
  const es = `  TCP    127.0.0.1:3001         0.0.0.0:0              ESCUCHANDO      3276\r\n`;
  for (const text of [de, fr, es]) {
    const l = D.parseNetstat(text).filter((r) => r.state === 'LISTENING' && r.port === 3001);
    assert.equal(l.length, 1, text); assert.equal(l[0].pid, 3276);
  }
  const rows = D.parseNetstat(de);
  assert.equal(rows.find((r) => r.port === 5433 && r.state === 'LISTENING').address, '::1');
  assert.ok(!rows.some((r) => r.port === 50673 && r.state === 'LISTENING'), 'an established connection is not a listener');
});

test('failure actions: decodes the registry value (reset, reboot msg, command, count, offset, then {type, delay}); type 1 = restart', () => {
  const dwords = [86400, 0, 0, 3, 20, 1, 5000, 1, 10000, 1, 30000]; // sc failure reset= 86400 actions= restart/5000/restart/10000/restart/30000
  const bytes = []; for (const d of dwords) bytes.push(d & 255, (d >> 8) & 255, (d >> 16) & 255, (d >>> 24) & 255);
  assert.equal(bytes.length, 44, 'the same 44 bytes the real MyShopPostgres service has on this PC');
  assert.equal(D.restartConfigured(bytes), true);
  const none = [86400, 0, 0, 3, 20, 0, 0, 0, 0, 0, 0]; const nb = []; for (const d of none) nb.push(d & 255, (d >> 8) & 255, (d >> 16) & 255, (d >>> 24) & 255);
  assert.equal(D.restartConfigured(nb), false); assert.equal(D.restartConfigured(null), false); assert.equal(D.restartConfigured([1, 2]), false);
});

test('CIM values map to the names the verifier expects (locale-neutral enums)', () => {
  assert.equal(D.mapState('Running'), 'RUNNING'); assert.equal(D.mapState('Start Pending'), 'START_PENDING');
  assert.equal(D.mapStart('Auto'), 'AUTO_START'); assert.equal(D.mapStart('Manual'), 'DEMAND_START'); assert.equal(D.mapStart('Disabled'), 'DISABLED');
});

test('PowerShell output with the UTF-8 prefix keeps accents intact (the old text probes lost them in the console code page)', { skip: !win }, () => {
  const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', "[Console]::OutputEncoding=[System.Text.UTF8Encoding]::new($false); [Console]::Out.Write('Tienda ' + [char]0xD1 + 'and' + [char]0xFA + ' D:\\' + [char]0xFC + 'kkan')"], { encoding: 'utf8' });
  assert.equal(r.stdout, 'Tienda Ñandú D:\\ükkan');
  assert.match(D.SYSTEM_SCRIPT, /OutputEncoding = \[System\.Text\.UTF8Encoding\]::new\(\$false\)/, 'the real query sets it');
});

test('the single Windows query runs for real (read-only) and returns every part the checks use', { skip: !win, timeout: 120000 }, async () => {
  const s = await D.loadSystem();
  assert.ok(s, 'PowerShell answered');
  for (const k of ['isAdmin', 'service', 'listeners', 'established', 'procs', 'os', 'otherPostgres']) assert.ok(k in s, k);
  assert.ok(Array.isArray(s.listeners) && Array.isArray(s.procs) && s.procs.length > 20);
  assert.ok(s.listeners.every((l) => Number.isInteger(l.port) && Number.isInteger(l.pid) && typeof l.address === 'string'));
  assert.ok(s.procs.every((p) => Number.isInteger(p.pid) && typeof p.name === 'string'));
  assert.ok(Date.parse(s.os.lastBoot) > 0, 'the kernel boot time, used as the restart id');
});

test('realDeps: probes read the cached query; without it the process list says "unavailable" instead of "empty"', { skip: !win, timeout: 120000 }, async () => {
  const deps = D.realDeps({ paths: { pgBin: 'C:\\none' } });
  assert.throws(() => deps.proc.list(), (e) => e.code === 'SYS_UNAVAILABLE');
  assert.throws(() => deps.task.query(), (e) => e.code === 'SYS_UNAVAILABLE');
  assert.equal(deps.platform.systemOk(), false);
  await deps.platform.prepare();
  assert.equal(deps.platform.systemOk(), true);
  assert.ok(deps.proc.list().length > 20);
  assert.ok(Number.isInteger(deps.platform.bootId()) && deps.platform.bootId() > 0);
  assert.equal(deps.platform.bootId(), deps.platform.bootId(), 'stable within a boot');
});

// ---- the HTTP probe must always come back ------------------------------------------------------------------------------------------
function serve(handler) { return new Promise((resolve) => { const s = http.createServer(handler); s.listen(0, '127.0.0.1', () => resolve({ server: s, port: s.address().port })); }); }

test('HTTP probe: an answer larger than 64 KB (some other program on the port) resolves instead of hanging', async () => {
  const { server, port } = await serve((req, res) => { res.writeHead(200, { 'content-type': 'text/plain' }); res.write('x'.repeat(200000)); res.end('done'); });
  try {
    const deps = D.realDeps({ paths: { pgBin: '' } });
    const r = await Promise.race([deps.http.get(port, '/api/health', { timeout: 3000 }), new Promise((res) => setTimeout(() => res('HUNG'), 8000))]);
    assert.notEqual(r, 'HUNG'); assert.ok(r && r.status === 200); assert.equal(r.json, null);
  } finally { server.close(); }
});
test('HTTP probe: a program that accepts and never answers times out with null; a closed port gives null', async () => {
  const { server, port } = await serve(() => { /* never answers */ });
  try {
    const deps = D.realDeps({ paths: { pgBin: '' } });
    assert.equal(await deps.http.get(port, '/api/health', { timeout: 500 }), null);
  } finally { server.closeAllConnections && server.closeAllConnections(); server.close(); }
  const free = await serve(() => {}); const closedPort = free.port; free.server.close();
  assert.equal(await D.realDeps({ paths: { pgBin: '' } }).http.get(closedPort, '/', { timeout: 500 }), null);
});
test('HTTP probe: a connection reset in the middle of an answer resolves', async () => {
  const { server, port } = await serve((req, res) => { res.writeHead(200); res.write('partial'); setTimeout(() => req.socket.destroy(), 50); });
  try {
    const r = await Promise.race([D.realDeps({ paths: { pgBin: '' } }).http.get(port, '/api/health', { timeout: 3000 }), new Promise((res) => setTimeout(() => res('HUNG'), 8000))]);
    assert.notEqual(r, 'HUNG');
  } finally { server.closeAllConnections && server.closeAllConnections(); server.close(); }
});
