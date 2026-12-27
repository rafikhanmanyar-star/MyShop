/** Bill page pieces: meta row, notices (restore / suggested lines) and the line table frame. */
import React from 'react';
import Button from '../../ui/Button';
import { shortDate } from './purchasesModel';
import { localYmd } from '../../../utils/localYmd';
import type { LocalBillDraft } from './useLocalBillDraft';

const metaField = 'flex min-w-0 flex-col gap-1 text-caption font-medium text-fg-muted';

export interface BillMetaRowProps {
  vendorDropdownRef: React.RefObject<HTMLDivElement>;
  supplier: React.ReactNode;
  supplierError?: string;
  billNumber: string;
  billNumberEditable: boolean;
  billDate: string;
  dueDate: string;
  notes: string;
  onChange: (patch: { billNumber?: string; billDate?: string; dueDate?: string; notes?: string }) => void;
}

export function BillMetaRow(p: BillMetaRowProps) {
  return (
    <div className="grid grid-cols-2 gap-2.5 lg:grid-cols-[2fr_1fr_1fr_1fr_1.4fr]">
      <div ref={p.vendorDropdownRef} className="col-span-2 min-w-0 lg:col-span-1">
        {p.supplier}
        {p.supplierError && <p className="mt-1 text-caption font-medium text-danger">{p.supplierError}</p>}
      </div>
      <label className={metaField}>
        Bill no.
        <input
          type="text"
          readOnly={!p.billNumberEditable}
          value={p.billNumber}
          onChange={(e) => p.onChange({ billNumber: e.target.value })}
          aria-label="Bill number"
          className="input h-9 font-mono read-only:bg-surface-2"
        />
      </label>
      <label className={metaField} data-procurement-barcode-ignore>
        Bill date
        <input type="date" value={p.billDate} onChange={(e) => p.onChange({ billDate: e.target.value })} aria-label="Bill date" className="input h-9" required />
      </label>
      <label className={metaField} data-procurement-barcode-ignore>
        Due date
        <input type="date" value={p.dueDate} onChange={(e) => p.onChange({ dueDate: e.target.value })} aria-label="Due date" className="input h-9" />
      </label>
      <label className={`${metaField} col-span-2 lg:col-span-1`} data-procurement-barcode-ignore>
        Reference / notes
        <input value={p.notes} onChange={(e) => p.onChange({ notes: e.target.value })} className="input h-9" placeholder="Supplier invoice no., van driver…" aria-label="Notes" />
      </label>
    </div>
  );
}

export interface BillNoticesProps {
  restore: LocalBillDraft<any> | null;
  onRestore: () => void;
  onStartFresh: () => void;
  autoBill: boolean;
  coverDays: number;
  onCoverDays: (n: number) => void;
  autoBillLoading: boolean;
  canRefresh: boolean;
  onRefresh: () => void;
}

export function BillNotices(p: BillNoticesProps) {
  return (
    <>
      {p.restore && (
        <div role="status" className="flex flex-wrap items-center gap-2 border-b border-border bg-info-soft px-4 py-2 text-sm text-fg" data-testid="bill-restore">
          A bill you started on this PC ({shortDate(localYmd(p.restore.savedAt))}, {p.restore.form?.items?.length ?? 0} lines) was not posted.
          <Button type="button" size="sm" onClick={p.onRestore}>Continue it</Button>
          <Button type="button" size="sm" variant="ghost" onClick={p.onStartFresh}>Start fresh</Button>
        </div>
      )}
      {p.autoBill && (
        <div className="flex flex-wrap items-center gap-2 border-b border-border bg-warning-soft px-4 py-2 text-sm text-fg" role="region" aria-label="Suggested lines">
          <span className="font-semibold">Suggested lines</span>
          <label className="inline-flex items-center gap-1.5 text-fg-muted" data-procurement-barcode-ignore>
            to cover the next
            <input
              type="number"
              min={1}
              max={90}
              value={p.coverDays}
              onChange={(e) => {
                const n = parseInt(e.target.value, 10);
                p.onCoverDays(Number.isFinite(n) ? Math.max(1, Math.min(90, n)) : 1);
              }}
              className="input h-8 w-16 text-center font-mono"
              disabled={p.autoBillLoading}
              aria-label="Days of demand to cover from sales trend"
            />
            days
          </label>
          <Button type="button" size="sm" variant="secondary" loading={p.autoBillLoading} disabled={!p.canRefresh} onClick={p.onRefresh}>
            Refresh
          </Button>
          <span className="text-caption text-fg-muted">
            Items this supplier sold you before; quantity ≈ 30-day daily sales × days, minus stock on hand.
          </span>
        </div>
      )}
    </>
  );
}

export function BillLinesTable({ empty, children }: { empty: boolean; children: React.ReactNode }) {
  return (
    <table className="w-full border-collapse text-sm md:min-w-[980px]" data-testid="bill-lines">
      <thead className="hidden md:table-header-group">
        <tr className="[&_th]:border-b [&_th]:border-border [&_th]:bg-surface-2 [&_th]:px-2.5 [&_th]:py-2 [&_th]:text-left [&_th]:text-caption [&_th]:font-semibold [&_th]:text-fg-muted">
          <th className="w-10 !text-center">#</th>
          <th>Item</th>
          <th className="!text-right">Qty</th>
          <th className="!text-right">Unit cost</th>
          <th className="!text-right">Sell price</th>
          <th className="!text-right">Margin</th>
          <th>Expiry *</th>
          <th>Batch</th>
          <th className="!text-right">Total</th>
          <th />
        </tr>
      </thead>
      <tbody>
        {empty ? (
          <tr>
            <td colSpan={10} className="px-4 py-12 text-center text-fg-muted">Scan the first item to start the bill.</td>
          </tr>
        ) : (
          children
        )}
      </tbody>
    </table>
  );
}
