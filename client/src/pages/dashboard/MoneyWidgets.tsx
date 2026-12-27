/**
 * Expenses widget and khata / payables aging (prototype expense widget + `aging`).
 */
import React, { useState } from 'react';
import { Link } from 'react-router-dom';
import Button from '../../components/ui/Button';
import EmptyState from '../../components/ui/EmptyState';
import Meter from '../../components/ui/Meter';
import ExpenseFormModal from '../../components/shop/expenses/ExpenseFormModal';
import { ChartCard, ColumnChart, HBars, PointsTable } from './charts';
import { payablesBuckets } from './dashboardData';
import { Unavailable } from './Unavailable';
import type { DashboardData } from './useDashboardData';
import { money0, num } from './periods';

const loading = <div className="h-32 animate-pulse rounded-md bg-surface-3" aria-label="Loading" />;
const linkBtn = 'rounded-sm px-2 py-1 text-xs font-semibold text-fg-muted hover:bg-surface-3 hover:text-fg';

export function ExpensesWidget({ data, onSaved }: { data: DashboardData; onSaved: () => void }) {
  const [adding, setAdding] = useState(false);
  const e = data.expenses;
  const month = new Date().toLocaleDateString(undefined, { month: 'long' });
  return (
    <>
      <ChartCard
        className="xl:col-span-4"
        title="Expenses"
        subtitle={`${month} · by category`}
        actions={
          <>
            <Link to="/expenses" className={linkBtn}>Open</Link>
            <Button size="sm" onClick={() => setAdding(true)}>+ Add</Button>
          </>
        }
        empty={e == null ? loading : undefined}
        chart={
          e && (
            <div className="space-y-3">
              <div className="flex items-baseline justify-between gap-2">
                <span className="num text-figure font-bold text-fg">{money0(e.total)}</span>
                <Unavailable owner="WP-16">Not available yet: budgets</Unavailable>
              </div>
              <Meter value={0} max={1} label="Expenses against budget" tone="brand" />
              {e.top.length ? <HBars points={e.top} /> : <p className="text-sm text-fg-muted">No expenses this month.</p>}
              {e.months.length > 1 && (
                <div>
                  <p className="mb-1 text-xs text-fg-muted">Last 6 months</p>
                  <ColumnChart points={e.months} highlightMax={false} height={110} />
                </div>
              )}
            </div>
          )
        }
        table={
          e && (
            <div className="space-y-3">
              <PointsTable points={e.top} labelHeader="Category (this month)" />
              <PointsTable points={e.months} labelHeader="Month" />
            </div>
          )
        }
      />
      <ExpenseFormModal
        isOpen={adding}
        onClose={() => setAdding(false)}
        onSaved={() => {
          setAdding(false);
          onSaved();
        }}
      />
    </>
  );
}

export function AgingWidget({ data }: { data: DashboardData }) {
  const k = data.khata;
  const pay = payablesBuckets(data.payables);
  return (
    <ChartCard
      className="xl:col-span-4"
      title="Khata aging"
      subtitle={k ? `${money0(k.total)} across ${k.customers} ${k.customers === 1 ? 'customer' : 'customers'} · by oldest unpaid entry` : undefined}
      actions={<Link to="/khata" className={linkBtn}>Open</Link>}
      empty={k == null && data.payables == null ? loading : undefined}
      chart={
        <div className="space-y-4">
          {k && k.total > 0 ? <HBars points={k.buckets} ramp /> : <EmptyState title="Nobody owes you on khata." className="!p-3" />}
          <div className="border-t border-border pt-3">
            <div className="mb-2 flex items-center justify-between text-xs">
              <span className="font-semibold text-fg">Payables aging</span>
              <span className="num text-fg-muted">{money0(data.payables ? num(data.payables.totalOutstanding) : null)}</span>
            </div>
            {pay.some((p) => p.value > 0) ? <HBars points={pay} ramp /> : <p className="text-sm text-fg-muted">Nothing owed to suppliers.</p>}
          </div>
        </div>
      }
      table={
        <div className="space-y-3">
          {k && <PointsTable points={k.buckets} labelHeader="Khata, oldest unpaid entry" />}
          <PointsTable points={pay} labelHeader="Supplier bills" />
        </div>
      }
    />
  );
}
