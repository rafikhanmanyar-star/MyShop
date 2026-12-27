// WP-03 build-time only: the pinned runtime the standalone installer ships (brief §3, AD-4).
//   node scripts/fetch-runtime.mjs            download (once, cached), verify SHA-256, extract, trim
//   node scripts/fetch-runtime.mjs --verify   re-verify the cached archives and the extracted runtime
// Output: build/runtime/node (node.exe …) and build/runtime/pgsql (bin, lib, share), plus build/runtime/RUNTIME-MANIFEST.json.
// Sources: nodejs.org (hash from the official SHASUMS256.txt, whose OpenPGP signature is checked separately and recorded in
// docs/revamp/reports/wp03-evidence/) and EnterpriseDB's Windows binaries archive (EDB publishes no checksum file: the hash
// is pinned from the first HTTPS download; the archive's executables are unsigned, which the manifest records).
import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream, existsSync, mkdirSync, readdirSync, rmSync, statSync, writeFileSync, renameSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const CACHE = join(ROOT, 'build', 'runtime-cache');
const OUT = join(ROOT, 'build', 'runtime');

export const RUNTIME = {
  node: {
    version: '24.21.0', // Node 24 LTS "Krypton", 2026-09-07 (owner decision 2026-09-28: Node 24 LTS, exact pin)
    url: 'https://nodejs.org/dist/v24.21.0/node-v24.21.0-win-x64.zip',
    sha256: '158f7685b44de51f6c0df1d153526cbcd3e1bc739a8dfc607721cef75de9e541', // official SHASUMS256.txt
    root: 'node-v24.21.0-win-x64',
  },
  pgsql: {
    version: '18.6-1', // PostgreSQL 18 (owner decision 2026-09-25), minor pinned in the tracker
    url: 'https://get.enterprisedb.com/postgresql/postgresql-18.6-1-windows-x64-binaries.zip',
    sha256: 'fbe23da234ee31547bf8a36d29dfd81e82b849df2d2b78d2eecb43d360252f8c', // pinned 2026-09-28 from the first HTTPS download (EDB publishes no checksum file)
    root: 'pgsql',
  },
};

// Not shipped (size, attack surface): GUI tools, docs, headers, symbols, StackBuilder.
const PG_TRIM = ['pgAdmin 4', 'StackBuilder', 'doc', 'include', 'symbols', 'installer'];
const PG_BIN_KEEP = /^(postgres|pg_ctl|initdb|psql|pg_dump|pg_restore|pg_isready|pg_upgrade|createdb|dropdb|pg_controldata|pg_resetwal|vacuumdb|pg_basebackup)\.exe$|\.dll$/i;

const sha256 = (file) => new Promise((resolve, reject) => {
  const h = createHash('sha256');
  createReadStream(file).on('data', (d) => h.update(d)).on('end', () => resolve(h.digest('hex'))).on('error', reject);
});

async function download(url, dest) {
  if (existsSync(dest)) return dest;
  mkdirSync(dirname(dest), { recursive: true });
  const r = await fetch(url);
  if (!r.ok) throw new Error(`download failed ${r.status} ${url}`);
  const tmp = dest + '.part';
  await pipeline(Readable.fromWeb(r.body), createWriteStream(tmp));
  renameSync(tmp, dest);
  return dest;
}

function extract(zip, dir) {
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  execFileSync(join(process.env.SystemRoot || 'C:\Windows', 'System32', 'tar.exe'), ['-xf', zip, '-C', dir], { stdio: 'inherit' }); // Windows bsdtar (not Git's GNU tar)
}

function authenticode(files) {
  const list = files.map((f) => `'${f.replace(/'/g, "''")}'`).join(',');
  const ps = `@(${list}) | ForEach-Object { $s = Get-AuthenticodeSignature $_; [pscustomobject]@{ file = (Split-Path $_ -Leaf); status = "$($s.Status)"; signer = "$($s.SignerCertificate.Subject)" } } | ConvertTo-Json -Compress`;
  const out = execFileSync('powershell.exe', ['-NoProfile', '-Command', ps], { encoding: 'utf8' });
  const rows = JSON.parse(out);
  return Array.isArray(rows) ? rows : [rows];
}

