/**
 * Turns server answers into the shapes the dashboard widgets draw. Pure functions (tested directly).
 */
import { localYmd } from '../../utils/localYmd';
import type { ApAging, OpenShift, ReportDataResponse, ShiftStatsLite, TrendRow } from './dashboardApi';
import { daysSince, MONTHS, num, shortDay, weekdayOf } from './periods';

export interface Point {
  label: string;
  value: number;
  note?: string;
}

export interface TrendSeries {
  keys: string[];
  labels: string[];
  current: number[];
  previous: number[];
  orders: number[];
}

export interface LowStockRow {
  key: string;
  name: string;
  warehouse: string;
  onHand: number | null;
  reorder: number | null;
  gap: number | null;
  sold7: number | null;
  daysLeft: number | null;
}

export interface OverdueRow {
  customer: string;
  balance: number;
  days: number;
}

export interface KhataView {
  total: number;
  customers: number;
  overdue: number;
  overdueCount: number;
  buckets: Point[];
  overdueRows: OverdueRow[];
}

export interface CounterRow {
  id: string;
  counter: string;
  cashier: string;
  openedAt: string | null;
  store: string | null;
  isDay: boolean;
  receipts: number | null;
  sales: number | null;
  expectedCash: number | null;
}

/** A report answered with a notice row ("No open balances…") has no data. */
export function reportRows(r: ReportDataResponse | null | undefined): (string | number | null)[][] {
  if (!r || !Array.isArray(r.rows) || r.columns?.[0] === 'Notice') return [];
  return r.rows;
}

/** Revenue per shop day (POS net of returns + mobile), from `/accounting/daily-trend`. */
export function trendByDay(raw: { pos?: TrendRow[]; mobile?: TrendRow[] } | null | undefined) {
  const revenue = new Map<string, number>();
  const orders = new Map<string, number>();
  for (const row of [...(raw?.pos ?? []), ...(raw?.mobile ?? [])]) {
    const key = localYmd(row.day);
    if (!key) continue;
    revenue.set(key, (revenue.get(key) ?? 0) + num(row.revenue));
    orders.set(key, (orders.get(key) ?? 0) + num(row.order_count));
  }
  return { revenue, orders };
}

export function buildTrend(
  raw: { pos?: TrendRow[]; mobile?: TrendRow[] } | null | undefined,
  currentKeys: string[],
  previousKeys: string[]
): TrendSeries {
  const { revenue, orders } = trendByDay(raw);
  return {
    keys: currentKeys,
    labels: currentKeys.map(shortDay),
    current: currentKeys.map((k) => Math.round(revenue.get(k) ?? 0)),
    previous: previousKeys.map((k) => Math.round(revenue.get(k) ?? 0)),
    orders: currentKeys.map((k) => orders.get(k) ?? 0),
  };
}

const WEEKDAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];

/** Average sales per weekday over the given days (Monday first). */
export function weekdayAverages(raw: { pos?: TrendRow[]; mobile?: TrendRow[] } | null | undefined, keys: string[]): Point[] {
  const { revenue } = trendByDay(raw);
  const sum = new Array(7).fill(0);
  const count = new Array(7).fill(0);
  for (const k of keys) {
    const i = (weekdayOf(k) + 6) % 7;
    sum[i] += revenue.get(k) ?? 0;
    count[i] += 1;
  }
  return WEEKDAYS.map((label, i) => ({ label, value: count[i] ? Math.round(sum[i] / count[i]) : 0 }));
}

/** Largest parts first, the rest folded into "Other". */
export function topWithOther(points: Point[], keep: number): Point[] {
  const sorted = [...points].filter((p) => p.value > 0).sort((a, b) => b.value - a.value);
  if (sorted.length <= keep + 1) return sorted;
  const rest = sorted.slice(keep).reduce((a, p) => a + p.value, 0);
  return [...sorted.slice(0, keep), { label: 'Other', value: rest }];
}

export function paymentLabel(method: unknown): string {
  const m = String(method ?? '').trim();
  if (!m) return 'Other';
  const l = m.toLowerCase();
  if (l === 'cash') return 'Cash';
  if (l.includes('khata') || l.includes('credit')) return 'Khata';
  if (l.includes('card') || l.includes('bank')) return 'Card / bank';
  if (l.includes('wallet') || l.includes('jazz') || l.includes('easypaisa') || l.includes('mobile')) return 'Wallets';
  return m.charAt(0).toUpperCase() + m.slice(1);
}

/** Payment mix, merging methods that read the same in plain words. */
export function paymentMix(r: ReportDataResponse | null | undefined): Point[] {
  const byLabel = new Map<string, number>();
  const retained = r?.columns.indexOf('Retained PKR') ?? -1;
  const field = retained < 0 ? r?.columns.indexOf('Revenue') : retained;
  const key = r?.columns.indexOf(retained < 0 ? 'Payment' : 'Tender');
  if(field==null || key==null || key<0 || field<0) return [];
  for (const [i,row] of reportRows(r).entries()) {
    // pre-marker results must also ignore the aggregate during an upgrade
    if (r?.rowKinds ? r.rowKinds[i]!=='detail' : row[key]==='All receipts') continue;
    const value = row[field];
    if(typeof value!=='number' || !Number.isFinite(value))continue;
    const label = paymentLabel(row[key]);
    byLabel.set(label, (byLabel.get(label) ?? 0) + Math.round(value*100));
  }
  return [...byLabel.entries()].map(([label, value]) => ({ label, value:value/100 })).filter((p) => p.value !== 0).sort((a, b) => b.value - a.value);
}

