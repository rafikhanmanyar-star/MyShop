import React from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor, within, fireEvent } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { editionHasFeature, type Edition } from '../../shared/editionFeatures';
import { lastYmdDaysInTimezone, todayYmdInTimezone } from '../../utils/shopTimezone';

const TODAY = todayYmdInTimezone('Asia/Karachi');
const WEEK_AGO = lastYmdDaysInTimezone(8, 'Asia/Karachi')[0];

const env = { role: 'admin', edition: 'network' as Edition };

vi.mock('../../context/AuthContext', () => ({ useAuth: () => ({ user: { id: 'u1', role: env.role, name: 'Owner' } }) }));
vi.mock('../../context/BranchContext', () => ({
  useBranch: () => ({ branches: [{ id: 'b1', name: 'Main Branch' }, { id: 'b2', name: 'Gulshan' }] }),
}));
vi.mock('../../context/ShopTimezoneContext', () => ({
  useShopTimezone: () => ({ timezone: 'Asia/Karachi', loading: false, todayYmd: () => TODAY }),
}));
vi.mock('../../config/edition', () => ({
  hasFeature: (f: any) => editionHasFeature(env.edition, f),
  isCloud: () => env.edition === 'cloud',
  isOffline: () => env.edition !== 'cloud',
}));
vi.mock('../../services/dashboardOfflineCache', () => ({ getDashboardCache: async () => null, setDashboardCache: async () => undefined }));
vi.mock('../../services/posOfflineDb', () => ({ getTenantId: () => 't1' }));
vi.mock('../../components/shop/expenses/ExpenseFormModal', () => ({ default: () => null }));
vi.mock('../../components/ui/PageLayout', () => ({
  default: ({ filters, children }: any) => (
    <div>
      {filters}
      {children}
    </div>
  ),
}));

const stats = {
  totalProducts: 412, totalSales: 0, totalRevenue: 0, totalReturns: 0, netRevenue: 0, totalCustomers: 96,
  lowStockItems: 3, outOfStockItems: 1, branchesCount: 1, terminalsCount: 2, categoriesCount: 6, vendorsCount: 5,
  todaySalesCount: 38, todayRevenue: 46120, avgOrderValue: 1214, mobileOrdersPending: 2,
};
const exec = (sales: number, orders: number) => ({
  kpis: { totalSales: sales, netSales: sales, netProfit: 0, grossMarginPct: 0, discounts: 0, taxes: 0, expenses: 0, refunds: 0, cashInHand: null, receivables: null, averageOrderValue: orders ? sales / orders : 0, orders },
  series: { topProducts: [], topBranches: [], revenueTrend: [] },
  generatedAt: '',
});
const report = (columns: string[], rows: any[][]) => ({ meta: { category: '', reportSlug: '', limit: 100, offset: 0 }, columns, rows, total: rows.length });

