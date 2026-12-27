/**
 * 1.2.14 regression (physical 1.2.13: "a sales return completes but the visible data updates only after a delay / refresh").
 *
 *   Sale -> Return -> API success -> stock, return totals, Khata, Dashboard figures and the return itself update IMMEDIATELY, without a manual
 *   refresh and without waiting for a timer; a FAILED return changes nothing that is visible.
 *
 * Real: InventoryProvider (the catalogue POS and Items read), the return page, the Dashboard data hook, the shared change events.
 * The server is an in-memory stand-in whose state changes only when createSalesReturn succeeds. The assertions use waitFor with 1 s
 * budgets: the old waits were 15 s (stock on POS/Items), 3 s (Dashboard) and the server's 25-60 s caches / never (nothing announced the return).
 */
import React from 'react';
import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router-dom';

const WH = 'wh-main';
const TODAY = '2026-10-17';

/** The shop as the server holds it. */
const server = vi.hoisted(() => ({
  stock: 7, // 10 on the shelf, 3 sold in sale S-1
  sold: 3,
  returned: 0,
  unitPrice: 100,
  khataOutstanding: 300, // S-1 was sold on Khata
  salesToday: 1,
  returnCalls: 0,
  failNext: false,
  events: [] as string[],
}));

vi.mock('../../../context/AuthContext', () => ({
  useAuth: () => ({ isAuthenticated: true, user: { id: 'u1', tenantId: 'tenant-t', role: 'admin' } }),
}));

vi.mock('../../../services/shopApi', () => ({
  shopApi: {
    getWarehouses: async () => [{ id: WH, name: 'Main Store', code: 'MAIN' }],
    getInventorySkus: async () => ({
      items: [{
        id: 'p1', sku: 'TEA-1', barcode: '111', name: 'Tea', category_id: null, unit: 'pcs', cost_price: '60', retail_price: '100', reorder_point: 5, sales_deactivated: false,
        on_hand: String(server.stock), available: String(server.stock), reserved_total: '0',
        warehouse_stock: { [WH]: server.stock }, warehouse_sellable: { [WH]: server.stock }, warehouse_reserved: { [WH]: 0 },
      }],
      total: 1, page: 1, limit: 10000,
    }),
    getProducts: async () => [],
    getInventory: async () => [],
    getBankAccounts: async () => [],
    getSaleByInvoiceNumber: async (inv: string) => (inv === 'S-1' ? { id: 'sale-1' } : null),
    getSaleReturnEligibility: async () => ({
      source: 'pos', blocked: false,
      sale: { id: 'sale-1', saleNumber: 'S-1', paymentMethod: 'Khata / Credit', grandTotal: 300 },
      items: [{ saleLineItemId: 'l1', productName: 'Tea', soldQty: server.sold, availableToReturn: server.sold - server.returned, lineSubtotal: server.sold * server.unitPrice }],
    }),
    getMobileOrderReturnEligibility: async () => { throw new Error('not a mobile order'); },
    createSalesReturn: async (payload: any) => {
      server.returnCalls += 1;
      if (server.failNext) throw { error: 'Return refused: the shift is closed' };
      const qty = Number(payload.items[0].quantity);
      // the server's whole transaction: stock back on the shelf, the sale's returned quantity, the money, the customer's Khata
      server.stock += qty;
      server.returned += qty;
      if (payload.refundMethod === 'ADJUSTMENT') server.khataOutstanding -= qty * server.unitPrice;
      return { id: 'r-1', returnNumber: 'R-1', totalReturnAmount: qty * server.unitPrice };
    },
  },
  shiftsApi: { list: async () => [{ id: 'sh1', status: 'open', cashier_id: 'u1' }] },
}));

vi.mock('../../../offline/localDb', () => ({
  getAllLocalSkus: async () => [], getMirrorWarehouses: async () => [], getSyncMeta: async () => null, isOfflineMirrorForTenant: async () => false,
}));
vi.mock('../../../offline/syncEngine', () => ({ consumeLastCatalogSyncResult: () => null }));
vi.mock('../../../services/productSyncStore', () => ({ addPendingProduct: async () => undefined, getAllPendingProducts: async () => [], saveLocalImageBlob: async () => 'x' }));
vi.mock('../../../services/productSyncService', () => ({ isOnline: () => true, processPendingProductQueue: async () => ({ succeeded: 0 }), subscribeToOnline: () => () => undefined }));
vi.mock('../../../services/imageCache', () => ({ fetchAndCacheImage: async () => undefined }));
vi.mock('../../../services/dashboardOfflineCache', () => ({ getDashboardCache: async () => null, setDashboardCache: async () => undefined }));
vi.mock('../../../services/posOfflineDb', () => ({ getTenantId: () => 'tenant-t' }));

