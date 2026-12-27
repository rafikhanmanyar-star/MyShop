/**
 * Purchases page: pure helpers for the bill list, KPI row, supplier split view and payments list.
 * Read-only views over the rows the procurement API already returns (purchase bills and supplier
 * payments); nothing here posts, pays or changes stock.
 */
import { localYmd } from '../../../utils/localYmd';
import type { BadgeTone } from '../../ui/Badge';

export type BillFilter = 'all' | 'draft' | 'due' | 'overdue' | 'paid' | 'reversed';

export const BILL_FILTERS: { id: BillFilter; label: string }[] = [
  { id: 'all', label: 'All' },
  { id: 'draft', label: 'Drafts' },
  { id: 'due', label: 'Unpaid / partly' },
  { id: 'overdue', label: 'Overdue' },
  { id: 'paid', label: 'Paid' },
  { id: 'reversed', label: 'Reversed' },
];

export const num = (v: unknown): number => {
  const n = typeof v === 'number' ? v : parseFloat(String(v ?? '').replace(/,/g, ''));
  return Number.isFinite(n) ? n : 0;
};

export const money = (n: number): string =>
  `${n < 0 ? '−' : ''}${Math.abs(n).toLocaleString('en-PK', { minimumFractionDigits: 0, maximumFractionDigits: 2 })}`;

export const isDraft = (b: any): boolean => b?.is_posted === false || b?.is_posted === 0;

export const billTotal = (b: any): number => num(b?.total_amount ?? b?.totalAmount);
export const billBalance = (b: any): number => num(b?.balance_due ?? b?.balanceDue);
export const billPaid = (b: any): number => num(b?.paid_amount ?? b?.paidAmount);
export const billNumber = (b: any): string => String(b?.bill_number ?? b?.billNumber ?? '');
export const billSupplierId = (b: any): string => String(b?.supplier_id ?? b?.supplierId ?? '');
export const billDateYmd = (b: any): string => localYmd(b?.bill_date ?? b?.billDate);
export const billDueYmd = (b: any): string => localYmd(b?.due_date ?? b?.dueDate);
export const paymentDateYmd = (p: any): string => localYmd(p?.payment_date ?? p?.paymentDate);

/** Reversed originals, their reversal rows and corrected originals no longer count as open bills. */
export const isCorrectionRow = (b: any): boolean =>
  b?.correction_status === 'reversed' || b?.correction_status === 'reversal' || b?.correction_status === 'corrected';

export function billStatus(b: any): { label: string; tone: BadgeTone } {
  if (isDraft(b)) return { label: 'Draft', tone: 'muted' };
  if (b?.correction_status === 'reversed') return { label: 'Reversed', tone: 'muted' };
  if (b?.correction_status === 'corrected') return { label: 'Corrected', tone: 'muted' };
  if (b?.correction_status === 'reversal') return { label: 'Reversal', tone: 'info' };
  if (billBalance(b) <= 0) return { label: 'Paid', tone: 'ok' };
  if (billPaid(b) > 0 || String(b?.status ?? '') === 'Partial') return { label: 'Partly paid', tone: 'warn' };
  return { label: 'Unpaid', tone: 'bad' };
}

export function billMatchesFilter(b: any, f: BillFilter): boolean {
  if (f === 'all') return true;
  if (f === 'draft') return isDraft(b);
  if (f === 'reversed') return isCorrectionRow(b);
  if (isDraft(b) || isCorrectionRow(b)) return false;
  if (f === 'overdue') return overdueDays(b) != null;
  if (f === 'due') return billBalance(b) > 0;
  return billBalance(b) <= 0; // paid
}

