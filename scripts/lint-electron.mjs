// npm run lint:electron — fails (exit 1) on any undefined name in electron/. Part of the standalone packaging chain.
// ESLint is not a root dependency; the project already depends on it in mobile/ (installed by the root postinstall). It is looked up in
// the root, mobile/, and the main working tree of this repository (git worktrees have no node_modules of their own), or ESLINT_DIR.
import { createRequire } from 'node:module';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export function findEslint() {
  const candidates = [process.env.ESLINT_DIR, path.join(root, 'node_modules', 'eslint'), path.join(root, 'mobile', 'node_modules', 'eslint')];
  const common = spawnSync('git', ['-C', root, 'rev-parse', '--git-common-dir'], { encoding: 'utf8' });
  if (common.status === 0) {
    const main = path.resolve(root, common.stdout.trim(), '..');
    candidates.push(path.join(main, 'node_modules', 'eslint'), path.join(main, 'mobile', 'node_modules', 'eslint'));
  }
  return candidates.filter(Boolean).find((d) => existsSync(path.join(d, 'package.json'))) || null;
}

export async function lintElectron(extraFiles = []) {
  const dir = findEslint();
  if (!dir) throw Object.assign(new Error('ESLint was not found (looked in node_modules, mobile/node_modules and the main working tree). Run "npm install" in mobile/ or set ESLINT_DIR.'), { code: 'NO_ESLINT' });
  const { ESLint } = createRequire(path.join(dir, 'package.json'))('eslint');
  const eslint = new ESLint({ cwd: root, overrideConfigFile: path.join(root, 'eslint.config.mjs'), errorOnUnmatchedPattern: false });
  const results = await eslint.lintFiles(['electron/**/*.js', 'electron/**/*.cjs', ...extraFiles]);
  return { eslint, results, dir };
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const { eslint, results } = await lintElectron();
    const errors = results.reduce((n, r) => n + r.errorCount, 0);
    if (errors) { console.error((await eslint.loadFormatter('stylish')).format(results)); console.error(`lint:electron FAILED: ${errors} problem(s). An undefined name would crash on a customer's PC.`); process.exit(1); }
    console.log(`lint:electron OK (${results.length} files, no undefined names)`);
  } catch (e) { console.error(`lint:electron could not run: ${e.message}`); process.exit(1); }
}
