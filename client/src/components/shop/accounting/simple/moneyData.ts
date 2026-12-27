import {readExpenses} from '../../expenses/readExpenses'
import {completeReport} from '../../../../../../server/shared/completeReport';
/**
 * Figures for the Accounting simple tabs, read from existing endpoints only:
 *   /shop/accounting/sales-by-source, /daily-trend, /reports/daily/profit-summary, /bank-balances
 *   /shop/expenses, /shop/expenses/reports/summary, /reports/category-wise
 *   /shop/procurement/purchase-bills, /supplier-payments
 *   /shop/khata/summary
 *   /shop/reports/data/sales/payment-method-summary, /financial/cost-of-goods-sold
 */
import { useCallback, useEffect, useState } from 'react';
import { accountingApi, expensesApi, khataApi, procurementApi } from '../../../../services/shopApi';
import { reportsApi } from '../../../../services/reportsApi';
import { inMonth, ymdOf, type MonthRange } from './month';

export interface Loaded<T> {
  data: T | null;
  error: string | null;
  loading: boolean;
  reload: () => void;
}

/** Runs `fn` whenever `key` changes; a failure leaves `data` null and fills `error`. */
export function useLoad<T>(fn: () => Promise<T>, key: string): Loaded<T> {
  const [state, setState] = useState<{ data: T | null; error: string | null; loading: boolean }>({ data: null, error: null, loading: true });
  const [tick, setTick] = useState(0);
  useEffect(() => {
    let live = true;
    setState({data:null, loading:true, error:null});
    fn().then(
      (data) => live && setState({ data, error: null, loading: false }),
      (e: any) => live && setState({ data: null, error: String(e?.error || e?.message || 'Could not load'), loading: false })
    );
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, tick]);
  const reload = useCallback(() => setTick((t) => t + 1), []);
  return { ...state, reload };
}

const n = (v: unknown) => {
  const x = Number(v);
  return Number.isFinite(x) ? x : 0;
};
/** A correction's original and its mirror both stay out of simple totals (the corrected row counts). */
const counted = (row: any) => row?.correction_status !== 'reversed' && row?.correction_status !== 'reversal';

export interface SalesFigures {
  movements?: {riderHeld:number;handovers:number;drawings:number;net:number;khata:number};
  sales: number;
  receipts: number;
  returns: number;
}
export async function loadSales(r: MonthRange): Promise<SalesFigures> {
  const d = await accountingApi.getSalesBySource(r.fromIso, r.toIsoInclusive);
  return {
    movements:(d as any)?.movements,
    sales: n(d?.pos?.netRevenue) + n(d?.mobile?.netRevenue ?? d?.mobile?.totalRevenue),
    receipts: n(d?.pos?.totalOrders) + n(d?.mobile?.totalOrders),
    returns: n(d?.pos?.totalReturns),
  };
}

/** Line margin (sales less item cost at time of sale, net of returns and cost corrections). */
export async function loadGrossProfit(r: MonthRange): Promise<number> {
  return (await loadProfitFigures(r)).gross;
}

/** uat.32: line margin (gross profit) and the month's posted stock losses less gains (51002), from the same call. */
export async function loadProfitFigures(r: MonthRange): Promise<{ gross: number; stockLosses: number }> {
  const d = await accountingApi.dailyProfitRange(r.fromIso, r.toIsoExclusive);
  return { gross: n(d?.totalProfit), stockLosses: n(d?.stockLosses) };
}

export async function loadCogs(r: MonthRange): Promise<number> {
  const d = await completeReport('cost-of-goods-sold',500,offset=>reportsApi.reportData({ category: 'financial', slug: 'cost-of-goods-sold', from: r.fromYmd, to: r.toYmd, limit:500,offset, shopWide: true }));
  const i = d.columns.findIndex((c) => /cogs/i.test(c));
  if (i < 0) return 0;
  return (d.rows || []).reduce((s, row) => s + n(row[i]), 0);
}

const fields = ['Tender','Distinct receipts','Retained PKR','Credit PKR','COD invoiced PKR','Unallocated PKR','Refunds PKR'] as const;
export interface TenderRow {
  method: string;
  receipts: number;
  retained: number;
  credit: number;
  cod: number;
  unallocated: number;
  refunds: number;
}
type TenderReport = { details: TenderRow[]; total: TenderRow };
const invalid = (): never => { throw new Error('Tender breakdown unavailable. Retry or verify the Payment Method Summary report'); };

