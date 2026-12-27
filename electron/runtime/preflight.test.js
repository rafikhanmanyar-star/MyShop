// preflight.js: a bundled program that cannot start is reported in plain words BEFORE provisioning creates anything.
// Run: node --test electron/runtime/preflight.test.js
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { preflightTools, explainExit, STATUS_DLL_NOT_FOUND } = require('./preflight');
const { provision } = require('./provision');

const paths = { nodeExe: 'C:\\app\\node.exe', pgBin: 'C:\\app\\pgsql\\bin' };
const ok = () => ({ status: 0 });

test('all bundled programs start: returns the list and logs one line', () => {
  const lines = [];
  const seen = [];
  const checked = preflightTools(paths, { log: (l) => lines.push(l), run: (exe, args) => { seen.push([exe, args.join(' ')]); return ok(); } });
  assert.equal(checked.length, 5);
  assert.ok(seen.every(([, a]) => a === '--version'), 'programs are only asked for their version');
  assert.match(lines.join('\n'), /start normally \(5 checked\)/);
});

test('0xC0000135 (a library could not be loaded) -> a GENERAL message: the exit code alone never names a DLL or a product (1.2.8 wording)', () => {
  assert.throws(
    () => preflightTools(paths, { run: (exe) => (/initdb/.test(exe) ? { status: STATUS_DLL_NOT_FOUND } : ok()) }),
    (e) => /initdb/.test(e.message) && /a required Windows runtime could not be loaded \(error 0xC0000135\)/.test(e.message) && !/vcruntime|Visual C\+\+|Redistributable/i.test(e.message),
  );
});

test('a program that cannot be launched at all (blocked / missing) is reported without Windows jargon', () => {
  assert.throws(() => preflightTools(paths, { run: () => ({ status: null, error: Object.assign(new Error('spawn UNKNOWN'), { code: 'UNKNOWN' }) }) }), /could not be started \(Windows blocked it or it is missing\)/);
  assert.match(explainExit('x', 1), /exit code 1/);
  assert.match(explainExit('x', 3221225595), /64-bit/);
});

test('provision stops at the preflight, before secrets, cluster or service exist, and says why', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'myshop-prov-'));
  const p = {
    dataRoot: root, pgdata: path.join(root, 'pgdata'), config: path.join(root, 'config'), backups: path.join(root, 'backups'), logs: path.join(root, 'logs'), uploads: path.join(root, 'uploads'),
    runtimeJson: path.join(root, 'config', 'runtime.json'), envFile: path.join(root, 'config', '.env'),
    nodeExe: path.join(root, 'missing', 'node.exe'), pgBin: path.join(root, 'missing', 'pgsql', 'bin'),
  };
  const lines = [];
  await assert.rejects(provision(p, { userMode: true, appVersion: '0.0.0', log: (l) => lines.push(l) }), /could not be started/);
  assert.ok(!fs.existsSync(p.envFile), 'no secrets were written');
  assert.ok(!fs.existsSync(p.runtimeJson), 'no runtime.json was written');
  assert.ok(!fs.existsSync(path.join(p.pgdata, 'PG_VERSION')), 'no database cluster was created');
  assert.match(lines.join('\n'), /\[preflight\]/);
});