/** What the Dashboard's API calls answer from the server's CURRENT state (the numbers the screen shows come from here). */
vi.mock('../../../pages/dashboard/dashboardApi', () => {
  const stats = () => ({
    totalProducts: 1, totalSales: server.salesToday, totalRevenue: 300, totalReturns: server.returned * server.unitPrice, netRevenue: 300 - server.returned * server.unitPrice, totalCustomers: 1,
    lowStockItems: server.stock <= 10 ? 1 : 0, outOfStockItems: 0, branchesCount: 1, terminalsCount: 1, categoriesCount: 1, vendorsCount: 0,
    todaySalesCount: server.salesToday, todayRevenue: 300, avgOrderValue: 300, mobileOrdersPending: 0,
  });
  const empty = { meta: { category: '', reportSlug: '', limit: 100, offset: 0 }, columns: ['x'], rows: [], total: 0 };
  return {
    dashboardApi: {
      overview: async () => ({ stats: stats(), lowStockRows: [], pendingOrders: [] }),
      dailyActivity: async () => ({ date: TODAY, timezone: 'Asia/Karachi', salesToday: server.salesToday, uniqueCustomersToday: 1, anonymousSalesToday: 0, salesYesterday: 0, uniqueCustomersYesterday: 0 }),
      executive: async () => ({ kpis: { netSales: 300 - server.returned * server.unitPrice, orders: server.salesToday, averageOrderValue: 300 }, series: { topProducts: [], topBranches: [], revenueTrend: [] } }),
      profit: async () => ({ totalProfit: 0 }),
      dailyTrend: async () => ({ pos: [], mobile: [] }),
      hourly: async () => ({ hours: [] }),
      report: async (category: string, slug: string) => (slug === 'accounts-receivable-aging'
        ? { ...empty, columns: ['Customer', 'Open balance', 'Oldest debit'], rows: server.khataOutstanding > 0 ? [['Haji Karim', server.khataOutstanding, '2026-10-16']] : [], total: 1 }
        : empty),
      inventoryValue: async () => ({ costNow: server.stock * 60, costStart: server.stock * 60 }),
      apAging: async () => ({ summary: { current: 0, days30: 0, days60: 0, days90Plus: 0 }, totalOutstanding: 0 }),
      expenseTotal: async () => ({ total: 0 }),
      expenseByCategory: async () => [],
      expenseMonthly: async () => [],
      transactions: async () => [],
      openShifts: async () => [],
      shiftStats: async () => ({ totalSales: 0, totalTransactions: 0, expectedCash: 0 }),
      backupStatus: async () => null,
      health: async () => ({ status: 'healthy' }),
      branchRevenue: async () => [],
    },
  };
});

import { InventoryProvider, useInventory } from '../../../context/InventoryContext';
import { useDashboardData } from '../../../pages/dashboard/useDashboardData';
import SalesReturnCreatePage from './SalesReturnCreatePage';

/** Stands for the Items / POS screens: they show the catalogue the shared InventoryProvider holds. */
function StockProbe() {
  const { items, refreshItems } = useInventory();
  React.useEffect(() => { void refreshItems({ force: true }); }, [refreshItems]);
  const tea = items.find((i) => i.id === 'p1');
  return <div data-testid="stock">{tea ? String(tea.onHand) : '…'}</div>;
}

/** Stands for the Dashboard: the real data hook, the figures it holds. */
function DashboardProbe() {
  const d = useDashboardData({ period: 'today', branchId: null, timezone: 'Asia/Karachi', todayYmd: TODAY, timezoneLoading: false, canSeeCash: false, shifts: false, offline: true, multiStore: false });
  return (
    <div>
      <div data-testid="dash-returns">{d.stats.totalReturns}</div>
      <div data-testid="dash-net">{d.stats.netRevenue}</div>
      <div data-testid="dash-sales-today">{d.daily ? d.daily.salesToday : '…'}</div>
      <div data-testid="dash-khata">{d.khata ? d.khata.total : '…'}</div>
    </div>
  );
}

function renderApp() {
  return render(
    <MemoryRouter initialEntries={[{ pathname: '/sales-returns/new', state: { prefillInvoice: 'S-1' } }]}>
      <InventoryProvider>
        <StockProbe />
        <DashboardProbe />
        <Routes>
          <Route path="/sales-returns/new" element={<SalesReturnCreatePage />} />
          <Route path="/sales-returns/:id" element={<p data-testid="return-detail">Return created</p>} />
        </Routes>
      </InventoryProvider>
    </MemoryRouter>
  );
}

