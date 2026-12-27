/**
 * Khata statement and WhatsApp texts. Everything is built from the ledger already on screen: no API calls, so it
 * works offline. Printing goes through the shared printer service (80 mm silently in the desktop app; A4 through
 * the print dialog).
 */
import type { KhataLedgerEntry } from '../../../services/shopApi';
import { CURRENCY } from '../../../constants';
import { debitRemaining, formatMoney, isOpenDebit, ledgerLines, referenceLabel, roundMoney, sortOldestFirst, type LedgerLine } from './khataModel';

const amt = (n: number) => `${CURRENCY} ${formatMoney(n, 2)}`;
const d = (iso: string) => new Date(iso).toLocaleDateString();

export interface Statement {
  from: string | null;
  to: string | null;
  opening: number;
  lines: LedgerLine[];
  closing: number;
}

/** Opening balance (everything before `from`), the lines in range, and the closing balance. Dates are yyyy-mm-dd. */
export function buildStatement(entries: KhataLedgerEntry[], from: string | null, to: string | null): Statement {
  const all = ledgerLines(entries);
  const fromT = from ? new Date(`${from}T00:00:00`).getTime() : -Infinity;
  const toT = to ? new Date(`${to}T23:59:59.999`).getTime() : Infinity;
  const before = all.filter((l) => new Date(l.entry.created_at).getTime() < fromT);
  const inRange = all.filter((l) => {
    const t = new Date(l.entry.created_at).getTime();
    return t >= fromT && t <= toT;
  });
  const opening = before.length ? before[before.length - 1].running : 0;
  let running = opening;
  const lines = inRange.map((l) => {
    running = roundMoney(running + l.debit - l.credit);
    return { ...l, running };
  });
  return { from, to, opening, lines, closing: running };
}

/** "Copy WhatsApp message": balance and the last 5 entries. */
export function whatsappStatementText(customerName: string, balance: number, entries: KhataLedgerEntry[]): string {
  const last = sortOldestFirst(entries).slice(-5).reverse();
  const body = last.map((e) => `• ${d(e.created_at)} · ${referenceLabel(e)} · ${e.type === 'debit' ? '+' : '−'} ${amt(e.amount)}`);
  return [`*Khata — ${customerName}*`, `As of ${new Date().toLocaleDateString()}`, `*Balance:* ${amt(balance)}`, '', 'Last entries:', ...body].join('\n');
}

export function reminderText(customerName: string, balance: number, entries: KhataLedgerEntry[]): string {
  const open = sortOldestFirst(entries.filter(isOpenDebit));
  const lines = ['*Reminder — balance due*', '', `Hi ${customerName},`, '', `Your current balance with us is *${amt(Math.max(0, balance))}*.`];
  if (open.length) {
    lines.push('', '*Open amounts:*');
    for (const e of open.slice(0, 8)) lines.push(`• ${referenceLabel(e)} — ${amt(debitRemaining(e))} (${d(e.created_at)})`);
    if (open.length > 8) lines.push(`… and ${open.length - 8} more`);
  }
  lines.push('', 'Please arrange payment when convenient. Thank you.');
  return lines.join('\n');
}

/** Short reminder when only the balance is known (reminders list). */
export function shortReminderText(customerName: string, balance: number, oldestDays: number | null): string {
  return [
    '*Reminder — balance due*', '', `Hi ${customerName},`, '',
    `Your balance with us is *${amt(Math.max(0, balance))}*${oldestDays ? ` (oldest amount ${oldestDays} days)` : ''}.`,
    '', 'Please arrange payment when convenient. Thank you.',
  ].join('\n');
}

export function paymentConfirmationText(opts: { customerName: string; amount: number; note?: string }): string {
  const lines = ['*Payment received — thank you*', '', `Dear ${opts.customerName},`, '', `We have recorded your payment of *${amt(opts.amount)}* on ${new Date().toLocaleString()}.`];
  if (opts.note?.trim()) lines.push('', `Reference: ${opts.note.trim()}`);
  lines.push('', 'If anything looks incorrect, please reply and we will fix it.');
  return lines.join('\n');
}

