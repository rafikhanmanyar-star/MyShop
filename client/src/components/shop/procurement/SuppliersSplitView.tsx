/**
 * Suppliers tab (split view, as Khata): list with balance on the left; the chosen supplier on the right
 * with what you owe, a few figures, the ledger (bills and payments, running balance) and actions.
 */
import React, { useMemo, useState } from 'react';
import { Plus, Sparkles } from 'lucide-react';
import Button from '../../ui/Button';
import Chip from '../../ui/Chip';
import KpiTile from '../../ui/KpiTile';
import { CURRENCY } from '../../../constants';
import { NotYet, TD_ROW, TH_ROW } from './purchasesUi';
import {
  billBalance,
  billDateYmd,
  billSupplierId,
  billTotal,
  isCorrectionRow,
  isDraft,
  money,
  oldestOpenBill,
  shortDate,
  supplierLedger,
} from './purchasesModel';

export interface SupplierRow {
  id: string;
  name: string;
  company?: string;
  contact?: string;
}

export interface SuppliersSplitViewProps {
  suppliers: SupplierRow[];
  bills: any[];
  payments: any[];
  loading: boolean;
  selectedId: string | null;
  onSelect: (id: string) => void;
  onNewSupplier: () => void;
  onEditSuppliers: () => void;
  onPay: (bill: any) => void;
  onNewBill: (supplierId: string) => void;
  onSuggestedBill: (supplierId: string) => void;
  suggestedBusy: boolean;
}

type LedgerFilter = 'all' | 'bill' | 'payment';

