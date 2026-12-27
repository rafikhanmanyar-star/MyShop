import {documentReference} from '../../../../../server/shared/documentReference';
/**
 * WP-24 Sales & Returns (brief D6; prototype PAGES.sales): one list of receipts and returns. Search (receipt, customer,
 * amount), period chips (Today · Yesterday · This week · This month) and "Returns only", Export (CSV). Row actions:
 * Reprint (sale), Return (start a return of the sale), Correct… (WP-17 Reverse / Edit where available), View (return).
 * A reversed entry stays listed next to its reversal. The earlier returns dashboard is at /sales-returns/analysis.
 */
import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import PageLayout from '../../ui/PageLayout';
import Button from '../../ui/Button';
import Chip from '../../ui/Chip';
import Badge from '../../ui/Badge';
import { shopApi } from '../../../services/shopApi';
import { usePOS } from '../../../context/POSContext';
import { useAuth } from '../../../context/AuthContext';
import { hasFeature } from '../../../config/edition';
import { useSaleCorrection } from './useSaleCorrection';
import { saleStatus } from './SalesCorrectionTable';
import { showAppToast } from '../../../utils/appToast';

type Period = 'today' | 'yesterday' | 'week' | 'month';
interface Row {
  kind: 'sale' | 'return';
  id: string;
  number: string;
  at: string;
  customer: string;
  tender: string;
  amount: number;
  cashier: string;
  status: { label: string; className: string };
  open: boolean;
  raw: any;
}

const start = (p: Period) => {
  const d = new Date();
  d.setHours(0, 0, 0, 0);
  if (p === 'yesterday') d.setDate(d.getDate() - 1);
  if (p === 'week') d.setDate(d.getDate() - ((d.getDay() + 6) % 7));
  if (p === 'month') d.setDate(1);
  return d;
};
const end = (p: Period) => {
  const d = start(p === 'yesterday' ? 'yesterday' : 'today');
  d.setDate(d.getDate() + 1);
  return d;
};
const amount = (n: number) => `${n < 0 ? '−' : ''}${Math.abs(n).toLocaleString('en-PK', { minimumFractionDigits: 0, maximumFractionDigits: 2 })}`;
const when = (iso: string) => {
  const d = new Date(iso);
  const today = new Date();
  const same = d.toDateString() === today.toDateString();
  return `${same ? 'Today' : d.toLocaleDateString(undefined, { day: 'numeric', month: 'short' })} ${d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`;
};
const tenderTone = (t: string): 'bad' | 'warn' | 'muted' => (/return/i.test(t) ? 'bad' : /khata|credit/i.test(t) ? 'warn' : 'muted');