async function returnTwoTea(refund: 'CASH' | 'ADJUSTMENT' = 'ADJUSTMENT') {
  const user = userEvent.setup();
  const qty = await screen.findByLabelText('Return quantity for Tea');
  await user.clear(qty);
  await user.type(qty, '2');
  await user.selectOptions(screen.getByLabelText('Refund method'), refund);
  await user.click(screen.getByRole('button', { name: 'Review & submit' }));
  await user.click(await screen.findByRole('button', { name: 'Confirm' }));
}

let seen: string[] = [];
const spy = (e: Event) => { seen.push((e as CustomEvent).detail?.type); };

beforeEach(() => {
  Object.assign(server, { stock: 7, sold: 3, returned: 0, khataOutstanding: 300, salesToday: 1, returnCalls: 0, failNext: false });
  seen = [];
  window.addEventListener('shop:realtime', spy);
});
afterEach(() => window.removeEventListener('shop:realtime', spy));

describe('sale -> return -> API success: everything visible updates at once', () => {
  it('stock, return totals, net revenue, Khata and the return itself change immediately, and the return is not a new sale', async () => {
    renderApp();
    // the starting state: 7 on the shelf, nothing returned, S-1 on Khata 300, 1 sale today
    await waitFor(() => expect(screen.getByTestId('stock').textContent).toBe('7'));
    await waitFor(() => expect(screen.getByTestId('dash-sales-today').textContent).toBe('1'));
    expect(screen.getByTestId('dash-returns').textContent).toBe('0');
    expect(screen.getByTestId('dash-khata').textContent).toBe('300');

    await returnTwoTea('ADJUSTMENT');

    // no timers advanced, no refresh pressed: the server answered success and everything follows within the 1 s budget
    await waitFor(() => expect(screen.getByTestId('return-detail')).toBeTruthy(), { timeout: 1000 }); // the return record opens
    await waitFor(() => expect(screen.getByTestId('stock').textContent).toBe('9'), { timeout: 1000 }); // stock: 7 + 2 restocked
    await waitFor(() => expect(screen.getByTestId('dash-returns').textContent).toBe('200'), { timeout: 1000 }); // returns total 2 x 100
    await waitFor(() => expect(screen.getByTestId('dash-net').textContent).toBe('100'), { timeout: 1000 }); // net revenue 300 - 200
    await waitFor(() => expect(screen.getByTestId('dash-khata').textContent).toBe('100'), { timeout: 1000 }); // the customer's Khata 300 - 200
    expect(screen.getByTestId('dash-sales-today').textContent).toBe('1'); // a return is never counted as a new sale
    expect(server.returnCalls).toBe(1);
    expect(seen).toContain('sales_return_created'); // announced by the screen itself, not left to the server stream
  });

  it('the Items / POS catalogue is reloaded by the announcement even when the server stream says nothing', async () => {
    renderApp();
    await waitFor(() => expect(screen.getByTestId('stock').textContent).toBe('7'));
    await returnTwoTea('CASH');
    await waitFor(() => expect(screen.getByTestId('stock').textContent).toBe('9'), { timeout: 1000 });
    // a second return on the same page-less path: another PC announces through the stream
    server.stock += 1;
    act(() => { window.dispatchEvent(new CustomEvent('shop:realtime', { detail: { type: 'sales_return_created', source: 'stream' } })); });
    await waitFor(() => expect(screen.getByTestId('stock').textContent).toBe('10'), { timeout: 1000 });
  });
});

describe('a FAILED return changes nothing that is visible', () => {
  it('the server refuses: the screen says why, stock / totals / Khata stay as they were, nothing is announced', async () => {
    server.failNext = true;
    renderApp();
    await waitFor(() => expect(screen.getByTestId('stock').textContent).toBe('7'));
    await waitFor(() => expect(screen.getByTestId('dash-khata').textContent).toBe('300'));
    const announcedBefore = seen.length;

    await returnTwoTea('ADJUSTMENT');

    expect(await screen.findByText(/Return refused: the shift is closed/)).toBeTruthy();
    expect(screen.queryByTestId('return-detail')).toBeNull(); // no "return created" screen
    await act(async () => { await new Promise((r) => setTimeout(r, 400)); }); // generous: anything wrongly triggered would have landed by now
    expect(screen.getByTestId('stock').textContent).toBe('7');
    expect(screen.getByTestId('dash-returns').textContent).toBe('0');
    expect(screen.getByTestId('dash-net').textContent).toBe('300');
    expect(screen.getByTestId('dash-khata').textContent).toBe('300');
    expect(server.returnCalls).toBe(1);
    expect(seen.length).toBe(announcedBefore); // no change was announced for a change that did not happen
    // and the page is still usable: the same return goes through once the server accepts it
    server.failNext = false;
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'Review & submit' }));
    await user.click(await screen.findByRole('button', { name: 'Confirm' }));
    await waitFor(() => expect(screen.getByTestId('stock').textContent).toBe('9'), { timeout: 1000 });
  });
});
