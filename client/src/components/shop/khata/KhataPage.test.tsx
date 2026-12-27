import React from 'react';
import { render, screen, waitFor, within, fireEvent } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const DAY = 86400000;
const ago = (d: number) => new Date(Date.now() - d * DAY).toISOString();

const api = vi.hoisted(() => ({
  getSummary: vi.fn(),
  getLedger: vi.fn(),
  getCustomers: vi.fn(),
  getCustomerSummary: vi.fn(),
  receivePayment: vi.fn(),
  createCustomer: vi.fn(),
}));
const bank = vi.hoisted(() => ({ getBankAccounts: vi.fn() }));
const reach = vi.hoisted(() => ({ blocked: null as string | null }));

vi.mock('../../../services/shopApi', async (orig) => ({
  ...(await orig<object>()),
  khataApi: api,
  shopApi: bank,
  shiftsApi: { list: vi.fn().mockResolvedValue([]) },
}));
vi.mock('../../shell/reachability', async (orig) => ({ ...(await orig<object>()), useSaveBlocked: () => reach.blocked }));
vi.mock('../../../context/AuthContext', () => ({
  useAuth: () => ({ isAuthenticated: true, user: { id: 'u1', userId: 'u1', username: 'o', name: 'Owner', role: 'admin', tenantId: 't' } }),
}));
vi.mock('../../../services/procurement/purchaseOrderPdf', () => ({ normalizeWhatsAppPhone: () => undefined, openWhatsAppTextMessage: vi.fn() }));

import KhataPage from './KhataPage';
import { buildCustomerRows, dueForReminder, filterAndSort } from './khataModel';
import { buildStatement } from './statement';

const ledger = [
  { id: 'd1', customer_id: 'c1', order_id: 'o1', type: 'debit', amount: 1000, note: 'Sale SALE-101', created_at: ago(40), remaining_debit: 1000, sale_number: 'SALE-101' },
  { id: 'd2', customer_id: 'c1', order_id: 'o2', type: 'debit', amount: 800, note: 'Sale SALE-102', created_at: ago(10), remaining_debit: 500, sale_number: 'SALE-102' },
  { id: 'p1', customer_id: 'c1', order_id: null, type: 'credit', amount: 300, note: 'cash', created_at: ago(5), linked_debit_id: 'd2' },
  { id: 'd3', customer_id: 'c2', order_id: 'o3', type: 'debit', amount: 200, note: null, created_at: ago(3), remaining_debit: 0 },
  { id: 'p2', customer_id: 'c2', order_id: null, type: 'credit', amount: 200, note: null, created_at: ago(2), linked_debit_id: 'd3' },
] as any[];
const summary = [
  { customer_id: 'c2', customer_name: 'Bina', total_debit: 200, total_credit: 200, balance: 0 },
  { customer_id: 'c1', customer_name: 'Ali Raza', total_debit: 1800, total_credit: 300, balance: 1500 },
];
const contacts = [
  { id: 'c1', name: 'Ali Raza', contact_no: '923001112223' },
  { id: 'c2', name: 'Bina', contact_no: null },
  { id: 'c3', name: 'Chand', contact_no: null },
];

beforeEach(() => {
  vi.clearAllMocks();
  reach.blocked = null;
  api.getSummary.mockResolvedValue(summary);
  api.getLedger.mockImplementation(async (id?: string) => (id ? ledger.filter((e) => e.customer_id === id) : ledger));
  api.getCustomers.mockResolvedValue(contacts);
  api.getCustomerSummary.mockImplementation(async (id: string) => {
    const s = summary.find((r) => r.customer_id === id);
    return s ? { totalDebit: s.total_debit, totalCredit: s.total_credit, balance: s.balance } : { totalDebit: 0, totalCredit: 0, balance: 0 };
  });
  api.receivePayment.mockResolvedValue({ id: 'new' });
  bank.getBankAccounts.mockResolvedValue([
    { id: 'bank1', name: 'HBL', account_type: 'Bank', currency: 'PKR', is_active: true },
    { id: 'cash1', name: 'Cash in hand', account_type: 'Cash', currency: 'PKR', is_active: true },
  ]);
});

const renderPage = () => render(<MemoryRouter initialEntries={['/khata']}><KhataPage /></MemoryRouter>);

async function openAli() {
  renderPage();
  const list = await screen.findByRole('listbox', { name: 'Customers' });
  const options = within(list).getAllByRole('option');
  expect(options[0]).toHaveTextContent('Ali Raza'); // balance high first
  await userEvent.click(options[0]);
  await screen.findByTestId('khata-ledger');
}

