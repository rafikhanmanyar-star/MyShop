/**
 * Reports catalogue: rail counts per category (edition and role gating), search across every category, `/` focus,
 * pinned reports on top (stored per user), and the filter bar's edition gating.
 */
import React from 'react';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { defaultReportFilters } from '../../../types/reports';

const api = vi.hoisted(() => ({
  catalog: vi.fn(),
  listSaved: vi.fn(),
}));
const auth = vi.hoisted(() => ({ role: 'admin' }));

vi.mock('../../../services/reportsApi', () => ({ reportsApi: api }));
vi.mock('../../../services/shopApi', () => ({
  shopApi: { getWarehouses: vi.fn(async () => []), getShopBrands: vi.fn(async () => []) },
  shopUserApi: { getUsers: vi.fn(async () => []) },
}));
vi.mock('../../../context/AuthContext', () => ({
  useAuth: () => ({ user: { id: 'u1', userId: 'u1', username: 'x', name: 'X', role: auth.role, tenantId: 't' } }),
}));
vi.mock('../../../context/BranchContext', () => ({ useBranch: () => ({ branches: [], selectedBranchId: null }) }));
vi.mock('../../../config/edition', () => ({
  EDITION: 'network',
  hasFeature: (f: string) => f === 'counterFilters',
}));
vi.mock('../../categories/CategoryPicker', () => ({ default: () => null }));

import ReportsPage from '../ReportsPage';
import ReportFilterBar from '../ReportFilterBar';

const E = (category: string, title: string, description = `${title} description`) => ({
  category,
  slug: title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, ''),
  title,
  description,
});

const CATALOG = [
  E('sales', 'Daily Sales Report', 'Per-day totals.'),
  E('sales', 'Sales by Product'),
  E('sales', 'Sales by Branch'), // Cloud only: not counted in Network
  E('sales', 'Top Selling Items'),
  E('financial', 'Profit & Loss'),
  E('financial', 'Ledger Reports', 'General ledger activity.'),
  E('customers', 'Customer Ledger', 'Running balance by customer.'),
  E('audit', 'Void Transactions'),
  E('multi_branch', 'Branch Comparison'), // Cloud only category
];

function renderPage(path = '/dashboard/reports?cat=sales') {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route path="/dashboard/reports/*" element={<ReportsPage />} />
      </Routes>
    </MemoryRouter>
  );
}

const cardTitles = (section: HTMLElement) => within(section).getAllByTestId('report-card').map((c) => c.querySelector('a span')?.textContent);

beforeEach(() => {
  auth.role = 'admin';
  api.catalog.mockReset().mockResolvedValue({ items: CATALOG });
  api.listSaved.mockReset().mockResolvedValue({ items: [] });
});

