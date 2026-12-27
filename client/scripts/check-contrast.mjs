/**
 * WCAG AA contrast check for the Modern design tokens (WP-07). Reads the hex values of `:root`
 * (light) and `.dark` from src/index.css and asserts every pair below.
 * Usage: node scripts/check-contrast.mjs [--table]
 */
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const css = fs.readFileSync(path.join(__dirname, '..', 'src', 'index.css'), 'utf8');

function block(selector) {
  const m = css.match(new RegExp(`(^|\\n)${selector.replace('.', '\\.')}\\s*\\{([\\s\\S]*?)\\n\\}`));
  if (!m) throw new Error(`token block ${selector} not found`);
  const vars = {};
  for (const [, name, value] of m[2].matchAll(/--([a-z0-9-]+):\s*(#[0-9a-fA-F]{6})\s*;/g)) vars[name] = value;
  return vars;
}

const light = block(':root');
const dark = { ...light, ...block('.dark') };

const lum = (hex) => {
  const c = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
  return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
};
const ratio = (a, b) => {
  const [x, y] = [lum(a), lum(b)];
  return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
};

// [foreground, background, minimum, what, onlyTheme?]
const PAIRS = [
  ['fg', 'surface-1', 4.5, 'body text'],
  ['fg', 'bg', 4.5, 'body text on page'],
  ['fg', 'surface-3', 4.5, 'text on chips/tracks'],
  ['fg-muted', 'surface-1', 4.5, 'secondary text'],
  ['fg-muted', 'surface-2', 4.5, 'secondary text on table header'],
  ['fg-muted', 'surface-3', 4.5, 'secondary text on tracks'],
  ['fg-subtle', 'surface-1', 4.5, 'hints / section labels'],
  ['fg-subtle', 'surface-2', 4.5, 'hints on surface-2'],
  ['brand', 'surface-1', 4.5, 'links'],
  ['brand-fg', 'brand', 4.5, 'primary button text'],
  ['brand-soft-fg', 'brand-soft', 4.5, 'active nav / selected row text'],
  ['brand-soft-fg', 'side-active', 4.5, 'active sidebar item'],
  ['side-fg', 'side', 4.5, 'sidebar items'],
  ['success', 'surface-1', 4.5, 'success text'],
  ['warning', 'surface-1', 4.5, 'warning text'],
  ['danger', 'surface-1', 4.5, 'danger text'],
  ['info', 'surface-1', 4.5, 'info text'],
  ['success', 'success-soft', 4.5, 'ok badge'],
  ['warning', 'warning-soft', 4.5, 'warn badge'],
  ['danger', 'danger-soft', 4.5, 'bad badge'],
  ['info', 'info-soft', 4.5, 'info badge'],
  ['brand', 'bg', 3, 'focus ring on page'],
  ['brand', 'surface-1', 3, 'focus ring on card'],
  ['border-input', 'surface-1', 3, 'form control outline'],
  ['surface-1', 'fg', 4.5, 'toast (inverted)'],
  ['brand', 'side-active', 4.5, 'active sidebar item (dark uses brand-soft-fg)', 'light'],
];

let failed = 0;
const rows = [];
for (const [theme, t] of [['light', light], ['dark', dark]]) {
  for (const [fg, bg, min, what, only] of PAIRS) {
    if (only && only !== theme) continue;
    if (!t[fg] || !t[bg]) throw new Error(`${theme}: missing --${!t[fg] ? fg : bg}`);
    const r = ratio(t[fg], t[bg]);
    const ok = r >= min;
    if (!ok) failed++;
    rows.push(`| ${theme} | ${fg} / ${bg} | ${t[fg]} / ${t[bg]} | ${r.toFixed(2)} | ${min} | ${ok ? 'pass' : 'FAIL'} | ${what} |`);
  }
}

if (process.argv.includes('--table') || failed) {
  console.log('| Theme | Pair | Values | Ratio | Min | Result | Use |\n|---|---|---|---|---|---|---|\n' + rows.join('\n'));
}
if (failed) {
  console.error(`Contrast check failed: ${failed} pair(s) below WCAG AA.`);
  process.exit(1);
}
console.log(`Contrast check OK (${rows.length} token pairs, light + dark).`);
