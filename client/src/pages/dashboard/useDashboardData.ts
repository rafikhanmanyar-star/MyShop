/**
 * Loads every dashboard widget for one filter (period + store). Each call is independent: a widget
 * whose call fails shows as empty instead of taking the page down. Offline, the last cached
 * stats are shown with the time they were saved (unchanged behaviour of the old dashboard).
 * Refreshes AT ONCE when a sale, a return, a correction or any other posting is announced (services/shopDataEvents): the screen that made
 * the change announces it the moment the server confirmed it, other PCs arrive through the live stream. 1.2.14: the old fixed 3 s wait is gone.
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import { canReachServer } from '../../config/connectivity';
import { getDashboardCache, setDashboardCache, type DashboardStats } from '../../services/dashboardOfflineCache';
import { getTenantId } from '../../services/posOfflineDb';
import { promiseWithTimeout } from '../../utils/promiseTimeout';
import { dashboardApi, type ApAging, type BackupStatus, type DailyActivity, type ExecutiveSummaryResponse, type HealthInfo, type RecentTransaction } from './dashboardApi';
import { DASHBOARD_EVENTS, onShopData } from '../../services/shopDataEvents';
import {
  buildTrend,
  counterRows,
  khataView,
  lowStockRows,
  monthLabel,
  monthStartBack,
  paymentMix,
  reportRows,
  topWithOther,
  weekdayAverages,
  type CounterRow,
  type KhataView,
  type LowStockRow,
  type Point,
  type TrendSeries,
} from './dashboardData';
import { lastDaysWithPrevious, monthRange, num, periodRanges, type PeriodId } from './periods';

export const EMPTY_STATS: DashboardStats = {
  totalProducts: 0, totalSales: 0, totalRevenue: 0, totalReturns: 0, netRevenue: 0, totalCustomers: 0,
  lowStockItems: 0, outOfStockItems: 0, branchesCount: 0, terminalsCount: 0, categoriesCount: 0,
  vendorsCount: 0, todaySalesCount: 0, todayRevenue: 0, avgOrderValue: 0, mobileOrdersPending: 0,
};

export interface DashboardData {
  ready: boolean;
  cachedAt: string | null;
  updatedAt: Date | null;
  stats: DashboardStats;
  /** Sales Today / Unique Customers Today (own light query, refreshed on every change announcement). */
  daily: DailyActivity | null;
  pendingOrders: { id: string; orderNumber: string; customer: string }[];
  exec: ExecutiveSummaryResponse | null;
  execPrev: ExecutiveSummaryResponse | null;
  profit: number | null;
  profitPrev: number | null;
  profitMonth: number | null;
  /** Delivered online orders (Cloud) in the period and the previous one, gross, from the same daily summaries as profit (null while loading or when not available: Sales then shows a dash in Cloud, review G-3). */
  onlineSales: number | null;
  onlineSalesPrev: number | null;
  trend: TrendSeries | null;
  weekday: Point[] | null;
  hourly: Point[] | null;
  payments: Point[] | null;
  categories: Point[] | null;
  topItems: Point[] | null;
  lowStock: LowStockRow[] | null;
  khata: KhataView | null;
  payables: ApAging | null;
  stockValue: { costNow: number; costStart: number } | null;
  expenses: { total: number; top: Point[]; months: Point[] } | null;
  counters: CounterRow[] | null;
  activity: RecentTransaction[] | null;
  backup: BackupStatus | null;
  health: HealthInfo | null;
  stores: Point[] | null;
}

const EMPTY: DashboardData = {
  ready: false, cachedAt: null, updatedAt: null, stats: EMPTY_STATS, daily: null, pendingOrders: [], exec: null, execPrev: null,
  profit: null, profitPrev: null, profitMonth: null, onlineSales: null, onlineSalesPrev: null, trend: null, weekday: null, hourly: null, payments: null,
  categories: null, topItems: null, lowStock: null, khata: null, payables: null, stockValue: null, expenses: null,
  counters: null, activity: null, backup: null, health: null, stores: null,
};

export interface DashboardScope {
  period: PeriodId;
  branchId: string | null;
  timezone: string;
  todayYmd: string;
  timezoneLoading: boolean;
  /** Owner only: shift stats (cash expected) are asked for. */
  canSeeCash: boolean;
  shifts: boolean;
  offline: boolean;
  multiStore: boolean;
  /** Bumped after a save on the dashboard (e.g. an expense) to reload. */
  refreshKey?: number;
}

const OVERVIEW_TIMEOUT_MS = 45_000;
const CACHE_TIMEOUT_MS = 4_000;
const safe = <T,>(p: Promise<T>): Promise<T | null> => p.catch(() => null);

