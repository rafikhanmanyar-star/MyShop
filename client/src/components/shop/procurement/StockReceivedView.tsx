/** Stock received tab: posted bills (posting a bill adds its lines to stock in full). */
import React, { useMemo } from 'react';
import Button from '../../ui/Button';
import Badge from '../../ui/Badge';
import { NotYet, TABLE_CARD, TD_ROW, TH_ROW } from './purchasesUi';
import { billDateYmd, billNumber, billStatus, billTotal, isDraft, money, shortDate } from './purchasesModel';

export interface StockReceivedViewProps {
  bills: any[];
  loading: boolean;
  supplierName: (b: any) => string;
  onView: (id: string) => void;
}

export default function StockReceivedView({ bills, loading, supplierName, onView }: StockReceivedViewProps) {
  const rows = useMemo(() => bills.filter((b) => !isDraft(b) && b.correction_status !== 'reversal'), [bills]);
  return (
    <div className="flex flex-col gap-3">
      <p className="text-sm text-fg-muted">
        A bill adds its items to stock when it is posted. Receiving part of an order later needs purchase orders.{' '}
        <NotYet owner="WP-15">receiving against a purchase order</NotYet>
      </p>
      <section className={TABLE_CARD} data-testid="stock-received-list">
        <div className="overflow-x-auto">
          <table className="w-full min-w-[640px] border-collapse text-sm">
            <thead>
              <tr className={TH_ROW}>
                <th>Received</th>
                <th>Bill</th>
                <th>Supplier</th>
                <th className="!text-right">Value</th>
                <th>Status</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {loading && rows.length === 0 ? (
                <tr><td colSpan={6} className="px-4 py-10 text-center text-fg-muted">Loading…</td></tr>
              ) : rows.length === 0 ? (
                <tr><td colSpan={6} className="px-4 py-10 text-center text-fg-muted">No stock received yet.</td></tr>
              ) : (
                rows.map((b) => {
                  const st = billStatus(b);
                  const reversed = b.correction_status === 'reversed' || b.correction_status === 'corrected';
                  return (
                    <tr key={b.id} className={TD_ROW}>
                      <td className="whitespace-nowrap text-fg-muted">{shortDate(billDateYmd(b))}</td>
                      <td className="font-semibold"><button type="button" className="underline" onClick={()=>onView(b.id)}>#{billNumber(b)}</button></td>
                      <td>{supplierName(b)}</td>
                      <td className="text-right font-mono tabular-nums">{money(billTotal(b))}</td>
                      <td>
                        <Badge tone={reversed ? 'muted' : 'ok'}>{reversed ? st.label : 'Received in full'}</Badge>
                      </td>
                      <td className="text-right">
                        <Button size="sm" variant="ghost" onClick={() => onView(b.id)}>View</Button>
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
      </section>
    </div>
  );
}
