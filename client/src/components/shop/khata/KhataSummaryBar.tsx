import React from 'react';
import KpiTile from '../../ui/KpiTile';
import { isOverdue, money, PAID_EPS, type CustomerRow, type ListFilter } from './khataModel';

/** Four tiles; clicking one applies the matching list filter (Collected today shows all). */
export default function KhataSummaryBar({
  rows,
  collected,
  filter,
  onFilter,
  onReminders,
  reminderCount,
}: {
  rows: CustomerRow[];
  collected: { amount: number; count: number };
  filter: ListFilter;
  onFilter: (f: ListFilter) => void;
  onReminders: () => void;
  reminderCount: number;
}) {
  const withBalance = rows.filter((r) => r.balance > PAID_EPS);
  const total = withBalance.reduce((s, r) => s + r.balance, 0);
  const overdue = rows.filter(isOverdue);
  const overdueAmount = overdue.reduce((s, r) => s + r.overdueAmount, 0);
  const paid = rows.filter((r) => Math.abs(r.balance) <= PAID_EPS).length;
  const n = (c: number, one: string) => `${c} ${one}${c === 1 ? '' : 's'}`;
  return (
    <div className="grid grid-cols-2 gap-3 xl:grid-cols-4" data-testid="khata-summary">
      <KpiTile label="Total receivable" value={money(total)} hint={n(withBalance.length, 'customer')} selected={filter === 'balance'} onClick={() => onFilter('balance')} />
      <KpiTile
        label="Overdue > 30 days"
        value={<span className={overdueAmount > PAID_EPS ? 'text-danger' : ''}>{money(overdueAmount)}</span>}
        hint={
          <span className="inline-flex items-center gap-1.5">
            {n(overdue.length, 'customer')}
            {reminderCount > 0 && (
              <button
                type="button"
                className="font-semibold text-brand hover:underline"
                onClick={(e) => {
                  e.stopPropagation();
                  onReminders();
                }}
              >
                · remind {reminderCount}
              </button>
            )}
          </span>
        }
        selected={filter === 'overdue'}
        onClick={() => onFilter('overdue')}
      />
      <KpiTile label="Collected today" value={money(collected.amount)} hint={n(collected.count, 'payment')} selected={filter === 'all'} onClick={() => onFilter('all')} />
      <KpiTile label="Paid up" value={paid} hint="customers with zero balance" selected={filter === 'paid'} onClick={() => onFilter('paid')} />
    </div>
  );
}
