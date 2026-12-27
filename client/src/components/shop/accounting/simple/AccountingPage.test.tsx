/**
 * Accounting page: tab structure (Overview, Sales, Expenses, Purchases, Advanced), the month picker driving the
 * requests, figures from the existing endpoints, unavailable figures marked, and the old ledger links kept.
 */
import React from 'react';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const operator = vi.hoisted(()=>({role:'admin'}));
vi.mock('../../../../context/AuthContext',()=>({useAuth:()=>({user:operator})}));

const api = vi.hoisted(() => ({
  getSalesBySource: vi.fn(),
  dailyProfitRange: vi.fn(),
  getDailyTrend: vi.fn(),
  getBankBalances: vi.fn(),
  summary: vi.fn(),
  categoryWise: vi.fn(),
  list: vi.fn(),
  getPurchaseBills: vi.fn(),
  getSupplierPayments: vi.fn(),
  khataSummary: vi.fn(),
  reportData: vi.fn(),
}));

vi.mock('../../../../services/shopApi', () => ({
  accountingApi: {
    getSalesBySource: api.getSalesBySource,
    dailyProfitRange: api.dailyProfitRange,
    getDailyTrend: api.getDailyTrend,
    getBankBalances: api.getBankBalances,
  },
  expensesApi: { list: api.list, reports: { summary: api.summary, categoryWise: api.categoryWise } },
  procurementApi: { getPurchaseBills: api.getPurchaseBills, getSupplierPayments: api.getSupplierPayments },
  khataApi: { getSummary: api.khataSummary },
}));
vi.mock('../../../../services/reportsApi', () => ({ reportsApi: { reportData: api.reportData } }));
vi.mock('../../../../context/AccountingContext', () => ({
  AccountingProvider: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  useAccounting: () => ({ accounts: [], postJournalEntry: vi.fn() }),
}));
vi.mock('../../expenses/ExpenseFormModal', () => ({ default: ({ isOpen }: { isOpen: boolean }) => (isOpen ? <div>Expense form</div> : null) }));
vi.mock('../AccountingDashboard', () => ({ default: () => <div>Finance dashboard body</div> }));
vi.mock('../GeneralLedger', () => ({ default: (p: { initialAccountId?: string }) => <div>Ledger body {p.initialAccountId}</div> }));
vi.mock('../FinancialStatements', () => ({ default: () => <div>Statements body</div> }));
vi.mock('../ChartOfAccounts', () => ({ default: () => <div>Chart body</div> }));

import AccountingPage from '../../AccountingPage';

function Where() {
  const l = useLocation();
  return <div data-testid="where">{l.search}</div>;
}
const renderAt = (url = '/accounting') =>
  render(
    <MemoryRouter initialEntries={[url]}>
      <Routes>
        <Route path="/accounting" element={<><AccountingPage /><Where /></>} />
        <Route path="/procurement" element={<div>Purchases page</div>} />
      </Routes>
    </MemoryRouter>
  );

beforeEach(() => {
  operator.role='admin';
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(2026, 8, 25, 12, 0, 0)); // 25 September 2026
  api.getSalesBySource.mockResolvedValue({ pos: { netRevenue: 1184200, totalOrders: 942, totalReturns: 8400 }, mobile: { totalRevenue: 0, totalOrders: 0 } });
  api.dailyProfitRange.mockResolvedValue({ totalProfit: 280700 });
  api.getDailyTrend.mockResolvedValue({ pos: [{ day: '2026-09-25', order_count: 38, revenue: 46120 }], mobile: [] });
  api.getBankBalances.mockResolvedValue([{ name: 'Cash drawer', balance: 31450 }, { name: 'HBL Current', balance: 412300 }]);
  api.summary.mockResolvedValue({ total: 52100 });
  api.categoryWise.mockResolvedValue([
    { categoryId: 'c1', categoryName: 'Rent', total: 35000 },
    { categoryId: 'c2', categoryName: 'Shop misc', total: 3400 },
  ]);
  api.list.mockResolvedValue({
    rows: [{ id: 'e1', expense_date: '2026-09-23', description: 'September rent', category_name: 'Rent', payment_account_name: 'HBL Current', amount: 35000 }],
    total: 1,
  });
  api.getPurchaseBills.mockResolvedValue([
    { id: 'b1', bill_number: 'PB-88', bill_date: '2026-09-24', supplier_name: 'Ali Traders', total_amount: 34800, paid_amount: 0, balance_due: 34800, status: 'Posted', is_posted: true, due_date: '2026-09-30' },
    { id: 'b2', bill_number: 'PB-80', bill_date: '2026-08-10', supplier_name: 'Ali Traders', total_amount: 5000, paid_amount: 5000, balance_due: 0, status: 'Paid', is_posted: true },
    { id: 'b3', bill_number: 'PB-90', bill_date: '2026-09-25', supplier_name: 'Draft Co', total_amount: 999, paid_amount: 0, balance_due: 999, status: 'Draft', is_posted: false },
  ]);
  api.getSupplierPayments.mockResolvedValue([{ id: 'p1', amount: 10000, payment_method: 'Cash', payment_date: '2026-09-12' }]);
  api.khataSummary.mockResolvedValue([{ customer_id: 'k1', balance: 25520 }, { customer_id: 'k2', balance: -500 }]);
  api.reportData.mockImplementation(async ({ slug }: { slug: string }) =>
    slug === 'payment-method-summary'
      ? { columns: ['Tender','Distinct receipts','Retained PKR','Credit PKR','COD invoiced PKR','Unallocated PKR','Refunds PKR'],
          rows: [['Cash',800,861400,0,0,0,0],['Card',100,196250,0,0,0,0],['Khata',42,0,116300,0,0,0],
            ['All receipts',942,1057650,116300,0,0,0]], total: 4 }
      : { columns: ['SKU', 'COGS (est.)'], rows: [['A', 900000], ['B', 3500]], total: 2 }
  );
});
afterEach(() => {
  vi.useRealTimers();
  vi.clearAllMocks();
});

