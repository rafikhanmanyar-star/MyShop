/**
 * Purchases page: KPI row and filters over the bills the API returns, the Suppliers split view, and the
 * bill page (scan bar, qty prefix, inline new item, Post) — with the procurement API mocked. Posting must
 * send the same payload as before (one create call, Credit, no payment).
 */
import React from 'react';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const today = new Date();
const ymd = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const inDays = (n: number) => {
  const d = new Date(today);
  d.setDate(d.getDate() + n);
  return ymd(d);
};

const data = vi.hoisted(() => ({ bills: [] as any[], payments: [] as any[] }));
const api = vi.hoisted(() => ({
  create: vi.fn(async (_p: any) => ({ synced: true, result: { id: 'pb-new' } })),
  pay: vi.fn(),
  addItem: vi.fn(async (item: any) => ({ ...item, id: 'p-new' })),
  updateProduct: vi.fn(async () => ({})),
}));

vi.mock('../../../services/shopApi', () => ({
  accountingApi: { getPayFromAccounts: async () => [], getAccounts: async () => [] },
  procurementApi: {
    getPurchaseBills: async () => data.bills,
    getSupplierPayments: async () => data.payments,
    getPurchaseBillById: async () => null,
    deletePurchaseBill: vi.fn(),
    updatePurchaseBill: vi.fn(),
    postPurchaseBill: vi.fn(),
  },
  procurementDemandApi: { vendorAutoBill: async () => ({ lines: [] }) },
  shopApi: {
    getVendors: async () => [
      { id: 'v1', name: 'Nestle distributor', contact_no: '0300-2223344' },
      { id: 'v2', name: 'Dalda Foods' },
    ],
    getWarehouses: async () => [],
    getBankAccounts: async () => [],
    getReceiptSettings: async () => ({}),
    getProducts: async () => [{ id: 'p1', name: 'Milkpak 1L', sku: 'MP1', barcode: '8961014265736', cost_price: '100', retail_price: '120' }],
    updateProduct: api.updateProduct,
  },
}));
vi.mock('../../../services/procurementSyncService', () => ({
  createPurchaseBillOfflineFirst: api.create,
  recordSupplierPaymentOfflineFirst: api.pay,
  setProcurementCache: async () => undefined,
}));
vi.mock('../../../services/procurementOfflineCache', () => ({ getProcurementCache: async () => null, getTenantId: () => 't1' }));
vi.mock('../../../services/procurement/purchaseOrderPdf', () => ({
  generatePurchaseOrderPdfBlob: vi.fn(),
  sharePurchaseOrderPdfToWhatsApp: vi.fn(),
  openWhatsAppTextMessage: vi.fn(),
  normalizeWhatsAppPhone: (p?: string) => p ?? null,
}));
vi.mock('../../../services/correctionsApi', () => ({ CORRECTIONS_CHANGED_EVENT: 'corrections:changed' }));
vi.mock('../../../context/AuthContext', () => ({ useAuth: () => ({ user: { id: 'u1', role: 'admin', name: 'Owner' } }) }));
const appCtx = vi.hoisted(() => ({ state: { vendors: [] }, dispatch: () => undefined }));
const invCtx = vi.hoisted(() => ({ items: [] as any[], addItem: (item: any) => api.addItem(item) }));
vi.mock('../../../context/AppContext', () => ({ useAppContext: () => appCtx }));
vi.mock('../../../context/InventoryContext', () => ({ useInventory: () => invCtx }));
vi.mock('../../shell/reachability', () => ({ useSaveBlocked: () => null }));
vi.mock('../../corrections/CorrectionDialog', () => ({ default: () => null }));
vi.mock('../pos/AddOrEditSkuModal', () => ({ default: () => null }));
vi.mock('./supplierPaymentRecordDialogs', () => ({ SupplierPaymentEditDialog: () => null }));
vi.mock('./ProcurementReports', () => ({ default: () => <p>reports</p> }));
vi.mock('./VendorDirectorySection', () => ({ default: () => <p>supplier details</p> }));
vi.mock('../../categories/CategoryPicker', () => ({
  default: (p: any) => (
    <select aria-label={p['aria-label']} value={p.value} onChange={(e) => p.onChange(e.target.value, { categoryId: e.target.value || null, subcategoryId: null })}>
      <option value="">Uncategorised</option>
      <option value="cat-dairy">Dairy</option>
    </select>
  ),
}));

