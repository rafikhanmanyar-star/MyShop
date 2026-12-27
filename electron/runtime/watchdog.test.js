// watchdog.js: a command-line run always ends. Run: node --test electron/runtime/watchdog.test.js
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { watchdogMs, startWatchdog } = require('./watchdog');

test('limits: install-time check 5 min, interactive verify 10 min, everything else 20 min', () => {
  assert.equal(watchdogMs(['--verify', '--install-check']), 5 * 60 * 1000);
  assert.equal(watchdogMs(['--verify', '--open']), 10 * 60 * 1000);
  assert.equal(watchdogMs(['--provision']), 20 * 60 * 1000);
  assert.equal(watchdogMs(['--backup-now', '--reason=pre-upgrade']), 20 * 60 * 1000);
});
test('a hung command is logged and exits non-zero when the limit passes (real timer)', async () => {
  const exits = []; const lines = [];
  startWatchdog({ ms: 40, log: (l) => lines.push(l), exit: (c) => exits.push(c) });
  await new Promise((r) => setTimeout(r, 150));
  assert.deepEqual(exits, [1]); assert.match(lines.join(''), /took longer than \d+ minute/);
});
test('a command that finishes in time stops the watchdog: it never fires', async () => {
  const exits = [];
  const stop = startWatchdog({ ms: 40, exit: (c) => exits.push(c) });
  stop();
  await new Promise((r) => setTimeout(r, 120));
  assert.deepEqual(exits, []);
});
test('a failing logger cannot stop the exit', async () => {
  const exits = [];
  startWatchdog({ ms: 20, log: () => { throw new Error('disk full'); }, exit: (c) => exits.push(c) });
  await new Promise((r) => setTimeout(r, 100));
  assert.deepEqual(exits, [1]);
});
