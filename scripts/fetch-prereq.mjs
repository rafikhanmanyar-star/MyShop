// Build-time only: the pinned Microsoft Visual C++ v14 Redistributable (x64) that the standalone installer runs before it provisions PostgreSQL.
//   node scripts/fetch-prereq.mjs            ensure: use the cached copy, or download it ONCE from the pinned official Microsoft URL; verify; stage
//   node scripts/fetch-prereq.mjs --verify   verify only (never downloads): the cache or the staged copy must exist and match the pin
// The pin (electron/runtime/prereq.pin.json) fixes the exact artifact: version, size, SHA-256, signer. A different download (Microsoft publishes a new
// "latest" at the permalink from time to time) can NEVER be consumed silently: the build fails on any mismatch. To move to a new version, pin the new
// file deliberately (version, hash, size, URL) in the same commit.
// Output: build/prereq/vc_redist.x64.exe (shipped as resources/prereq) and build/prereq/PREREQ-MANIFEST.json. Loose DLLs are never extracted or shipped.
import { createHash } from 'node:crypto';
import { copyFileSync, createWriteStream, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const PIN = JSON.parse(readFileSync(join(ROOT, 'electron', 'runtime', 'prereq.pin.json'), 'utf8')).vcRedist;
const CACHE = join(ROOT, 'build', 'prereq-cache', `${PIN.version}-${PIN.fileName}`);
const OUT_DIR = join(ROOT, 'build', 'prereq');
const OUT = join(OUT_DIR, PIN.fileName);
const sha256 = (file) => createHash('sha256').update(readFileSync(file)).digest('hex');

function authenticode(file) {
  const ps = `$f='${file.replace(/'/g, "''")}'; $s = Get-AuthenticodeSignature $f; $v = (Get-Item $f).VersionInfo; [pscustomobject]@{ status = "$($s.Status)"; signer = "$($s.SignerCertificate.Subject)"; timestamped = [bool]$s.TimeStamperCertificate; fileVersion = "$($v.FileVersion)"; productName = "$($v.ProductName)"; company = "$($v.CompanyName)" } | ConvertTo-Json -Compress`;
  return JSON.parse(execFileSync('powershell.exe', ['-NoProfile', '-Command', ps], { encoding: 'utf8' }));
}

/** Throws unless `file` is EXACTLY the pinned artifact. Returns the signature facts. */
export function verifyPinned(file) {
  if (!existsSync(file)) throw new Error(`missing: ${file}`);
  const size = statSync(file).size;
  if (size !== PIN.sizeBytes) throw new Error(`${PIN.fileName}: size ${size} differs from the pinned ${PIN.sizeBytes}`);
  const got = sha256(file);
  if (got !== PIN.sha256) throw new Error(`${PIN.fileName}: SHA-256 mismatch\n  pinned ${PIN.sha256}\n  got    ${got}`);
  const sig = authenticode(file);
  if (sig.status !== 'Valid' || !new RegExp(PIN.signer, 'i').test(sig.signer) || !sig.timestamped) throw new Error(`${PIN.fileName}: signature not valid for ${PIN.signer}: ${JSON.stringify(sig)}`);
  if (sig.fileVersion !== PIN.version) throw new Error(`${PIN.fileName}: version ${sig.fileVersion} differs from the pinned ${PIN.version}`);
  return sig;
}

async function download(url, dest) {
  mkdirSync(dirname(dest), { recursive: true });
  const r = await fetch(url);
  if (!r.ok) throw new Error(`download failed ${r.status} ${url}`);
  const tmp = `${dest}.part`;
  await pipeline(Readable.fromWeb(r.body), createWriteStream(tmp));
  renameSync(tmp, dest);
}

async function main() {
  const verifyOnly = process.argv.includes('--verify');
  if (!verifyOnly && !existsSync(CACHE)) { console.log(`downloading ${PIN.downloadUrl}`); await download(PIN.downloadUrl, CACHE); }
  let source = CACHE;
  if (!existsSync(source)) source = OUT; // --verify on a machine that only has the staged copy
  const sig = verifyPinned(source);
  if (!verifyOnly) {
    mkdirSync(OUT_DIR, { recursive: true });
    if (!existsSync(OUT) || sha256(OUT) !== PIN.sha256) copyFileSync(CACHE, OUT);
    verifyPinned(OUT);
    writeFileSync(join(OUT_DIR, 'PREREQ-MANIFEST.json'), JSON.stringify({ generatedAt: new Date().toISOString(), vcRedist: { ...PIN, signature: sig } }, null, 2));
  } else if (!existsSync(OUT)) throw new Error(`not staged: ${OUT} (run node scripts/fetch-prereq.mjs)`);
  else verifyPinned(OUT);
  console.log(`prereq OK: ${PIN.name} ${PIN.version}, ${PIN.sizeBytes} bytes, sha256 ${PIN.sha256}, signed by ${PIN.signer} (${verifyOnly ? 'verified' : 'staged'})`);
}

if (import.meta.url === new URL(`file:///${process.argv[1].replace(/\\/g, '/')}`).href) main().catch((e) => { console.error(`fetch-prereq FAILED: ${e.message || e}`); process.exit(1); });
