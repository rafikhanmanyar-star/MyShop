/**
 * Fails if disallowed typography patterns appear in UI source (run in CI).
 *
 * The codebase predates this rule, so existing violations are recorded per file in
 * `scripts/typography-baseline.json`. The check fails when a file has MORE violations than its
 * baseline (new files have a baseline of 0). Fixing violations only lowers counts; run with
 * `--update-baseline` after a clean-up to lock in the lower numbers.
 *
 * Usage: node scripts/check-typography.mjs [--update-baseline] [--strict]
 *   --strict  ignore the baseline (report every violation)
 */
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const clientRoot = path.join(__dirname, '..');
const srcRoot = path.join(clientRoot, 'src');
const baselinePath = path.join(__dirname, 'typography-baseline.json');

const BAD = [
  [/text-\[\d+(\.\d+)?px\]/, 'Arbitrary text-[Npx] — use text-xs / text-sm / design tokens'],
  [/text-\[\d+(\.\d+)?rem\]/, 'Arbitrary rem text sizes — use Tailwind scale'],
  [/fonts\.googleapis\.com|fonts\.gstatic\.com/, 'Remote font — fonts are bundled with @fontsource (works offline)'],
];

function walk(dir, out = []) {
  for (const name of fs.readdirSync(dir)) {
    const p = path.join(dir, name);
    const st = fs.statSync(p);
    if (st.isDirectory()) walk(p, out);
    else if (/\.(tsx|ts|css)$/.test(name)) out.push(p);
  }
  return out;
}

const found = new Map(); // rel → [{ line, msg }]
for (const file of [...walk(srcRoot), path.join(clientRoot, 'index.html')]) {
  const rel = path.relative(clientRoot, file).split(path.sep).join('/');
  const lines = fs.readFileSync(file, 'utf8').split('\n');
  lines.forEach((line, i) => {
    for (const [re, msg] of BAD) if (re.test(line)) (found.get(rel) ?? found.set(rel, []).get(rel)).push({ line: i + 1, msg });
  });
}

const args = new Set(process.argv.slice(2));
if (args.has('--update-baseline')) {
  const out = Object.fromEntries([...found.entries()].sort().map(([f, v]) => [f, v.length]));
  fs.writeFileSync(baselinePath, JSON.stringify(out, null, 2) + '\n');
  console.log(`Typography baseline written: ${Object.keys(out).length} files, ${[...found.values()].flat().length} violations.`);
  process.exit(0);
}

const baseline = args.has('--strict') || !fs.existsSync(baselinePath) ? {} : JSON.parse(fs.readFileSync(baselinePath, 'utf8'));
const errors = [];
let total = 0;
for (const [rel, list] of found) {
  total += list.length;
  const allowed = baseline[rel] ?? 0;
  if (list.length > allowed) {
    errors.push(`${rel}: ${list.length} violations (baseline ${allowed})`);
    for (const v of list) errors.push(`  ${rel}:${v.line}: ${v.msg}`);
  }
}

if (errors.length) {
  console.error('Typography check failed (new violations):\n' + errors.join('\n'));
  process.exit(1);
}
console.log(`Typography check OK (${total} legacy violations tracked in the baseline, none new).`);
