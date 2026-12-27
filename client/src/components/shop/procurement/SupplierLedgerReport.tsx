import Modal from '../../ui/Modal';
import {useRegister,printRegister,RegisterSearch} from '../../reports/RegisterControls'
import React, { useMemo, useState, useCallback } from 'react';
import { shopDate, useShopDay } from '../../../hooks/useShopDay';
import {
  Area,
  AreaChart,
  CartesianGrid,
  Legend,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';
import {

  Clock,
  Filter,
  MoreVertical,
} from 'lucide-react';
import { CURRENCY } from '../../../constants';

const CHART_BLUE = '#2563eb';
const CHART_TEAL = '#0d9488';

type LedgerPurchase = {
  id: string;
  supplier_id?: string;
  supplier_name?: string;
  bill_number?: string;
  bill_date?: string;
  due_date?: string | null;
  total_amount?: number | string;
  paid_amount?: number | string;
  balance_due?: number | string;
  status?: string;
};

type LedgerPayment = {
  id: string;
  supplier_id?: string;
  supplier_name?: string;
  amount?: number | string;
  payment_date?: string;
  reference?: string | null;
};

export type SupplierLedgerData = {
  timeZone?: string;
  purchases: LedgerPurchase[];
  payments: LedgerPayment[];
  outstandingBySupplier: Record<string, number>;
  allocations?:{purchase_bill_id:string;supplier_payment_id:string;amount:string|number}[];
  unappliedCreditBySupplier?:Record<string,number>;
};

function initials(name: string): string {
  const parts = String(name || '')
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2);
  if (parts.length === 0) return '?';
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
  return (parts[0][0] + parts[1][0]).toUpperCase();
}

function num(v: unknown): number {
  const n = typeof v === 'number' ? v : parseFloat(String(v ?? 0));
  return Number.isFinite(n) ? n : 0;
}

function formatMoney(n: number): string {
  return `${CURRENCY} ${n.toLocaleString(undefined, { maximumFractionDigits: 2 })}`;
}

function formatDisplayDate(iso: string | undefined): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  return d.toLocaleDateString('en-US', { timeZone:'UTC', month: 'short', day: 'numeric', year: 'numeric' });
}

type RowStatus = 'RECONCILED' | 'PENDING' | 'OVERDUE';

function statusForPurchase(p: LedgerPurchase, today: string): RowStatus {
  if (num(p.balance_due) <= 0) return 'RECONCILED';
  return p.due_date && p.due_date < today ? 'OVERDUE' : 'PENDING';
}

const STATUS_STYLES: Record<RowStatus, string> = {
  RECONCILED: 'bg-emerald-100 text-emerald-800 dark:bg-emerald-950/50 dark:text-emerald-300',
  PENDING: 'bg-sky-100 text-sky-800 dark:bg-sky-950/50 dark:text-sky-300',
  OVERDUE: 'bg-rose-100 text-rose-800 dark:bg-rose-950/50 dark:text-rose-300',
};

type LedgerRow = {
  id: string;
  kind: 'purchase' | 'payment';
  sourceId:string;
  supplierId?:string;
  reference:string;
  supplierName: string;
  date: string;
  debit: number;
  credit: number;
  balanceAfter: number;
  status: RowStatus;
};



const tooltipStyle: React.CSSProperties = {
  background: 'var(--card)',
  border: '1px solid var(--border)',
  borderRadius: '12px',
  fontSize: '12px',
};

export type SupplierLedgerReportProps = {
  data: SupplierLedgerData;
  onSuppliers?:()=>void;
};

