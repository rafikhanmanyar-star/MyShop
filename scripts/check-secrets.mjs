#!/usr/bin/env node
/**
 * Secret scanner (WP-02). Never prints a secret: every hit shows only a masked preview (first 3 + last 2 characters).
 *
 *   node scripts/check-secrets.mjs --staged    # pre-commit hook: files staged for commit (index content)
 *   node scripts/check-secrets.mjs --all       # every tracked file in the working tree (CI / `npm run check:secrets`)
 *   node scripts/check-secrets.mjs --history   # every commit on every branch; report only (does not fail)
 *
 * Exit code 1 when a real-looking secret is found (not in --history mode).
 * False positives: add `secret-scan: allow` in a comment on the same line, or a path to `.secrets-allowlist`.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const MODE = process.argv.includes('--history') ? 'history' : process.argv.includes('--all') ? 'all' : 'staged';

const PLACEHOLDER =
  /^(\$\{?[A-Z0-9_]+\}?|<[^>]+>|\[?[A-Z_]+\]?|x{3,}|\*{3,}|\.{3}|changeme|change[-_ ]?me|your[-_a-z]*|example[-_a-z]*|password|pass|secret|placeholder|replace[-_a-z]*|dummy|test|local[-_a-z]*|dev[-_a-z]*|myshop[-_a-z]*|postgres|root|admin|uat[-_!a-z0-9]*)$/i;

/** [id, regex, index of the capture group holding the secret] */
const RULES = [
  ['postgres-url-password', /postgres(?:ql)?:\/\/[^:\s/'"@]+:([^@\s'"]+)@/gi, 1],
  ['mysql-url-password', /mysql:\/\/[^:\s/'"@]+:([^@\s'"]+)@/gi, 1],
  ['jwt-secret', /\bJWT(?:_REFRESH)?_SECRET\s*[:=]\s*['"]?([^\s'"#]{12,})/g, 1],
  ['generic-secret-assignment', /\b[A-Z0-9_]*(?:SECRET|PASSWORD|PASSWD|API_KEY|AUTH_TOKEN|PRIVATE_KEY|ACCESS_KEY)[A-Z0-9_]*\s*[:=]\s*['"]?([A-Za-z0-9+/_\-.!@#$%^&*]{16,})/g, 1],
  ['google-api-key', /\b(AIza[0-9A-Za-z_\-]{35})\b/g, 1],
  ['openai-or-anthropic-key', /\b(sk-(?:ant-)?[A-Za-z0-9_\-]{20,})\b/g, 1],
  ['aws-access-key', /\b(AKIA[0-9A-Z]{16})\b/g, 1],
  ['twilio-sid', /\b(AC[0-9a-f]{32})\b/g, 1],
  ['github-token', /\b(gh[pousr]_[A-Za-z0-9]{36,})\b/g, 1],
  ['stripe-live-key', /\b((?:sk|rk)_live_[A-Za-z0-9]{16,})\b/g, 1],
  ['render-api-key', /\b(rnd_[A-Za-z0-9]{20,})\b/g, 1],
  ['jwt-token', /\b(eyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,})\b/g, 1],
  ['private-key-block', /(-----BEGIN (?:RSA |EC |OPENSSH |DSA )?PRIVATE KEY-----)/g, 1],
];

const SKIP_PATH = /(^|\/)(node_modules|dist|release|dev-dist|build|\.git)\/|\.(png|jpe?g|gif|webp|ico|pdf|zip|7z|woff2?|ttf|otf|mp4|mp3|exe|dll|lock)$|package-lock\.json$/i;

const allowlist = existsSync('.secrets-allowlist')
  ? readFileSync('.secrets-allowlist', 'utf8').split(/\r?\n/).map((s) => s.trim()).filter((s) => s && !s.startsWith('#'))
  : [];

export function mask(v) {
  return v.length <= 6 ? '*'.repeat(v.length) : `${v.slice(0, 3)}…${v.slice(-2)} (${v.length} chars)`;
}

export function scanText(text, path) {
  const hits = [];
  if (SKIP_PATH.test(path) || allowlist.includes(path)) return hits;
  const lines = text.split(/\r?\n/);
  lines.forEach((line, i) => {
    if (/secret-scan:\s*allow/.test(line)) return;
    for (const [id, re, g] of RULES) {
      re.lastIndex = 0;
      let m;
      while ((m = re.exec(line))) {
        const value = m[g];
        if (!value) continue;
        if (id !== 'private-key-block' && PLACEHOLDER.test(value.replace(/^['"]|['"]$/g, ''))) continue;
        if (/^\$\{|^process\.env|^import\.meta|^env\.|^\(|^[a-z]+\(/.test(value)) continue; // code, not a literal
        hits.push({ path, line: i + 1, rule: id, preview: id === 'private-key-block' ? value : mask(value) });
      }
    }
  });
  return hits;
}

const git = (args) => execFileSync('git', args, { encoding: 'utf8', maxBuffer: 1024 * 1024 * 512 });

function run() {
  const hits = [];
  if (MODE === 'history') {
    // One pass over every added line on every branch; a finding is reported once per (value, file).
    const log = git(['log', '--all', '-p', '--no-color', '--format=@@COMMIT %h %ad', '--date=short', '-U0']);
    let commit = '';
    let file = '';
    const seen = new Set();
    for (const line of log.split('\n')) {
      if (line.startsWith('@@COMMIT ')) commit = line.slice(9);
      else if (line.startsWith('+++ b/')) file = line.slice(6);
      else if (line.startsWith('+') && !line.startsWith('+++')) {
        for (const h of scanText(line.slice(1), file)) {
          const key = `${h.rule}|${h.preview}|${file}`;
          if (seen.has(key)) continue;
          seen.add(key);
          hits.push({ ...h, line: undefined, commit });
        }
      }
    }
  } else {
    const files =
      MODE === 'staged'
        ? git(['diff', '--cached', '--name-only', '--diff-filter=ACMR']).split('\n').filter(Boolean)
        : git(['ls-files']).split('\n').filter(Boolean);
    for (const f of files) {
      if (SKIP_PATH.test(f)) continue;
      let text;
      try {
        text = MODE === 'staged' ? git(['show', `:${f}`]) : readFileSync(f, 'utf8');
      } catch {
        continue;
      }
      if (text.includes('\u0000')) continue; // binary
      hits.push(...scanText(text, f));
    }
  }

  for (const h of hits) {
    console.log(`${h.commit ? `[${h.commit}] ` : ''}${h.path}${h.line ? `:${h.line}` : ''}  ${h.rule}  ${h.preview}`);
  }
  if (MODE === 'history') {
    console.log(`\n${hits.length} distinct finding(s) in history. Repository cleanup does not revoke these: rotate each credential.`);
    return 0;
  }
  if (hits.length) {
    console.error(
      `\n✖ ${hits.length} possible secret(s). Replace them with placeholders (e.g. postgresql://USER:PASSWORD@HOST/DBNAME) ` +
        'and keep real values in untracked .env files. False positive? Add `secret-scan: allow` on that line.'
    );
    return 1;
  }
  console.log(`✔ No secrets found (${MODE}).`);
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exit(run());
