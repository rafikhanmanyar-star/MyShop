// "Verify Installation": ONE evidence folder per run —
//   Documents\MyShop Diagnostics\2026-10-13-101500\
//     REPORT.html   the page the owner reads: verdict, one next-step sentence, a short plain summary, what needs attention,
//                   and — collapsed — every technical check ("View technical details")
//     REPORT.txt    the same as plain text (verdict on the first line)
//     results.json  every check, machine-readable
//     logs\         sanitized tails of MyShop's own logs (provision, installer, supervisor, server, database)
//     windows\      service, task, firewall and MyShop processes, as Windows reports them
// Never written: .env, passwords, database credentials, connection strings, tokens, e-mail addresses, long numbers
// (phone / card style), the shop's name or any customer record. Written on purpose (technical): the computer name, the
// Windows user name, program paths, headline counts used to compare an upgrade, and MyShop's own sanitized logs.
//
// Design (UI/UX Pro Max accessibility rules): status is never colour alone (a glyph AND a word); text contrast >= 4.5:1 in
// light and dark; one <h1> verdict, <h2> sections; the owner sees a handful of plain sentences, not 20 services.
'use strict';
const fs = require('fs');
const path = require('path');
const { VERDICT, PASS, WARN, FAIL, SKIPPED, INFO, pad, SERVICE, TASK, FIREWALL_RULE } = require('./verify');

/** Removes anything that looks like a secret or personal data from text that is about to be written to a report. */
function sanitize(text) {
  return String(text == null ? '' : text)
    .replace(/postgres(?:ql)?:\/\/[^\s'"<>]+/gi, 'postgres://***')
    .replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}/g, '***jwt***')
    // Authorization headers: the whole value, whatever the scheme (Basic, Bearer, Token…).
    .replace(/\bauthorization\b\s*[:=]\s*[^\r\n]+/gi, 'Authorization: ***')
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer ***')
    // JSON: "password": "x"  /  "JWT_SECRET":"x"
    .replace(/("(?:[^"\\]*(?:password|passwd|pwd|secret|token|api[_-]?key|credential)[^"\\]*)"\s*:\s*)("(?:[^"\\]|\\.)*"|[^,}\]\s]+)/gi, '$1"***"')
    // SQL that PostgreSQL logs when a statement fails: ALTER ROLE x PASSWORD 'y', CREATE ROLE x LOGIN PASSWORD 'y'
    .replace(/\b(password)(\s+)(?:'(?:[^']|'')*'|"[^"]*")/gi, "$1$2'***'")
    // key=value / key: value
    .replace(/\b(password|passwd|pwd|secret|token|api[_-]?key|PGPASSWORD|JWT_SECRET|PG_ADMIN_PASSWORD|DB_APP_PASSWORD)\b(\s*[=:]\s*)("[^"]*"|'[^']*'|\S+)/gi, '$1$2***')
    // command-line style: --token abc, --password abc, --api-key abc
    .replace(/(--(?:password|passwd|token|secret|api[_-]?key|key)\b[ =])\S+/gi, '$1***')
    .replace(/(--pwfile=)\S+/gi, '$1***')
    .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+/g, '***@***')
    .replace(/(?<![\d.:-])\d{9,}(?![\d.:-])/g, '***');
}

const escapeHtml = (s) => String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const MARK = { [PASS]: '✓', [WARN]: '!', [FAIL]: '✗', [SKIPPED]: '–', [INFO]: 'i' };
const WORD = { [PASS]: 'OK', [WARN]: 'Attention', [FAIL]: 'Problem', [SKIPPED]: 'Not checked', [INFO]: 'Note' };