export default function SalesAndReturnsPage() {
  const navigate = useNavigate();
  const { printReceipt } = usePOS();
  const { user } = useAuth();
  const [sales, setSales] = useState<any[]>([]);
  const [returns, setReturns] = useState<any[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const linked=new URLSearchParams(window.location.search).get('hybrid');
  const [period, setPeriod] = useState<Period>('today');
  const [returnsOnly, setReturnsOnly] = useState(false);
  const [q, setQ] = useState(linked||'');

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [s, r] = await Promise.all([shopApi.getSales({ days: 62 }), shopApi.getSalesReturns()]);
      setSales(Array.isArray(s) ? s : []);
      setReturns(Array.isArray(r) ? r : []);
    } catch (e: any) {
      setError(e?.error || e?.message || 'Could not load sales and returns.');
    } finally {
      setLoading(false);
    }
  }, []);
  useEffect(() => { void load(); }, [load]);
  useEffect(() => {
    const h = () => void load();
    window.addEventListener('shop:realtime', h);
    return () => window.removeEventListener('shop:realtime', h);
  }, [load]);
  const correction = useSaleCorrection(() => void load());

  const rows = useMemo<Row[]>(() => {
    const numberOf = new Map(sales.map((s) => [s.id, s.saleNumber]));
    const retNumberOf = new Map(returns.map((r) => [r.id, r.returnNumber]));
    const out: Row[] = [];
    for (const s of sales) {
      out.push({
        kind: 'sale', id: s.id, number: s.saleNumber, at: s.createdAt, customer: s.customerName || (s.paymentMethod==='Hybrid COD'?'Online customer':'Walk-in'),
        tender: s.paymentMethod || 'Cash', amount: Number(s.grandTotal) || 0, cashier: s.cashierName || '—',
        status: saleStatus(s, (id) => numberOf.get(id)), open: !s.correctionStatus && s.status === 'Completed', raw: s,
      });
    }
    for (const r of returns) {
      const st = r.correctionStatus === 'reversal'
        ? { label: `Reversal of ${retNumberOf.get(r.reversesId) ?? 'a return'}`, className: 'bg-info-soft text-info' }
        : r.correctionStatus === 'reversed'
          ? { label: `Reversed · ${retNumberOf.get(r.reversedById) ?? ''}`.trim(), className: 'bg-danger-soft text-danger' }
          : { label: 'Posted', className: 'bg-success-soft text-success' };
      out.push({
        kind: 'return', id: r.id, number: r.returnNumber, at: r.createdAt ?? r.returnDate, customer: r.customerName || 'Walk-in',
        tender: 'Return', amount: -(Number(r.totalReturnAmount) || 0), cashier: r.createdByName || '—', status: st, open: !r.correctionStatus, raw: r,
      });
    }
    out.sort((a, b) => new Date(b.at).getTime() - new Date(a.at).getTime());
    return out;
  }, [sales, returns]);

  const shown = useMemo(() => {
    const a = start(period).getTime();
    const b = end(period).getTime();
    const t = q.trim().toLowerCase();
    return rows.filter((r) => {
      const at = new Date(r.at).getTime();
      if(linked&&t===linked) return r.kind==='sale'&&(r.id===linked||r.raw.paymentDetails?.order===linked);
      if (at < a || at >= b) return false;
      if (returnsOnly && r.kind !== 'return') return false;
      if (!t) return true;
      return documentReference(r.number).toLowerCase().includes(t) || r.number.toLowerCase().includes(t) || r.customer.toLowerCase().includes(t) || String(Math.abs(r.amount)).includes(t);
    });
  }, [rows, period, returnsOnly, q]);

  const printing = React.useRef(new Set<string>());
  const reprint = async (r: Row) => {
    if (printing.current.has(r.id)) return;
    printing.current.add(r.id);
    try {
      const ok = await printReceipt({ ...r.raw, reprintCount: (r.raw.reprintCount ?? r.raw.reprint_count ?? 0) + 1 });
      if (ok) {
        try {
          await shopApi.incrementReprintCount(r.id);
          setSales(prev=>prev.map(s=>s.id===r.id ? {...s,reprintCount:Number(s.reprintCount ?? s.reprint_count ?? 0)+1}:s));
        } catch {
          showAppToast('Receipt sent. The reprint count could not be confirmed.', 'error');
          return;
        }
      }
      showAppToast(ok ? `Receipt ${r.number} sent to the printer` : `Receipt ${r.number} not printed`, ok ? 'success' : 'error');
    } catch (e: any) {
      showAppToast(e?.error || e?.message || 'Not printed', 'error');
    } finally { printing.current.delete(r.id); }
  };
  const exportCsv = () => {
    const head = ['Receipt', 'Time', 'Customer', 'Tender', 'Amount', 'Cashier', 'Status'];
    const esc = (v: unknown) => `"${String(v ?? '').replace(/"/g, '""')}"`;
    const csv = [head, ...shown.map((r) => [r.number, new Date(r.at).toISOString(), r.customer, r.tender, r.amount, r.cashier, r.status.label])].map((l) => l.map(esc).join(',')).join('\r\n');
    const url = URL.createObjectURL(new Blob([csv], { type: 'text/csv' }));
    const a = document.createElement('a');
    a.href = url;
    a.download = `sales-and-returns_${period}.csv`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 3000);
  };
  const canSell = user?.role === 'admin' || user?.role === 'pos_cashier';
  const total = shown.reduce((a, r) => a + r.amount, 0);

  return (
    <PageLayout
      subtitle="Receipts and returns in one list. Reprint a lost receipt, start a return, or correct an entry."
      actions={
        <>
          <Link to="/sales-returns/analysis" className="text-sm font-semibold text-brand hover:underline">Returns analysis</Link>
          <Button variant="secondary" onClick={exportCsv} disabled={!shown.length}>Export</Button>
          {canSell && <Button onClick={() => navigate('/sales-returns/new')}>New return</Button>}
        </>
      }
      filters={
        <>
          <input className="input h-9 w-[280px]" placeholder="Receipt #, customer, amount…" aria-label="Search receipts and returns" value={q} onChange={(e) => setQ(e.target.value)} />
          {([['today', 'Today'], ['yesterday', 'Yesterday'], ['week', 'This week'], ['month', 'This month']] as const).map(([k, l]) => (
            <Chip key={k} selected={period === k} onToggle={() => setPeriod(k)}>{l}</Chip>
          ))}
          <Chip selected={returnsOnly} onToggle={() => setReturnsOnly((v) => !v)}>Returns only</Chip>
        </>
      }
    >
      {error && <div role="alert" className="rounded-md border border-danger bg-danger-soft p-3 text-sm text-danger">{error}</div>}
      <section className="overflow-hidden rounded-[14px] border border-border bg-surface-1 shadow-sm" data-testid="sales-returns-list">
        <div className="overflow-x-auto">
          <table className="w-full min-w-[820px] border-collapse text-sm">
            <thead>
              <tr className="[&_th]:border-b [&_th]:border-border [&_th]:bg-surface-2 [&_th]:px-3.5 [&_th]:py-2.5 [&_th]:text-left [&_th]:text-caption [&_th]:font-semibold [&_th]:text-fg-muted">
                <th>Receipt</th><th>Time</th><th>Customer</th><th>Tender</th><th className="!text-right">Amount</th><th>Cashier</th><th>Status</th><th />
              </tr>
            </thead>
            <tbody>
              {loading ? (
                <tr><td colSpan={8} className="px-4 py-10 text-center text-fg-muted">Loading…</td></tr>
              ) : !shown.length ? (
                <tr><td colSpan={8} className="px-4 py-10 text-center text-fg-muted">Nothing in this period.</td></tr>
              ) : shown.map((r) => (
                <tr key={`${r.kind}:${r.id}`} className="[&_td]:border-b [&_td]:border-border [&_td]:px-3.5 [&_td]:py-2.5 hover:[&_td]:bg-surface-2" data-testid={`row-${r.kind}`}>
                  <td className="font-semibold"><span title={r.number} tabIndex={0}>#{rows.some(other=>other.id!==r.id&&documentReference(other.number)===documentReference(r.number))?r.number:documentReference(r.number)}</span></td>
                  <td className="whitespace-nowrap text-fg-muted">{when(r.at)}</td>
                  <td>{r.customer}</td>
                  <td><Badge tone={tenderTone(r.tender)}>{r.tender}</Badge></td>
                  <td className={`text-right font-mono tabular-nums ${r.amount < 0 ? 'text-danger' : ''}`}>{amount(r.amount)}</td>
                  <td className="text-fg-muted">{r.cashier}</td>
                  <td><span className={`inline-flex rounded-full px-2 py-0.5 text-caption font-semibold ${r.status.className}`}>{r.status.label}</span></td>
                  <td className="whitespace-nowrap text-right">
                    {canSell && r.kind === 'sale' && <Button size="sm" variant="secondary" onClick={() => void reprint(r)}>Reprint</Button>}{' '}
                    {r.kind === 'sale' && r.open && canSell && <Button size="sm" variant="ghost" onClick={() => navigate('/sales-returns/new', { state: { prefillInvoice: r.number } })}>Return</Button>}{' '}
                    {r.kind === 'return' && <Button size="sm" variant="ghost" onClick={() => navigate(`/sales-returns/${r.id}`)}>View</Button>}{' '}
                    {hasFeature('corrections') && r.open && <Button size="sm" variant="ghost" onClick={() => correction.open(r.kind === 'sale' ? 'sale' : 'sales_return', r.id)}>Correct…</Button>}
                  </td>
                </tr>
              ))}
            </tbody>
            {!loading && shown.length > 0 && (
              <tfoot>
                <tr className="[&_td]:bg-surface-2 [&_td]:px-3.5 [&_td]:py-2.5 [&_td]:font-semibold">
                  <td colSpan={4}>{shown.length} entr{shown.length === 1 ? 'y' : 'ies'}</td>
                  <td className="text-right font-mono tabular-nums">{amount(total)}</td>
                  <td colSpan={3} className="text-caption font-normal text-fg-muted">net of returns</td>
                </tr>
              </tfoot>
            )}
          </table>
        </div>
      </section>
      {correction.dialog}
    </PageLayout>
  );
}