export function billMatchesSearch(b: any, q: string, supplierName: string): boolean {
  const t = q.trim().replace(/^#/, "").toLowerCase();
  if (!t) return true;
  return (
    billNumber(b).toLowerCase().includes(t) ||
    supplierName.toLowerCase().includes(t) ||
    String(b?.notes ?? '').toLowerCase().includes(t) ||
    billDateYmd(b).includes(t) || billDueYmd(b).includes(t) ||
    billStatus(b).label.toLowerCase().includes(t) ||
    String(billTotal(b)).includes(t.replace(/,/g, ""))
  );
}

const ymdOf = (d: Date) =>
  `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

/** Days past due (> 0) for an open bill, else null. */
export function overdueDays(b: any, today: Date = new Date()): number | null {
  const due = billDueYmd(b);
  if (!due || billBalance(b) <= 0 || isDraft(b) || isCorrectionRow(b) || /^(cancelled|canceled|void)$/i.test(b?.status ?? '')) return null;
  const a = new Date(`${due}T12:00:00`).getTime();
  const t = new Date(`${ymdOf(today)}T12:00:00`).getTime();
  const d = Math.round((t - a) / 86400000);
  return d > 0 ? d : null;
}

export interface PurchaseKpis {
  boughtThisMonth: number;
  billsThisMonth: number;
  boughtLastMonth: number;
  owed: number;
  openBills: number;
  dueSoon: number;
  dueSoonBills: number;
  overdueBills: number;
}

/** Posted bills only. Reversal rows carry negative totals, so a reversed bill nets to zero. */
export function computeKpis(bills: any[], today: Date = new Date()): PurchaseKpis {
  const ym = ymdOf(today).slice(0, 7);
  const prev = new Date(today.getFullYear(), today.getMonth() - 1, 1);
  const prevYm = ymdOf(prev).slice(0, 7);
  const soon = new Date(today);
  soon.setDate(soon.getDate() + 7);
  const soonYmd = ymdOf(soon);
  const k: PurchaseKpis = { boughtThisMonth: 0, billsThisMonth: 0, boughtLastMonth: 0, owed: 0, openBills: 0, dueSoon: 0, dueSoonBills: 0, overdueBills: 0 };
  for (const b of bills) {
    if (isDraft(b)) continue;
    const m = billDateYmd(b).slice(0, 7);
    if (m === ym) {
      k.boughtThisMonth += billTotal(b);
      if (!isCorrectionRow(b)) k.billsThisMonth += 1;
    } else if (m === prevYm) k.boughtLastMonth += billTotal(b);
    const bal = billBalance(b);
    if (bal > 0 && !isCorrectionRow(b)) {
      k.owed += bal;
      k.openBills += 1;
      const due = billDueYmd(b);
      if (due && due <= soonYmd) {
        k.dueSoon += bal;
        k.dueSoonBills += 1;
      }
      if (overdueDays(b, today) != null) k.overdueBills += 1;
    }
  }
  return k;
}

export function pctChange(now: number, before: number): { value: string; dir: 'up' | 'down' | 'flat' } | undefined {
  if (!(before > 0)) return undefined;
  const p = Math.round(((now - before) / before) * 100);
  return { value: `${p > 0 ? '+' : ''}${p}% vs last month`, dir: p > 0 ? 'up' : p < 0 ? 'down' : 'flat' };
}

export interface LedgerLine {
  key: string;
  date: string;
  entry: string;
  kind: 'bill' | 'payment';
  bill: number;
  paid: number;
  balance: number;
}

/** Supplier ledger oldest first with a running balance: posted bills add, payments subtract. */
export function supplierLedger(bills: any[], payments: any[], supplierId: string): LedgerLine[] {
  const rows: Omit<LedgerLine, 'balance'>[] = [];
  for (const b of bills) {
    if (billSupplierId(b) !== supplierId || isDraft(b)) continue;
    const st = billStatus(b);
    rows.push({
      key: `b:${b.id}`,
      date: billDateYmd(b),
      entry: `${b?.correction_status === 'reversal' ? 'Reversal' : 'Bill'} #${billNumber(b)}${st.label === 'Reversed' || st.label === 'Corrected' ? ` (${st.label.toLowerCase()})` : ''}`,
      kind: 'bill',
      bill: billTotal(b),
      paid: 0,
    });
  }
  for (const p of payments) {
    if (String(p?.supplier_id ?? '') !== supplierId) continue;
    const method = String(p?.payment_method ?? '').trim();
    rows.push({
      key: `p:${p.id}`,
      date: paymentDateYmd(p),
      entry: `Payment${method ? ` · ${method}` : ''}${p?.allocated_bill_numbers ? ` · ${p.allocated_bill_numbers}` : ''}`,
      kind: 'payment',
      bill: 0,
      paid: num(p?.amount),
    });
  }
  rows.sort((a, b) => (a.date === b.date ? (a.kind === b.kind ? 0 : a.kind === 'bill' ? -1 : 1) : a.date < b.date ? -1 : 1));
  let run = 0;
  return rows.map((r) => {
    run += r.bill - r.paid;
    return { ...r, balance: run };
  });
}

/** Oldest open posted bill of a supplier (the one "Pay supplier" settles first). */
export function oldestOpenBill(bills: any[], supplierId: string): any | null {
  const open = bills.filter((b) => billSupplierId(b) === supplierId && !isDraft(b) && !isCorrectionRow(b) && billBalance(b) > 0);
  open.sort((a, b) => (billDateYmd(a) < billDateYmd(b) ? -1 : billDateYmd(a) > billDateYmd(b) ? 1 : 0));
  return open[0] ?? null;
}

export type PaymentPeriod = 'month' | 'last' | 'all';

export function paymentInPeriod(p: any, period: PaymentPeriod, today: Date = new Date()): boolean {
  if (period === 'all') return true;
  const d = paymentDateYmd(p).slice(0, 7);
  const ref = period === 'month' ? today : new Date(today.getFullYear(), today.getMonth() - 1, 1);
  return d === ymdOf(ref).slice(0, 7);
}

export const shortDate = (ymd: string): string => {
  if (!ymd) return '—';
  const d = new Date(`${ymd.slice(0, 10)}T12:00:00`);
  return Number.isNaN(d.getTime()) ? ymd : d.toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' });
};
