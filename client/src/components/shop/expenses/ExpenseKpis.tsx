/**
 * Expenses KPI row (prototype PAGES.expenses): this month with a 6-month sparkline, against budget,
 * entries this month (approval is off in this version, so everything posts directly), owner drawings.
 */
import React, { useEffect, useState } from 'react';
import KpiTile from '../../ui/KpiTile';
import { Unavailable } from '../../../pages/settings/SettingsKit';
import { accountingApi, expensesApi } from '../../../services/shopApi';
import { CURRENCY } from '../../../constants';
import { Sparkline } from './ExpenseCharts';
import { money, monthRange } from './expensePageApi';

/** The last six months (oldest first) as YYYY-MM keys with short labels. */
export function lastSixMonths() {
  const now = new Date();
  return Array.from({ length: 6 }, (_, i) => {
    const d = new Date(now.getFullYear(), now.getMonth() - 5 + i, 1);
    return { key: `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`, label: d.toLocaleDateString(undefined, { month: 'short' }) };
  });
}

export async function loadSixMonthTrend() {
  const months = lastSixMonths();
  const trend = await expensesApi.reports.monthlyTrend(monthRange(-5).from, monthRange(0).to).catch(() => []);
  const byKey = new Map((Array.isArray(trend) ? trend : []).map((t) => [String(t.month).slice(0, 7), Number(t.total) || 0]));
  return months.map((m) => ({ label: m.label, total: byKey.get(m.key) ?? 0 }));
}

const DRAWINGS_CODE = '31004';

export default function ExpenseKpis({ refreshKey = 0 }: { refreshKey?: number }) {
  const [trend, setTrend] = useState<{ label: string; total: number }[]>([]);
  const [entries, setEntries] = useState<{ count: number; total: number } | null>(null);
  const [drawings, setDrawings] = useState<number | null>(null);

  useEffect(() => {
    let live = true;
    const m = monthRange(0);
    void loadSixMonthTrend().then((t) => live && setTrend(t));
    expensesApi
      .list({ fromDate: m.from, toDate: m.to, limit: 500, page: 1 })
      .then((res) => {
        const rows = Array.isArray(res) ? res : res.rows ?? [];
        const total = Array.isArray(res) ? res.length : res.total ?? rows.length;
        if (live) setEntries({ count: total, total: rows.reduce((a: number, r: any) => a + (Number(r.amount) || 0), 0) });
      })
      .catch(() => live && setEntries(null));
    accountingApi
      .getAccounts()
      .then((acc) => {
        const d = (Array.isArray(acc) ? acc : []).find((a: any) => String(a.code) === DRAWINGS_CODE);
        if (live) setDrawings(d ? Math.abs(Number(d.balance) || 0) : null);
      })
      .catch(() => live && setDrawings(null));
    return () => {
      live = false;
    };
  }, [refreshKey]);

  const thisMonth = trend[5]?.total ?? 0;
  const lastMonth = trend[4]?.total ?? 0;
  const change = lastMonth > 0 ? ((thisMonth - lastMonth) / lastMonth) * 100 : null;

  return (
    <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-4" data-testid="expense-kpis">
      <KpiTile
        label="Expenses this month"
        value={`${CURRENCY} ${money(thisMonth)}`}
        delta={change == null ? undefined : { value: `${change >= 0 ? '+' : ''}${change.toFixed(1)}%`, dir: change > 0 ? 'up' : change < 0 ? 'down' : 'flat', goodWhen: 'down' }}
        hint={change == null ? 'no expenses last month' : `vs ${trend[4]?.label} (${money(lastMonth)})`}
        sparkline={<Sparkline values={trend.map((t) => t.total)} />}
      />
      <KpiTile
        label="Against budget"
        value="—"
        hint={<Unavailable owner="WP-16">Not available yet: monthly budgets per category</Unavailable>}
      />
      <KpiTile
        label="Entered this month"
        value={entries ? `${entries.count} · ${CURRENCY} ${money(entries.total)}` : '—'}
        hint="posted directly (approval off)"
      />
      <KpiTile
        label="Owner drawings"
        value={drawings == null ? '—' : `${CURRENCY} ${money(drawings)}`}
        hint={drawings == null ? 'shown to the owner and accountant' : 'to date · not counted as expense'}
      />
    </div>
  );
}