function stamp(d = new Date()) { return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`; }

// The owner-facing summary: each line is the worst result of the technical checks behind it.
const OWNER_LINES = [
  { title: 'Application installed', ids: ['files', 'winComponents', 'runtime'], ok: 'MyShop is installed and set up on this PC.' },
  { title: 'Local database', ids: ['secrets', 'folders', 'dbService', 'dbPort', 'dbReady', 'migrations'], ok: 'The shop database runs on this PC only and is up to date.' },
  { title: 'MyShop service', ids: ['apiTask', 'apiHealth', 'port', 'singleApi', 'collisions'], ok: 'MyShop starts with Windows and is answering.' },
  { title: 'Backup', ids: ['backup'], ok: 'Backups are available.' },
  { title: 'Standalone edition', ids: ['shop', 'boundary', 'noCloud', 'firewall'], ok: 'This is the Standalone edition: it needs no Internet, no organisation choice and has no Cloud-only features.' },
  { title: 'Network counter', ids: ['counterDb', 'mainReachable'], ok: 'This counter reaches its Main computer.' },
  { title: 'Restart and upgrade', ids: ['reboot', 'upgrade'], ok: 'MyShop recovered after the restart / kept all shop data through the upgrade.' },
];
const RANK = { [FAIL]: 4, [WARN]: 3, [SKIPPED]: 2, [INFO]: 1, [PASS]: 0 };

function ownerSummary(result) {
  const lines = [];
  for (const g of OWNER_LINES) {
    const members = result.checks.filter((c) => g.ids.includes(c.id));
    if (!members.length) continue;
    const worst = members.reduce((a, c) => (RANK[c.status] > RANK[a.status] ? c : a), members[0]);
    const status = worst.status === INFO ? PASS : worst.status;
    const text = status === PASS ? g.ok
      : status === SKIPPED ? 'Not checked, because an earlier problem stopped this check.'
        : worst.summary;
    lines.push({ title: g.title, status, text, hint: status === FAIL || status === WARN ? worst.hint : '' });
  }
  return lines;
}

/** One direct sentence telling the owner what to do next. */
function nextAction(result) {
  const bad = result.checks.filter((c) => c.status === FAIL);
  if (result.overall === PASS) return 'Everything MyShop needs is working. Continue with the business tests.';
  if (result.overall === WARN) return 'MyShop works, but some checks need attention (listed below). You may continue; mention them to support.';
  const first = bad[0];
  const fix = first && first.hint ? first.hint : 'Run the MyShop installer again.';
  return `${fix} If it still fails, send this whole report folder to support. Do not use this PC for sales yet.`;
}

// Problems not already said, word for word, in the owner summary above (no repeating the same sentence twice).
function problems(result) {
  const said = new Set(ownerSummary(result).map((l) => l.text));
  return result.checks.filter((c) => (c.status === FAIL || c.status === WARN) && !said.has(c.summary));
}

function renderText(result) {
  const out = [result.verdict, `Next step: ${nextAction(result)}`, '', `MyShop POS ${result.appVersion}  -  checked ${result.startedAt}`, '', 'Summary'];
  for (const l of ownerSummary(result)) {
    out.push(`  ${MARK[l.status]} ${WORD[l.status]} - ${l.title}: ${l.text}`);
    if (l.hint) out.push(`      What to do: ${l.hint}`);
  }
  const bad = problems(result);
  if (bad.length) {
    out.push('', 'What needs attention');
    for (const c of bad) { out.push(`  ${MARK[c.status]} ${c.title}: ${c.summary}`); if (c.hint) out.push(`      What to do: ${c.hint}`); }
  }
  out.push('', '--- Technical details (for support) ---');
  let group = '';
  for (const c of result.checks) {
    if (c.group !== group) { group = c.group; out.push(`${group}`); }
    out.push(`  [${c.status}] ${c.id}: ${c.title} - ${c.summary}`);
    if (c.detail) out.push(...String(c.detail).split(/\r?\n/).map((l) => `      ${l}`));
  }
  out.push('', '--- This PC ---', ...Object.entries(result.machine || {}).map(([k, v]) => `${k}: ${Array.isArray(v) ? v.join('; ') : v}`));
  return sanitize(out.join('\r\n')) + '\r\n';
}

function renderHtml(result) {
  const cls = { [PASS]: 'pass', [WARN]: 'warn', [FAIL]: 'fail' }[result.overall];
  const item = (status, title, text, hint, detail) => `<li class="${status.toLowerCase()}"><span class="mark" aria-hidden="true">${MARK[status]}</span><div><span class="word">${WORD[status]}</span> <b>${escapeHtml(title)}</b><br>${escapeHtml(sanitize(text))}${hint ? `<br><i>What to do: ${escapeHtml(hint)}</i>` : ''}${detail ? `<details><summary>View technical details</summary><pre>${escapeHtml(sanitize(detail))}</pre></details>` : ''}</div></li>`;
  const summary = ownerSummary(result).map((l) => item(l.status, l.title, l.text, l.hint)).join('');
  const bad = problems(result);
  const badHtml = bad.length ? `<h2>What needs attention</h2><ul>${bad.map((c) => item(c.status, c.title, c.summary, c.hint, c.detail)).join('')}</ul>` : '';
  const groups = [];
  for (const c of result.checks) { let g = groups.find((x) => x.name === c.group); if (!g) { g = { name: c.group, items: [] }; groups.push(g); } g.items.push(c); }
  const tech = groups.map((g) => `<h3>${escapeHtml(g.name)}</h3><ul>${g.items.map((c) => item(c.status, c.title, c.summary, '', c.detail)).join('')}</ul>`).join('');
  const machine = Object.entries(result.machine || {}).map(([k, v]) => `<tr><th scope="row">${escapeHtml(k)}</th><td>${escapeHtml(sanitize(Array.isArray(v) ? v.join('; ') : v))}</td></tr>`).join('');
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light dark"><title>MyShop installation check</title><style>
:root{--bg:#f4f6f8;--card:#fff;--text:#1b2430;--muted:#4a5a6e;--line:#e1e6ee;--pre:#eef1f6;--pass:#176f3d;--warn:#8a5a00;--fail:#b3261e;--skip:#5b6776;--info:#2f6aa3}
@media (prefers-color-scheme:dark){:root{--bg:#10151c;--card:#1a212b;--text:#eef2f7;--muted:#b4c0cf;--line:#2c3644;--pre:#121820;--pass:#2e9e5b;--warn:#c78a1a;--fail:#e0584f;--skip:#8b97a7;--info:#5b9bd5}}
body{font-family:Segoe UI,Arial,sans-serif;font-size:16px;line-height:1.45;margin:0;background:var(--bg);color:var(--text)}main{max-width:860px;margin:0 auto;padding:24px}
h1.verdict{border-radius:10px;padding:18px 22px;margin:0;font-size:1.5rem;font-weight:700;color:#fff}h1.pass{background:#176f3d}h1.warn{background:#8a5a00}h1.fail{background:#b3261e}
@media (prefers-color-scheme:dark){h1.pass{background:#1f7a47}h1.warn{background:#946000}h1.fail{background:#b3261e}}
.next{font-size:1.1rem;margin:14px 0 4px}.small{color:var(--muted);font-size:.9rem;margin:4px 0 8px}
h2{font-size:1rem;margin:24px 0 8px;color:var(--muted);text-transform:uppercase;letter-spacing:.04em}h3{font-size:.95rem;margin:16px 0 6px;color:var(--muted)}
ul{list-style:none;margin:0;padding:0;background:var(--card);border-radius:8px;border:1px solid var(--line)}
li{display:flex;gap:12px;padding:10px 14px;border-bottom:1px solid var(--line)}li:last-child{border:0}
.mark{width:24px;height:24px;border-radius:50%;text-align:center;line-height:24px;color:#fff;font-weight:700;flex:none}
li.pass .mark{background:var(--pass)}li.warn .mark{background:var(--warn)}li.fail .mark{background:var(--fail)}li.skipped .mark{background:var(--skip)}li.info .mark{background:var(--info)}
.word{display:inline-block;min-width:7.4em;font-size:.8rem;font-weight:700;text-transform:uppercase;letter-spacing:.03em}li.pass .word{color:var(--pass)}li.warn .word{color:var(--warn)}li.fail .word{color:var(--fail)}li.skipped .word{color:var(--skip)}li.info .word{color:var(--info)}
details{margin-top:6px;font-size:.9rem;color:var(--muted)}summary{cursor:pointer;padding:2px 0}summary:focus-visible{outline:3px solid var(--info);outline-offset:2px}
details.tech{margin-top:24px;background:var(--card);border:1px solid var(--line);border-radius:8px;padding:8px 14px}details.tech>summary{font-size:1rem;font-weight:600;color:var(--text)}
pre{white-space:pre-wrap;word-break:break-word;background:var(--pre);padding:8px;border-radius:6px;color:var(--text)}table{border-collapse:collapse;font-size:.9rem}th,td{padding:3px 14px 3px 0;vertical-align:top;text-align:left}th{font-weight:600;color:var(--muted)}
</style></head><body><main><h1 class="verdict ${cls}" role="status">${escapeHtml(result.verdict)}</h1><p class="next"><strong>Next step:</strong> ${escapeHtml(sanitize(nextAction(result)))}</p><p class="small">MyShop POS ${escapeHtml(result.appVersion)} &middot; checked ${escapeHtml(result.startedAt)}</p><h2>Summary</h2><ul>${summary}</ul>${badHtml}<details class="tech"><summary>Technical details (${result.checks.length} checks) &mdash; for support</summary>${tech}<h3>This PC</h3><table>${machine}</table></details><p class="small">This report lists technical details of this PC (computer name, Windows user, program paths) and MyShop's own logs. It contains no passwords, database credentials, e-mail addresses or customer records. If support asks, send the whole folder.</p></main></body></html>`;
}

