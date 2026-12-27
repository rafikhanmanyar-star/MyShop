/** Read-only view of one purchase bill (header figures and lines). */
import React from 'react';
import Modal from '../../ui/Modal';
import Badge from '../../ui/Badge';
import { CURRENCY } from '../../../constants';
import { localYmd } from '../../../utils/localYmd';
import { TD_ROW, TH_ROW } from './purchasesUi';
import { billBalance, billDateYmd, billDueYmd, billNumber, billStatus, billTotal, money, num, shortDate } from './purchasesModel';

export interface BillViewDialogProps {
  open: boolean;
  loading: boolean;
  bill: any | null;
  onClose: () => void;
}

export default function BillViewDialog({ open, loading, bill, onClose }: BillViewDialogProps) {
  const st = bill ? billStatus(bill) : null;
  const kv = (k: string, v: React.ReactNode) => (
    <div>
      <div className="text-caption font-medium text-fg-subtle">{k}</div>
      <div className="text-sm text-fg">{v}</div>
    </div>
  );
  return (
    <Modal reportView isOpen={open} onClose={onClose} title={bill ? `Bill #${billNumber(bill)}` : 'Purchase bill'} size="lg">
      {loading ? (
        <p className="py-8 text-center text-sm text-fg-muted">Loading…</p>
      ) : bill ? (
        <div className="flex flex-col gap-4 text-sm">
          <div className="grid gap-3 sm:grid-cols-3">
            {kv('Supplier', bill.supplier_name || bill.supplierName || '—')}
            {kv('Status', st && <Badge tone={st.tone}>{st.label}</Badge>)}
            {kv('Bill date', shortDate(billDateYmd(bill)))}
            {kv('Due date', billDueYmd(bill) ? shortDate(billDueYmd(bill)) : '—')}
            {kv('Total', <span className="font-mono font-semibold">{CURRENCY} {money(billTotal(bill))}</span>)}
            {kv('Balance due', <span className="font-mono font-semibold">{CURRENCY} {money(billBalance(bill))}</span>)}
          </div>
          {Array.isArray(bill.items) && bill.items.length > 0 && (
            <div className="overflow-x-auto rounded-lg border border-border">
              <table className="w-full border-collapse text-sm">
                <thead>
                  <tr className={TH_ROW}>
                    <th>Item</th><th className="!text-right">Qty</th><th className="!text-right">Unit cost</th><th>Expiry</th><th className="!text-right">Total</th>
                  </tr>
                </thead>
                <tbody>
                  {bill.items.map((it: any, i: number) => (
                    <tr key={i} className={TD_ROW}>
                      <td>{it.product_name || it.productName || it.product_id || '—'}</td>
                      <td className="text-right font-mono tabular-nums">{num(it.quantity)}</td>
                      <td className="text-right font-mono tabular-nums">{money(num(it.unit_cost ?? it.unitCost))}</td>
                      <td className="text-fg-muted">{it.expiry_date ? shortDate(localYmd(it.expiry_date)) : '—'}</td>
                      <td className="text-right font-mono font-semibold tabular-nums">{money(num(it.subtotal))}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          {String(bill.notes ?? '').trim() && kv('Notes', <span className="whitespace-pre-wrap">{String(bill.notes)}</span>)}
        </div>
      ) : (
        <p className="py-6 text-center text-sm text-fg-muted">Could not load this bill.</p>
      )}
    </Modal>
  );
}