describe('KhataPage', () => {
  it('shows the summary tiles, the list sorted by balance and the ledger with a running balance', async () => {
    await openAli();
    const tiles = screen.getByTestId('khata-summary');
    expect(tiles).toHaveTextContent('Total receivable');
    expect(tiles).toHaveTextContent('1 customer');
    const body = within(screen.getByTestId('khata-ledger')).getAllByRole('row').slice(1);
    expect(body.map((r) => within(r).getAllByRole('cell')[5].textContent)).toEqual(['1,000', '1,800', '1,500']);
    expect(body[2]).toHaveTextContent('Payment');
    // Overdue tile filters the list to Ali only.
    await userEvent.click(within(tiles).getByText('Overdue > 30 days'));
    expect(within(screen.getByRole('listbox', { name: 'Customers' })).getAllByRole('option')).toHaveLength(1);
  });

  it('R opens Receive payment with the full balance; with several accounts nothing is assumed until one is chosen', async () => {
    await openAli();
    fireEvent.keyDown(window, { key: 'r' });
    const form = await screen.findByTestId('receive-payment-form');
    expect(within(form).getByLabelText('Amount')).toHaveValue(1500);
    const acc = within(form).getByLabelText('Deposit to cash or bank account');
    await screen.findByText(/Choose where the money went/);
    expect(acc).toHaveValue('');
    expect(within(form).getByRole('button', { name: /^Choose the account first/ })).toBeDisabled();
    expect(within(form).queryByTestId('cash-source-picker')).toBeNull();
    await userEvent.selectOptions(acc, 'cash1');
    expect(within(form).getByTestId('receive-into')).toHaveTextContent('Received into Cash in hand — cash, counted in the drawer');
    expect(within(form).getByTestId('cash-source-picker')).toBeInTheDocument();
    await userEvent.click(within(form).getByRole('button', { name: /^Receive .*into Cash in hand/ }));
    await waitFor(() => expect(api.receivePayment).toHaveBeenCalledTimes(1));
    expect(api.receivePayment).toHaveBeenCalledWith({ customerId: 'c1', amount: 1500, bankAccountId: 'cash1', note: undefined, cashSource: null });
  });

  it('Receive on an invoice row applies the payment to that invoice', async () => {
    await openAli();
    const row = within(screen.getByTestId('khata-ledger')).getAllByRole('row')[2];
    await userEvent.click(within(row).getByRole('button', { name: 'Receive' }));
    const form = await screen.findByTestId('receive-payment-form');
    expect(within(form).getByLabelText('Amount')).toHaveValue(500);
    await userEvent.selectOptions(within(form).getByLabelText('Deposit to cash or bank account'), 'bank1');
    expect(within(form).getByTestId('receive-into')).toHaveTextContent('Received into HBL — Bank, not drawer cash');
    expect(within(form).queryByTestId('cash-source-picker')).toBeNull();
    await userEvent.click(within(form).getByRole('button', { name: /^Receive .*into HBL/ }));
    await waitFor(() => expect(api.receivePayment).toHaveBeenCalled());
    expect(api.receivePayment.mock.calls[0][0]).toMatchObject({ customerId: 'c1', amount: 500, bankAccountId: 'bank1', allocations: [{ debitLedgerId: 'd2', amount: 500 }] });
  });

  it('keeps Receive disabled while saving is blocked', async () => {
    reach.blocked = "Can't reach the MyShop service";
    await openAli();
    fireEvent.keyDown(window, { key: 'R' });
    const form = await screen.findByTestId('receive-payment-form');
    expect(within(form).getByRole('button', { name: /^Receive|^Choose the account/ })).toBeDisabled();
    expect(within(form).getByText("Can't reach the MyShop service")).toBeInTheDocument();
  });

  it('a shop with a single account gets it chosen, named on screen and on the button', async () => {
    bank.getBankAccounts.mockResolvedValue([{ id: 'bank1', name: 'HBL', account_type: 'Bank', currency: 'PKR', is_active: true }]);
    await openAli();
    fireEvent.keyDown(window, { key: 'r' });
    const form = await screen.findByTestId('receive-payment-form');
    await waitFor(() => expect(within(form).getByLabelText('Deposit to cash or bank account')).toHaveValue('bank1'));
    expect(within(form).getByTestId('receive-into')).toHaveTextContent('Received into HBL — Bank, not drawer cash');
    expect(within(form).getByRole('button', { name: /into HBL/ })).toBeEnabled();
  });

  it('UAT25 D-02: with no payment account the form explains why and where to add one; Receive stays disabled', async () => {
    bank.getBankAccounts.mockResolvedValue([]);
    await openAli();
    fireEvent.keyDown(window, { key: 'r' });
    const form = await screen.findByTestId('receive-payment-form');
    expect(within(form).getByTestId('receive-into-none')).toHaveTextContent('No cash or bank account is set up');
    expect(within(form).getByTestId('receive-into-none')).toHaveTextContent('Settings › Accounting');
    expect(within(form).getByRole('button', { name: /^Receive|^Choose the account/ })).toBeDisabled();
  });
});

describe('khata model', () => {
  it('statement opening + range = closing, equal to the running balance', () => {
    const all = buildStatement(ledger.filter((e) => e.customer_id === 'c1'), null, null);
    expect(all.closing).toBe(1500);
    const from = new Date(Date.now() - 20 * DAY).toISOString().slice(0, 10);
    const part = buildStatement(ledger.filter((e) => e.customer_id === 'c1'), from, null);
    expect(part.opening).toBe(1000);
    expect(part.lines).toHaveLength(2);
    expect(part.closing).toBe(1500);
  });

  it('filters, sorts and finds customers due for a reminder', () => {
    const rows = buildCustomerRows(summary as any, contacts, ledger);
    expect(rows).toHaveLength(3);
    expect(filterAndSort(rows, 'all', 'balance', '').map((r) => r.id)[0]).toBe('c1');
    expect(filterAndSort(rows, 'paid', 'name', '').map((r) => r.id)).toEqual(['c2', 'c3']);
    expect(filterAndSort(rows, 'all', 'name', '0300 111').map((r) => r.id)).toEqual(['c1']);
    // Ali paid 5 days ago → not due for a reminder yet.
    expect(dueForReminder(rows)).toHaveLength(0);
  });
});
