// RELEASE GUARD — "MyShop Standalone must work completely offline" (physical UAT 1.2.6-uat: with Wi-Fi off the Dashboard, stock list, purchases, khata
// ... showed nothing and imported items did not appear). Run before any release candidate is built:  npm run test:offline
//
// What it does (real server, real database, real client bundle, real browser; a private data folder; nothing of any installed MyShop is touched):
//   1. starts the Standalone API with an outbound trap (records every non-loopback socket / DNS lookup / fetch the SERVER attempts);
//   2. opens the main screens with the Internet "up", then again with it "down" (navigator.onLine=false + every non-loopback request fails);
//   3. asserts: the screens ask the local API for exactly the same things offline as online, no screen shows an offline/saved-figures notice, the browser
//      attempted NO request to any public host in either state, the server attempted none, and an Excel import done while disconnected succeeds and
//      its items are visible offline.
// Needs: Microsoft Edge (or Chrome), the bundled runtime (build/runtime or MYSHOP_GUARD_RESOURCES = packaged resources), server/dist, client/dist
// (npm run build:standalone). Skips LOUDLY when one of them is missing - a skipped guard is not a pass.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createRequire } = require('module');
const lib = require('./lib.cjs');

const edge = lib.findEdge();
const { missing } = lib.layout();
const skip = !edge ? 'no Edge/Chrome found (set MYSHOP_EDGE)' : missing.length ? `runtime not built: ${missing.join(', ')}` : false;
if (skip) console.warn(`\n!!! OFFLINE GUARD SKIPPED: ${skip}\n`);

const GROUPS = [['/', '/pos', '/inventory', '/procurement'], ['/khata', '/accounting', '/settings/data', '/settings/backup']];
const OFFLINE_NOTICES = /showing saved figures|Offline —|No Internet|no internet connection|connect to the internet/i;

function makeItems(prefix) {
  const XLSX = createRequire(path.join(lib.REPO, 'client', 'package.json'))('xlsx');
  const H = ['Name', 'SKU', 'Barcode', 'Category', 'Subcategory', 'Unit', 'Cost Price', 'Retail Price', 'Tax Rate (%)', 'Reorder Point'];
  const ws = XLSX.utils.aoa_to_sheet([H, [`${prefix} Tea`, `${prefix}-001`, '', 'Grocery', '', 'pcs', 10, 25, 0, 10], [`${prefix} Rice`, `${prefix}-002`, '', 'Grocery', '', 'kg', 150, 190, 0, 5]]);
  const wb = XLSX.utils.book_new(); XLSX.utils.book_append_sheet(wb, ws, 'SKUs');
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'myshop-guard-files-')), `items-${prefix}.xlsx`);
  XLSX.writeFile(wb, file, { bookType: 'xlsx' });
  return file;
}

test('Standalone works with the Internet down: same local API calls, no offline notices, nothing public contacted, import works', { skip, timeout: 1_500_000 }, async (t) => {
  const env = await lib.startEnv();
  t.after(() => lib.stopEnvSync(env));
  const online = {}; const offline = {};
  for (const g of GROUPS) {
    const on = await lib.runSession({ env, phase: 'online', routes: g });
    const off = await lib.runSession({ env, phase: 'offline', routes: g });
    for (const r of on.rows) online[r.route] = r;
    for (const r of off.rows) offline[r.route] = r;
  }

  await t.test('every screen asks the local API for the same things offline as online (nothing is skipped because Wi-Fi is off)', () => {
    const problems = [];
    for (const route of Object.keys(online)) {
      const on = online[route]; const off = offline[route];
      assert.equal(off.navigatorOnLine, false, `${route}: the disconnect really was simulated`);
      const offSet = new Set(off.apiUrls);
      const skipped = on.apiUrls.filter((u) => !offSet.has(u));
      if (skipped.length) problems.push(`${route}: skipped offline -> ${skipped.join(', ')}`);
      if (off.apiBad.length) problems.push(`${route}: failed offline -> ${off.apiBad.join(', ')}`);
    }
    assert.deepEqual(problems, [], problems.join('\n'));
  });

  await t.test('no screen shows an offline / saved-figures / "no Internet" notice, and nothing throws', () => {
    for (const [route, off] of Object.entries(offline)) {
      assert.ok(!OFFLINE_NOTICES.test(off.text), `${route} shows an offline notice: ${(off.text.match(OFFLINE_NOTICES) || [])[0]}`);
      assert.deepEqual(off.exceptions, [], `${route} threw: ${off.exceptions.join(' | ')}`);
      assert.ok(off.text.length > 200, `${route} rendered`);
    }
  });

  await t.test('the browser attempted NO request to any public host, with the Internet up or down (zero mandatory external dependencies)', () => {
    const external = [];
    for (const r of [...Object.values(online), ...Object.values(offline)]) for (const e of r.external) external.push(`${r.route}: ${e.url} (${e.type}${e.blocked ? ', blocked' : ''})`);
    assert.deepEqual(external, [], external.join('\n'));
  });

  await t.test('an Excel import done while disconnected succeeds, and the imported items are visible offline', async () => {
    const a = await lib.runSession({ env, phase: 'offline', routes: [], importFile: makeItems('GUARD') });
    assert.ok(a.imported && /Imported 2 row\(s\)\./.test(a.imported.text), JSON.stringify(a.imported));
    assert.equal(a.imported.onLine, false);
    const b = await lib.runSession({ env, phase: 'offline', routes: ['/inventory'] });
    assert.match(b.rows[0].text, /GUARD Tea/, 'the imported item is listed in Inventory while still disconnected');
    assert.deepEqual(b.externalAll, []);
  });

  await t.test('the SERVER attempted no connection to any public host during all of it (the outbound trap saw only loopback)', () => {
    const log = fs.existsSync(env.outboundLog) ? fs.readFileSync(env.outboundLog, 'utf8').split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l)) : [];
    assert.deepEqual(log.map((x) => `${x.kind} ${x.host}`), [], log.map((x) => `${x.kind} ${x.host} <- ${x.from}`).join('\n'));
  });
});
