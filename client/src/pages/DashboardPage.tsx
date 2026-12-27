/**
 * Dashboard (all editions; brief §5.9, prototype PAGES.dashboard): everything an owner checks in the
 * morning, on one screen. One filter row scopes the widgets; KPI tiles; charts with a Table view;
 * lists that deep-link into the right screen.
 *
 * Rules: cashiers never see this page (App routes them to My Shift; guarded here too); the
 * accountant sees no cash-drawer figures; Simple has no counters table or counter filter; Cloud
 * keeps the store filter, online orders and the stores comparison.
 */
import React, { useState } from 'react';
import { Navigate } from 'react-router-dom';
import PageLayout from '../components/ui/PageLayout';
import { useAuth } from '../context/AuthContext';
import { useBranch } from '../context/BranchContext';
import { useShopDay } from '../hooks/useShopDay';
import { useShopTimezone } from '../context/ShopTimezoneContext';
import { hasFeature, isCloud, isOffline } from '../config/edition';
import FilterBar from './dashboard/FilterBar';
import KpiRow from './dashboard/KpiRow';
import { NetSalesTrend, PaymentMixAndProfit, SalesByCategory, SalesByHour, SalesByWeekday, TopItems } from './dashboard/SalesWidgets';
import { AgingWidget, ExpensesWidget } from './dashboard/MoneyWidgets';
import { LowStockTable, NeedsAttention, OverdueKhata } from './dashboard/AttentionWidgets';
import { CountersTable, RecentActivity, StoresToday, SystemHealth } from './dashboard/OpsWidgets';
import { useDashboardData } from './dashboard/useDashboardData';
import type { PeriodId } from './dashboard/periods';

export default function DashboardPage() {
  const { user } = useAuth();
  const role = user?.role ?? 'pos_cashier';
  if (role === 'pos_cashier') return <Navigate to={hasFeature('shifts') ? '/cashier-dashboard' : '/pos'} replace />;
  return <Dashboard role={role} />;
}

function Dashboard({ role }: { role: string }) {
  const { timezone, loading: timezoneLoading } = useShopTimezone();
  const {day} = useShopDay(timezone);
  const { branches } = useBranch();
  const [period, setPeriod] = useState<PeriodId>('today');
  const [branchId, setBranchId] = useState<string | null>(null);
  const [tick, setTick] = useState(0);

  const owner = role === 'admin';
  const cloud = isCloud();
  const offline = isOffline();
  const simple = !hasFeature('shifts');
  const multiStore = hasFeature('multiStore');
  const orders = hasFeature('mobileOrders');

  const data = useDashboardData({
    period,
    branchId: multiStore ? branchId : null,
    timezone,
    todayYmd: day,
    refreshKey: tick,
    timezoneLoading,
    canSeeCash: owner,
    shifts: !simple,
    offline,
    multiStore,
  });

  if (!data.ready) {
    return (
      <PageLayout>
        <div className="space-y-4" aria-busy>
          <div className="h-8 w-80 animate-pulse rounded-md bg-surface-3" />
          <div className="grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-5">
            {Array.from({ length: 9 }, (_, i) => <div key={i} className="h-24 animate-pulse rounded-lg bg-surface-3" />)}
          </div>
        </div>
      </PageLayout>
    );
  }

  return (
    <PageLayout
      filters={
        <FilterBar
          period={period}
          onPeriod={setPeriod}
          stores={multiStore ? branches.map((b) => ({ id: b.id, name: b.name })) : null}
          branchId={branchId}
          onBranch={setBranchId}
          showCounter={hasFeature('counterFilters')}
          updatedAt={data.updatedAt}
          cachedAt={data.cachedAt}
        />
      }
    >
      <div className="custom-scrollbar min-h-0 flex-1 space-y-4 overflow-y-auto pb-4">
        <KpiRow data={data} period={period} showCash={owner} simple={simple} cloud={cloud} />
        <div className="grid grid-cols-1 gap-4 xl:grid-cols-12">
          <NetSalesTrend data={data} />
          <PaymentMixAndProfit data={data} period={period} />
          <SalesByHour data={data} />
          <SalesByWeekday data={data} />
          <TopItems data={data} period={period} />
          <SalesByCategory data={data} period={period} />
          <AgingWidget data={data} />
          <ExpensesWidget data={data} onSaved={() => setTick((n) => n + 1)} />
          <NeedsAttention data={data} owner={owner} offline={offline} orders={orders} />
          <SystemHealth data={data} offline={offline} />
          <LowStockTable data={data} owner={owner} />
          <OverdueKhata data={data} />
          {!simple && <CountersTable data={data} showCash={owner} manageTo="/settings/terminals" />}
          <RecentActivity data={data} wide={simple} />
          {multiStore && <StoresToday data={data} />}
        </div>
      </div>
    </PageLayout>
  );
}