import ProcurementPage from '../ProcurementPage';
import { billMatchesFilter, billStatus, computeKpis, supplierLedger } from './purchasesModel';

const bill = (over: Record<string, unknown>) => ({
  id: 'b', supplier_id: 'v1', supplier_name: 'Nestle distributor', bill_number: 'PB-1', bill_date: ymd(today),
  due_date: inDays(3), total_amount: '1000', paid_amount: '0', balance_due: '1000', status: 'Posted', is_posted: true, ...over,
});

const renderPage = () =>
  render(
    <MemoryRouter initialEntries={['/procurement']}>
      <ProcurementPage />
    </MemoryRouter>
  );

describe('purchases model', () => {
  it('labels and filters bills by state', () => {
    const draft = bill({ id: 'd', is_posted: false, status: 'Draft' });
    const partly = bill({ id: 'p', paid_amount: '400', balance_due: '600', status: 'Partial' });
    const paid = bill({ id: 'q', paid_amount: '1000', balance_due: '0', status: 'Paid' });
    const reversed = bill({ id: 'r', correction_status: 'reversed', balance_due: '0' });
    expect([draft, partly, paid, reversed, bill({})].map((b) => billStatus(b).label)).toEqual(['Draft', 'Partly paid', 'Paid', 'Reversed', 'Unpaid']);
    const all = [draft, partly, paid, reversed];
    expect(all.filter((b) => billMatchesFilter(b, 'due')).map((b) => b.id)).toEqual(['p']);
    expect(all.filter((b) => billMatchesFilter(b, 'draft')).map((b) => b.id)).toEqual(['d']);
    expect(all.filter((b) => billMatchesFilter(b, 'reversed')).map((b) => b.id)).toEqual(['r']);
  });

  it('KPIs count posted bills only and net a reversal to zero', () => {
    const k = computeKpis([
      bill({ id: 'a' }),
      bill({ id: 'b2', correction_status: 'reversed', balance_due: '0' }),
      bill({ id: 'rv', correction_status: 'reversal', total_amount: '-1000', balance_due: '0' }),
      bill({ id: 'd', is_posted: false, total_amount: '5000' }),
      bill({ id: 'late', due_date: inDays(-2), total_amount: '200', balance_due: '200' }),
    ]);
    expect(k.boughtThisMonth).toBe(1200);
    expect(k.billsThisMonth).toBe(2);
    expect(k.owed).toBe(1200);
    expect(k.dueSoon).toBe(1200);
    expect(k.overdueBills).toBe(1);
  });

  it('supplier ledger runs oldest first: bills add, payments subtract', () => {
    const rows = supplierLedger(
      [bill({ id: 'x', bill_date: '2026-09-01', total_amount: '500' }), bill({ id: 'y', bill_date: '2026-09-10', total_amount: '300' })],
      [{ id: 'pay', supplier_id: 'v1', payment_date: '2026-09-05', amount: '200', payment_method: 'Cash' }],
      'v1'
    );
    expect(rows.map((r) => r.balance)).toEqual([500, 300, 600]);
  });
});