async function main() {
  const verifyOnly = process.argv.includes('--verify');
  const manifest = { generatedAt: new Date().toISOString(), node: {}, pgsql: {} };
  for (const key of ['node', 'pgsql']) {
    const spec = RUNTIME[key];
    const zip = join(CACHE, spec.url.split('/').pop());
    if (!verifyOnly) await download(spec.url, zip);
    const got = await sha256(zip);
    const pinned = spec.sha256;
    if (/^[0-9a-f]{64}$/.test(pinned) && got !== pinned) throw new Error(`${key}: SHA-256 mismatch\n  expected ${pinned}\n  got      ${got}`);
    manifest[key] = { version: spec.version, url: spec.url, archive: zip.split(/[\\/]/).pop(), sizeBytes: statSync(zip).size, sha256: got,
      pinned: /^[0-9a-f]{64}$/.test(pinned) ? 'matches pinned hash' : 'NOT YET PINNED (first download: pin this value)' };
    if (verifyOnly) continue;
    const stage = join(CACHE, `${key}-extract`);
    extract(zip, stage);
    const target = join(OUT, key);
    rmSync(target, { recursive: true, force: true });
    mkdirSync(OUT, { recursive: true });
    renameSync(join(stage, spec.root), target);
    rmSync(stage, { recursive: true, force: true });
    if (key === 'pgsql') {
      for (const d of PG_TRIM) rmSync(join(target, d), { recursive: true, force: true });
      for (const f of readdirSync(join(target, 'bin'))) if (!PG_BIN_KEEP.test(f)) rmSync(join(target, 'bin', f), { force: true });
    }
  }
  if (!verifyOnly) {
    const nodeExe = join(OUT, 'node', 'node.exe');
    const pgExes = ['postgres', 'pg_ctl', 'initdb', 'psql', 'pg_dump', 'pg_restore', 'pg_isready'].map((n) => join(OUT, 'pgsql', 'bin', `${n}.exe`));
    manifest.node.executableVersion = execFileSync(nodeExe, ['-v'], { encoding: 'utf8' }).trim();
    manifest.node.modulesAbi = execFileSync(nodeExe, ['-p', 'process.versions.modules'], { encoding: 'utf8' }).trim();
    manifest.pgsql.executableVersion = execFileSync(pgExes[0], ['--version'], { encoding: 'utf8' }).trim();
    manifest.signatures = authenticode([nodeExe, ...pgExes]);
    // node.exe must be signed by the OpenJS Foundation. EDB's binaries archive ships UNSIGNED executables (only the EDB
    // installer is signed): recorded as such; their provenance is the official HTTPS download plus the pinned SHA-256.
    const nodeSig = manifest.signatures.find((x) => x.file === 'node.exe');
    if (!nodeSig || nodeSig.status !== 'Valid' || !/OpenJS Foundation/i.test(nodeSig.signer)) throw new Error('node.exe signature not valid: ' + JSON.stringify(nodeSig));
    manifest.pgsql.signatureNote = 'EDB binaries archive: executables are not Authenticode-signed; verified by pinned SHA-256 of the archive from get.enterprisedb.com (HTTPS).';
    const size = (dir) => readdirSync(dir, { withFileTypes: true }).reduce((a, e) => a + (e.isDirectory() ? size(join(dir, e.name)) : statSync(join(dir, e.name)).size), 0);
    manifest.extractedBytes = { node: size(join(OUT, 'node')), pgsql: size(join(OUT, 'pgsql')) };
    writeFileSync(join(OUT, 'RUNTIME-MANIFEST.json'), JSON.stringify(manifest, null, 2));
  }
  console.log(JSON.stringify(manifest, null, 2));
}

main().catch((e) => { console.error(e.message || e); process.exit(1); });
