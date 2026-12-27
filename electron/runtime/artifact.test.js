// Checks of the REAL built installer (release/simple-verify-<version>/), run only when it exists. These are the "version /
// package / metadata" tests of a release candidate: they read the artifact, they never install it.
//   node --test electron/runtime/artifact.test.js        (MYSHOP_ARTIFACT_DIR overrides the folder)
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const REPO = path.resolve(__dirname, '..', '..');
const VERSION = process.env.MYSHOP_ARTIFACT_VERSION || '1.2.14-uat';
const DIR = process.env.MYSHOP_ARTIFACT_DIR || path.join(REPO, 'release', `simple-verify-${VERSION}`);
const EXE = path.join(DIR, `MyShop-POS-Setup-${VERSION}.exe`);
const UNPACKED = path.join(DIR, 'win-unpacked');
const skip = fs.existsSync(EXE) ? false : `no built installer at ${EXE} (build it first)`;

function sevenZip() {
  for (const p of [path.join(REPO, 'node_modules', '7zip-bin', 'win', 'x64', '7za.exe'), path.join(process.env.LOCALAPPDATA || '', 'electron-builder', 'Cache', '7zip@1.0.0')]) { if (fs.existsSync(p) && fs.statSync(p).isFile()) return p; }
  return null;
}
const z = sevenZip();
const list = (file, args = []) => { const r = spawnSync(z, ['l', '-slt', ...args, file], { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 }); return { status: r.status, out: String(r.stdout || '') }; };

test('the installer has the distinct name, a plausible size and a recorded SHA-256', { skip }, () => {
  assert.equal(path.basename(EXE), `MyShop-POS-Setup-${VERSION}.exe`);
  const size = fs.statSync(EXE).size;
  assert.ok(size > 100 * 1024 * 1024 && size < 250 * 1024 * 1024, `size ${size}`);
  const sha = crypto.createHash('sha256').update(fs.readFileSync(EXE)).digest('hex');
  assert.match(sha, /^[0-9a-f]{64}$/);
  const OLD = { '1.2.2': 'ed2d0af3912694c3c57f1a0a66bae1fd0faff1eecc25ffe5849ada588fe6d5a5', '1.2.3-uat': 'fd911d7035016f5215af3ba8a344e2519f62f41f6d10196711817e61daede2f1', '1.2.4-uat': 'a6e4bdc6f293267a8beb05e67bcc2aeae7529ff880482e3e92b2bc274d0681ec', '1.2.5-uat': '38d2d28c167f1f4cbf31234c7e101915bbe700199fb2e9f654bacc4a831ce027', '1.2.6-uat': '8dbaca4afea42920fe7a354949de493e00b82b4475f1741f3f3803180276d682', '1.2.7-uat': '1f833eafe094b120d6a67bdcc9c5392708621538d728b6b986a883a019513691', '1.2.8-uat': '347f0c6a21bc2e69af530009e125c312ee7e62929a823d177e10711ef86bb11f', '1.2.9-uat': '8ff02f210461e7d9afe88b7ecc135f5f2e81bb8ed1a7d302b74b95481417448b', '1.2.10-uat': '0c12d41d8a0361b0b25260b4af0461f67100043f48d8e111d8f80789cd152519', '1.2.11-uat': '65ac05ec6e53e906cc74c83f9f7c5879eaba2b7a7e1b769b601a0d0e2b5b7023', '1.2.12-uat': 'a8bd87c0fef090e7a574c90852eef9077f0f815e81c0d3539cef6929e24aec31', '1.2.13-uat': '186afb70a3c9ea9db395738df90bb4d214a6d8b5f815f75b2613cf4e6344af27' };
  assert.ok(!Object.values(OLD).includes(sha), 'it is a different file from the 1.2.2 and 1.2.3-uat installers');
});