export default function SupplierLedgerReport({ data,onSuppliers }: SupplierLedgerReportProps) {
  const [trail,setTrail]=useState<string[]>([]);
  const back=()=>setTrail(t=>t.slice(0,-1));
  const {zone, day:now} = useShopDay(data.timeZone);
  const [statusFilter, setStatusFilter] = useState<'all' | RowStatus>('all');
  const [showFilterMenu, setShowFilterMenu] = useState(false);
  const [query,setQuery]=useState('')
  const [moreOpen, setMoreOpen] = useState(false);
  const statusMenu = React.useRef<HTMLDivElement>(null);
  const actionsMenu = React.useRef<HTMLDivElement>(null);

  React.useEffect(() => {
    if (!showFilterMenu && !moreOpen) return;
    const menu = showFilterMenu ? statusMenu.current : actionsMenu.current;
    const close = () => (showFilterMenu ? setShowFilterMenu(false) : setMoreOpen(false));
    const outside = (event: Event) => {
      if (event.target instanceof Node && !menu?.contains(event.target)) close();
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      event.stopPropagation();
      close();
      menu?.querySelector('button')?.focus();
    };
    document.addEventListener('pointerdown', outside, true);
    document.addEventListener('focusin', outside, true);
    document.addEventListener('keydown', escape, true);
    return () => {
      document.removeEventListener('pointerdown', outside, true);
      document.removeEventListener('focusin', outside, true);
      document.removeEventListener('keydown', escape, true);
    };
  }, [showFilterMenu, moreOpen]);

  const purchases = useMemo(() => (Array.isArray(data.purchases) ? data.purchases : []).map(p=>({
    ...p, instant:p.bill_date, bill_date:shopDate(p.bill_date,zone), due_date:shopDate(p.due_date,zone)
  })),[data.purchases,zone]);
  const payments = useMemo(() => (Array.isArray(data.payments) ? data.payments : []).map(p=>({
    ...p, instant:p.payment_date, payment_date:shopDate(p.payment_date,zone)
  })),[data.payments,zone]);
  const outstandingBySupplier = data.outstandingBySupplier || {};

  const totalOutstanding = useMemo(
    () => Object.values(outstandingBySupplier).reduce((s, v) => s + num(v), 0),
    [outstandingBySupplier]
  );

  const pendingInvoiceCount = useMemo(
    () => purchases.filter((p) => num(p.balance_due) > 0).length,
    [purchases]
  );

  const avgDaysOpen = useMemo(() => {
    let w = 0;
    let tw = 0;
    const n = new Date(now);
    for (const p of purchases) {
      const bal = num(p.balance_due);
      if (bal <= 0) continue;
      const bd = p.bill_date ? new Date(p.bill_date) : null;
      if (!bd || Number.isNaN(bd.getTime())) continue;
      const days = Math.max(0, Math.floor((n.getTime() - bd.getTime()) / (24 * 60 * 60 * 1000)));
      w += days * bal;
      tw += bal;
    }
    if (tw <= 0) return null;
    return Math.round(w / tw);
  }, [purchases,now]);

  // A bill date starts the age calculation. Only a recorded due date can make it overdue.
  const overdueTotal = useMemo(
    () => purchases.reduce((sum, p) =>
      statusForPurchase(p, now) === 'OVERDUE' ? sum + num(p.balance_due) : sum, 0),
    [purchases, now]
  );

  const outstandingTrendPct = useMemo(() => {
    if (totalOutstanding <= 0) return null;
    return (100 * overdueTotal) / totalOutstanding;
  }, [totalOutstanding, overdueTotal]);

  const payCycleTrendDays = useMemo(() => {
    const payDates = payments
      .map((p) => (p.payment_date ? new Date(p.payment_date).getTime() : NaN))
      .filter((t) => !Number.isNaN(t))
      .sort((a, b) => a - b);
    if (payDates.length < 4) return null;
    const mid = Math.floor(payDates.length / 2);
    const gap = (t: number[]) => {
      let g = 0;
      for (let i = 1; i < t.length; i++) g += (t[i] - t[i - 1]) / (24 * 60 * 60 * 1000);
      return g / Math.max(1, t.length - 1);
    };
    const a = gap(payDates.slice(0, mid));
    const b = gap(payDates.slice(mid));
    if (a <= 0 || b <= 0) return null;
    return Math.round(Math.abs(a - b));
  }, [payments]);

  const monthlyTrend = useMemo(() => {
    const months: { key: string; label: string; purchases: number; payments: number }[] = [];
    const anchor = new Date(now);
    for (let i = 6; i >= 0; i--) {
      const d = new Date(Date.UTC(anchor.getUTCFullYear(), anchor.getUTCMonth() - i, 1));
      const key = `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
      const label = d.toLocaleDateString('en-US', { timeZone:'UTC', month: 'short' });
      months.push({ key, label, purchases: 0, payments: 0 });
    }
    const idx = new Map(months.map((m, i) => [m.key, i] as const));
    for (const p of purchases) {
      if (!p.bill_date) continue;
      const d = new Date(p.bill_date);
      const key = `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
      const i = idx.get(key);
      if (i !== undefined) months[i].purchases += num(p.total_amount);
    }
    for (const p of payments) {
      if (!p.payment_date) continue;
      const d = new Date(p.payment_date);
      const key = `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
      const i = idx.get(key);
      if (i !== undefined) months[i].payments += num(p.amount);
    }
    return months;
  }, [purchases, payments,now]);

  const topSuppliers = useMemo(() => {
    const map = new Map<string, { id: string; name: string; volume: number }>();
    for (const p of purchases) {
      const name = p.supplier_name || 'Unknown';
      const id = p.supplier_id || 'unnamed:' + name;
      const item = map.get(id) || { id, name, volume: 0 };
      item.volume += num(p.total_amount);
      map.set(id, item);
    }
    const list = [...map.values()]
      .sort((a, b) => b.volume - a.volume)
      .slice(0, 5);
    const max = list.reduce((m, x) => Math.max(m, x.volume), 0) || 1;
    return list.map((x) => ({ ...x, pct: Math.round((100 * x.volume) / max) }));
  }, [purchases]);

  const ledgerRows = useMemo(() => {
    const raw: (Omit<LedgerRow,'balanceAfter'>&{sort:number})[] = [];
    for (const p of purchases) {
      const bd = p.bill_date || '';
      const t = bd && p.instant ? new Date(p.instant).getTime() : 0;
      raw.push({
        id: `p-${p.id}`,sourceId:p.id,supplierId:p.supplier_id,reference:p.bill_number||p.id,
        kind: 'purchase',
        supplierName: String(p.supplier_name || 'Supplier'),
        date: bd,
        debit: num(p.total_amount),
        credit: 0,
        status: statusForPurchase(p, now),
        sort: t,
      });
    }
    for (const p of payments) {
      const pd = p.payment_date || '';
      const t = pd && p.instant ? new Date(p.instant).getTime() : 0;
      raw.push({
        id: `pay-${p.id}`,sourceId:p.id,supplierId:p.supplier_id,reference:p.reference||p.id,
        kind: 'payment',
        supplierName: String(p.supplier_name || 'Supplier'),
        date: pd,
        debit: 0,
        credit: num(p.amount),
        status: 'RECONCILED',
        sort: t,
      });
    }
    raw.sort((a, b) => a.sort - b.sort || a.id.localeCompare(b.id));
    let running = 0;
    const withBalance: LedgerRow[] = raw.map((r) => {
      running = Math.round(100*(running + r.debit - r.credit))/100;
      return {
        id: r.id,sourceId:r.sourceId,supplierId:r.supplierId,reference:r.reference,
        kind: r.kind,
        supplierName: r.supplierName,
        date: r.date,
        debit: r.debit,
        credit: r.credit,
        balanceAfter: running,
        status: r.status,
      };
    });
    return withBalance.reverse();
  }, [purchases, payments, now]);

  const source=ledgerRows.find(row=>row.id===trail[trail.length-1]);
  const bill=source?.kind==='purchase'?purchases.find(b=>b.id===source.sourceId):null;
  const links=(data.allocations??[]).filter(a=>source&&(bill?a.purchase_bill_id:a.supplier_payment_id)===source.sourceId);
  const fields=(r:LedgerRow)=>[r.supplierName,r.date,r.debit,r.credit,r.balanceAfter,r.status,r.reference]
  const matched=ledgerRows.filter(r=>(statusFilter==='all'||r.status===statusFilter)&&
    fields(r).some(v=>String(v??'').toLowerCase().includes(query.trim().toLowerCase())))
  const register=useRegister(matched,fields,JSON.stringify([statusFilter,query]))
  const pageRows=register.visible
  const filteredRows=register.all
  const totals=filteredRows.reduce((a,r)=>[a[0]+r.debit,a[1]+r.credit],[0,0])
  const print=()=>printRegister('Supplier ledger · PKR · balance in original posting order',[
    ['Supplier','Date','Bills (+)','Payments (−)','Balance','Status','Reference'],...filteredRows.map(fields)])

  const exportCsv = useCallback(() => {
    const escape = (s: string) => `"${(/^[\s]*[=+@-]/.test(s)?"'":"")+String(s).replace(/"/g, '""')}"`;
    const lines = [
      ['Supplier', 'Date', 'Debit', 'Credit', 'Balance', 'Status','Document','Reference','Document ID','Supplier ID','Allocations','Due date'].join(','),
    ];
    for (const r of filteredRows) {
      lines.push(
        [
          escape(r.supplierName),
          escape(r.date),
          String(r.debit),
          String(r.credit),
          String(r.balanceAfter),
          escape(r.status),escape(r.kind),escape(r.reference),escape(r.sourceId),escape(r.supplierId||''),
          escape(data.allocations?.filter(a=>(r.kind==='purchase'?a.purchase_bill_id:a.supplier_payment_id)===r.sourceId)
            .map(a=>(r.kind==='purchase'?a.supplier_payment_id:a.purchase_bill_id)+' '+a.amount).join(' | ')??'Unavailable'),
          escape(r.kind==='purchase'?purchases.find(b=>b.id===r.sourceId)?.due_date||'Due date not set':''),
        ].join(',')
      );
    }
    const blob = new Blob([lines.join('\n')], { type: 'text/csv;charset=utf-8' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `supplier-ledger-${now}.csv`;
    a.click();
    URL.revokeObjectURL(a.href);
  }, [filteredRows,data.allocations,purchases,now]);


  return (
    <div className="space-y-6 rounded-2xl bg-slate-50 p-4 md:p-6 dark:bg-transparent">
      <div>
        <h2 className="text-2xl font-bold tracking-tight text-slate-900 dark:text-white">Supplier Ledger</h2>
        <p className="mt-1 text-sm text-slate-500 dark:text-slate-400">
          Supplier perspective · opening 0 before all posted bills. Bills increase the amount owed (GL credit to payables).
          Payments reduce it. Balance includes all entries for the selected suppliers before status filtering.
          Unapplied credit {data.unappliedCreditBySupplier?formatMoney(Object.values(data.unappliedCreditBySupplier).reduce((a,b)=>a+num(b),0)):'unavailable'}.
        </p>
      </div>

      <div className="grid grid-cols-1 gap-4 md:grid-cols-3">
        <div className="rounded-2xl border border-slate-200/90 bg-white p-5 shadow-sm dark:border-slate-700 dark:bg-slate-900">
          <p className="text-xs font-semibold uppercase tracking-wide text-slate-500 dark:text-slate-400">
            Total Outstanding
          </p>
          <div className="mt-2 flex items-baseline gap-2">
            <span className="text-2xl font-bold tabular-nums text-slate-900 dark:text-white">
              {formatMoney(totalOutstanding)}
            </span>
            {outstandingTrendPct != null && outstandingTrendPct > 0 ? (
              <span className="text-xs font-semibold text-rose-600 dark:text-rose-400">
                ~{outstandingTrendPct.toFixed(1)}% overdue
              </span>
            ) : null}
          </div>
        </div>
        <div className="rounded-2xl border border-slate-200/90 bg-white p-5 shadow-sm dark:border-slate-700 dark:bg-slate-900">
          <p className="text-xs font-semibold uppercase tracking-wide text-slate-500 dark:text-slate-400">
            Unpaid or part-paid bills
          </p>
          <p className="mt-2 text-2xl font-bold tabular-nums text-slate-900 dark:text-white">
            {pendingInvoiceCount}{' '}
            <span className="text-base font-semibold text-slate-600 dark:text-slate-300">{pendingInvoiceCount === 1 ? 'Invoice' : 'Invoices'}</span>
          </p>
          <p className="mt-2 text-xs text-slate-500 dark:text-slate-400">Open balances on posted bills</p>
        </div>
        <div className="rounded-2xl border border-slate-200/90 bg-white p-5 shadow-sm dark:border-slate-700 dark:bg-slate-900">
          <p className="text-xs font-semibold uppercase tracking-wide text-slate-500 dark:text-slate-400">
            Average age of unpaid bills
          </p>
          <div className="mt-2 flex items-baseline gap-2">
            <span className="text-2xl font-bold tabular-nums text-slate-900 dark:text-white">
              {avgDaysOpen != null ? `${avgDaysOpen} ${avgDaysOpen===1?'day':'days'}` : '—'}
            </span>
            {payCycleTrendDays != null ? (
              <span className="text-xs font-semibold text-emerald-600 dark:text-emerald-400">
                Payment spacing changed by {payCycleTrendDays} {payCycleTrendDays === 1 ? 'day' : 'days'} between halves
              </span>
            ) : null}
          </div>
          <p className="mt-2 text-xs text-slate-500 dark:text-slate-400">
            Shop calendar days since billing, weighted by unpaid amount
          </p>
        </div>
      </div>

      <div className="grid grid-cols-1 gap-6 xl:grid-cols-[1fr_min(100%,340px)] xl:items-start">
        <div className="space-y-6">
          <div className="rounded-2xl border border-slate-200/90 bg-white p-5 shadow-sm dark:border-slate-700 dark:bg-slate-900">
            <div className="mb-4 flex flex-col gap-1 sm:flex-row sm:items-start sm:justify-between">
              <div>
                <h3 className="text-base font-semibold text-slate-900 dark:text-white">
                  Purchases vs Payments Trend
                </h3>
                <p className="text-xs text-slate-500 dark:text-slate-400">
                  Monthly posted bills and payments in {CURRENCY} for the selected suppliers.
                </p>
              </div>
            </div>
            {monthlyTrend.every((m) => m.purchases === 0 && m.payments === 0) ? (
              <div className="flex h-[240px] items-center justify-center text-sm text-slate-500">
                No monthly purchase or payment data in this range yet.
              </div>
            ) : (
              <div className="h-[260px] w-full">
                <ResponsiveContainer width="100%" height="100%">
                  <AreaChart data={monthlyTrend} margin={{ top: 8, right: 16, left: 0, bottom: 0 }}>
                    <defs>
                      <linearGradient id="ledgerPurchFill" x1="0" y1="0" x2="0" y2="1">
                        <stop offset="5%" stopColor={CHART_BLUE} stopOpacity={0.25} />
                        <stop offset="95%" stopColor={CHART_BLUE} stopOpacity={0} />
                      </linearGradient>
                      <linearGradient id="ledgerPayFill" x1="0" y1="0" x2="0" y2="1">
                        <stop offset="5%" stopColor={CHART_TEAL} stopOpacity={0.2} />
                        <stop offset="95%" stopColor={CHART_TEAL} stopOpacity={0} />
                      </linearGradient>
                    </defs>
                    <CartesianGrid strokeDasharray="3 3" stroke="var(--border)" opacity={0.6} />
                    <XAxis
                      dataKey="label"
                      tick={{ fontSize: 11, fill: 'var(--muted-foreground)' }}
                      axisLine={false}
                      tickLine={false}
                    />
                    <YAxis
                      tick={{ fontSize: 11, fill: 'var(--muted-foreground)' }}
                      axisLine={false}
                      tickLine={false}
                      width={90}
                      tickFormatter={(v) => Number(v).toLocaleString(undefined, { maximumFractionDigits: 2 })}
                    />
                    <Tooltip
                      formatter={(v: number, name: string) => [formatMoney(v), name === 'purchases' ? 'Purchases' : 'Payments']}
                      contentStyle={tooltipStyle}
                      labelStyle={{ color: 'var(--muted-foreground)' }}
                    />
                    <Legend
                      verticalAlign="top"
                      align="right"
                      wrapperStyle={{ fontSize: 12, paddingBottom: 8 }}
                      formatter={(value) => (value === 'purchases' ? 'Purchases' : 'Payments')}
                    />
                    <Area
                      type="monotone"
                      dataKey="purchases"
                      name="purchases"
                      stroke={CHART_BLUE}
                      strokeWidth={2}
                      fillOpacity={1}
                      fill="url(#ledgerPurchFill)"
                    />
                    <Area
                      type="monotone"
                      dataKey="payments"
                      name="payments"
                      stroke={CHART_TEAL}
                      strokeWidth={2}
                      fillOpacity={1}
                      fill="url(#ledgerPayFill)"
                    />
                  </AreaChart>
                </ResponsiveContainer>
              </div>
            )}
          </div>

          <div
            id="ledger-entries-table"
            className="rounded-2xl border border-slate-200/90 bg-white shadow-sm dark:border-slate-700 dark:bg-slate-900"
          >
            <div className="flex items-center justify-between border-b border-slate-100 px-5 py-4 dark:border-slate-800">
              <h3 className="text-base font-semibold text-slate-900 dark:text-white">Recent Ledger Entries</h3>
              <div className="relative flex items-center gap-1">
                <div className="relative" ref={statusMenu}>
                  <button
                    type="button"
                    onClick={() => { setMoreOpen(false); setShowFilterMenu(v => !v); }}
                    className="rounded-xl p-2 text-slate-500 hover:bg-slate-100 dark:hover:bg-slate-800"
                    aria-expanded={showFilterMenu ? 'true' : 'false'}
                    aria-haspopup="true"
                    aria-label="Filter by status"
                  >
                    <Filter className="h-5 w-5" strokeWidth={1.75} />
                  </button>
                  {showFilterMenu ? (
                    <div className="absolute right-0 z-20 mt-1 w-44 rounded-xl border border-slate-200 bg-white py-1 shadow-lg dark:border-slate-600 dark:bg-slate-900">
                      {(['all', 'RECONCILED', 'PENDING', 'OVERDUE'] as const).map((k) => (
                        <button
                          key={k}
                          type="button"
                          className="block w-full px-3 py-2 text-left text-sm text-slate-700 hover:bg-slate-50 dark:text-slate-200 dark:hover:bg-slate-800"
                          onClick={() => {
                            setStatusFilter(k === 'all' ? 'all' : k);
                            setShowFilterMenu(false);
                            statusMenu.current?.querySelector('button')?.focus();

                          }}
                        >
                          {k === 'all' ? 'All statuses' : k}
                        </button>
                      ))}
                    </div>
                  ) : null}
                </div>
                <div className="relative" ref={actionsMenu}>
                  <button
                    type="button"
                    aria-expanded={moreOpen}
                    onClick={() => { setShowFilterMenu(false); setMoreOpen(v => !v); }}
                    className="rounded-xl p-2 text-slate-500 hover:bg-slate-100 dark:hover:bg-slate-800"
                    aria-label="More actions"
                  >
                    <MoreVertical className="h-5 w-5" strokeWidth={1.75} />
                  </button>
                  {moreOpen ? (
                    <div className="absolute right-0 z-20 mt-1 w-44 rounded-xl border border-slate-200 bg-white py-1 shadow-lg dark:border-slate-600 dark:bg-slate-900">
                      <button
                        type="button"
                        className="block w-full px-3 py-2 text-left text-sm text-slate-700 hover:bg-slate-50 dark:text-slate-200 dark:hover:bg-slate-800"
                        onClick={() => {
                          exportCsv();
                          setMoreOpen(false);
                          actionsMenu.current?.querySelector('button')?.focus();
                        }}
                      >
                        Export CSV
                      </button>
                    </div>
                  ) : null}
                </div>
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-3 px-5 py-2">
              <RegisterSearch name="supplier ledger" value={query} change={setQuery}/>
              <button type="button" onClick={()=>{setQuery('');setStatusFilter('all');register.resetSort()}}>Reset filters</button>
              <button type="button" disabled={!filteredRows.length} onClick={print}>Print ledger</button>
            </div>
            <div {...register.scroll} aria-label="Supplier ledger entries">
              <table className="w-full min-w-[720px] text-left text-sm">
                <thead className="sticky top-0 z-10 bg-surface-1">
                  <tr className="border-b border-slate-100 text-[11px] font-semibold uppercase tracking-wider text-slate-500 dark:border-slate-800 dark:text-slate-400">
                    <th className="px-5 py-3">{register.header(0,'Supplier name')}</th>
                    <th className="px-5 py-3">{register.header(1,'Date')}</th>
                    <th className="px-5 py-3 text-right">{register.header(2,'Bills (+)')}</th>
                    <th className="px-5 py-3 text-right">{register.header(3,'Payments (−)')}</th>
                    <th className="px-5 py-3 text-right">{register.header(4,'Balance')}</th>
                    <th className="px-5 py-3">{register.header(5,'Status')}</th>
                  </tr>
                </thead>
                <tbody>
                  {pageRows.length === 0 ? (
                    <tr>
                      <td colSpan={6} className="px-5 py-12 text-center text-slate-500">
                        No ledger entries match this filter.
                      </td>
                    </tr>
                  ) : (
                    pageRows.map((r) => (
                      <tr data-register-row
                        key={r.id}
                        className="border-b border-slate-50 last:border-0 dark:border-slate-800/80"
                      >
                        <td className="px-5 py-4">
                          <div className="flex items-center gap-3">
                            <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-slate-200 text-xs font-bold text-slate-700 dark:bg-slate-700 dark:text-slate-200">
                              {initials(r.supplierName)}
                            </span>
                            <span className="font-medium text-slate-900 dark:text-slate-100">{r.supplierName}</span>
                            <button type="button" className="break-all text-brand underline" onClick={()=>setTrail([r.id])}>{r.reference}</button>
                          </div>
                        </td>
                        <td className="px-5 py-4 text-slate-600 dark:text-slate-300">{formatDisplayDate(r.date)}</td>
                        <td className="px-5 py-4 text-right tabular-nums text-slate-800 dark:text-slate-200">
                          {r.debit > 0 ? formatMoney(r.debit) : '—'}
                        </td>
                        <td className="px-5 py-4 text-right tabular-nums text-slate-800 dark:text-slate-200">
                          {r.credit > 0 ? formatMoney(r.credit) : '—'}
                        </td>
                        <td className="px-5 py-4 text-right tabular-nums font-medium text-slate-900 dark:text-slate-100">
                          {formatMoney(r.balanceAfter)}
                        </td>
                        <td className="px-5 py-4">
                          <span
                            className={`inline-flex rounded-full px-2.5 py-0.5 text-[11px] font-bold uppercase tracking-wide ${STATUS_STYLES[r.status]}`}
                          >
                            {r.status}
                          </span>
                        </td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>

            <p className="px-5 py-4 text-sm" role="status">{filteredRows.length} records · Bills PKR {totals[0].toFixed(2)} · Payments PKR {totals[1].toFixed(2)} · Balance follows posting order</p>
          </div>
        </div>

        <aside className="space-y-6">
          <div className="rounded-2xl border border-slate-200/90 bg-white p-5 shadow-sm dark:border-slate-700 dark:bg-slate-900">
            <h3 className="text-sm font-semibold text-slate-900 dark:text-white">Top Suppliers by Volume</h3>
            <div className="mt-4 space-y-4">
              {topSuppliers.length === 0 ? (
                <p className="text-sm text-slate-500">No purchase volume yet.</p>
              ) : (
                topSuppliers.map((s) => (
                  <div key={s.id}>
                    <div className="mb-1 flex justify-between gap-2 text-sm">
                      <span className="truncate font-medium text-slate-800 dark:text-slate-200" title={s.name + (s.id.startsWith("unnamed:") ? "" : " · " + s.id)}>
                        {s.name}
                      </span>
                      <span className="shrink-0 tabular-nums text-slate-600 dark:text-slate-400">
                        {formatMoney(s.volume)}
                      </span>
                    </div>
                    <div className="h-2 overflow-hidden rounded-full bg-slate-100 dark:bg-slate-800">
                      <div
                        className="h-full rounded-full bg-[#2563eb] transition-all"
                        style={{ width: `${s.pct}%` }}
                      />
                    </div>
                  </div>
                ))
              )}
            </div>
            <button disabled={!onSuppliers} onClick={onSuppliers}
              type="button"
              className="mt-5 w-full rounded-xl border border-slate-200 py-2.5 text-sm font-semibold text-[#1e3a5f] hover:bg-slate-50 dark:border-slate-600 dark:text-indigo-400 dark:hover:bg-slate-800"
            >
              View All Suppliers
            </button>
          </div>

          <div className="rounded-2xl border border-slate-200/90 bg-white p-5 shadow-sm dark:border-slate-700 dark:bg-slate-900">
            <h3 className="text-sm font-semibold text-slate-900 dark:text-white">Quick Actions</h3>
            <div className="mt-4 space-y-2">
              <p className="text-sm text-fg-muted">CSV import unavailable</p>
              <button
                type="button"
                className="flex w-full items-center gap-3 rounded-xl border border-slate-200 px-4 py-3 text-left text-sm font-semibold text-slate-800 hover:bg-slate-50 dark:border-slate-600 dark:text-slate-200 dark:hover:bg-slate-800"
                onClick={() => {
                  const el = document.getElementById('ledger-entries-table');
                  el?.scrollIntoView({ behavior: 'smooth' });
                }}
              >
                <Clock className="h-5 w-5 text-[#2563eb]" strokeWidth={1.75} />
                View ledger entries
              </button>
            </div>
          </div>
        </aside>
      </div>
      {source && <Modal reportView isOpen title="Supplier document" size="sm" onClose={back}>
        <button className="underline" onClick={back}>Back to {trail.length===1?'ledger':'previous document'}</button>
        <h3 className="mt-4 break-all font-semibold">{source.kind==='purchase'?'Bill':'Payment'} · {source.reference}</h3>
        <p>{source.supplierName} · {formatDisplayDate(source.date)}</p>
        <p className="break-all">Document ID {source.sourceId}</p>
        <p>{formatMoney(source.debit+source.credit)}</p>
        {bill && <>
          <p>{bill.due_date?'Due '+formatDisplayDate(bill.due_date):'Due date not set'}</p>
          <p>Paid {formatMoney(num(bill.paid_amount))} · Outstanding {formatMoney(num(bill.balance_due))}</p>
        </>}
        <h4 className="mt-4 font-semibold">Allocations</h4>
        {!data.allocations?<p>Allocation detail unavailable</p>:<>
          {links.length===0&&<p>No linked allocations</p>}
          {links.map((a,i)=>{
            const target=ledgerRows.find(r=>r.id===(bill?'pay-'+a.supplier_payment_id:'p-'+a.purchase_bill_id)&&r.supplierId===source.supplierId);
            return <p key={i}>{target?<button className="break-all text-brand underline" onClick={()=>setTrail([...trail,target.id])}>{target.reference}</button>:'Source unavailable'} · {formatMoney(num(a.amount))}</p>
          })}
          {!bill&&<p>Unapplied {formatMoney(source.credit-links.reduce((n,a)=>n+num(a.amount),0))}</p>}
        </>}
      </Modal>}
    </div>
  );
}
