/**
 * Every server call the dashboard makes, in one place (tests mock this module).
 * All endpoints already exist; nothing here posts money, stock or journals.
 */
import { apiClient } from '../../services/apiClient';
import {
  accountingApi,
  dataApi,
  expensesApi,
  khataApi,
  procurementApi,
  shiftsApi,
  shopApi,
  type BackupStatus,
  type DashboardOverviewResponse,
  type KhataSummaryRow,
} from '../../services/shopApi';
import { reportsApi, type ExecutiveSummaryResponse, type ReportDataResponse } from '../../services/reportsApi';

export type { BackupStatus, DashboardOverviewResponse, ExecutiveSummaryResponse, KhataSummaryRow, ReportDataResponse };

export interface TrendRow {
  day?: string;
  order_count?: number | string;
  revenue?: number | string;
}

export interface ApAging {
  summary: { current: number; days30: number; days60: number; days90Plus: number };
  totalOutstanding: number;
}

export interface OpenShift {
  id: string;
  opening_time?: string;
  opening_cash?: number | string;
  cashier_name?: string | null;
  terminal_name?: string | null;
  branch_name?: string | null;
  is_day?: boolean;
}

export interface ShiftStatsLite {
  totalSales: number;
  totalTransactions: number;
  expectedCash: number;
}

export interface RecentTransaction {
  id?: string;
  reference?: string;
  source?: string;
  payment_method?: string;
  created_at?: string;
  amount?: number | string;
}

export interface HealthInfo {
  status?: string;
  /** 'connected' | 'disconnected' | 'error' */
  database?: string;
  appVersion?: string;
  uptimeSeconds?: number;
}

/** Sales Today / Unique Customers Today on the shop's own business day (server: GET /shop/dashboard/daily-activity). */
export interface DailyActivity {
  date: string;
  timezone: string;
  salesToday: number;
  uniqueCustomersToday: number;
  anonymousSalesToday: number;
  salesYesterday: number;
  uniqueCustomersYesterday: number;
}

export const dashboardApi = {
  overview: () => shopApi.getDashboardOverview(),
  dailyActivity: (branchId: string | null) =>
    apiClient.get<DailyActivity>(`/shop/dashboard/daily-activity${branchId ? `?branchId=${encodeURIComponent(branchId)}` : ''}`),
  executive: (fromYmd: string, toYmd: string, branchId: string | null) =>
    reportsApi.executiveSummary({ from: fromYmd, to: toYmd, branchId, status: 'Completed' }),
  profit: (dayKeys: string[], branchId: string | null) => accountingApi.dailyProfitSummary(dayKeys, branchId),
  dailyTrend: (fromIso: string, toIso: string) =>
    accountingApi.getDailyTrend({ from: fromIso, to: toIso }) as Promise<{ pos?: TrendRow[]; mobile?: TrendRow[] } | null>,
  hourly: (ymd: string, branchId: string | null) => accountingApi.hourlyTrend(ymd, branchId),
  report: (category: string, slug: string, fromYmd: string, toYmd: string, branchId: string | null, limit = 100) =>
    reportsApi.reportData({ category, slug, from: fromYmd, to: toYmd, branchId, limit, complete: ['payment-method-summary','sales-by-category','accounts-receivable-aging'].includes(slug) }),
  inventoryValue: (fromIso: string, toIso: string) => accountingApi.getInventoryValueTrend(fromIso, toIso),
  khataSummary: () => khataApi.getSummary(),
  apAging: () => procurementApi.reports.apAging() as Promise<ApAging>,
  expenseTotal: (fromYmd: string, toYmd: string) => expensesApi.reports.summary(fromYmd, toYmd),
  expenseByCategory: (fromYmd: string, toYmd: string) => expensesApi.reports.categoryWise(fromYmd, toYmd),
  expenseMonthly: (fromYmd: string, toYmd: string) => expensesApi.reports.monthlyTrend(fromYmd, toYmd),
  transactions: (limit: number) => accountingApi.getTransactions(limit) as Promise<RecentTransaction[]>,
  openShifts: () => shiftsApi.list({ status: 'open', limit: 50 }) as Promise<OpenShift[]>,
  shiftStats: (id: string) => shiftsApi.getStats(id) as Promise<ShiftStatsLite>,
  backupStatus: () => dataApi.backups.status(),
  health: () => apiClient.get<HealthInfo>('/health'),
  branchRevenue: (fromIso: string, toIso: string) => accountingApi.getBranchRevenue(fromIso, toIso),
};