test('the packaged app says the candidate version and is the Standalone product', { skip: skip || !fs.existsSync(path.join(UNPACKED, 'resources', 'app.asar')) && 'no win-unpacked' }, () => {
  const asar = require(path.join(REPO, 'node_modules', '@electron', 'asar'));
  const pkg = JSON.parse(asar.extractFile(path.join(UNPACKED, 'resources', 'app.asar'), 'package.json').toString('utf8'));
  assert.equal(pkg.version, VERSION); assert.equal(pkg.myshopProduct, 'standalone');
  const files = asar.listPackage(path.join(UNPACKED, 'resources', 'app.asar')).map((f) => f.replace(/\\/g, '/'));
  for (const f of ['/electron/runtime/verify.js', '/electron/runtime/verifyCli.js', '/electron/runtime/verifyDeps.js', '/electron/runtime/verifyReport.js', '/electron/runtime/preflight.js', '/electron/runtime/elevate.js', '/electron/runtime/printJob.js', '/electron/runtime/watchdog.js', '/electron/runtime/pgDiagnostics.js', '/electron/runtime/acl.js', '/electron/main.js']) assert.ok(files.includes(f), f);
  assert.ok(!files.some((f) => /\/fixtures\//.test(f) || /\.test\.js$/.test(f)), 'no tests or fixtures inside the app');
});

test('the packaged runtime is complete: bundled Node, PostgreSQL tools, the server, the screens, every shipped migration', { skip: skip || !fs.existsSync(UNPACKED) && 'no win-unpacked' }, () => {
  const res = path.join(UNPACKED, 'resources');
  for (const f of ['node/node.exe', 'pgsql/bin/initdb.exe', 'pgsql/bin/pg_ctl.exe', 'pgsql/bin/postgres.exe', 'pgsql/bin/psql.exe', 'pgsql/bin/pg_dump.exe', 'pgsql/bin/pg_restore.exe', 'pgsql/bin/pg_isready.exe', 'server/dist/api/index.js', 'client/dist/index.html', 'RUNTIME-MANIFEST.json', 'server/migrations/001-consolidated-schema.sql', 'server/migrations/111-opening-cash.sql', 'server/migrations/112-migration-packages.sql', 'server/migrations/113-full-shop-restore.sql', 'server/dist/services/backup/full/fullBackupService.js', 'server/dist/services/backup/full/restoreActivate.js', 'server/dist/services/backup/full/data/ownership.json', 'server/dist/services/dataEpoch.js', 'server/dist/services/dashboardOverviewCache.js', 'server/dist/services/inventorySkuListCache.js', 'server/dist/services/migration/migrationPost.js', 'server/dist/services/backup/pictures.js', 'server/dist/services/migration/batchNormalize.js']) assert.ok(fs.existsSync(path.join(res, f)), f);
  assert.ok(fs.existsSync(path.join(UNPACKED, 'MyShop POS.exe')));
  const man = JSON.parse(fs.readFileSync(path.join(res, 'RUNTIME-MANIFEST.json'), 'utf8'));
  assert.equal(man.pgsql.sha256, 'fbe23da234ee31547bf8a36d29dfd81e82b849df2d2b78d2eecb43d360252f8c'); assert.equal(man.node.sha256, '158f7685b44de51f6c0df1d153526cbcd3e1bc739a8dfc607721cef75de9e541');
  assert.ok(!fs.existsSync(path.join(res, 'server', '.env')) && !fs.existsSync(path.join(res, '.env')), 'no .env in the package');
});

// NSIS compresses its script header, and the 7-Zip that ships with electron-builder cannot open it, so the compiled script is not
// readable from the .exe. What IS provable from the artifact folder: electron-builder records the exact script it compiled
// (builder-debug.yml), and that script must include THIS repository's build/installer.nsh, which in turn must contain the
// fatal-provisioning logic. The behaviour of that logic is proven by installer.test.js (real compiled installers, run with /S).
test('the NSIS script that built the installer includes this repository\'s installer.nsh with the fatal provisioning logic', { skip: skip || !fs.existsSync(path.join(DIR, 'builder-debug.yml')) && 'no builder-debug.yml' }, () => {
  const dbg = fs.readFileSync(path.join(DIR, 'builder-debug.yml'), 'utf8');
  const inc = dbg.split(/\r?\n/).filter((l) => /!include\s+"[^"]*[\\/]installer\.nsh"/.test(l));
  assert.equal(inc.length, 1, 'exactly one installer.nsh is included');
  const built = inc[0].match(/"([^"]+)"/)[1];
  assert.equal(path.resolve(built).toLowerCase(), path.join(REPO, 'build', 'installer.nsh').toLowerCase(), 'it is the installer.nsh of the repository the build ran in');
  const nsh = fs.readFileSync(path.join(REPO, 'build', 'installer.nsh'), 'utf8') + fs.readFileSync(path.join(REPO, 'build', 'provision-step.nsh'), 'utf8');
  for (const needle of ['--provision', '--verify --install-check', 'Verify MyShop Installation.lnk', 'Verify MyShop Installation (before restart).lnk', 'installer.log', 'could not finish setting up', 'install-verify', 'SetErrorLevel 2', 'customUnInstallCheck']) {
    assert.ok(nsh.includes(needle), `installer scripts mention: ${needle}`);
  }
  assert.ok(fs.existsSync(`${EXE}.blockmap`), 'the blockmap (differential-update metadata) was produced');
});

test('the installer ships the PINNED Microsoft Visual C++ Redistributable (unmodified, signed) and NO loose runtime DLL anywhere', { skip: skip || !fs.existsSync(UNPACKED) && 'no win-unpacked' }, () => {
  const pin = JSON.parse(fs.readFileSync(path.join(REPO, 'electron', 'runtime', 'prereq.pin.json'), 'utf8')).vcRedist;
  const pkg = path.join(UNPACKED, 'resources', 'prereq', pin.fileName);
  assert.ok(fs.existsSync(pkg), 'resources/prereq/' + pin.fileName);
  assert.equal(fs.statSync(pkg).size, pin.sizeBytes);
  assert.equal(crypto.createHash('sha256').update(fs.readFileSync(pkg)).digest('hex'), pin.sha256, 'exactly the pinned artifact');
  const sig = spawnSync('powershell.exe', ['-NoProfile', '-Command', "$s = Get-AuthenticodeSignature '" + pkg.replace(/'/g, "''") + "'; $v = (Get-Item '" + pkg.replace(/'/g, "''") + "').VersionInfo; '' + $s.Status + '|' + $s.SignerCertificate.Subject + '|' + $v.FileVersion"], { encoding: 'utf8' });
  const [status, signer, version] = sig.stdout.trim().split('|');
  assert.equal(status, 'Valid'); assert.match(signer, /Microsoft Corporation/); assert.equal(version, pin.version);
  const man = JSON.parse(fs.readFileSync(path.join(UNPACKED, 'resources', 'prereq', 'PREREQ-MANIFEST.json'), 'utf8'));
  assert.equal(man.vcRedist.sha256, pin.sha256);
  const loose = []; const walk = (d) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, e.name); if (e.isDirectory()) walk(p); else if (/^(vcruntime140(_1)?|msvcp140(_\d)?|concrt140|vcomp140)\.dll$/i.test(e.name)) loose.push(p); } };
  walk(UNPACKED);
  assert.deepEqual(loose, [], 'no loose VC++ runtime DLL is shipped: the official package installs them');
});
