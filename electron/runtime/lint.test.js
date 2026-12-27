// The static gate behind "ReferenceError: pg is not defined" (1.2.5-uat). Run: node --test electron/runtime/lint.test.js
//  - the current electron code has no undefined names (this is also `npm run lint:electron`, part of the packaging chain);
//  - the EXACT provision.js that shipped in 1.2.5-uat (fixtures/provision-1.2.5-undefined-pg.js.txt) fails that same check.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { pathToFileURL } = require('url');

const REPO = path.resolve(__dirname, '..', '..');
const load = () => import(pathToFileURL(path.join(REPO, 'scripts', 'lint-electron.mjs')).href);

async function eslintOrSkip(t) {
  const m = await load();
  if (!m.findEslint()) { t.skip('ESLint not found (install mobile/ dependencies or set ESLINT_DIR); npm run lint:electron fails the packaging chain in that case'); return null; }
  return m;
}

test('lint: the electron code has no undefined names', async (t) => {
  const m = await eslintOrSkip(t); if (!m) return;
  const { results } = await m.lintElectron();
  const problems = results.flatMap((r) => r.messages.filter((x) => x.severity === 2).map((x) => `${path.relative(REPO, r.filePath)}:${x.line} ${x.message}`));
  assert.deepEqual(problems, []);
  assert.ok(results.length >= 30, `the check really looked at the code (${results.length} files)`);
});

test('lint: the exact 1.2.5-uat provision.js FAILS the check with "pg is not defined" in ensureFirewallRule', async (t) => {
  const m = await eslintOrSkip(t); if (!m) return;
  const { eslint } = await m.lintElectron();
  const old = fs.readFileSync(path.join(__dirname, 'fixtures', 'provision-1.2.5-undefined-pg.js.txt'), 'utf8');
  assert.match(old, /const realPg = require\('\.\/postgres'\)/, 'the fixture is the 1.2.5 code (module-level pg renamed to realPg)');
  const [res] = await eslint.lintText(old, { filePath: path.join(REPO, 'electron', 'runtime', 'provision.js') });
  const undef = res.messages.filter((x) => x.ruleId === 'no-undef' && /'pg' is not defined/.test(x.message));
  assert.equal(undef.length, 1, JSON.stringify(res.messages.map((x) => `${x.line}:${x.message}`)));
  const line = old.split(/\r?\n/)[undef[0].line - 1];
  assert.match(line, /pg\.run\('netsh\.exe'/, 'the reported line is the firewall helper');
  assert.ok(res.errorCount >= 1);
});

test('lint: other undefined names are caught too (a renamed import, a typo), and defined ones are not reported', async (t) => {
  const m = await eslintOrSkip(t); if (!m) return;
  const { eslint } = await m.lintElectron();
  const bad = "const realFs = require('fs');\nfunction f() { return fs.readFileSync('x'); }\nmodule.exports = { f };\n";
  const good = "const fs = require('fs');\nfunction f() { return fs.readFileSync('x') + process.platform + Buffer.from('a'); }\nmodule.exports = { f };\n";
  const file = path.join(REPO, 'electron', 'runtime', 'x.js');
  assert.equal((await eslint.lintText(bad, { filePath: file }))[0].errorCount, 1);
  assert.equal((await eslint.lintText(good, { filePath: file }))[0].errorCount, 0);
});

test('packaging chain: the standalone build scripts run lint:electron first', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(REPO, 'package.json'), 'utf8'));
  assert.ok(pkg.scripts['lint:electron'], 'script exists');
  for (const name of ['dist:win:standalone', 'pack:standalone']) {
    assert.match(pkg.scripts[name], /^npm run lint:electron && /, `${name} runs the lint before anything is built or packaged`);
  }
});
