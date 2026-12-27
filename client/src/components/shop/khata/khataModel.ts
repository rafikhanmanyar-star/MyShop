/**
 * Khata — pure helpers shared by the list, the ledger, the receive-payment dialog and the statement.
 * No API calls here; everything works from the rows the page already loaded.
 */
import type { KhataLedgerEntry, KhataSummaryRow } from '../../../services/shopApi';
import { CURRENCY } from '../../../constants';

export const PAID_EPS = 0.009;
export const OVERDUE_AFTER_DAYS = 30;
/** "Due for reminder": overdue and no payment for this many days. */
export const REMIND_AFTER_NO_PAYMENT_DAYS = 14;

export type KhataContact = { id: string; name: string; contact_no: string | null; company_name?: string | null; address?: string | null };

export const roundMoney = (n: number) => Math.round(n * 100) / 100;
export const formatMoney = (n: number, min = 0, max = 2) =>
  n.toLocaleString('en-PK', { minimumFractionDigits: min, maximumFractionDigits: max });
export const money = (n: number) => `${CURRENCY} ${formatMoney(n)}`;

export function daysSince(dateStr: string | null | undefined, now = Date.now()): number {
  const t = dateStr ? new Date(dateStr).getTime() : NaN;
  if (!Number.isFinite(t)) return 0;
  return Math.max(0, Math.floor((now - t) / 86400000));
}

export const shortDate = (iso: string) =>
  new Date(iso).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: '2-digit' });

/** Receipt # for the POS lookup — from the joined sale or parsed from the note (e.g. "Sale SALE-…"). */
export function saleInvoiceOf(entry: KhataLedgerEntry): string | null {
  const sn = entry.sale_number?.trim();
  if (sn && /^SALE-/i.test(sn)) return sn;
  const m = entry.note?.trim().match(/SALE-\d+/i);
  return m ? m[0] : null;
}

export function referenceLabel(entry: KhataLedgerEntry): string {
  const inv = saleInvoiceOf(entry);
  if (inv) return inv;
  if (entry.sale_number?.trim()) return entry.sale_number.trim();
  const short = entry.id.replace(/-/g, '').slice(0, 8).toUpperCase();
  return entry.type === 'credit' ? `RCP-${short}` : `INV-${short}`;
}

export type EntryKind = 'Sale' | 'Payment' | 'Return' | 'Adjustment' | 'Opening';

export function entryKind(entry: KhataLedgerEntry): EntryKind {
  const n = (entry.note || '').toLowerCase();
  if (entry.type === 'credit') return n.includes('credit note') || n.includes('return') || n.includes('cn-') ? 'Return' : 'Payment';
  if (entry.order_id || saleInvoiceOf(entry)) return 'Sale';
  if (n.includes('opening')) return 'Opening';
  return 'Adjustment';
}

export const kindTone = (k: EntryKind): 'muted' | 'ok' | 'info' | 'warn' =>
  k === 'Payment' ? 'ok' : k === 'Return' ? 'info' : k === 'Sale' ? 'muted' : 'warn';

/** Debit rows: amount still owed on the line (server: linked credits + unlinked credits oldest first). */
export function debitRemaining(entry: KhataLedgerEntry): number {
  if (entry.type !== 'debit') return 0;
  const r = entry.remaining_debit;
  if (typeof r === 'number' && Number.isFinite(r)) return Math.max(0, r);
  return entry.amount;
}

export const isOpenDebit = (e: KhataLedgerEntry) => e.type === 'debit' && debitRemaining(e) > PAID_EPS;

export function sortOldestFirst(rows: KhataLedgerEntry[]): KhataLedgerEntry[] {
  return [...rows].sort((a, b) => {
    const d = new Date(a.created_at).getTime() - new Date(b.created_at).getTime();
    return d !== 0 ? d : String(a.id).localeCompare(String(b.id));
  });
}

/** Apply a payment to the chosen debits oldest-first, allowing a partial on the last one covered. */
export function allocateToDebits(
  orderedUnpaid: KhataLedgerEntry[],
  selectedIds: string[],
  paymentAmount: number
): Array<{ debitLedgerId: string; amount: number }> {
  const chosen = new Set(selectedIds);
  let remaining = roundMoney(paymentAmount);
  const out: Array<{ debitLedgerId: string; amount: number }> = [];
  for (const inv of orderedUnpaid) {
    if (!chosen.has(inv.id)) continue;
    if (remaining <= PAID_EPS) break;
    const due = roundMoney(debitRemaining(inv));
    if (due <= PAID_EPS) continue;
    const apply = roundMoney(Math.min(due, remaining));
    if (apply <= PAID_EPS) continue;
    out.push({ debitLedgerId: inv.id, amount: apply });
    remaining = roundMoney(remaining - apply);
  }
  return out;
}

/** What the saved payment description will read (the server builds it from the same parts). */
export function paymentDescriptionPreview(invoices: Array<{ ref: string; amount: number }>, total: number, note?: string): string {
  let text = `Payment ${formatMoney(total, 2)} — Invoices: ${invoices.map((i) => `${i.ref} (${formatMoney(i.amount, 2)})`).join('; ')}`;
  if (note?.trim()) text += ` — ${note.trim()}`;
  return text;
}

