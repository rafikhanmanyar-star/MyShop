import React, { useState, useEffect, useCallback } from 'react';
import { accountingApi, expensesApi } from '../../../services/shopApi';
import { CURRENCY } from '../../../constants';
import { localYmd } from '../../../utils/localYmd';
import Card from '../../ui/Card';
import Button from '../../ui/Button';
import {
  PieChart,
  Pie,
  Cell,
  BarChart,
  Bar,
  XAxis,
  YAxis,
  Tooltip,
  ResponsiveContainer,
  CartesianGrid,
} from 'recharts';

const COLORS = ['#6366f1', '#8b5cf6', '#ec4899', '#f59e0b', '#10b981', '#06b6d4', '#84cc16', '#64748b'];

const filterClass =
  'input h-9 w-auto';

const tooltipStyle = {
  backgroundColor: 'var(--surface-1)',
  border: '1px solid var(--border)',
  borderRadius: '8px',
  color: 'var(--fg)',
} as const;

const DETAIL_LIMIT = 20;

const ExpenseReportsTab: React.FC = () => {
  const now = new Date();
  // The reports range is rolling. Use local calendar days, clamping month ends.
  const [fromDate,setFromDate]=useState(()=>{
    const last=new Date(now.getFullYear(),now.getMonth(),0);
    last.setDate(Math.min(now.getDate(),last.getDate()));
    return localYmd(last.toISOString());
  });
  const [toDate,setToDate]=useState(localYmd(now.toISOString()));
  const [categoryId, setCategoryId] = useState('');
  const [accountId, setAccountId] = useState('');
  const [categories, setCategories] = useState<any[]>([]);
  const [coaExpense, setCoaExpense] = useState<{ id: string; name: string; code?: string }[]>([]);
  const [summary, setSummary] = useState<{ total: number } | null>(null);
  const [categoryWise, setCategoryWise] = useState<any[]>([]);
  const [monthlyTrend, setMonthlyTrend] = useState<{ month: string; total: number }[]>([]);
  const [detailRows, setDetailRows] = useState<any[]>([]);
  const [detailTotal, setDetailTotal] = useState(0);
  const [detailPage, setDetailPage] = useState(1);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');

  const sequence=React.useRef(0);
  const fetchReports = useCallback(async () => {
    const version=++sequence.current;
    if(!fromDate||!toDate||fromDate>toDate){
      setLoading(false);
      setError('Start date must be on or before the end date. Both dates are required.');
      return;
    }
    const reportFilters = { categoryId: categoryId || undefined, accountId: accountId || undefined };
    setLoading(true);
    setError('');
    try {
      const [s, cw, mt, list] = await Promise.all([
        expensesApi.reports.summary(fromDate, toDate, reportFilters),
        expensesApi.reports.categoryWise(fromDate, toDate, accountId || undefined),
        expensesApi.reports.monthlyTrend(fromDate, toDate, reportFilters),
        expensesApi.list({
          fromDate,
          toDate,
          categoryId: categoryId || undefined,
          accountId: accountId || undefined,
          page: detailPage,
          limit: DETAIL_LIMIT,
        }),
      ]);
      if(sequence.current!==version)return;
      if(s?.total==null||!Number.isFinite(Number(s.total))||!Array.isArray(cw)||!Array.isArray(mt)||
        !Array.isArray(Array.isArray(list)?list:list?.rows))throw Error('Incomplete expense report');
      setSummary(s);
      setCategoryWise(Array.isArray(cw) ? cw : []);
      setMonthlyTrend(Array.isArray(mt) ? mt : []);
      const lr = Array.isArray(list) ? { rows: list, total: list.length } : list;
      setDetailRows(lr.rows || []);
      setDetailTotal(lr.total ?? 0);
    } catch (e: any) {
      if(sequence.current===version)setError('Expense reports unavailable.');
    } finally {
      if(sequence.current===version)setLoading(false);
    }
  }, [fromDate, toDate, categoryId, accountId, detailPage]);

  useEffect(() => {
    Promise.all([expensesApi.getCategories(false), accountingApi.getAccounts()]).then(([c, acc]) => {
      setCategories(Array.isArray(c) ? c : []);
      const raw = Array.isArray(acc) ? acc : [];
      setCoaExpense(
        raw
          .filter((a: any) => a.type === 'Expense')
          .map((a: any) => ({ id: a.id, name: a.name, code: a.code }))
      );
    }).catch(() => {});
  }, []);

  useEffect(() => {
    fetchReports();
    return ()=>{sequence.current++};
  }, [fetchReports]);

  const pieData = categoryWise.slice(0, 10).map((r) => ({
    name: r.categoryName || 'Other',
    value: r.total,
  }));

  const totalPages = Math.max(1, Math.ceil(detailTotal / DETAIL_LIMIT));

  return (
    <div className="space-y-8">
      {error && (
        <div role="alert" className="rounded-md border border-danger bg-danger-soft p-3 text-sm text-danger">
          {error} <button className="underline" onClick={fetchReports}>Retry</button>
        </div>
      )}

      <Card padding="sm">
        <div className="flex flex-wrap items-center gap-3">
          <span className="text-sm font-medium text-fg-muted">Range</span>
          <input
            type="date"
            aria-label="From date" value={fromDate}
            onChange={(e) => {
              setFromDate(e.target.value);
              setDetailPage(1);
            }}
            className={filterClass}
          />
          <input
            type="date"
            aria-label="To date" value={toDate}
            onChange={(e) => {
              setToDate(e.target.value);
              setDetailPage(1);
            }}
            className={filterClass}
          />
          <select
            value={categoryId}
            onChange={(e) => {
              setCategoryId(e.target.value);
              setDetailPage(1);
            }}
            className={`${filterClass} min-w-[140px]`}
          >
            <option value="">All categories</option>
            {categories.map((c) => (
              <option key={c.id} value={c.id}>{c.name}</option>
            ))}
          </select>
          <select
            value={accountId}
            onChange={(e) => {
              setAccountId(e.target.value);
              setDetailPage(1);
            }}
            className={`${filterClass} min-w-[160px]`}
          >
            <option value="">All accounts</option>
            {coaExpense.map((a) => (
              <option key={a.id} value={a.id}>
                {a.code ? `${a.code} — ${a.name}` : a.name}
              </option>
            ))}
          </select>
        </div>
      </Card>

      {loading?<p role="status">Loading…</p>:!error&&summary&&<>
      <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
        <Card padding="md">
          <p className="text-xs font-medium text-fg-muted uppercase tracking-wide">Total expense</p>
          <p className="text-2xl font-bold text-fg mt-1">
            {CURRENCY} {Number(summary?.total ?? 0).toLocaleString()}
          </p>
          <p className="text-xs text-fg-muted mt-2">Selected date range and filters</p>
        </Card>
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-2 gap-8">
        <Card padding="md">
          <h3 className="text-ui font-semibold text-fg mb-3">Category breakdown</h3>
          {pieData.length === 0 ? (
            <p className="text-fg-muted text-sm">No data in this range.</p>
          ) : (
            <div className="h-[280px]">
              <ResponsiveContainer width="100%" height="100%">
                <PieChart>
                  <Pie data={pieData} dataKey="value" nameKey="name" cx="50%" cy="50%" outerRadius={100} label>
                    {pieData.map((_, i) => (
                      <Cell key={i} fill={COLORS[i % COLORS.length]} />
                    ))}
                  </Pie>
                  <Tooltip contentStyle={tooltipStyle} formatter={(v: number) => [`${CURRENCY} ${v.toLocaleString()}`, '']} />
                </PieChart>
              </ResponsiveContainer>
            </div>
          )}
        </Card>

        <Card padding="md">
          <h3 className="text-ui font-semibold text-fg mb-3">Monthly trend</h3>
          {monthlyTrend.length === 0 ? (
            <p className="text-fg-muted text-sm">No data in this range.</p>
          ) : (
            <div className="h-[280px]">
              <ResponsiveContainer width="100%" height="100%">
                <BarChart data={monthlyTrend}>
                  <CartesianGrid strokeDasharray="3 3" className="stroke-border" />
                  <XAxis dataKey="month" tick={{ fontSize: 11 }} />
                  <YAxis tick={{ fontSize: 11 }} />
                  <Tooltip
                    contentStyle={tooltipStyle}
                    formatter={(v: number) => [`${CURRENCY} ${Number(v).toLocaleString()}`, 'Total']}
                  />
                  <Bar dataKey="total" fill="var(--brand)" radius={[4, 4, 0, 0]} />
                </BarChart>
              </ResponsiveContainer>
            </div>
          )}
        </Card>
      </div>

      <Card padding="md">
        <h3 className="text-ui font-semibold text-fg mb-3">Detailed report</h3>
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead>
              <tr className="border-b border-border">
                <th className="text-left p-2 font-semibold">Date</th>
                <th className="text-left p-2 font-semibold">Category</th>
                <th className="text-left p-2 font-semibold">Account</th>
                <th className="text-right p-2 font-semibold">Amount</th>
                <th className="text-left p-2 font-semibold">Payment</th>
                <th className="text-left p-2 font-semibold">Description</th>
              </tr>
            </thead>
            <tbody>
              {detailRows.map((row) => (
                <tr key={row.id} className="border-b border-border">
                  <td className="p-2 text-fg-muted whitespace-nowrap">{localYmd(row.expenseDate)}</td>
                  <td className="p-2">{row.categoryName ?? '—'}</td>
                  <td className="p-2 text-fg-muted text-xs">
                    {row.expenseAccountCode
                      ? `${row.expenseAccountCode} — ${row.expenseAccountName || ''}`
                      : row.expenseAccountName ?? '—'}
                  </td>
                  <td className="p-2 text-right font-medium">
                    {CURRENCY} {Number(row.amount).toLocaleString()}
                  </td>
                  <td className="p-2">{row.paymentMethod}</td>
                  <td className="p-2 max-w-xs truncate">{row.description ?? '—'}</td>
                </tr>
              ))}
            </tbody>
          </table>
          {detailRows.length === 0 && !loading && (
            <p className="text-fg-muted text-sm py-8 text-center">No rows in this range.</p>
          )}
        </div>
        <div className="flex items-center justify-between mt-4 text-sm text-fg-muted">
          <span>
            {detailTotal} row(s) total · page {detailPage} of {totalPages}
          </span>
          <div className="flex gap-2">
            <Button
              variant="secondary"
              disabled={detailPage <= 1 || loading}
              onClick={() => setDetailPage((p) => Math.max(1, p - 1))}
            >
              Previous
            </Button>
            <Button
              variant="secondary"
              disabled={detailPage >= totalPages || loading}
              onClick={() => setDetailPage((p) => p + 1)}
            >
              Next
            </Button>
          </div>
        </div>
      </Card></>}
    </div>
  );
};

export default ExpenseReportsTab;