export function parseTenders(data: Pick<Awaited<ReturnType<typeof reportsApi.reportData>>, 'columns'|'rows'|'total'|'rowKinds'>): TenderReport {
  if (!Array.isArray(data?.columns) || !Array.isArray(data.rows) || data.total !== data.rows.length ||
      (data.rowKinds && data.rowKinds.length !== data.rows.length)) return invalid();
  const indices = fields.map(field => data.columns.indexOf(field));
  if (indices.some((i,j)=>i<0 || i!==data.columns.lastIndexOf(fields[j]))) return invalid();
  const empty = {method:'All receipts', receipts:0,retained:0,credit:0,cod:0,unallocated:0,refunds:0};
  if (!data.rows.length) return {details:[],total:empty};
  const details: TenderRow[] = [];
  let total: TenderRow | undefined;
  const names = new Set<string>();
  for (const [i,row] of data.rows.entries()) {
    if (!Array.isArray(row)) return invalid();
    const method = row[indices[0]];
    if (typeof method !== 'string' || !method.trim() || names.has(method)) return invalid();
    names.add(method);
    const [receipts, retained, credit, cod, unallocated, refunds] = indices.slice(1).map(k=>{
      const v = row[k];
      if (typeof v !== 'number' || !Number.isSafeInteger(Math.round(v*100)) || Math.abs(Math.round(v*100)-v*100)>1e-5) return invalid();
      return v;
    });
    const aggregate = method === 'All receipts';
    if (!Number.isInteger(receipts) || receipts < 0 || (data.rowKinds && data.rowKinds[i] !== (aggregate?'total':'detail'))) return invalid();
    const line = {method,receipts,retained,credit,cod,unallocated,refunds};
    if (aggregate) total=line;
    else details.push(line);
  }
  if (!total || !details.length || details.some(x=>x.receipts>total!.receipts) ||
      details.reduce((n,x)=>n+x.receipts,0)<total.receipts) return invalid();
  for (const field of ['retained','credit','cod','unallocated','refunds'] as const) {
    if (details.reduce((n,x)=>n+Math.round(x[field]*100),0)!==Math.round(total[field]*100)) return invalid();
  }
  return {details,total};
}
export async function loadTenders(r: MonthRange): Promise<TenderReport> {
  return parseTenders(await reportsApi.reportData({category:'sales',slug:'payment-method-summary',from:r.fromYmd,to:r.toYmd,shopWide:true}));
}

export type TenderGroup = 'hybrid' | 'cash' | 'khata' | 'split' | 'other';
export function tenderGroup(method: string): TenderGroup {
  const m = method.trim().toLowerCase();
  if (m === 'hybrid cod') return 'hybrid';
  if (m === 'cash' || m === 'cod') return 'cash';
  if (/khata|credit|account/.test(m)) return 'khata';
  if (/multiple|split|mixed/.test(m)) return 'split';
  return 'other';
}
/** Plain name for a stored payment method. */
export function tenderName(method: string): string {
  const g = tenderGroup(method);
  if (g === 'cash') return 'Cash';
  if (g === 'khata') return 'On khata';
  if (g === 'split') return 'Split payment';
  return method || 'Other';
}

export interface DayRow {
  day: string;
  receipts: number;
  sales: number;
}
export async function loadByDay(r: MonthRange): Promise<DayRow[]> {
  const d = await accountingApi.getDailyTrend({ from: r.fromIso, to: r.toIsoInclusive });
  const map = new Map<string, DayRow>();
  const add = (rows: any[]) => {
    for (const x of rows || []) {
      const day = ymdOf(x?.day);
      if (!day) continue;
      const row = map.get(day) ?? { day, receipts: 0, sales: 0 };
      row.receipts += n(x.order_count);
      row.sales += n(x.revenue);
      map.set(day, row);
    }
  };
  add(d?.pos);
  add(d?.mobile);
  return [...map.values()].sort((a, b) => b.day.localeCompare(a.day));
}

