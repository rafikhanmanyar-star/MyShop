import CopyInvoice from '../../ui/CopyInvoice';
import React, { useMemo, useState } from 'react';
import { ChevronLeft, ChevronRight } from 'lucide-react';
import Button from '../../ui/Button';
import { CURRENCY } from '../../../constants';
import { fmtDateTime } from '../../corrections/correctionText';

/**
 * POS sales in the selected range, with Return and Correct… (prototype Sales & Returns list). A reversed sale
 * stays listed, marked Reversed, next to its reversal (RV-n, negative); neither can be corrected again.
 */
export interface SaleRow {
  id: string;
  saleNumber: string;
  createdAt: string;
  customerName?: string | null;
  paymentMethod?: string | null;
  grandTotal: number | string;
  status?: string | null;
  source?: string;
  correctionStatus?: string | null;
  reversesId?: string | null;
  reversedById?: string | null;
}

const PAGE = 10;

function money(v: unknown): string {
  const n = Number(v) || 0;
  return `${n < 0 ? '−' : ''}${CURRENCY} ${Math.abs(n).toLocaleString('en-US', { minimumFractionDigits: 0, maximumFractionDigits: 2 })}`;
}

const when = (iso: string) => fmtDateTime(iso);

export function saleStatus(s: SaleRow, numberOf: (id: string) => string | undefined): { label: string; className: string } {
  if (s.correctionStatus === 'reversal') {
    const of = s.reversesId ? numberOf(s.reversesId) : undefined;
    return { label: of ? `Reversal of ${of}` : 'Reversal', className: 'bg-info-soft text-info' };
  }
  if (s.correctionStatus === 'reversed') {
    const by = s.reversedById ? numberOf(s.reversedById) : undefined;
    return { label: by ? `Reversed · ${by}` : 'Reversed', className: 'bg-danger-soft text-danger' };
  }
  if (s.status === 'Refunded') return { label: 'Refunded', className: 'bg-warning-soft text-warning' };
  return { label: 'Posted', className: 'bg-success-soft text-success' };
}

export default function SalesCorrectionTable({
  sales,
  loading,
  onCorrect,
  onReturn,
}: {
  sales: SaleRow[];
  loading: boolean;
  onCorrect: (id: string) => void;
  onReturn: (saleNumber: string) => void;
}) {
  const [page, setPage] = useState(1);
  const byId = useMemo(() => new Map(sales.map((s) => [s.id, s.saleNumber])), [sales]);
  const pages = Math.max(1, Math.ceil(sales.length / PAGE));
  const p = Math.min(page, pages);
  const rows = sales.slice((p - 1) * PAGE, p * PAGE);
  return (
    <section aria-label="Sales" className="rounded-xl border border-border bg-card shadow-[var(--shadow-card-val)] overflow-hidden">
      <h2 className="border-b border-border bg-muted/30 px-4 py-3 text-base font-bold text-foreground dark:bg-slate-900/40">Sales</h2>
      <div className="overflow-x-auto">
        <table className="w-full min-w-[720px] text-sm">
          <thead>
            <tr className="border-b border-border bg-muted/50 text-left dark:bg-slate-800/60">
              {['Receipt', 'Date', 'Customer', 'Payment', 'Total', 'Status', ''].map((h, i) => (
                <th key={i} className={`px-4 py-3 text-xs font-bold uppercase tracking-wider text-muted-foreground ${h === 'Total' ? 'text-right' : ''}`}>
                  {h}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {loading ? (
              <tr>
                <td colSpan={7} className="px-4 py-10 text-center text-muted-foreground">Loading…</td>
              </tr>
            ) : rows.length === 0 ? (
              <tr>
                <td colSpan={7} className="px-4 py-10 text-center text-muted-foreground">No sales in this period.</td>
              </tr>
            ) : (
              rows.map((s) => {
                const st = saleStatus(s, (id) => byId.get(id));
                const open = !s.correctionStatus && s.status === 'Completed';
                return (
                  <tr key={s.id} className="border-b border-border/70 hover:bg-[var(--table-row-hover)]">
                    <td className="px-4 py-3 font-semibold text-foreground">#{s.saleNumber}<CopyInvoice value={s.saleNumber}/></td>
                    <td className="whitespace-nowrap px-4 py-3 text-muted-foreground">{when(s.createdAt)}</td>
                    <td className="px-4 py-3 text-foreground">{s.customerName || 'Walk-in'}</td>
                    <td className="px-4 py-3 text-muted-foreground">{s.paymentMethod || '—'}</td>
                    <td className="px-4 py-3 text-right font-mono tabular-nums text-foreground">{money(s.grandTotal)}</td>
                    <td className="px-4 py-3">
                      <span className={`inline-flex rounded-full px-2 py-0.5 text-xs font-semibold ${st.className}`}>{st.label}</span>
                    </td>
                    <td className="whitespace-nowrap px-4 py-3 text-right">
                      {open && (
                        <Button type="button" variant="ghost" size="sm" onClick={() => onReturn(s.saleNumber)} aria-label={`Return items of sale ${s.saleNumber}`}>
                          Return
                        </Button>
                      )}
                      {!s.correctionStatus && (
                        <Button type="button" variant="ghost" size="sm" onClick={() => onCorrect(s.id)} aria-label={`Correct sale ${s.saleNumber}`}>
                          Correct…
                        </Button>
                      )}
                    </td>
                  </tr>
                );
              })
            )}
          </tbody>
        </table>
      </div>
      {pages > 1 && (
        <div className="flex items-center justify-end gap-1 border-t border-border bg-muted/20 px-4 py-2 text-sm">
          <span className="mr-2 text-muted-foreground">Page {p} of {pages}</span>
          <Button variant="outline" size="icon" className="h-8 w-8" disabled={p <= 1} onClick={() => setPage(p - 1)} aria-label="Previous sales page">
            <ChevronLeft className="h-4 w-4" />
          </Button>
          <Button variant="outline" size="icon" className="h-8 w-8" disabled={p >= pages} onClick={() => setPage(p + 1)} aria-label="Next sales page">
            <ChevronRight className="h-4 w-4" />
          </Button>
        </div>
      )}
    </section>
  );
}
