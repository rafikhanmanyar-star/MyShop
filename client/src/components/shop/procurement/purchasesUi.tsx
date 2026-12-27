/** Small shared pieces of the Purchases page (table styling, "not available yet" note, KPI row). */
import React from 'react';
import KpiTile from '../../ui/KpiTile';
import { CURRENCY } from '../../../constants';
import { computeKpis, money, pctChange } from './purchasesModel';

/** Header / body cell styling shared by the Purchases tables (as in Sales & Returns). */
export const TH_ROW =
  '[&_th]:border-b [&_th]:border-border [&_th]:bg-surface-2 [&_th]:px-3.5 [&_th]:py-2.5 [&_th]:text-left [&_th]:text-caption [&_th]:font-semibold [&_th]:text-fg-muted';
export const TD_ROW = '[&_td]:border-b [&_td]:border-border [&_td]:px-3.5 [&_td]:py-2.5 hover:[&_td]:bg-surface-2';
export const TABLE_CARD = 'overflow-hidden rounded-[14px] border border-border bg-surface-1 shadow-sm';

/** A control that is not built yet: plain words for the user, owner kept out of sight. */
export function NotYet({ owner, children, className = '' }: { owner: string; children: React.ReactNode; className?: string }) {
  return (
    <span data-owner={owner} className={`text-caption text-fg-subtle ${className}`}>
      Not available yet: {children}
    </span>
  );
}

export function PurchasesKpis({ bills }: { bills: any[] }) {
  const k = computeKpis(bills);
  const rs = (n: number) => `${CURRENCY} ${money(n)}`;
  const delta = pctChange(k.boughtThisMonth, k.boughtLastMonth);
  return (
    <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-4" data-testid="purchases-kpis">
      <KpiTile
        label="Bought this month"
        value={rs(k.boughtThisMonth)}
        delta={delta && { ...delta, goodWhen: 'down' }}
        hint={`${k.billsThisMonth} bill${k.billsThisMonth === 1 ? '' : 's'}`}
      />
      <KpiTile label="Owed to suppliers" value={rs(k.owed)} hint={`${k.openBills} unpaid bill${k.openBills === 1 ? '' : 's'}`} />
      <KpiTile
        label="Due in 7 days"
        value={rs(k.dueSoon)}
        hint={`${k.dueSoonBills} bill${k.dueSoonBills === 1 ? '' : 's'}${k.overdueBills ? ` · ${k.overdueBills} overdue` : ''}`}
      />
      <KpiTile label="Open purchase orders" value="—" hint={<NotYet owner="WP-15">purchase orders</NotYet>} />
    </div>
  );
}