const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c] as string);

/** Printable statement: A4 page or an 80 mm slip. */
export function statementHtml(opts: { shopName?: string; customerName: string; phone?: string | null; statement: Statement; paper: 'a4' | '80mm' }): string {
  const { statement: s, paper } = opts;
  const range = s.from || s.to ? `${s.from ? d(s.from) : 'Start'} – ${s.to ? d(s.to) : 'Today'}` : 'All entries';
  const narrow = paper === '80mm';
  const rows = s.lines
    .map((l) =>
      narrow
        ? `<tr><td>${esc(d(l.entry.created_at))}<br><small>${esc(l.kind)} ${esc(referenceLabel(l.entry))}</small></td><td class="r">${l.debit ? formatMoney(l.debit) : ''}${l.credit ? `−${formatMoney(l.credit)}` : ''}</td><td class="r">${formatMoney(l.running)}</td></tr>`
        : `<tr><td>${esc(d(l.entry.created_at))}</td><td>${esc(l.kind)}</td><td>${esc(referenceLabel(l.entry))}</td><td class="r">${l.debit ? formatMoney(l.debit, 2) : ''}</td><td class="r">${l.credit ? formatMoney(l.credit, 2) : ''}</td><td class="r">${formatMoney(l.running, 2)}</td></tr>`
    )
    .join('');
  const head = narrow ? '<tr><th>Date</th><th class="r">Amount</th><th class="r">Balance</th></tr>' : '<tr><th>Date</th><th>Type</th><th>Ref</th><th class="r">Debit</th><th class="r">Credit</th><th class="r">Balance</th></tr>';
  const cols = narrow ? 3 : 6;
  const css = narrow
    ? '@page{margin:0}body{font:11px/1.35 system-ui,sans-serif;width:80mm;margin:0;padding:3mm;box-sizing:border-box}h1{font-size:14px;margin:0 0 2px}'
    : '@page{size:A4;margin:14mm}body{font:12px/1.45 system-ui,sans-serif;margin:0}h1{font-size:18px;margin:0 0 4px}';
  return `<!doctype html><html><head><meta charset="utf-8">${narrow ? '<meta name="myshop-paper-width-mm" content="80">' : ''}<title>Statement — ${esc(opts.customerName)}</title><style>${css}
table{width:100%;border-collapse:collapse;margin-top:8px}th,td{padding:3px 4px;border-bottom:1px solid #ddd;text-align:left;vertical-align:top}.r{text-align:right}
.muted{color:#555}.tot td{font-weight:700;border-top:2px solid #000}</style></head><body>
${opts.shopName ? `<div class="muted">${esc(opts.shopName)}</div>` : ''}<h1>Khata statement</h1>
<div><b>${esc(opts.customerName)}</b>${opts.phone ? ` · ${esc(opts.phone)}` : ''}</div><div class="muted">${esc(range)} · printed ${esc(new Date().toLocaleString())}</div>
<table><thead>${head}</thead><tbody><tr><td colspan="${cols - 1}">Opening balance</td><td class="r">${formatMoney(s.opening, 2)}</td></tr>${rows}
<tr class="tot"><td colspan="${cols - 1}">Closing balance (${esc(CURRENCY)})</td><td class="r">${formatMoney(s.closing, 2)}</td></tr></tbody></table></body></html>`;
}

/** CSV of the lines on screen (Export). */
export function ledgerCsv(lines: LedgerLine[]): string {
  const q = (v: unknown) => `"${String(v ?? '').replace(/"/g, '""')}"`;
  const head = ['Date', 'Type', 'Reference', 'Debit', 'Credit', 'Balance', 'Note'];
  return [head, ...lines.map((l) => [new Date(l.entry.created_at).toISOString(), l.kind, referenceLabel(l.entry), l.debit || '', l.credit || '', l.running, l.entry.note ?? ''])]
    .map((r) => r.map(q).join(','))
    .join('\r\n');
}