export interface CategoryTotal {
  id: string | null;
  name: string;
  total: number;
}
export interface ExpenseFigures {
  total: number;
  byCategory: CategoryTotal[];
}
export async function loadExpenseFigures(r: MonthRange): Promise<ExpenseFigures> {
  const [sum, cats] = await Promise.all([expensesApi.reports.summary(r.fromYmd, r.toYmd), expensesApi.reports.categoryWise(r.fromYmd, r.toYmd)]);
  return {
    total: n(sum?.total),
    byCategory: (cats || []).map((c: any) => ({ id: c.categoryId ?? null, name: String(c.categoryName || 'Uncategorised'), total: n(c.total) })),
  };
}

export async function loadExpenseRows(r: MonthRange, categoryId: string | null): Promise<{ rows: any[]; total: number }> {
  const data=await readExpenses({ fromDate: r.fromYmd, toDate: r.toYmd, categoryId: categoryId || undefined });
  // The expense service returns camelCase fields. Preserve older local rows too.
  return {...data,rows:data.rows.map(e=>({
    ...e,
    expense_date:e.expenseDate??e.expense_date,
    category_name:e.categoryName??e.category_name,
    payment_account_name:e.paymentAccountName??e.payment_account_name,
    payment_method:e.paymentMethod??e.payment_method,
    correction_status:e.correctionStatus??e.correction_status,
    payee_name:e.payeeName??e.payee_name,
    vendor_name:e.vendorName??e.vendor_name
  }))};
}

export interface Bill {
  id: string;
  number: string;
  date: string;
  dueDate: string | null;
  supplier: string;
  amount: number;
  paid: number;
  due: number;
}
export interface PurchaseFigures {
  monthBills: Bill[];
  bought: number;
  suppliers: number;
  paid: number;
  paidByMethod: { method: string; amount: number }[];
  stillToPay: number;
  openBills: number;
  nextDue: string | null;
}
const toBill = (b: any): Bill => ({
  id: String(b.id),
  number: String(b.bill_number ?? ''),
  date: String(b.bill_date ?? ''),
  dueDate: b.due_date ? String(b.due_date) : null,
  supplier: String(b.supplier_name ?? ''),
  amount: n(b.total_amount),
  paid: n(b.paid_amount),
  due: n(b.balance_due),
});
/** Posted bills only: drafts and cancelled corrections are not stock bought. */
const postedBill = (b: any) => b?.status !== 'Draft' && b?.is_posted !== false && b?.is_posted !== 0 && counted(b);

export async function loadPurchases(r: MonthRange): Promise<PurchaseFigures> {
  const [billsRaw, paysRaw] = await Promise.all([procurementApi.getPurchaseBills(), procurementApi.getSupplierPayments()]);
  const posted = (billsRaw || []).filter(postedBill);
  const monthBills = posted.filter((b: any) => inMonth(b.bill_date, r)).map(toBill);
  const open = posted.map(toBill).filter((b) => b.due > 0.005);
  const pays = (paysRaw || []).filter((p: any) => counted(p) && inMonth(p.payment_date, r));
  const byMethod = new Map<string, number>();
  for (const p of pays) byMethod.set(String(p.payment_method || 'Other'), (byMethod.get(String(p.payment_method || 'Other')) || 0) + n(p.amount));
  const dues = open.map((b) => b.dueDate).filter((d): d is string => !!d).sort();
  return {
    monthBills,
    bought: monthBills.reduce((s, b) => s + b.amount, 0),
    suppliers: new Set(monthBills.map((b) => b.supplier)).size,
    paid: pays.reduce((s: number, p: any) => s + n(p.amount), 0),
    paidByMethod: [...byMethod.entries()].map(([method, amount]) => ({ method, amount })),
    stillToPay: open.reduce((s, b) => s + b.due, 0),
    openBills: open.length,
    nextDue: dues[0] ?? null,
  };
}

export interface MoneyPlace {
  name: string;
  amount: number;
}
export interface WhereMoney {
  accounts: MoneyPlace[];
  customersOwe: number | null;
}
export async function loadWhereMoney(): Promise<WhereMoney> {
  const [banks, khata] = await Promise.all([accountingApi.getBankBalances(), khataApi.getSummary().catch(() => null)]);
  return {
    accounts: (banks || []).map((b: any) => ({ name: String(b.name ?? b.chart_name ?? ''), amount: n(b.balance) })),
    customersOwe: khata ? khata.reduce((s, k) => s + Math.max(0, n(k.balance)), 0) : null,
  };
}