const DAILY = { date: TODAY, timezone: 'Asia/Karachi', salesToday: 4, uniqueCustomersToday: 2, anonymousSalesToday: 1, salesYesterday: 3, uniqueCustomersYesterday: 3 };
const api = {
  overview: vi.fn(async () => ({ stats, lowStockRows: [], pendingOrders: [{ id: 'o1', orderNumber: 'M-12', customer: 'Sara' }] })),
  dailyActivity: vi.fn(async () => DAILY),
  executive: vi.fn(async (from: string) => (from === TODAY ? exec(46120, 38) : exec(42600, 41))),
  profit: vi.fn(async () => ({ days: 1, totalProfit: 10900, avgProfitPerDay: 10900 })),
  dailyTrend: vi.fn(async () => ({ pos: [{ day: TODAY, order_count: 38, revenue: 46120 }, { day: WEEK_AGO, order_count: 30, revenue: 40000 }], mobile: [] })),
  hourly: vi.fn(async () => ({ hours: [{ hour: 9, label: '9', revenue: 1200, orders: 2 }, { hour: 14, label: '14', revenue: 7300, orders: 6 }] })),
  report: vi.fn(async (category: string, slug: string) => {
    if (slug === 'payment-method-summary') return report(['Payment', 'Orders', 'Revenue'], [['cash', 30, 30450], ['khata', 5, 9860], ['Card', 3, 5810]]);
    if (slug === 'sales-by-category') return report(['Category', 'Revenue'], [['Grocery', 20000], ['Dairy', 9000]]);
    if (slug === 'top-selling-items') return report(['SKU', 'Product', 'Qty', 'Revenue'], [['R5', 'Rice Super Kernel 5kg', 14, 31500], ['M1', 'Nestle Milkpak 1L', 22, 6380]]);
    if (slug === 'low-stock') return report(['SKU', 'Product', 'Warehouse', 'On hand', 'Reorder'], [['R5', 'Rice Super Kernel 5kg', 'Main', 0, 5], ['M1', 'Nestle Milkpak 1L', 'Main', 6, 8]]);
    if (slug === 'accounts-receivable-aging') return report(['Customer', 'Open balance', 'Oldest debit'], [['Haji Karim', 12450, '2026-08-01'], ['Nadia Traders', 3120, new Date().toISOString()]]);
    return report(['Notice'], [['none']]);
  }),
  inventoryValue: vi.fn(async () => ({ days: [], costNow: 1150000, retailNow: 1400000, costStart: 1100000, retailStart: 1300000 })),
  apAging: vi.fn(async () => ({ summary: { current: 27000, days30: 22200, days60: 0, days90Plus: 0 }, totalOutstanding: 49200 })),
  expenseTotal: vi.fn(async () => ({ total: 52100 })),
  expenseByCategory: vi.fn(async () => [{ categoryName: 'Rent', total: 35000 }, { categoryName: 'Shop misc', total: 3400 }]),
  expenseMonthly: vi.fn(async () => [{ month: '2026-08', total: 48400 }, { month: '2026-09', total: 52100 }]),
  transactions: vi.fn(async () => [{ id: 's1', reference: 'S-1165', source: 'POS', payment_method: 'khata', created_at: '2026-09-25T09:02:00Z', amount: 4560 }]),
  openShifts: vi.fn(async () => [{ id: 'sh13', terminal_name: 'Counter 1', cashier_name: 'Karim', opening_time: '2026-09-25T04:02:00Z' }]),
  shiftStats: vi.fn(async () => ({ totalSales: 21300, totalTransactions: 17, expectedCash: 14900 })),
  backupStatus: vi.fn(async () => ({ last: { filename: 'a.dump', createdAt: '2026-09-25T01:02:00Z', sizeInBytes: 1, kind: 'auto', secondCopy: false }, ageHours: 3, state: 'ok', settings: { dailyTime: '23:30', secondFolder: null, keepSecond: 0 }, secondFolderPresent: null, secondCopyWarning: null, folder: '', appSchemaVersion: 1, shopName: 'Karim' })),
  health: vi.fn(async () => ({ status: 'healthy', database: 'connected', appVersion: '1.2.0' })),
  branchRevenue: vi.fn(async () => [{ branch_name: 'Main Branch', revenue: 46120 }, { branch_name: 'Gulshan', revenue: 48900 }]),
};
vi.mock('./dashboardApi', () => ({ dashboardApi: api }));

const { default: DashboardPage } = await import('../DashboardPage');
const { khataView, lowStockRows, paymentMix, buildTrend } = await import('./dashboardData');

function renderPage() {
  return render(
    <MemoryRouter initialEntries={['/']}>
      <Routes>
        <Route path="/" element={<DashboardPage />} />
        <Route path="/cashier-dashboard" element={<p>My Shift page</p>} />
        <Route path="/pos" element={<p>POS page</p>} />
      </Routes>
    </MemoryRouter>
  );
}

const keyFigures = () => screen.getByRole('region', { name: 'Key figures' });

beforeEach(() => {
  env.role = 'admin';
  env.edition = 'network';
  vi.clearAllMocks();
  api.dailyActivity.mockImplementation(async () => DAILY); // a test that stubs a different answer must not leak into the next
});

