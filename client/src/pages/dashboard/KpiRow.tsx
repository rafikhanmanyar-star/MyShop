/**
 * Row 1: KPI tiles (prototype `kpis`). Delta is against the previous period of the same length.
 * The accountant never gets the cash tile; Cloud swaps "Expenses this month" for online orders.
 */
import React from 'react';
import KpiTile from '../../components/ui/KpiTile';
import { Sparkline } from './charts';
import type { DashboardData } from './useDashboardData';
import { money0, num, pctDelta, PERIODS, type PeriodId } from './periods';

/**
 * uat.28 retest R-3 (owner's ruling, uat.29): "Sales" counts every posted sale: POS (cash, card, khata) and delivered
 * online orders on their delivery day, in every edition, as gross profit, the daily report and Retail Sales in the books
 * do. The online figure is gross: net sales already take off every return, online ones too (review G-2).
 */
export const SALES_INCLUDE_DELIVERED_ONLINE = true;

export interface KpiRowProps {
  data: DashboardData;
  period: PeriodId;
  showCash: boolean;
  simple: boolean;
  cloud: boolean;
}

export default function KpiRow({ data, period, showCash, simple, cloud }: KpiRowProps) {
  const per = PERIODS.find((p) => p.id === period)!;
  const k = data.exec?.kpis;
  const kp = data.execPrev?.kpis;
  const spark = data.trend ? data.trend.current.slice(-8) : [];
  const withOnline = SALES_INCLUDE_DELIVERED_ONLINE;
  const online = withOnline ? data.onlineSales : null;
  const sales = k && (!withOnline || data.onlineSales != null) ? num(k.netSales) + (withOnline ? num(data.onlineSales) : 0) : null;
  const salesPrev = kp && (!withOnline || data.onlineSalesPrev != null) ? num(kp.netSales) + (withOnline ? num(data.onlineSalesPrev) : 0) : null;
  const margin = sales && data.profit != null ? (data.profit / sales) * 100 : null;
  const cash = (data.counters ?? []).reduce((a, c) => a + (c.expectedCash ?? 0), 0);
  const cashKnown = (data.counters ?? []).some((c) => c.expectedCash != null);
  const openCount = (data.counters ?? []).length;
  const payables = data.payables;
  const overduePay = payables ? num(payables.summary?.days30) + num(payables.summary?.days60) + num(payables.summary?.days90Plus) : 0;
  const stock = data.stockValue;
  const vs = period === 'today' ? 'vs yesterday' : 'vs previous period';
  const daily = data.daily;

  return (
    <section aria-label="Key figures" className="grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-5">
      <KpiTile
        label={`Sales ${per.short}`}
        value={money0(sales)}
        delta={sales != null && salesPrev != null ? pctDelta(sales, salesPrev) : undefined}
        hint={online ? `${vs} · incl. ${money0(online)} online` : vs}
        sparkline={<Sparkline values={spark} />}
      />
      <KpiTile
        label={`Gross profit ${per.short}`}
        value={money0(data.profit)}
        delta={data.profit != null && data.profitPrev != null ? pctDelta(data.profit, data.profitPrev) : undefined}
        hint={margin != null ? `${margin.toFixed(1)}% margin` : undefined}
      />
      <KpiTile
        label="Receipts · avg basket"
        value={k ? `${num(k.orders).toLocaleString()} · ${money0(k.averageOrderValue)}` : '—'}
        delta={k && kp ? pctDelta(num(k.orders), num(kp.orders)) : undefined}
        hint={k && kp ? `${num(k.orders) - num(kp.orders) >= 0 ? '+' : ''}${num(k.orders) - num(kp.orders)} receipts ${vs}` : undefined}
      />
      {/* 1.2.14: today on the shop's own business day, whatever period the filter shows. Two separate numbers in one card. */}
      <KpiTile
        label="Today's activity"
        testId="kpi-daily-activity"
        value={
          <dl className="m-0 flex items-end gap-5">
            <div>
              <dd className="m-0 num" data-testid="kpi-sales-today">{daily ? daily.salesToday.toLocaleString() : '—'}</dd>
              <dt className="text-xs font-medium text-fg-muted">Sales today</dt>
            </div>
            <div>
              <dd className="m-0 num" data-testid="kpi-unique-customers">{daily ? daily.uniqueCustomersToday.toLocaleString() : '—'}</dd>
              <dt className="text-xs font-medium text-fg-muted">Unique linked POS customers</dt>
            </div>
          </dl>
        }
        delta={daily ? pctDelta(daily.salesToday, daily.salesYesterday) : undefined}
        hint={
          daily
            ? `yesterday ${daily.salesYesterday.toLocaleString()} sales · ${daily.uniqueCustomersYesterday.toLocaleString()} linked customers${daily.anonymousSalesToday > 0 ? ` · ${daily.anonymousSalesToday.toLocaleString()} ${daily.anonymousSalesToday===1?'sale':'sales'} without a linked POS customer today` : ''}`
            : undefined
        }
      />
      {showCash && (
        <KpiTile
          label={simple ? 'Cash in drawer' : 'Cash in drawers'}
          value={cashKnown ? money0(cash) : '—'}
          hint={
            data.counters == null
              ? undefined
              : openCount === 0
                ? simple ? 'the day is not open' : 'no counter is open'
                : simple
                  ? data.counters.some((c) => c.isDay) ? 'expected · day open' : 'legacy shift open · day closed'
                  : `${openCount} ${openCount === 1 ? 'counter' : 'counters'} · expected`
          }
        />
      )}
      <KpiTile
        label="Khata receivable"
        value={money0(data.khata ? data.khata.total : null)}
        hint={data.khata ? (data.khata.overdue > 0 ? `${money0(data.khata.overdue)} overdue > 30 d` : `${data.khata.customers} customers`) : undefined}
      />
      <KpiTile
        label="Supplier payables"
        value={money0(payables ? num(payables.totalOutstanding) : null)}
        hint={payables ? (overduePay > 0 ? `${money0(overduePay)} overdue` : 'nothing overdue') : undefined}
      />
      <KpiTile
        label="Stock value (cost)"
        value={money0(stock ? stock.costNow : null)}
        delta={stock ? pctDelta(stock.costNow, stock.costStart) : undefined}
        hint={`${data.stats.lowStockItems} low · ${data.stats.outOfStockItems} out`}
      />
      {cloud ? (
        <KpiTile
          label="Online orders waiting"
          value={data.stats.mobileOrdersPending.toLocaleString()}
          hint={data.pendingOrders.length ? `latest ${data.pendingOrders[0].orderNumber}` : 'none waiting'}
        />
      ) : (
        <KpiTile
          label="Expenses this month"
          value={money0(data.expenses ? data.expenses.total : null)}
          hint={data.expenses?.top.length ? data.expenses.top.slice(0, 2).map((t) => `${t.label.toLowerCase()} ${Math.round(t.value).toLocaleString()}`).join(' · ') : undefined}
        />
      )}
    </section>
  );
}