/** Low stock with days left, from the low-stock report and 7 days of sold quantities (by SKU). */
export function lowStockRows(low: ReportDataResponse | null | undefined, sold7: ReportDataResponse | null | undefined): LowStockRow[] {
  const field=(...labels:string[])=>low?.columns.findIndex(c=>labels.includes(c))??-1;
  const qty=field('Units','On hand','Qty'), target=field('Threshold','Reorder','Reorder at');
  const local=field('Sold / 7 d');
  const value=(v:unknown)=>typeof v==='number' && Number.isFinite(v)?v:null;
  const legacy=field('On hand')>=0 && field('Reorder')>=0 && sold7 && sold7.rows.length===sold7.total;
  const soldBySku=new Map(reportRows(sold7).map(row=>[String(row[0]),value(row[2])]));
  return reportRows(low).map((row,i)=>{
    const sku=String(row[field('SKU')]??'');
    const onHand=value(row[qty]), reorder=value(row[target]);
    const sold=local>=0?value(row[local]):legacy && low?.rows.filter(r=>r[field('SKU')]===sku).length===1
      ?(soldBySku.has(sku)?soldBySku.get(sku)!:0):null;
    const warehouse=String(row[field('Warehouse')]??'');
    return {key:sku+'-'+warehouse+'-'+i,name:String(row[field('Product')]??sku),warehouse,
      onHand,reorder,gap:onHand==null||reorder==null?null:Math.max(0,reorder-onHand),sold7:sold,
      daysLeft:onHand==null?null:onHand<=0?0:sold!=null&&sold>0?Math.floor(7*onHand/sold):null};
  });
}

/**
 * Khata receivable and aging. Each customer's whole balance is placed by the age of their oldest
 * unpaid entry (the receivables-aging report gives one date per customer).
 */
export function khataView(arAging: ReportDataResponse | null | undefined, now = Date.now()): KhataView {
  const rows = reportRows(arAging).map((r) => ({ customer: String(r[0] ?? 'Customer'), balance: num(r[1]), days: daysSince(String(r[2] ?? ''), now) }));
  const bucket = (lo: number, hi: number) => rows.filter((r) => r.days >= lo && r.days <= hi).reduce((a, r) => a + r.balance, 0);
  const overdueRows = rows.filter((r) => r.days > 30).sort((a, b) => b.days - a.days || b.balance - a.balance);
  return {
    total: rows.reduce((a, r) => a + r.balance, 0),
    customers: rows.length,
    overdue: overdueRows.reduce((a, r) => a + r.balance, 0),
    overdueCount: overdueRows.length,
    buckets: [
      { label: '0–30 days', value: bucket(0, 30) },
      { label: '31–60 days', value: bucket(31, 60) },
      { label: '60+ days', value: bucket(61, Number.MAX_SAFE_INTEGER) },
    ],
    overdueRows,
  };
}

export function payablesBuckets(ap: ApAging | null | undefined): Point[] {
  const s = ap?.summary;
  if (!s) return [];
  return [
    { label: 'Not yet due', value: num(s.current) },
    { label: 'Overdue 1–30 d', value: num(s.days30) },
    { label: 'Overdue 31–60 d', value: num(s.days60) },
    { label: 'Overdue 60+ d', value: num(s.days90Plus) },
  ];
}

export function counterRows(shifts: OpenShift[], stats: Map<string, ShiftStatsLite | null>): CounterRow[] {
  return shifts.map((s) => {
    const st = stats.get(s.id) ?? null;
    return {
      id: s.id,
      counter: s.terminal_name || (s.is_day ? 'Shop counter' : 'Counter'),
      cashier: s.cashier_name || '—',
      openedAt: s.opening_time ?? null,
      store: s.branch_name ?? null,
      isDay: !!s.is_day,
      receipts: st ? num(st.totalTransactions) : null,
      sales: st ? num(st.totalSales) : null,
      expectedCash: st ? num(st.expectedCash) : null,
    };
  });
}

/** "Sep", "Aug"… for YYYY-MM month keys. */
export function monthLabel(key: string): string {
  const [y, m] = key.split('-').map(Number);
  if (!y || !m) return key;
  return MONTHS[m - 1];
}

/** First day of the month `back` months before `todayYmd`. */
export function monthStartBack(todayYmd: string, back: number): string {
  const [y, m] = todayYmd.split('-').map(Number);
  const d = new Date(Date.UTC(y, m - 1 - back, 1));
  return d.toISOString().slice(0, 10);
}