describe('Dashboard page structure (prototype PAGES.dashboard)', () => {
  it('owner, Shop Network: filter row, KPI tiles, charts, lists and counters', async () => {
    renderPage();
    await waitFor(() => expect(within(keyFigures()).getByText('Rs 46,120')).toBeTruthy());
    expect(screen.getByRole('group', { name: 'Period' })).toBeTruthy();
    for (const p of ['Today', 'Last 7 days', 'Last 30 days', 'Month to date']) expect(screen.getByRole('button', { name: p })).toBeTruthy();
    expect((screen.getByRole('combobox', { name: 'Counter' }) as HTMLSelectElement).disabled).toBe(true);
    expect(screen.queryByRole('combobox', { name: 'Store' })).toBeNull();
    expect(within(keyFigures()).getByText('Cash in drawers')).toBeTruthy();
    await waitFor(() => expect(within(keyFigures()).getByText('Rs 14,900')).toBeTruthy());
    for (const t of ['Net sales', 'Payment mix', 'Sales by hour', 'Sales by weekday', 'Top items', 'Sales by category', 'Khata aging', 'Expenses', 'Needs attention', 'Low & out of stock', 'Overdue khata', 'Counters & shifts', 'Recent activity', 'System health']) {
      expect(screen.getByRole('heading', { name: new RegExp(`^${t.replace(/[&]/g, '\\$&')}`) })).toBeTruthy();
    }
    expect(screen.queryByRole('heading', { name: 'Stores' })).toBeNull();
    await waitFor(() => expect(screen.getByText('Cash expected')).toBeTruthy());
    // Customise is shown but not usable yet, with the owner kept out of sight.
    const customise = screen.getByRole('button', { name: 'Customise' }) as HTMLButtonElement;
    expect(customise.disabled).toBe(true);
    expect(document.querySelector('[data-owner="WP-18"]')?.textContent).toMatch(/^Not available yet/);
    expect(document.body.textContent).not.toMatch(/WP-\d/);
  });

  it('accountant sees no cash-drawer figures (no tile, no cash columns, no shift stats asked)', async () => {
    env.role = 'accountant';
    renderPage();
    await waitFor(() => expect(within(keyFigures()).getByText('Rs 46,120')).toBeTruthy());
    expect(within(keyFigures()).queryByText(/Cash in drawer/)).toBeNull();
    await waitFor(() => expect(screen.getByText('Karim')).toBeTruthy());
    expect(screen.queryByText('Cash expected')).toBeNull();
    expect(api.shiftStats).not.toHaveBeenCalled();
    expect(screen.queryByRole('link', { name: 'Create purchase order' })).toBeNull();
  });

  it('distinguishes an open legacy drawer from a Simple day', async () => {
    env.edition = 'simple';
    api.openShifts.mockResolvedValueOnce([{ id: 'old', terminal_name: 'UAT', cashier_name: 'Owner', opening_time: '2026-12-18T04:54:35Z', ...{ is_day: false } }]);
    api.shiftStats.mockResolvedValueOnce({ totalSales: 250, totalTransactions: 1, expectedCash: 430 });
    renderPage();
    expect(await screen.findByText(/legacy shift open · day closed/i)).toBeTruthy();
    expect(screen.getByText(/430/)).toBeTruthy();
    expect(screen.queryByText(/expected · day open/i)).toBeNull();
  });

  it('identifies a real open Simple day', async () => {
    env.edition = 'simple';
    api.openShifts.mockResolvedValueOnce([{ id: 'day', terminal_name: 'UAT', cashier_name: 'Owner', opening_time: '2026-12-18T04:54:35Z', ...{ is_day: true } }]);
    renderPage();
    expect(await screen.findByText(/expected · day open/i)).toBeTruthy();
  });

  it('Simple: no counters table and no counter filter; one cash drawer for the owner', async () => {
    env.edition = 'simple';
    renderPage();
    await waitFor(() => expect(within(keyFigures()).getByText('Cash in drawer')).toBeTruthy());
    expect(screen.queryByRole('combobox', { name: 'Counter' })).toBeNull();
    expect(screen.queryByRole('heading', { name: /^Counters/ })).toBeNull();
  });

  it('Cloud: store filter, online orders tile and stores comparison; the store scopes the calls', async () => {
    env.edition = 'cloud';
    renderPage();
    const store = await screen.findByRole('combobox', { name: 'Store' });
    expect(within(keyFigures()).getByText('Online orders waiting')).toBeTruthy();
    expect(screen.getByRole('heading', { name: 'Stores' })).toBeTruthy();
    await waitFor(() => expect(screen.getAllByText('Gulshan').length).toBeGreaterThan(1));
    expect(api.backupStatus).not.toHaveBeenCalled();
    fireEvent.change(store, { target: { value: 'b2' } });
    await waitFor(() => expect(api.executive).toHaveBeenCalledWith(expect.any(String), expect.any(String), 'b2'));
  });

  it('Cloud (uat.28 retest R-3): sales count a delivered online order, as gross profit does', async () => {
    env.edition = 'cloud';
    (api.profit as any).mockImplementation(async (days: string[]) => ({ days: 1, totalProfit: 10900, avgProfitPerDay: 10900, onlineSales: days.includes(TODAY) ? 610 : 0 }) as any);
    try {
      renderPage();
      await waitFor(() => expect(within(keyFigures()).getByText('Rs 46,730')).toBeTruthy());
      expect(within(keyFigures()).getByText(/incl\. Rs 610 online/)).toBeTruthy();
    } finally {
      api.profit.mockImplementation(async () => ({ days: 1, totalProfit: 10900, avgProfitPerDay: 10900 }));
    }
  });

  it('Simple and Network (uat.29 R-3, owner ruling): sales count delivered online orders in every edition', async () => {
    for (const ed of ['simple', 'network'] as Edition[]) {
      env.edition = ed;
      (api.profit as any).mockImplementation(async (days: string[]) => ({ days: 1, totalProfit: 10900, avgProfitPerDay: 10900, onlineSales: days.includes(TODAY) ? 610 : 0 }) as any);
      try {
        const v = renderPage();
        await waitFor(() => expect(within(keyFigures()).getByText('Rs 46,730')).toBeTruthy());
        expect(within(keyFigures()).getByText(/incl\. Rs 610 online/)).toBeTruthy();
        v.unmount();
      } finally {
        api.profit.mockImplementation(async () => ({ days: 1, totalProfit: 10900, avgProfitPerDay: 10900 }));
      }
    }
  });

  it('Cloud (review G-3): when the profit summary fails, Sales shows a dash, never the POS-only figure', async () => {
    env.edition = 'cloud';
    (api.profit as any).mockImplementation(async () => { throw { status: 403, error: 'Forbidden' }; });
    try {
      renderPage();
      await waitFor(() => expect(api.executive).toHaveBeenCalled());
      await waitFor(() => expect(api.profit).toHaveBeenCalled());
      await new Promise((r) => setTimeout(r, 50));
      expect(within(keyFigures()).queryByText('Rs 46,120')).toBeNull();
    } finally {
      api.profit.mockImplementation(async () => ({ days: 1, totalProfit: 10900, avgProfitPerDay: 10900 }));
    }
  });

  it('a cashier never sees the page', async () => {
    env.role = 'pos_cashier';
    renderPage();
    expect(await screen.findByText('My Shift page')).toBeTruthy();
    expect(api.overview).not.toHaveBeenCalled();
  });

  it('every chart has a Table view (net sales shown as rows)', async () => {
    renderPage();
    const heading = await screen.findByRole('heading', { name: 'Net sales' });
    const card = heading.closest('.card') as HTMLElement;
    await waitFor(() => expect(within(card).getByRole('button', { name: 'Table' })).toBeTruthy());
    fireEvent.click(within(card).getByRole('button', { name: 'Table' }));
    expect(within(card).getByRole('columnheader', { name: 'Receipts' })).toBeTruthy();
    expect(within(card).getAllByRole('row').length).toBe(15);
  });

  it('changing the period asks again for that period', async () => {
    renderPage();
    await waitFor(() => expect(api.executive).toHaveBeenCalled());
    api.executive.mockClear();
    fireEvent.click(screen.getByRole('button', { name: 'Last 7 days' }));
    await waitFor(() => expect(api.executive).toHaveBeenCalledWith(lastYmdDaysInTimezone(7, 'Asia/Karachi')[0], TODAY, null));
  });
});