export default function SuppliersSplitView(p: SuppliersSplitViewProps) {
  const [q, setQ] = useState('');
  const [lf, setLf] = useState<LedgerFilter>('all');
  const owedBy = useMemo(() => {
    const m = new Map<string, number>();
    for (const b of p.bills) {
      if (isDraft(b) || isCorrectionRow(b)) continue;
      const bal = billBalance(b);
      if (bal > 0) m.set(billSupplierId(b), (m.get(billSupplierId(b)) ?? 0) + bal);
    }
    return m;
  }, [p.bills]);
  const list = useMemo(() => {
    const t = q.trim().toLowerCase();
    return p.suppliers
      .filter((s) => !t || s.name.toLowerCase().includes(t) || (s.company ?? '').toLowerCase().includes(t))
      .sort((a, b) => (owedBy.get(b.id) ?? 0) - (owedBy.get(a.id) ?? 0) || a.name.localeCompare(b.name));
  }, [p.suppliers, q, owedBy]);

  const sel = p.suppliers.find((s) => s.id === p.selectedId) ?? list[0] ?? null;
  const ledger = useMemo(() => (sel ? supplierLedger(p.bills, p.payments, sel.id) : []), [sel, p.bills, p.payments]);
  const now = new Date();
  const ym = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
  const mine = sel ? p.bills.filter((b) => billSupplierId(b) === sel.id && !isDraft(b)) : [];
  const boughtMonth = mine.filter((b) => billDateYmd(b).slice(0, 7) === ym).reduce((a, b) => a + billTotal(b), 0);
  const billCount = mine.filter((b) => !isCorrectionRow(b)).length;
  const lastBill = mine.map(billDateYmd).sort().pop() ?? '';
  const paidTotal = ledger.reduce((a, r) => a + r.paid, 0);
  const owe = sel ? owedBy.get(sel.id) ?? 0 : 0;
  const payBill = sel ? oldestOpenBill(p.bills, sel.id) : null;

  const exportStatement = () => {
    if (!sel) return;
    const esc = (v: unknown) => `"${String(v ?? '').replace(/"/g, '""')}"`;
    const csv = [['Date', 'Entry', 'Bill', 'Paid', 'Balance'], ...ledger.map((r) => [r.date, r.entry, r.bill || '', r.paid || '', r.balance])]
      .map((l) => l.map(esc).join(','))
      .join('\r\n');
    const url = URL.createObjectURL(new Blob([csv], { type: 'text/csv' }));
    const a = document.createElement('a');
    a.href = url;
    a.download = `statement_${sel.name.replace(/[^\w.-]+/g, '_')}.csv`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 3000);
  };

  return (
    <div className="grid min-h-[480px] overflow-hidden rounded-[14px] border border-border bg-surface-1 shadow-sm lg:grid-cols-[300px_1fr]" data-testid="suppliers-split">
      <aside className="flex min-h-0 flex-col border-b border-border lg:border-b-0 lg:border-r">
        <div className="flex items-center gap-2 border-b border-border p-3">
          <input className="input h-9 min-w-0 flex-1" placeholder="Search suppliers…" aria-label="Search suppliers" value={q} onChange={(e) => setQ(e.target.value)} />
          <Button size="sm" onClick={p.onNewSupplier}>
            <Plus aria-hidden className="size-3.5" />
            New
          </Button>
        </div>
        <ul className="max-h-[60vh] min-h-0 flex-1 overflow-y-auto" aria-label="Suppliers">
          {list.map((s) => {
            const bal = owedBy.get(s.id) ?? 0;
            const on = sel?.id === s.id;
            return (
              <li key={s.id}>
                <button
                  type="button"
                  onClick={() => p.onSelect(s.id)}
                  aria-current={on || undefined}
                  className={`flex w-full items-center justify-between gap-2 border-b border-border px-3 py-2.5 text-left ${on ? 'bg-brand-soft' : 'hover:bg-surface-2'}`}
                >
                  <span className="min-w-0">
                    <span className="block truncate text-sm font-semibold text-fg">{s.name}</span>
                    <span className="block truncate text-caption text-fg-subtle">{s.company || s.contact || 'Supplier'}</span>
                  </span>
                  <span className={`shrink-0 font-mono text-sm tabular-nums ${bal > 0 ? 'font-semibold text-danger' : 'text-fg-subtle'}`}>{bal > 0 ? money(bal) : '—'}</span>
                </button>
              </li>
            );
          })}
          {!p.loading && list.length === 0 && (
            <li className="px-3 py-8 text-center text-sm text-fg-muted">{p.suppliers.length ? 'No supplier matches.' : 'No suppliers yet. Add one with New.'}</li>
          )}
        </ul>
      </aside>

      {sel ? (
        <div className="flex min-w-0 flex-col">
          <div className="flex flex-wrap items-start gap-3 border-b border-border p-4">
            <div className="min-w-0">
              <h2 className="text-lg font-semibold text-fg">{sel.name}</h2>
              <p className="text-caption text-fg-subtle">{[sel.company, sel.contact].filter(Boolean).join(' · ') || 'No contact saved'}</p>
            </div>
            <div className="ml-auto text-right">
              <div className="text-caption text-fg-subtle">You owe</div>
              <div className={`text-figure font-bold tabular-nums ${owe > 0 ? 'text-danger' : 'text-fg'}`}>{CURRENCY} {money(owe)}</div>
            </div>
            <div className="flex w-full flex-wrap gap-2">
              <Button disabled={!payBill} onClick={() => payBill && p.onPay(payBill)} title={payBill ? 'Pays the oldest unpaid bill first' : 'Nothing to pay'}>
                Pay supplier
              </Button>
              <Button variant="secondary" onClick={() => p.onNewBill(sel.id)}>New bill</Button>
              <Button variant="secondary" loading={p.suggestedBusy} onClick={() => p.onSuggestedBill(sel.id)} title="New bill with quantities suggested from recent sales">
                <Sparkles aria-hidden className="size-4" />
                Suggested bill
              </Button>
              <Button variant="secondary" disabled={!ledger.length} onClick={exportStatement}>Statement</Button>
              <Button variant="ghost" onClick={p.onEditSuppliers}>Edit</Button>
            </div>
          </div>
          <div className="flex flex-col gap-3 p-4">
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-4">
              <KpiTile label="Bought this month" value={money(boughtMonth)} hint={`${billCount} bill${billCount === 1 ? '' : 's'} in total`} />
              <KpiTile label="Paid so far" value={money(paidTotal)} />
              <KpiTile label="Last bill" value={lastBill ? shortDate(lastBill) : '—'} />
              <KpiTile label="Price changes" value="—" hint={<NotYet owner="WP-15">cost history</NotYet>} />
            </div>
            <div className="overflow-hidden rounded-lg border border-border">
              <div className="flex flex-wrap items-center gap-2 border-b border-border bg-surface-2 px-3.5 py-2">
                <span className="text-sm font-semibold text-fg">Ledger</span>
                <span className="ml-auto flex gap-1.5">
                  {(['all', 'bill', 'payment'] as const).map((k) => (
                    <Chip key={k} selected={lf === k} onToggle={() => setLf(k)}>{k === 'all' ? 'All' : k === 'bill' ? 'Bills' : 'Payments'}</Chip>
                  ))}
                </span>
              </div>
              <div className="max-h-[420px] overflow-auto">
                <table className="w-full min-w-[560px] border-collapse text-sm">
                  <thead>
                    <tr className={TH_ROW}>
                      <th>Date</th><th>Entry</th><th className="!text-right">Bill</th><th className="!text-right">Paid</th><th className="!text-right">Balance</th>
                    </tr>
                  </thead>
                  <tbody>
                    {ledger.filter((r) => lf === 'all' || r.kind === lf).map((r) => (
                      <tr key={r.key} className={TD_ROW}>
                        <td className="whitespace-nowrap text-fg-muted">{shortDate(r.date)}</td>
                        <td>{r.entry}</td>
                        <td className="text-right font-mono tabular-nums">{r.bill ? money(r.bill) : ''}</td>
                        <td className="text-right font-mono tabular-nums text-success">{r.paid ? money(r.paid) : ''}</td>
                        <td className="text-right font-mono font-semibold tabular-nums">{money(r.balance)}</td>
                      </tr>
                    ))}
                    {!ledger.length && (
                      <tr><td colSpan={5} className="px-4 py-8 text-center text-fg-muted">No bills or payments with this supplier yet.</td></tr>
                    )}
                  </tbody>
                </table>
              </div>
            </div>
            <div className="rounded-lg border border-dashed border-border px-3.5 py-3 text-sm text-fg-muted">
              Items from this supplier (last cost, earlier cost, margin). <NotYet owner="WP-15">item cost history per supplier</NotYet>
            </div>
          </div>
        </div>
      ) : (
        <div className="flex items-center justify-center p-10 text-sm text-fg-muted">{p.loading ? 'Loading suppliers…' : 'Choose a supplier.'}</div>
      )}
    </div>
  );
}
