/** Expenses page: KPI row, the tab set (Expenses · Categories & budgets · Recurring · Approvals · Reports) and N → Add expense. */
import React from 'react';
import { describe, expect, it, vi, beforeEach } from 'vitest';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';

const now = new Date();
const key = (offset: number) => {
  const d = new Date(now.getFullYear(), now.getMonth() + offset, 1);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
};

const api = vi.hoisted(() => ({
  list: vi.fn(),
  trend: vi.fn(),
  categoryWise: vi.fn(),
  get: vi.fn(),
}));
vi.mock('../../../services/shopApi', () => ({
  expensesApi: {
    list: api.list,
    getCategories: async () => [{ id: 'c1', name: 'Utilities', accountId: 'a1', accountCode: '61003', isActive: true }],
    updateCategory: vi.fn(async () => ({})),
    createCategory: vi.fn(async () => ({})),
    reports: { monthlyTrend: api.trend, categoryWise: api.categoryWise, summary: async () => ({ total: 0 }) },
  },
  accountingApi: {
    getAccounts: async () => [
      { id: 'a1', expense_eligible:true, expense_visible:true, code: '61003', name: 'Electricity', type: 'Expense', balance: 0 },
      { id: 'd1', code: '31004', name: 'Drawings', type: 'Equity', balance: 60000 },
    ],
  },
}));
vi.mock('../../../services/apiClient', () => ({ apiClient: { get: api.get, post: vi.fn() } }));
vi.mock('../../../services/expenseSyncService', () => ({
  getAllPending: async () => [],
  processQueue: async () => ({ succeeded: 0 }),
  subscribeToOnline: () => () => undefined,
  isOnline: () => false,
}));
vi.mock('../../../context/AuthContext', () => ({ useAuth: () => ({ user: { id: 'u1', role: 'admin', tenantId: 't1' } }) }));
vi.mock('../../shell/ShellContext', () => ({ useShellAction: () => undefined }));
vi.mock('./ExpenseFormModal', () => ({ default: (p: { isOpen: boolean }) => (p.isOpen ? <div role="dialog">Add expense form</div> : null) }));
vi.mock('../../corrections/CorrectionDialog', () => ({ default: () => null }));
vi.mock('./ExpenseReportsTab', () => ({ default: () => <div>Reports body</div> }));

const { default: ExpensePage } = await import('./ExpensePage');

beforeEach(() => {
  api.list.mockReset().mockResolvedValue({
    rows: [{ id: 'e1', expenseDate: '2026-09-25', categoryName: 'Utilities', expenseAccountCode: '61003', expenseAccountName: 'Electricity', amount: 3200, paymentMethod: 'CASH', paymentAccountName: 'Cash drawer', description: 'Electricity bill', referenceNumber: 'KE-77812' }],
    total: 1,
  });
  api.trend.mockReset().mockResolvedValue([{ month: key(-1), total: 48400 }, { month: key(0), total: 52100 }]);
  api.categoryWise.mockReset().mockResolvedValue([{ categoryId: 'c1', categoryName: 'Utilities', total: 3200 }]);
  api.get.mockReset().mockImplementation(async (url: string) =>
    url.includes('/recurring/list')
      ? [{ id: 'r1', categoryId: 'c1', categoryName: 'Utilities', amount: 2500, frequency: 'monthly', nextRunDate: '2099-01-05', autoGenerate: false, lastGeneratedAt: null, description: 'Internet (PTCL)' }]
      : [],
  );
});

const renderPage = () => render(<MemoryRouter><ExpensePage /></MemoryRouter>);

describe('Expenses page', () => {
  it('shows the KPI row: this month with sparkline, budget unavailable, entries, owner drawings', async () => {
    renderPage();
    const kpis = await screen.findByTestId('expense-kpis');
    expect(await within(kpis).findByText(/52,100/)).toBeInTheDocument();
    expect(within(kpis).getByText('Expenses this month')).toBeInTheDocument();
    expect(within(kpis).getByText(/\+7\.6%/)).toBeInTheDocument();
    expect(within(kpis).getByTestId('expense-sparkline')).toBeInTheDocument();
    expect(within(kpis).getByText(/Not available yet: monthly budgets/).closest('[data-owner]')).toHaveAttribute('data-owner', 'WP-16');
    expect(await within(kpis).findByText(/60,000/)).toBeInTheDocument();
    expect(within(kpis).getByText(/1 · /)).toBeInTheDocument();
  });

  it('has the five tabs and the expense list with Edit / Reverse', async () => {
    renderPage();
    const tabs = screen.getAllByRole('tab').map((t) => t.textContent);
    expect(tabs).toEqual(['Expenses', 'Categories & budgets', 'Recurring', 'Approvals', 'Reports']);
    expect(await screen.findByText('Electricity bill')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Edit expense KE-77812/ })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Reverse expense KE-77812/ })).toBeInTheDocument();
  });

  it('Categories & budgets lists each category with its head and this month actual', async () => {
    renderPage();
    fireEvent.click(screen.getByRole('tab', { name: 'Categories & budgets' }));
    const table = await screen.findByTestId('expense-categories');
    expect(await within(table).findByText('61003 Electricity')).toBeInTheDocument();
    expect(within(table).getByText('3,200')).toBeInTheDocument();
    expect(within(table).getByText('Every month · 2,500')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '+ New category' })).toBeInTheDocument();
  });

  it('Upcoming reminders allow deliberate edits and skips without early posting', async () => {
    renderPage();
    fireEvent.click(screen.getByRole('tab', { name: 'Recurring' }));
    const table = await screen.findByTestId('expense-recurring');
    expect(await within(table).findByText('Internet (PTCL)')).toBeInTheDocument();
    expect(within(table).getByText('upcoming')).toBeInTheDocument();
    expect(within(table).getByRole('button', { name: 'Skip' })).toBeEnabled();
    expect(within(table).getByRole('button', { name: 'Edit next' })).toBeEnabled();
    expect(within(table).getByRole('button', { name: 'Edit series' })).toBeEnabled();
    expect(within(table).queryByRole('button', { name: 'Post now' })).toBeNull();
    expect(screen.queryByText(/Not available yet: Edit and Skip/)).toBeNull();
  });

  it('Approvals says approval is off and is marked not available', async () => {
    renderPage();
    fireEvent.click(screen.getByRole('tab', { name: 'Approvals' }));
    expect(screen.getByText('Expense approvals are off')).toBeInTheDocument();
    expect(screen.getByText(/Not available yet: holding cashier expenses/)).toHaveAttribute('data-owner', 'WP-16');
  });

  it('N opens Add expense', async () => {
    renderPage();
    await screen.findByText('Electricity bill');
    expect(screen.queryByText('Add expense form')).toBeNull();
    fireEvent.keyDown(document.body, { key: 'n' });
    expect(await screen.findByText('Add expense form')).toBeInTheDocument();
  });
});