describe('dashboard data shaping', () => {
  it('khata aging places each balance by its oldest unpaid entry', () => {
    const now = Date.parse('2026-09-25T12:00:00Z');
    const v = khataView(report(['Customer', 'Open balance', 'Oldest debit'], [['A', 100, '2026-09-20'], ['B', 200, '2026-08-10'], ['C', 50, '2026-06-01']]), now);
    expect(v.total).toBe(350);
    expect(v.buckets.map((b) => b.value)).toEqual([100, 200, 50]);
    expect(v.overdueCount).toBe(2);
    expect(khataView(report(['Notice'], [['No open khata balances']])).customers).toBe(0);
  });

  it('low stock days left from 7 days of sales', () => {
    const rows = lowStockRows(
      report(['SKU', 'Product', 'Warehouse', 'On hand', 'Reorder'], [['A', 'Rice', 'Main', 0, 5], ['B', 'Oil', 'Main', 9, 10], ['C', 'Soap', 'Main', 4, 6]]),
      report(['SKU', 'Product', 'Qty', 'Revenue'], [['B', 'Oil', 35, 1], ['A', 'Rice', 15, 1]])
    );
    expect(rows.map((r) => r.daysLeft)).toEqual([0, 1, null]);
    expect(rows[2].sold7).toBe(0);
  });

  it('payment mix merges methods into plain words', () => {
    expect(paymentMix(report(['Payment', 'Orders', 'Revenue'], [['cash', 1, 10], ['Cash', 1, 5], ['Khata', 1, 7], ['card', 1, 3]]))).toEqual([
      { label: 'Cash', value: 15 },
      { label: 'Khata', value: 7 },
      { label: 'Card / bank', value: 3 },
    ]);
  });

  it('trend lines up this period with the previous one day by day', () => {
    const t = buildTrend({ pos: [{ day: '2026-09-25', revenue: 10, order_count: 1 }], mobile: [{ day: '2026-09-24', revenue: 4 }] }, ['2026-09-24', '2026-09-25'], ['2026-09-22', '2026-09-23']);
    expect(t.current).toEqual([4, 10]);
    expect(t.previous).toEqual([0, 0]);
    expect(t.labels).toEqual(['24 Sep', '25 Sep']);
  });

  it('a day sent as local midnight in UTC ISO stays on its own day (not the day before)', () => {
    const day = new Date(2026, 8, 25).toISOString(); // e.g. "2026-09-24T19:00:00.000Z" in Pakistan
    const t = buildTrend({ pos: [{ day, revenue: 10, order_count: 1 }] }, ['2026-09-24', '2026-09-25'], ['2026-09-22', '2026-09-23']);
    expect(t.current).toEqual([0, 10]);
  });
});

