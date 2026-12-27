/** Small inline charts for the Expenses page (theme colours only, so dark mode follows). */
import React from 'react';
import { CURRENCY } from '../../../constants';
import { money, shortMoney } from './expensePageApi';

export function Sparkline({ values, width = 84, height = 28 }: { values: number[]; width?: number; height?: number }) {
  if (values.length < 2) return null;
  const max = Math.max(...values, 1);
  const min = Math.min(...values, 0);
  const span = max - min || 1;
  const pts = values.map((v, i) => `${((i / (values.length - 1)) * (width - 4) + 2).toFixed(1)},${(height - 2 - ((v - min) / span) * (height - 4)).toFixed(1)}`);
  return (
    <svg width={width} height={height} viewBox={`0 0 ${width} ${height}`} data-testid="expense-sparkline">
      <polyline points={pts.join(' ')} fill="none" stroke="var(--brand)" strokeWidth={1.75} strokeLinejoin="round" strokeLinecap="round" />
    </svg>
  );
}

/** Month columns; the last column is highlighted. */
export function MonthColumns({ data }: { data: { label: string; total: number }[] }) {
  if (!data.length) return <p className="py-6 text-center text-sm text-fg-muted">No expenses in the last 6 months.</p>;
  const max = Math.max(...data.map((d) => d.total), 1);
  return (
    <div className="flex h-40 items-end gap-3 px-2 pt-4" role="img" aria-label="Expenses in the last 6 months">
      {data.map((d, i) => (
        <div key={d.label} className="flex min-w-0 flex-1 flex-col items-center gap-1" title={`${d.label}: ${CURRENCY} ${money(d.total)}`}>
          <span className="num text-caption text-fg-muted">{shortMoney(d.total)}</span>
          <div className={`w-full max-w-10 rounded-t ${i === data.length - 1 ? 'bg-brand' : 'bg-brand-soft'}`} style={{ height: `${Math.max(2, (d.total / max) * 100)}px` }} />
          <span className="text-caption text-fg-subtle">{d.label}</span>
        </div>
      ))}
    </div>
  );
}

/** Horizontal bar per category, scaled to the largest total. */
export function CategoryBars({ rows }: { rows: { name: string; total: number }[] }) {
  if (!rows.length) return <p className="py-6 text-center text-sm text-fg-muted">No expenses this month yet.</p>;
  const max = Math.max(...rows.map((r) => r.total), 1);
  return (
    <ul className="space-y-2 py-1">
      {rows.map((r) => (
        <li key={r.name} className="grid grid-cols-[minmax(0,9rem)_1fr_3.5rem] items-center gap-3 text-sm" title={`${r.name}: ${CURRENCY} ${money(r.total)}`}>
          <span className="truncate text-fg-muted">{r.name}</span>
          <div className="h-3.5 overflow-hidden rounded-r bg-surface-3">
            <div className="h-full rounded-r bg-brand" style={{ width: `${(r.total / max) * 100}%` }} />
          </div>
          <span className="num text-right text-caption font-semibold">{shortMoney(r.total)}</span>
        </li>
      ))}
    </ul>
  );
}
