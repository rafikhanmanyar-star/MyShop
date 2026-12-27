// elevate.js: a declined / impossible elevation must read as 1223, never as success (QA finding: `exit $null` was 0).
// Run: node --test electron/runtime/elevate.test.js
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('child_process');
const { elevateScript, runElevated, DECLINED } = require('./elevate');

const hasPowerShell = process.platform === 'win32';

test('the script is valid PowerShell, quotes spaces and apostrophes, and maps every failure to 1223', () => {
  const s = elevateScript("C:\\Program Files\\MyShop POS\\MyShop POS.exe", ['--verify', '--out', "C:\\Users\\O'Neil\\Documents\\MyShop Diagnostics", '--elevated']);
  assert.match(s, /try \{ \$p = Start-Process/); assert.match(s, /-ErrorAction Stop/); assert.match(s, /catch \{ exit 1223 \}/);
  assert.match(s, /if \(\$null -eq \$p\) \{ exit 1223 \}/);
  assert.match(s, /'"C:\\Users\\O''Neil\\Documents\\MyShop Diagnostics"'/, 'a path with a space is wrapped in quotes and an apostrophe is doubled');
  assert.ok(!/exit \$p\.ExitCode$/.test(s.replace(/; if.*$/, '')) || /-ErrorAction Stop/.test(s));
  if (!hasPowerShell) return;
  const parse = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `$e=$null;$t=$null;[void][System.Management.Automation.Language.Parser]::ParseInput(@'\n${s}\n'@,[ref]$t,[ref]$e); exit $e.Count`], { encoding: 'utf8' });
  assert.equal(parse.status, 0, 'no PowerShell syntax errors');
});

test('a program that cannot be started elevated (the same path a declined prompt takes) exits 1223, not 0', { skip: !hasPowerShell }, async () => {
  // Start-Process on a missing file fails before any prompt: a safe stand-in for "the person clicked No".
  const direct = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', elevateScript('C:\\no\\such\\folder\\missing.exe', ['--verify'])], { encoding: 'utf8', timeout: 60000 });
  assert.equal(direct.status, DECLINED);
  assert.equal(await runElevated('C:\\no\\such\\folder\\missing.exe', ['--verify']), DECLINED);
});

test('the OLD pattern would have reported success: documents why the guard exists', { skip: !hasPowerShell }, () => {
  const old = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', "$p = Start-Process -FilePath 'C:\\no\\such\\missing.exe' -Verb RunAs -Wait -PassThru; exit $p.ExitCode"], { encoding: 'utf8', timeout: 60000 });
  assert.equal(old.status, 0, 'previous behaviour: a failed start exited 0');
});