describe('Dashboard with Wi-Fi switched off (physical UAT 1.2.6-uat)', () => {
  const setOnLine = (v: boolean) => Object.defineProperty(window.navigator, 'onLine', { configurable: true, get: () => v });

  it('Simple: navigator.onLine=false still loads every figure from the local service and shows no "saved figures" notice', async () => {
    env.edition = 'simple';
    setOnLine(false);
    try {
      renderPage();
      await waitFor(() => expect(within(keyFigures()).getByText('Rs 46,120')).toBeTruthy());
      expect(api.overview).toHaveBeenCalled();
      expect(api.executive).toHaveBeenCalled();
      expect(api.report).toHaveBeenCalled();
      expect(api.transactions).toHaveBeenCalled();
      expect(document.body.textContent).not.toMatch(/saved figures|Offline —/i);
    } finally {
      Reflect.deleteProperty(window.navigator, 'onLine');
    }
  });

  it('Network (a counter or the Main PC) behaves the same: the shop LAN, not the Internet, decides', async () => {
    env.edition = 'network';
    setOnLine(false);
    try {
      renderPage();
      await waitFor(() => expect(within(keyFigures()).getByText('Rs 46,120')).toBeTruthy());
      expect(api.overview).toHaveBeenCalled();
    } finally {
      Reflect.deleteProperty(window.navigator, 'onLine');
    }
  });

  it('Cloud keeps its own model (unchanged): with the browser offline the figures are not requested', async () => {
    env.edition = 'cloud';
    setOnLine(false);
    try {
      renderPage();
      await waitFor(() => expect(screen.getByRole('region', { name: 'Key figures' })).toBeTruthy());
      expect(api.overview).not.toHaveBeenCalled();
    } finally {
      Reflect.deleteProperty(window.navigator, 'onLine');
    }
  });
});