describe('Reports catalogue', () => {
  it('shows the rail with counts for this edition and role', async () => {
    renderPage();
    await screen.findByText('Per-day totals.');
    expect(screen.getByTestId('rail-count-executive')).toHaveTextContent('1');
    expect(screen.getByTestId('rail-count-sales')).toHaveTextContent('3');
    expect(screen.getByTestId('rail-count-financial')).toHaveTextContent('2');
    expect(screen.getByTestId('rail-count-audit')).toHaveTextContent('2'); // summary + Void Transactions
    expect(screen.getByTestId('rail-count-custom')).toHaveTextContent('1');
    expect(screen.queryByTestId('rail-count-multi_branch')).toBeNull();
    expect(screen.queryByTestId('rail-count-ai')).toBeNull();
    expect(screen.queryByText('Sales by Branch')).toBeNull();
  });

  it('hides audit for a role without audit access', async () => {
    auth.role = 'accountant';
    renderPage();
    await screen.findByText('Per-day totals.');
    expect(screen.queryByTestId('rail-count-audit')).toBeNull();
  });

  it('switches category from the rail', async () => {
    const user = userEvent.setup();
    renderPage();
    await screen.findByText('Per-day totals.');
    await user.click(screen.getByRole('button', { name: /Financial/ }));
    const section = screen.getByRole('region', { name: 'Financial' });
    expect(cardTitles(section)).toEqual(['Profit & Loss', 'Ledger Reports']);
  });

  it('searches across every category, and / focuses the search', async () => {
    const user = userEvent.setup();
    renderPage();
    await screen.findByText('Per-day totals.');
    await user.keyboard('/');
    const search = screen.getByPlaceholderText(/Search \d+ reports/);
    expect(search).toHaveFocus();
    await user.type(search, 'ledger');
    const results = screen.getByRole('region', { name: 'Search results' });
    expect(cardTitles(results)).toEqual(['Ledger Reports', 'Customer Ledger']);
    expect(within(results).getByText('Customers')).toBeInTheDocument();
    expect(screen.getByText('2 found')).toBeInTheDocument();
  });

  it('pins a report: it floats to the top and is kept for this user', async () => {
    const user = userEvent.setup();
    renderPage();
    await screen.findByText('Per-day totals.');
    expect(cardTitles(screen.getByRole('region', { name: 'Sales' }))).toEqual(['Daily Sales Report', 'Sales by Product', 'Top Selling Items']);

    await user.click(screen.getByRole('button', { name: 'Pin Top Selling Items' }));
    const pinned = screen.getByRole('region', { name: 'Pinned reports' });
    expect(cardTitles(pinned)).toEqual(['Top Selling Items']);
    expect(cardTitles(screen.getByRole('region', { name: 'Sales' }))).toEqual(['Top Selling Items', 'Daily Sales Report', 'Sales by Product']);
    expect(JSON.parse(localStorage.getItem('myshop.reports.pins.u1') || '[]')).toEqual(['sales/top-selling-items']);

    await user.click(within(pinned).getByRole('button', { name: 'Unpin Top Selling Items' }));
    await waitFor(() => expect(screen.queryByRole('region', { name: 'Pinned reports' })).toBeNull());
  });

  it('shows an error with a retry when the list does not load', async () => {
    const user = userEvent.setup();
    api.catalog.mockRejectedValueOnce(new Error('offline'));
    renderPage();
    await screen.findByText('Could not load the report list');
    await user.click(screen.getByRole('button', { name: 'Try again' }));
    await screen.findByText('Per-day totals.');
  });
});

describe('Report filter bar', () => {
  const base = {
    filters: defaultReportFilters(),
    setFilters: vi.fn(),
    commitFiltersToUrl: vi.fn(),
    setSearchDebounced: vi.fn(),
    branches: [{ id: 'b1', name: 'Main' }],
    users: [{ id: 'u1', name: 'Ali' }],
    warehouses: [],
    brands: [],
    onSavePreset: vi.fn(),
    onLoadPresets: vi.fn(async () => []),
    onApplyPreset: vi.fn(async () => null),
    cashierSupported: false,
    moreFilters: false,
  };

  it('Simple: period only (no store, counter or cashier)', () => {
    render(<ReportFilterBar {...base} showStore={false} showCounterFilters={false} />);
    expect(screen.getByRole('button', { name: 'This month' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.queryByLabelText('Store')).toBeNull();
    expect(screen.queryByLabelText('Counter')).toBeNull();
    expect(screen.queryByLabelText('Cashier')).toBeNull();
  });

  it('Cloud: store, counter and cashier; counter shown unavailable; a chip runs the report', async () => {
    const user = userEvent.setup();
    const commit = vi.fn();
    render(<ReportFilterBar {...base} commitFiltersToUrl={commit} showStore showCounterFilters />);
    expect(screen.getByLabelText('Store')).toBeEnabled();
    expect(screen.getByLabelText('Counter')).toBeDisabled();
    expect(screen.getByLabelText('Cashier')).toBeDisabled();
    expect(screen.getByText('Not available yet: filter by counter')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Today' }));
    expect(commit).toHaveBeenCalledWith(expect.objectContaining({ datePreset: 'today' }));
  });
});