export function useDashboardData(scope: DashboardScope): DashboardData {
  const [data, setData] = useState<DashboardData>(EMPTY);
  const [tick, setTick] = useState(0);
  const gen = useRef(0);
  const lastFilter = useRef('');
  const { period, branchId, timezone, todayYmd, timezoneLoading, canSeeCash, shifts, offline, multiStore, refreshKey = 0 } = scope;
  // todayYmd is a dependency so the ranges move on when the shop's day changes.
  const ranges = useMemo(() => periodRanges(period, timezone), [period, timezone, todayYmd]); // eslint-disable-line react-hooks/exhaustive-deps

  // Live refresh: every announced change reloads the widgets NOW. A change that arrives while a load runs is merged into one more load
  // after it (the running one may hold numbers from before the change). The two KPI numbers also have their own light query so they never
  // wait for the heavy reload.
  const loading = useRef(false);
  const dirty = useRef(false);
  const branchRef = useRef<string | null>(branchId);
  branchRef.current = branchId;
  useEffect(() => {
    const refreshDaily = () => {
      void safe(dashboardApi.dailyActivity(branchRef.current)).then((daily) => { if (daily) setData((d) => ({ ...d, daily })); });
    };
    return onShopData(DASHBOARD_EVENTS, () => {
      refreshDaily();
      if (loading.current) dirty.current = true;
      else setTick((n) => n + 1);
    });
  }, []);

  useEffect(() => {
    const my = ++gen.current;
    const live = () => gen.current === my;
    const patch = (p: Partial<DashboardData>) => {
      if (live()) setData((d) => ({ ...d, ...p }));
    };
    const tenantId = getTenantId();
    const online = canReachServer();
    // Figures that depend on the filter are cleared (not on a live refresh) so a failed call never shows the old period.
    const filterKey = `${period}|${branchId ?? ''}`;
    if (lastFilter.current !== filterKey) patch({ exec: null, execPrev: null, profit: null, profitPrev: null, onlineSales: null, onlineSalesPrev: null, payments: null, categories: null, topItems: null, stockValue: null });
    lastFilter.current = filterKey;

    (async () => {
      if (tenantId) {
        const cached = await promiseWithTimeout(getDashboardCache(tenantId), CACHE_TIMEOUT_MS, null).catch(() => null);
        if (cached?.stats) patch({ stats: cached.stats, cachedAt: cached.cachedAt || null });
      }
      patch({ ready: true });
      if (!online || !tenantId || timezoneLoading) return;

      const { current, previous } = ranges;
      const month = monthRange(timezone);
      const four = lastDaysWithPrevious(14, timezone);
      const sevenDays = lastDaysWithPrevious(7, timezone).current;
      const done = () => patch({ updatedAt: new Date() });

      loading.current = true;
      dirty.current = false;
      const jobs: Promise<unknown>[] = [
        safe(dashboardApi.dailyActivity(branchId)).then((daily) => patch({ daily })),
        safe(promiseWithTimeout(dashboardApi.overview(), OVERVIEW_TIMEOUT_MS, null)).then(async (o) => {
          if (!o) return;
          patch({ stats: o.stats, pendingOrders: o.pendingOrders ?? [], cachedAt: null });
          await setDashboardCache(tenantId, o.stats).catch(() => undefined);
        }),
        safe(dashboardApi.executive(current.fromYmd, current.toYmd, branchId)).then((exec) => patch({ exec })),
        safe(dashboardApi.executive(previous.fromYmd, previous.toYmd, branchId)).then((execPrev) => patch({ execPrev })),
        safe(dashboardApi.profit(current.dayKeys, branchId)).then((p) => patch({ profit: p ? num(p.totalProfit) : null, onlineSales: p ? num(p.onlineSales) : null })),
        safe(dashboardApi.profit(previous.dayKeys, branchId)).then((p) => patch({ profitPrev: p ? num(p.totalProfit) : null, onlineSalesPrev: p ? num(p.onlineSales) : null })),
        safe(dashboardApi.profit(month.dayKeys, branchId)).then((p) => patch({ profitMonth: p ? num(p.totalProfit) : null })),
        safe(dashboardApi.dailyTrend(four.previous.fromIso, four.current.toIso)).then((raw) =>
          patch({
            trend: raw ? buildTrend(raw, four.current.dayKeys, four.previous.dayKeys) : null,
            weekday: raw ? weekdayAverages(raw, [...four.previous.dayKeys, ...four.current.dayKeys]) : null,
          })
        ),
        safe(dashboardApi.hourly(todayYmd, branchId)).then((h) =>
          patch({ hourly: h?.hours ? h.hours.map((x) => ({ label: String(x.hour), value: num(x.revenue), note: `${num(x.orders)} receipts` })) : null })
        ),
        safe(dashboardApi.report('sales', 'payment-method-summary', current.fromYmd, current.toYmd, branchId)).then((r) =>
          patch({ payments: r && r.rows.length===r.total && (!r.rowKinds || r.rowKinds.length===r.rows.length)
            && (r.columns.includes('Retained PKR') || r.columns.includes('Revenue')) ? paymentMix(r) : null })
        ),
        safe(dashboardApi.report('sales', 'sales-by-category', current.fromYmd, current.toYmd, branchId, 20)).then((r) =>
          patch({ categories: r ? topWithOther(reportRows(r).map((x) => ({ label: String(x[0] ?? 'Uncategorised'), value: num(x[1]) })), 4) : null })
        ),
        safe(dashboardApi.report('sales', 'top-selling-items', current.fromYmd, current.toYmd, branchId, 6)).then((r) =>
          patch({ topItems: r ? reportRows(r).map((x) => ({ label: String(x[1] ?? x[0] ?? ''), value: num(x[3]), note: `${num(x[2])} sold` })) : null })
        ),
        safe(dashboardApi.report('inventory','low-stock',sevenDays.fromYmd,todayYmd,branchId,20)).then(low=>
          patch({lowStock:low && low.rows.length===low.total && low.columns.includes('Warehouse') ? lowStockRows(low,null):null})),
        safe(dashboardApi.report('financial', 'accounts-receivable-aging', current.fromYmd, current.toYmd, null, 500)).then((r) =>
          patch({ khata: r ? khataView(r) : null })
        ),
        safe(dashboardApi.apAging()).then((payables) => patch({ payables })),
        safe(dashboardApi.inventoryValue(current.fromIso, current.toIso)).then((v) =>
          patch({ stockValue: v ? { costNow: num(v.costNow), costStart: num(v.costStart) } : null })
        ),
        Promise.all([
          safe(dashboardApi.expenseTotal(month.fromYmd, month.toYmd)),
          safe(dashboardApi.expenseByCategory(month.fromYmd, month.toYmd)),
          safe(dashboardApi.expenseMonthly(monthStartBack(todayYmd, 5), month.toYmd)),
        ]).then(([total, cats, months]) =>
          patch({
            expenses:
              total || cats || months
                ? {
                    total: num(total?.total),
                    top: (cats ?? []).map((c: any) => ({ label: String(c.categoryName ?? 'Uncategorised'), value: num(c.total) })).filter((p) => p.value > 0).slice(0, 4),
                    months: (months ?? []).map((m) => ({ label: monthLabel(String(m.month).slice(0, 7)), value: num(m.total) })),
                  }
                : null,
          })
        ),
        safe(dashboardApi.transactions(8)).then((a) => patch({ activity: Array.isArray(a) ? a : null })),
        safe(dashboardApi.health()).then((health) => patch({ health })),
      ];
      if (offline) jobs.push(safe(dashboardApi.backupStatus()).then((backup) => patch({ backup })));
      if (multiStore) {
        jobs.push(
          safe(dashboardApi.branchRevenue(current.fromIso, current.toIso)).then((b) =>
            patch({ stores: Array.isArray(b) ? b.map((x) => ({ label: String(x.branch_name ?? 'Store'), value: num(x.revenue) })) : null })
          )
        );
      }
      // Open shifts: counters table (Network/Cloud) and cash in drawer(s) (owner only, every edition).
      if (shifts || canSeeCash) {
        jobs.push(
          safe(dashboardApi.openShifts()).then(async (list) => {
            if (!Array.isArray(list)) return patch({ counters: null });
            const stats = new Map<string, Awaited<ReturnType<typeof dashboardApi.shiftStats>> | null>();
            if (canSeeCash) {
              await Promise.all(list.map(async (s) => stats.set(s.id, await safe(dashboardApi.shiftStats(s.id)))));
            }
            patch({ counters: counterRows(list, stats) });
          })
        );
      }
      await Promise.all(jobs);
      if (live()) loading.current = false; // a superseded load must not clear the flag of the newer one
      done();
      if (dirty.current && live()) { dirty.current = false; setTick((n) => n + 1); } // a change arrived mid-load: load once more
    })();
  }, [ranges, branchId, timezone, todayYmd, timezoneLoading, canSeeCash, shifts, offline, multiStore, tick, refreshKey]);

  return data;
}
