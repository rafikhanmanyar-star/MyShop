import {hasFeature} from '../../../config/edition';
import {exportReportTable} from '../../../utils/reportExport';
import React, { useEffect, useMemo, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import YearlyOverviewReportPanel from './YearlyOverviewReportPanel';
import {
  Area,
  AreaChart,
  Bar,
  BarChart,
  CartesianGrid,
  Cell,
  Legend,
  Line,
  LineChart,
  Pie,
  PieChart,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';
import Card from '../../ui/Card';
import { reportsApi, type ExecutiveSummaryResponse } from '../../../services/reportsApi';
import type { ReportFilterState } from '../../../types/reports';

const COLORS = ['#0047AB', '#2563eb', '#38bdf8', '#a78bfa', '#f472b6', '#fb923c', '#34d399', '#facc15'];

function Kpi({ label, value, hint }: { label: string; value: string; hint?: string }) {
  return (
    <Card className="border border-slate-200/80 bg-gradient-to-br from-white/95 to-slate-50/90 shadow-sm backdrop-blur-md dark:border-slate-700 dark:from-slate-900/90 dark:to-slate-950/90">
      <p className="text-[0.65rem] font-bold uppercase tracking-[0.12em] text-slate-500 dark:text-slate-400">{label}</p>
      <p className="mt-2 text-2xl font-bold tabular-nums text-[#0B2A5B] dark:text-slate-50">{value}</p>
      {hint && <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">{hint}</p>}
    </Card>
  );
}

export interface ExecutiveDashboardPanelProps {
  canExport?:boolean;
  branchLabel?:string;
  filters: ReportFilterState;
  range: { from: string; to: string };
}

const ExecutiveDashboardPanel: React.FC<ExecutiveDashboardPanelProps> = ({ filters, range,canExport,branchLabel }) => {
  const [searchParams, setSearchParams] = useSearchParams();
  const view = searchParams.get('view') === 'yearly' ? 'yearly' : 'summary';
  const [loaded, setLoaded] = useState<{key:string; result:ExecutiveSummaryResponse} | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const setView = (next: 'summary' | 'yearly') => {
    setSearchParams(
      (prev) => {
        const n = new URLSearchParams(prev);
        n.set('cat', 'executive');
        if (next === 'yearly') n.set('view', 'yearly');
        else n.delete('view');
        return n;
      },
      { replace: true }
    );
  };

  const queryKey = useMemo(
    () =>
      JSON.stringify({
        from: range.from,
        to: range.to,
        ...filters, view,
      }),
    [range.from, range.to, filters, view]
  );

  const data = loaded?.key===queryKey ? loaded.result : null;
  useEffect(() => {
    // Keep the Executive access check for direct yearly links and after changing tabs.
    let cancelled = false;
    (async () => {
      setLoading(true);
      setError(null);
      setLoaded(null);
      try {
        const res = await reportsApi.executiveSummary({
          explicitStore: hasFeature("multiStore"),
          from: range.from,
          to: range.to,
          branchId: filters.branchId.trim() || null,
          warehouseId: filters.warehouseId.trim() || null,
          customerId: filters.customerId.trim() || null,
          supplierId: filters.supplierId.trim() || null,
          categoryId: filters.categoryId.trim() || null,
          brandId: filters.brandId.trim() || null,
          productId: filters.productId.trim() || null,
          userId: filters.userId.trim() || null,
          paymentMethod: filters.paymentMethod.trim() || null,
          status: filters.status,
          search: filters.search.trim() || null,
        });
        if (!cancelled) setLoaded({key:queryKey,result:res});
      } catch (e: any) {
        if (!cancelled) setError(e?.message || 'Failed to load executive summary');
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [queryKey, view]);

  const pieExpense = useMemo(() => {
    if (!data) return [];
    const e = Math.max(0, data.kpis.expenses);
    const rest = Math.max(0, data.kpis.netSales - e);
    return [
      { name: 'Operating expenses', value: e },
      { name: 'Net sales (after discount)', value: rest },
    ];
  }, [data]);

  const download=(fmt:'xlsx'|'pdf')=>{
    if(!data||loading||error||view!=='summary'||!canExport)return;
    const k=data.kpis;
    exportReportTable(fmt,'Executive summary '+range.from+' to '+range.to,['Metric','Value'],[
      ['Branch',branchLabel||'All permitted branches'],['Currency','PKR'],['Period',range.from+' to '+range.to],
      ['Orders',k.orders],['Billed',k.totalSales],['Discounts included',k.discounts],['Tax',k.taxes],['Refunds',k.refunds],
      ['Net sales',k.netSales],['Line cost',k.lineCost??'Unavailable'],['Expenses',k.expenses],
      ...(k.stockLosses!=null?[['Stock losses',k.stockLosses]]:[]),
      [k.stockLosses!=null?'Profit estimate':'Profit estimate (before stock losses)',k.netProfit??'Unavailable'],['Gross margin %',k.grossMarginPct==null?'Unavailable':Number(k.grossMarginPct.toFixed(2))],
      ['Average order',k.averageOrderValue],...data.series.revenueTrend.map(d=>[d.day,d.revenue])
    ]);
  };

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap gap-2 border-b border-slate-200/80 pb-3 dark:border-slate-700">
        {([
          { id: 'summary' as const, label: 'Executive summary' },
          { id: 'yearly' as const, label: 'Year to date overview' },
        ]).map((tab) => {
          const active = view === tab.id;
          return (
            <button
              key={tab.id}
              type="button"
              onClick={() => setView(tab.id)}
              className={`rounded-lg px-3 py-1.5 text-sm font-semibold transition-colors ${
                active
                  ? 'bg-[#0047AB] text-white shadow-sm dark:bg-blue-600'
                  : 'text-slate-600 hover:bg-slate-100 dark:text-slate-300 dark:hover:bg-slate-800'
              }`}
            >
              {tab.label}
            </button>
          );
        })}
      </div>

      {view === 'yearly' && data && !loading && !error ? (
        <YearlyOverviewReportPanel />
      ) : loading || (!data && !error) ? (
        <div className="grid animate-pulse gap-4 md:grid-cols-3 lg:grid-cols-4">
          {Array.from({ length: 8 }).map((_, i) => (
            <div key={i} className="h-28 rounded-2xl bg-slate-200/80 dark:bg-slate-800/80" />
          ))}
        </div>
      ) : error || !data ? (
        <Card className="border border-red-200 bg-red-50/90 text-red-800 dark:border-red-900 dark:bg-red-950/40 dark:text-red-200">
          <p className="font-semibold">Could not load executive dashboard</p>
          <p className="mt-1 text-sm">{error}</p>
        </Card>
      ) : (
        <>{canExport&&<div className="flex gap-4 print:hidden"><button onClick={()=>download('xlsx')}>Excel</button>
        <button onClick={()=>download('pdf')}>PDF</button></div>}<ExecutiveSummaryBody data={data} pieExpense={pieExpense}/></>
      )}
    </div>
  );
};

function ExecutiveSummaryBody({
  data,
  pieExpense,
}: {
  data: ExecutiveSummaryResponse;
  pieExpense: { name: string; value: number }[];
}) {
  const { kpis, series } = data;

  return (
    <div className="space-y-6">
      <div>
        <h2 className="text-xl font-bold tracking-tight text-[#0B2A5B] dark:text-slate-100">Executive dashboard</h2>
        <p className="mt-1 text-sm text-slate-600 dark:text-slate-400">
          PKR · Invoice totals include discounts. Sale filters apply to tickets. Expenses and returns use the branch and period.
          For posted earnings, corrections or missing costs, use Profit & Loss. Year to date is a separate overview.
        </p>
      </div>

      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4 xl:grid-cols-5">
        <Kpi label="Total sales" value={kpis.totalSales.toLocaleString(undefined, { maximumFractionDigits: 0 })} />
        <Kpi label="Net sales" value={kpis.netSales.toLocaleString(undefined, { maximumFractionDigits: 0 })} />
        <Kpi label="Recorded line cost" value={kpis.lineCost?.toLocaleString()??'Unavailable'} />
        <Kpi label={kpis.stockLosses!=null?'Net profit (est.)':'Net profit (est., before stock losses)'} value={kpis.netProfit?.toLocaleString()??'Unavailable'} />
        <Kpi
          label="Gross margin"
          value={kpis.grossMarginPct==null?'Unavailable':kpis.grossMarginPct.toFixed(2)+'%'}
          hint="Before expenses. See posted P&L for returns and corrections."
        />
        <Kpi label="Discounts" value={kpis.discounts.toLocaleString(undefined, { maximumFractionDigits: 0 })} />
        <Kpi label="Taxes" value={kpis.taxes.toLocaleString(undefined, { maximumFractionDigits: 0 })} />
        <Kpi label="Expenses" value={kpis.expenses.toLocaleString(undefined, { maximumFractionDigits: 0 })} />
        <Kpi label="Average order value" value={kpis.averageOrderValue.toLocaleString(undefined, { maximumFractionDigits: 2 })} />
        <Kpi label="Orders" value={String(kpis.orders)} />
      </div>

      <div className="grid gap-4 xl:grid-cols-2">
        <Card padding="lg" className="border border-slate-200/80 bg-white/80 backdrop-blur-md dark:border-slate-700 dark:bg-slate-950/60">
          <h3 className="text-sm font-bold text-slate-800 dark:text-slate-100">Revenue trend</h3>
          <div className="mt-4 h-64">
            <ResponsiveContainer width="100%" height="100%">
              <AreaChart data={series.revenueTrend}>
                <defs>
                  <linearGradient id="revFill" x1="0" y1="0" x2="0" y2="1">
                    <stop offset="5%" stopColor="#0047AB" stopOpacity={0.35} />
                    <stop offset="95%" stopColor="#0047AB" stopOpacity={0} />
                  </linearGradient>
                </defs>
                <CartesianGrid strokeDasharray="3 3" className="stroke-slate-200 dark:stroke-slate-700" />
                <XAxis dataKey="day" tick={{ fontSize: 10 }} />
                <YAxis tick={{ fontSize: 10 }} />
                <Tooltip />
                <Area type="monotone" dataKey="revenue" stroke="#0047AB" fill="url(#revFill)" strokeWidth={2} />
              </AreaChart>
            </ResponsiveContainer>
          </div>
        </Card>



        <Card padding="lg" className="border border-slate-200/80 bg-white/80 backdrop-blur-md dark:border-slate-700 dark:bg-slate-950/60">
          <h3 className="text-sm font-bold text-slate-800 dark:text-slate-100">Branch comparison</h3>
          <div className="mt-4 h-64">
            <ResponsiveContainer width="100%" height="100%">
              <BarChart data={series.topBranches} layout="vertical" margin={{ left: 16 }}>
                <CartesianGrid strokeDasharray="3 3" className="stroke-slate-200 dark:stroke-slate-700" />
                <XAxis type="number" tick={{ fontSize: 10 }} />
                <YAxis type="category" dataKey="label" width={100} tick={{ fontSize: 10 }} />
                <Tooltip />
                <Bar dataKey="value" fill="#0047AB" radius={[0, 6, 6, 0]} />
              </BarChart>
            </ResponsiveContainer>
          </div>
        </Card>

        <Card padding="lg" className="border border-slate-200/80 bg-white/80 backdrop-blur-md dark:border-slate-700 dark:bg-slate-950/60">
          <h3 className="text-sm font-bold text-slate-800 dark:text-slate-100">Expense mix</h3>
          <div className="mt-4 h-64">
            <ResponsiveContainer width="100%" height="100%">
              <PieChart>
                <Pie data={pieExpense} dataKey="value" nameKey="name" innerRadius={50} outerRadius={80} paddingAngle={2}>
                  {pieExpense.map((_, i) => (
                    <Cell key={i} fill={COLORS[i % COLORS.length]} />
                  ))}
                </Pie>
                <Legend />
                <Tooltip />
              </PieChart>
            </ResponsiveContainer>
          </div>
        </Card>

        <Card padding="lg" className="border border-slate-200/80 bg-white/80 backdrop-blur-md dark:border-slate-700 dark:bg-slate-950/60">
          <h3 className="text-sm font-bold text-slate-800 dark:text-slate-100">Top products</h3>
          <div className="mt-4 h-64">
            <ResponsiveContainer width="100%" height="100%">
              <BarChart data={series.topProducts}>
                <CartesianGrid strokeDasharray="3 3" className="stroke-slate-200 dark:stroke-slate-700" />
                <XAxis dataKey="label" tick={{ fontSize: 9 }} interval={0} angle={-18} textAnchor="end" height={70} />
                <YAxis tick={{ fontSize: 10 }} />
                <Tooltip />
                <Bar dataKey="value" fill="#7c3aed" radius={[6, 6, 0, 0]} />
              </BarChart>
            </ResponsiveContainer>
          </div>
        </Card>
      </div>
    </div>
  );
};

export default ExecutiveDashboardPanel;
