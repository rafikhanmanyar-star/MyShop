/**
 * Sales charts (prototype trend / tender / hours / wk / top / cats). Each has a Table view.
 */
import React from 'react';
import { Link } from 'react-router-dom';
import Meter from '../../components/ui/Meter';
import EmptyState from '../../components/ui/EmptyState';
import { ChartCard, ColumnChart, HBars, PointsTable, StackBar, TrendChart } from './charts';
import { Unavailable } from './Unavailable';
import type { DashboardData } from './useDashboardData';
import { money0, PERIODS, type PeriodId } from './periods';

const none = (text = 'No sales in this period.') => <EmptyState title={text} className="!p-4" />;
const loading = <div className="h-32 animate-pulse rounded-md bg-surface-3" aria-label="Loading" />;
const linkBtn = 'rounded-sm px-2 py-1 text-xs font-semibold text-fg-muted hover:bg-surface-3 hover:text-fg';

export function NetSalesTrend({ data }: { data: DashboardData }) {
  const t = data.trend;
  const hasAny = t && (t.current.some((v) => v > 0) || t.previous.some((v) => v > 0));
  return (
    <ChartCard
      className="xl:col-span-8"
      title="Net sales"
      subtitle="last 14 days · previous 14 days in grey"
      actions={<Link to="/dashboard/reports" className={linkBtn}>Report</Link>}
      empty={t == null ? loading : !hasAny ? none('No sales in the last 28 days.') : undefined}
      chart={
        t && (
          <>
            <div className="mb-1 flex gap-4 text-xs text-fg-muted">
              <span className="inline-flex items-center gap-1.5"><i className="inline-block h-0.5 w-4" style={{ background: 'var(--s1)' }} aria-hidden />This period</span>
              <span className="inline-flex items-center gap-1.5"><i className="inline-block h-0.5 w-4" style={{ background: 'var(--dim)' }} aria-hidden />Previous period</span>
            </div>
            <TrendChart labels={t.labels} current={t.current} previous={t.previous} />
          </>
        )
      }
      table={
        t && (
          <table className="w-full text-sm">
            <thead>
              <tr className="text-left text-xs text-fg-muted">
                <th className="py-1.5">Day</th><th className="py-1.5 text-right">Receipts</th><th className="py-1.5 text-right">Sales</th><th className="py-1.5 text-right">Same day, previous period</th>
              </tr>
            </thead>
            <tbody>
              {t.labels.map((l, i) => (
                <tr key={l} className="border-t border-border">
                  <td className="py-1.5 text-fg">{l}</td>
                  <td className="num py-1.5 text-right">{t.orders[i]}</td>
                  <td className="num py-1.5 text-right">{money0(t.current[i])}</td>
                  <td className="num py-1.5 text-right text-fg-muted">{money0(t.previous[i])}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )
      }
    />
  );
}

export function PaymentMixAndProfit({ data, period }: { data: DashboardData; period: PeriodId }) {
  const per = PERIODS.find((p) => p.id === period)!;
  const p = data.payments;
  return (
    <div className="flex flex-col gap-4 xl:col-span-4">
      <ChartCard
        title="Payment mix"
        subtitle={per.short+' · Counter tender after change, before refunds'}
        empty={p == null ? none('Payment details unavailable.') : p.length === 0 ? none('No retained counter tender. See Payment Method Summary for credit, COD, refunds and unallocated amounts.') : undefined}
        chart={p && (p.some(v=>v.value<0) ? <PointsTable points={p} labelHeader="Signed tender" /> : <StackBar points={p} />)}
        table={p && <PointsTable points={p} labelHeader="Paid by" />}
      />
      <ChartCard
        title="Profit meter"
        subtitle="gross profit this month"
        chart={
          <div className="space-y-2">
            <div className="flex items-baseline justify-between text-sm">
              <span className="num font-semibold text-fg">{money0(data.profitMonth)} so far</span>
            </div>
            <Meter value={0} max={1} label="Profit against the monthly target" tone="brand" />
            <Unavailable owner="WP-18">Not available yet: a monthly profit target to measure against</Unavailable>
          </div>
        }
      />
    </div>
  );
}

export function SalesByHour({ data }: { data: DashboardData }) {
  const h = data.hourly;
  const any = h?.some((x) => x.value > 0);
  return (
    <ChartCard
      className="xl:col-span-6"
      title="Sales by hour"
      subtitle="today · busiest hour highlighted"
      empty={h == null ? loading : !any ? none('No sales yet today.') : undefined}
      chart={h && <ColumnChart points={h} highlightMax />}
      table={h && <PointsTable points={h.filter((x) => x.value > 0).map((x) => ({ ...x, label: `${x.label}:00` }))} labelHeader="Hour" extra="Receipts" />}
    />
  );
}

export function SalesByWeekday({ data }: { data: DashboardData }) {
  const w = data.weekday;
  const any = w?.some((x) => x.value > 0);
  return (
    <ChartCard
      className="xl:col-span-6"
      title="Sales by weekday"
      subtitle="average of the last 4 weeks"
      empty={w == null ? loading : !any ? none('No sales in the last 4 weeks.') : undefined}
      chart={w && <ColumnChart points={w} />}
      table={w && <PointsTable points={w} labelHeader="Weekday" valueHeader="Average sales" />}
    />
  );
}

export function TopItems({ data, period }: { data: DashboardData; period: PeriodId }) {
  const per = PERIODS.find((p) => p.id === period)!;
  const t = data.topItems;
  return (
    <ChartCard
      className="xl:col-span-4"
      title="Top items"
      subtitle={`by sales · ${per.short}`}
      empty={t == null ? loading : t.length === 0 ? none() : undefined}
      chart={t && <HBars points={t} />}
      table={t && <PointsTable points={t} labelHeader="Item" extra="Sold" />}
    />
  );
}

export function SalesByCategory({ data, period }: { data: DashboardData; period: PeriodId }) {
  const per = PERIODS.find((p) => p.id === period)!;
  const c = data.categories;
  return (
    <ChartCard
      className="xl:col-span-4"
      title="Sales by category"
      subtitle={`${per.short} · share`}
      empty={c == null ? loading : c.length === 0 ? none() : undefined}
      chart={c && <StackBar points={c} />}
      table={c && <PointsTable points={c} labelHeader="Category" />}
    />
  );
}