// ── 1.2.14: Today's activity (Sales today · Unique customers) and immediate refresh ──
const { announceShopDataChanged } = await import('../../services/shopDataEvents');
const { act } = await import('@testing-library/react');

describe("Dashboard: Today's activity", () => {
  it('shows Sales today and Unique customers as two separate numbers, with yesterday and POS customer linkage', async () => {
    renderPage();
    await waitFor(() => expect(screen.getByTestId('kpi-sales-today').textContent).toBe('4'));
    expect(screen.getByTestId('kpi-unique-customers').textContent).toBe('2');
    const tile = screen.getByTestId('kpi-daily-activity');
    expect(within(tile).getByText('Sales today')).toBeTruthy();
    expect(within(tile).getByText('Unique linked POS customers')).toBeTruthy();
    expect(tile.textContent).toContain('yesterday 3 sales · 3 linked customers');
    expect(tile.textContent).toContain('1 sale without a linked POS customer today');
    // the "not available yet" placeholder it replaces is gone
    expect(screen.queryByText(/Customers served/)).toBeNull();
  });

  it('is the shop\'s day whatever period the filter shows', async () => {
    renderPage();
    await waitFor(() => expect(screen.getByTestId('kpi-sales-today').textContent).toBe('4'));
    fireEvent.click(screen.getByRole('button', { name: 'Last 30 days' }));
    await waitFor(() => expect(api.executive).toHaveBeenCalledWith(expect.any(String), expect.any(String), null));
    expect(screen.getByTestId('kpi-sales-today').textContent).toBe('4');
    expect(screen.getByTestId('kpi-unique-customers').textContent).toBe('2');
  });

  it('updates AT ONCE when a sale is announced: no timer, no manual refresh', async () => {
    renderPage();
    await waitFor(() => expect(screen.getByTestId('kpi-sales-today').textContent).toBe('4'));
    api.dailyActivity.mockResolvedValue({ date: TODAY, timezone: 'Asia/Karachi', salesToday: 5, uniqueCustomersToday: 3, anonymousSalesToday: 1, salesYesterday: 3, uniqueCustomersYesterday: 3 });
    const loadsBefore = api.overview.mock.calls.length;
    act(() => announceShopDataChanged('sale_created', { saleId: 's-5' })); // what the POS does the moment the sale is confirmed
    await waitFor(() => expect(screen.getByTestId('kpi-sales-today').textContent).toBe('5'), { timeout: 800 }); // the old reload waited a fixed 3 s
    expect(screen.getByTestId('kpi-unique-customers').textContent).toBe('3');
    await waitFor(() => expect(api.overview.mock.calls.length).toBeGreaterThan(loadsBefore), { timeout: 800 }); // and every other widget reloads too
  });

  it('a return refreshes the figures at once, and it does not count as a new sale', async () => {
    renderPage();
    await waitFor(() => expect(screen.getByTestId('kpi-sales-today').textContent).toBe('4'));
    const loadsBefore = api.executive.mock.calls.length;
    act(() => announceShopDataChanged('sales_return_created', { returnId: 'r1' }));
    await waitFor(() => expect(api.executive.mock.calls.length).toBeGreaterThan(loadsBefore), { timeout: 800 });
    expect(screen.getByTestId('kpi-sales-today').textContent).toBe('4'); // server: the return is not a sale
  });

  it('a change that arrives while the dashboard is still loading is not lost (one more load follows)', async () => {
    let release: () => void = () => undefined;
    api.overview.mockImplementationOnce(() => new Promise((res) => { release = () => res({ stats, lowStockRows: [], pendingOrders: [] } as any); }));
    renderPage();
    await waitFor(() => expect(api.overview).toHaveBeenCalledTimes(1));
    act(() => announceShopDataChanged('sale_created')); // mid-load
    act(() => release());
    await waitFor(() => expect(api.overview.mock.calls.length).toBeGreaterThanOrEqual(2), { timeout: 1500 });
  });
});