export interface CustomerRow {
  id: string;
  name: string;
  phone: string | null;
  balance: number;
  /** Age in days of the oldest open debit; null when nothing is open. */
  oldestOpenDays: number | null;
  overdueAmount: number;
  lastActivity: string | null;
  lastPayment: string | null;
}

/** One row per customer: the khata summary plus customers with no entries yet (balance 0). */
export function buildCustomerRows(summary: KhataSummaryRow[], contacts: KhataContact[], ledger: KhataLedgerEntry[], now = Date.now()): CustomerRow[] {
  const byId = new Map<string, CustomerRow>();
  const contactById = new Map(contacts.map((c) => [c.id, c]));
  for (const s of summary) {
    byId.set(s.customer_id, {
      id: s.customer_id, name: s.customer_name, phone: contactById.get(s.customer_id)?.contact_no ?? null, balance: Number(s.balance) || 0,
      oldestOpenDays: null, overdueAmount: 0, lastActivity: null, lastPayment: null,
    });
  }
  for (const c of contacts) {
    if (!byId.has(c.id)) byId.set(c.id, { id: c.id, name: c.name, phone: c.contact_no, balance: 0, oldestOpenDays: null, overdueAmount: 0, lastActivity: null, lastPayment: null });
  }
  for (const e of ledger) {
    const row = byId.get(e.customer_id);
    if (!row) continue;
    if (!row.lastActivity || e.created_at > row.lastActivity) row.lastActivity = e.created_at;
    if (e.type === 'credit' && entryKind(e) === 'Payment' && (!row.lastPayment || e.created_at > row.lastPayment)) row.lastPayment = e.created_at;
    if (isOpenDebit(e)) {
      const d = daysSince(e.created_at, now);
      if (row.oldestOpenDays == null || d > row.oldestOpenDays) row.oldestOpenDays = d;
      if (d > OVERDUE_AFTER_DAYS) row.overdueAmount += debitRemaining(e);
    }
  }
  return [...byId.values()];
}

export type ListFilter = 'all' | 'balance' | 'overdue' | 'limit' | 'paid';
export type ListSort = 'balance' | 'oldest' | 'name' | 'activity';

export const isOverdue = (r: CustomerRow) => r.balance > PAID_EPS && (r.oldestOpenDays ?? 0) > OVERDUE_AFTER_DAYS;

export function filterAndSort(rows: CustomerRow[], filter: ListFilter, sort: ListSort, q: string): CustomerRow[] {
  const t = q.trim().toLowerCase();
  const digits = t.replace(/\D/g, '');
  // "0300…" typed matches the stored "92300…".
  const phoneQ = digits.startsWith('0') ? digits.slice(1) : digits;
  const out = rows.filter((r) => {
    if (filter === 'balance' && r.balance <= PAID_EPS) return false;
    if (filter === 'overdue' && !isOverdue(r)) return false;
    if (filter === 'paid' && Math.abs(r.balance) > PAID_EPS) return false;
    if (filter === 'limit') return false; // no credit limit stored yet
    if (!t) return true;
    return r.name.toLowerCase().includes(t) || (phoneQ.length >= 3 && (r.phone ?? '').replace(/\D/g, '').includes(phoneQ));
  });
  const byName = (a: CustomerRow, b: CustomerRow) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' });
  out.sort((a, b) => {
    if (sort === 'name') return byName(a, b);
    if (sort === 'oldest') return (b.oldestOpenDays ?? -1) - (a.oldestOpenDays ?? -1) || b.balance - a.balance;
    if (sort === 'activity') return (b.lastActivity ?? '').localeCompare(a.lastActivity ?? '') || byName(a, b);
    return b.balance - a.balance || byName(a, b);
  });
  return out;
}

/** Customers to remind: overdue, and no payment in the last 14 days. */
export function dueForReminder(rows: CustomerRow[], now = Date.now()): CustomerRow[] {
  return rows
    .filter((r) => isOverdue(r) && (!r.lastPayment || daysSince(r.lastPayment, now) > REMIND_AFTER_NO_PAYMENT_DAYS))
    .sort((a, b) => b.overdueAmount - a.overdueAmount);
}

export interface LedgerLine {
  entry: KhataLedgerEntry;
  kind: EntryKind;
  debit: number;
  credit: number;
  running: number;
}

/** Oldest first, with the running balance after each line. */
export function ledgerLines(entries: KhataLedgerEntry[]): LedgerLine[] {
  let running = 0;
  return sortOldestFirst(entries).map((entry) => {
    const debit = entry.type === 'debit' ? entry.amount : 0;
    const credit = entry.type === 'credit' ? entry.amount : 0;
    running = roundMoney(running + debit - credit);
    return { entry, kind: entryKind(entry), debit, credit, running };
  });
}

/** Payments received today across all customers. */
export function collectedToday(ledger: KhataLedgerEntry[], now = new Date()): { amount: number; count: number } {
  const day = now.toDateString();
  const rows = ledger.filter((e) => e.type === 'credit' && entryKind(e) === 'Payment' && !e.correction_status && new Date(e.created_at).toDateString() === day);
  const groups = new Set(rows.map((e) => e.payment_group_id || `${e.created_at}|${e.note ?? ''}`));
  return { amount: roundMoney(rows.reduce((s, e) => s + e.amount, 0)), count: groups.size };
}