/** Last `maxLines` lines of a text file, sanitized; null if it cannot be read. */
function tailSanitized(file, fsx, maxLines = 400, maxBytes = 256 * 1024) {
  const text = fsx.readText(file, maxBytes);
  if (text === null || text === undefined) return null;
  return sanitize(text.split(/\r?\n/).slice(-maxLines).join('\r\n'));
}

/**
 * Writes the report folder. `outBase` is the parent ("Documents\MyShop Diagnostics"); returns the folder created.
 * Failures to read a log or a Windows detail never stop the report: that file just says why it is missing.
 */
function writeReport({ result, paths, deps, outBase, now = new Date() }) {
  const dir = path.join(outBase, stamp(now));
  const mk = (p) => fs.mkdirSync(p, { recursive: true });
  mk(path.join(dir, 'logs'));
  mk(path.join(dir, 'windows'));
  const put = (rel, text) => { try { fs.writeFileSync(path.join(dir, rel), text, 'utf8'); } catch (e) { /* the report must not fail because one file could not be written */ } };
  put('REPORT.txt', renderText(result));
  put('REPORT.html', renderHtml(result));
  // Sanitize each string VALUE, so redaction can never break the JSON itself.
  put('results.json', JSON.stringify(result, (k, v) => (typeof v === 'string' ? sanitize(v) : v), 2));
  const logs = [['provision.log', 'provision.log'], ['installer.log', 'installer.log'], ['supervisor.log', 'supervisor.log'], ['server.log', 'server.log']];
  for (const [src, name] of logs) {
    let t = null; try { t = tailSanitized(path.join(paths.logs, src), deps.fs, src === 'server.log' ? 150 : 400); } catch (e) { t = null; }
    put(path.join('logs', name), t === null ? `(${src} not found or not readable)\r\n` : t + '\r\n');
  }
  try {
    const pgLogs = deps.fs.listDir(paths.logs).filter((f) => /^postgres-.*\.log$/.test(f)).sort();
    const newest = pgLogs.map((f) => ({ f, m: deps.fs.mtime(path.join(paths.logs, f)) })).sort((a, b) => b.m - a.m)[0];
    if (newest) put(path.join('logs', 'postgres-latest.log'), (tailSanitized(path.join(paths.logs, newest.f), deps.fs, 150) || '') + '\r\n');
  } catch (e) { /* optional */ }
  const win = (rel, fn) => { let t; try { t = fn(); } catch (e) { t = `(not available: ${e && e.message})`; } put(path.join('windows', rel), sanitize(t == null ? '(not found)' : typeof t === 'string' ? t : JSON.stringify(t, null, 2)) + '\r\n'); };
  win(`service-${SERVICE}.txt`, () => JSON.stringify({ query: deps.sc.query(SERVICE), config: deps.sc.qc(SERVICE), failureActions: deps.sc.qfailure(SERVICE) }, null, 2));
  win('task.xml', () => deps.task.xml(TASK));
  win('firewall.txt', () => deps.firewall.rule(FIREWALL_RULE));
  // Only MyShop's own processes are listed: other programs' names and command lines are none of the report's business.
  win('processes.txt', () => {
    const all = deps.proc.list();
    const mine = (p) => /myshop/i.test(`${p.name} ${p.path}`) || (paths.exeDir && String(p.path).toLowerCase().startsWith(String(paths.exeDir).toLowerCase()));
    const own = all.filter(mine);
    const others = all.filter((p) => /^(node|postgres)\.exe$/i.test(p.name || '') && !mine(p)).length;
    return [...own.map((p) => `pid ${p.pid} ppid ${p.ppid} ${p.name} ${p.path} :: ${p.cmd}`), `(${others} other node/postgres process(es) on this PC are not listed)`].join('\r\n');
  });
  return dir;
}

module.exports = { sanitize, renderText, renderHtml, ownerSummary, nextAction, writeReport, stamp, VERDICT };