describe('Accounting page', () => {
  it('shows the five tabs with Overview selected and the month figures', async () => {
    renderAt();
    const tabs = within(screen.getByRole('tablist', { name: 'Accounting sections' })).getAllByRole('tab');
    expect(tabs.map((t) => t.textContent)).toEqual(['Overview', 'Sales', 'Expenses', 'Purchases', 'Advanced (ledger)']);
    expect(screen.getByRole('tab', { name: 'Overview' })).toHaveAttribute('aria-selected', 'true');

    expect(await screen.findByText('Rs 1,184,200')).toBeInTheDocument();
    expect(await screen.findByText('Rs 228,600')).toBeInTheDocument(); // gross profit − expenses
    expect(await screen.findByText('Rs 34,800')).toBeInTheDocument(); // September's posted bill only
    expect(await screen.findByText('25,520')).toBeInTheDocument(); // customers owe (credit balances left out)
    // Figures no endpoint gives yet are marked, with the owner kept out of sight.
    const owner = screen.getByText(/Not available yet: owner drawings/);
    expect(owner).toHaveAttribute('data-owner', 'WP-22');
    // September range sent to the endpoints.
    expect(api.summary).toHaveBeenCalledWith('2026-09-01', '2026-09-30');
  });

  it('month picker: previous month and a picked month reload with that range and go into the URL', async () => {
    const user = userEvent.setup();
    renderAt();
    const group = screen.getByRole('group', { name: 'Month' });
    expect(within(group).getByRole('button', { name: 'September 2026' })).toHaveAttribute('aria-pressed', 'true');

    await user.click(within(group).getByRole('button', { name: 'August' }));
    await waitFor(() => expect(api.summary).toHaveBeenCalledWith('2026-08-01', '2026-08-31'));
    expect(screen.getByTestId('where').textContent).toContain('month=2026-08');

    await user.click(within(group).getByRole('button', { name: 'Pick month' }));
    const input = screen.getByLabelText('Pick month') as HTMLInputElement;
    expect(input.max).toBe('2026-09');
    fireEvent.change(input, { target: { value: '2026-02' } });
    await waitFor(() => expect(api.summary).toHaveBeenCalledWith('2026-02-01', '2026-02-28'));
  });

  it('Sales, Expenses and Purchases tabs show their tables', async () => {
    const user = userEvent.setup();
    renderAt();
    await user.click(screen.getByRole('tab', { name: 'Sales' }));
    expect(await screen.findByText('Rs 903,500')).toBeInTheDocument(); // COGS from the report
    expect(await screen.findByText('On khata')).toBeInTheDocument();
    expect(screen.getByRole('table', { name: 'Sales by day' })).toBeInTheDocument();

    await user.click(screen.getByRole('tab', { name: 'Expenses' }));
    expect(await screen.findByText('September rent')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Rent' }));
    await waitFor(() => expect(api.list).toHaveBeenLastCalledWith(expect.objectContaining({ categoryId: 'c1' })));

    await user.click(screen.getByRole('tab', { name: 'Purchases' }));
    const bills = await screen.findByRole('table', { name: 'Supplier bills' });
    expect(within(bills).getByText('PB-88')).toBeInTheDocument();
    expect(within(bills).queryByText('PB-90')).toBeNull(); // drafts are not stock bought
    await user.click(screen.getByRole('button', { name: 'Open Purchases' }));
    expect(screen.getByText('Purchases page')).toBeInTheDocument();
  });

  it.each(['admin','accountant','pos_cashier'])('checks the monthly register projection for %s',async role=>{
    operator.role=role
    renderAt()
    const user=userEvent.setup()
    await user.click(screen.getByRole('tab',{name:'Expenses'}))
    expect(await screen.findByText('September rent')).toBeInTheDocument()
    const allowed=role!=='pos_cashier'
    for(const name of ['Print list','Export CSV']){
      expect(Boolean(screen.queryByRole('button',{name}))).toBe(allowed)
    }
    const q=screen.getByRole('searchbox',{name:'Search Expenses'})
    await user.type(q,'unknown')
    expect(screen.getByText('No matching records')).toBeVisible()
    await user.keyboard('{Escape}')
    expect(screen.getByText('September rent')).toBeVisible()
  })

  it('Advanced keeps the existing views and the old ledger link', async () => {
    const user = userEvent.setup();
    renderAt('/accounting?tab=ledger&account=acc-1');
    expect(screen.getByRole('tab', { name: 'Advanced (ledger)' })).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByText('Ledger body acc-1')).toBeInTheDocument();
    expect(screen.queryByRole('group', { name: 'Month' })).toBeNull();

    await user.click(screen.getByRole('tab', { name: 'Chart of accounts' }));
    expect(screen.getByText('Chart body')).toBeInTheDocument();
    expect(screen.getByTestId('where').textContent).toBe('?tab=accounts');
    await user.click(screen.getByRole('tab', { name: 'Profit & loss and balance sheet' }));
    expect(screen.getByText('Statements body')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: /Manual journal/ }));
    expect(screen.getByText('New manual journal entry')).toBeInTheDocument();
  });
});
