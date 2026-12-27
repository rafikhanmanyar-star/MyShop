// WP-13 (task 2): the server as shipped in MyShop POS — build output + production dependencies only.
//   node scripts/stage-server-prod.mjs      → build/server-prod/{dist,migrations,package.json,node_modules}
// Copies server/ and runs `npm prune --omit=dev --offline` (no download; the native modules already built for the
// bundled Node 24 ABI are kept). Fails if a runtime module is missing or a dev tool is left in.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const src = path.join(repo, 'server');
const out = path.join(repo, 'build', 'server-prod');

if (!fs.existsSync(path.join(src, 'dist', 'api', 'index.js'))) {
  console.error('server/dist is missing: run `npm run build:server` first');
  process.exit(1);
}
fs.rmSync(out, { recursive: true, force: true });
fs.mkdirSync(out, { recursive: true });
for (const item of ['dist', 'migrations', 'package.json', 'package-lock.json', 'node_modules']) {
  const from = path.join(src, item);
  if (fs.existsSync(from)) fs.cpSync(from, path.join(out, item), {
    recursive: true, dereference: true,
    filter: file => item !== 'dist' || !/(^|[\\/])(test|fixtures|hybrid-tests)([\\/]|$)|(^|[\\/])test-sale-accounting\./i.test(path.relative(from,file)),
  });
}

const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
const pr = spawnSync(npm, ['prune', '--omit=dev', '--offline', '--no-audit', '--no-fund'], { cwd: out, stdio: 'inherit', shell: process.platform === 'win32' });
if (pr.status !== 0) { console.error('npm prune failed'); process.exit(1); }
fs.rmSync(path.join(out, 'package-lock.json'), { force: true });
// Type declarations are never loaded at run time (@types/multer is listed under dependencies and pulls in @types/*).
fs.rmSync(path.join(out, 'node_modules', '@types'), { recursive: true, force: true });

// Runtime modules must be present; dev tools must be gone.
const pkg = JSON.parse(fs.readFileSync(path.join(out, 'package.json'), 'utf8'));
const missing = Object.keys(pkg.dependencies || {}).filter((d) => !d.startsWith('@types/')).filter((d) => !fs.existsSync(path.join(out, 'node_modules', d)));
const leftovers = ['tsx', 'vitest', 'typescript', '@types/node'].filter((d) => fs.existsSync(path.join(out, 'node_modules', d)));
if (missing.length || leftovers.length) {
  console.error(`missing runtime modules: ${missing.join(', ') || 'none'}; dev tools left: ${leftovers.join(', ') || 'none'}`);
  process.exit(1);
}
const size = (dir) => fs.readdirSync(dir, { withFileTypes: true }).reduce((n, e) => n + (e.isDirectory() ? size(path.join(dir, e.name)) : fs.statSync(path.join(dir, e.name)).size), 0);
console.log(`build/server-prod: ${Object.keys(pkg.dependencies || {}).length} runtime dependencies, ${(size(out) / 1048576).toFixed(1)} MB`);