describe('Purchases page', () => {
  beforeEach(() => {
    api.create.mockClear();
    api.addItem.mockClear();
    data.bills = [
      bill({ id: 'b1', bill_number: 'PB-10' }),
      bill({ id: 'b2', bill_number: 'PB-11', is_posted: false, status: 'Draft', supplier_id: 'v2', supplier_name: 'Dalda Foods' }),
    ];
    data.payments = [];
  });

  it('shows tabs, KPIs and the bills list; Drafts shows only drafts with Continue', async () => {
    renderPage();
    expect(screen.getByRole('tab', { name: 'Purchase orders' })).toBeInTheDocument();
    const list = await screen.findByTestId('purchase-bills-list');
    await within(list).findByText('#PB-10');
    // Bought this month, owed, and due in 7 days are all the one posted bill.
    expect(within(screen.getByTestId('purchases-kpis')).getAllByText('PKR 1,000')).toHaveLength(3);
    fireEvent.click(screen.getByRole('button', { name: 'Drafts' }));
    expect(within(list).queryByText('#PB-10')).not.toBeInTheDocument();
    expect(within(list).getByText('#PB-11')).toBeInTheDocument();
    expect(within(list).getByRole('button', { name: 'Continue' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Import' })).toBeDisabled();
  });

  it('supplier split view → New bill → scan with 12* → Post sends the same create payload', async () => {
    renderPage();
    fireEvent.click(screen.getByRole('tab', { name: 'Suppliers' }));
    const split = await screen.findByTestId('suppliers-split');
    await within(split).findByRole('heading', { name: 'Nestle distributor' });
    fireEvent.click(within(split).getByRole('button', { name: 'New bill' }));

    await screen.findByTestId('bill-page');
    expect(screen.queryByRole('tab', { name: 'Suppliers' })).not.toBeInTheDocument();
    const scan = screen.getByRole('textbox', { name: 'Scan barcode or type item name' });
    fireEvent.change(scan, { target: { value: '12*' } });
    expect(within(screen.getByTestId('bill-scan-bar')).getByText('× 12')).toBeInTheDocument();
    await waitFor(() => expect(screen.getByTestId('bill-scan-bar')).toBeInTheDocument());
    // Catalog loads when the bill page opens.
    await waitFor(async () => {
      fireEvent.change(scan, { target: { value: '8961014265736' } });
      fireEvent.keyDown(scan, { key: 'Enter' });
      expect((await screen.findAllByText('Milkpak 1L')).length).toBeGreaterThan(0);
    });
    expect(screen.getAllByRole('spinbutton', { name: 'Quantity' })[0]).toHaveValue(12);

    fireEvent.click(screen.getAllByRole('button', { name: /Post bill/ })[0]);
    await waitFor(() => expect(api.create).toHaveBeenCalledTimes(1));
    expect(api.create.mock.calls[0][0]).toEqual(
      expect.objectContaining({
        supplierId: 'v1',
        paymentStatus: 'Credit',
        paidAmount: 0,
        subtotal: 1200,
        totalAmount: 1200,
        items: [expect.objectContaining({ productId: 'p1', quantity: 12, unitCost: 100, subtotal: 1200 })],
      })
    );
    await waitFor(() => expect(screen.queryByTestId('bill-page')).not.toBeInTheDocument());
  });

  it('the palette action new-bill opens the bill page', async () => {
    render(
      <MemoryRouter initialEntries={['/procurement?action=new-bill']}>
        <ProcurementPage />
      </MemoryRouter>
    );
    expect(await screen.findByTestId('bill-page')).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'New purchase bill' })).toBeInTheDocument();
  });

  it('an unknown barcode opens the inline new-item card; Create & add puts it on the bill', async () => {
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: 'New bill' }));
    const scan = await screen.findByRole('textbox', { name: 'Scan barcode or type item name' });
    fireEvent.change(scan, { target: { value: '5550001112223' } });
    fireEvent.keyDown(scan, { key: 'Enter' });
    const card = await screen.findByTestId('bill-new-item');
    fireEvent.change(within(card).getByPlaceholderText(/Olpers/), { target: { value: 'Olpers Cream 200ml' } });
    fireEvent.change(within(card).getByLabelText('New item unit cost'), { target: { value: '150' } });
    fireEvent.change(within(card).getByLabelText('New item category'), { target: { value: 'cat-dairy' } });
    fireEvent.click(within(card).getByRole('button', { name: /Create & add/ }));
    await waitFor(() => expect(api.addItem).toHaveBeenCalledTimes(1));
    expect(api.addItem.mock.calls[0][0]).toEqual(
      expect.objectContaining({ name: 'Olpers Cream 200ml', barcode: '5550001112223', costPrice: 150, category: 'cat-dairy' })
    );
    expect((await screen.findAllByText('Olpers Cream 200ml')).length).toBeGreaterThan(0);
    expect(screen.queryByTestId('bill-new-item')).not.toBeInTheDocument();
  });
});

it('limits the dashboard overdue link to valid, overdue payable balances', () => {
  const bill = {is_posted:true, balance_due:2065, due_date:inDays(-1)};
  expect(billMatchesFilter(bill,'overdue')).toBe(true);
  for (const change of [{is_posted:false},{balance_due:0},{due_date:null},{due_date:inDays(0)},
    {due_date:inDays(1)},{correction_status:'corrected'},{status:'Cancelled'}]) {
    expect(billMatchesFilter({...bill,...change},'overdue')).toBe(false);
  }
});
