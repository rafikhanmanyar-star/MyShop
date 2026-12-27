/**
 * Regression (UAT, Simple): a SKU created on the Inventory page and stocked by a purchase bill must reach the
 * POS catalog without a page reload, and sell from it. The Inventory and Purchases pages used to wrap
 * themselves in their own InventoryProvider, so POS (the app-level provider) kept the catalog it loaded
 * while the shop was still empty: "No products found" while Inventory showed the stock.
 * Real InventoryProvider and Inventory/Procurement pages; the server is an in-memory stand-in.
 */
import React from 'react';
import { describe, expect, it, vi, beforeEach } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useNavigate } from 'react-router-dom';
import type { InventoryItem } from '../../../types/inventory';
import { computeBranchStockForPos } from './posProductCardUtils';

const WH = 'wh-main';
const server = vi.hoisted(() => ({
  skus: [] as Record<string, unknown>[],
  sales: [] as { productId: string; quantity: number }[],
  catalogLoads: 0,
}));

vi.mock('../../../context/AuthContext', () => ({
  useAuth: () => ({ isAuthenticated: true, user: { id: 'u1', tenantId: 'tenant-uat', role: 'admin' } }),
}));
vi.mock('../../../services/shopApi', () => {
  const row = (id: string) => server.skus.find((s) => s.id === id);
  return {
    shopApi: {
      getWarehouses: async () => [{ id: WH, name: 'Main Store', code: 'MAIN' }],
      getInventorySkus: async () => (server.catalogLoads++, { items: server.skus.map((s) => ({ ...s })), total: server.skus.length, page: 1, limit: 10000 }),
      getProducts: async () => [],
      getInventory: async () => [],
      createProduct: async (p: Record<string, unknown>) => {
        const id = `p-${server.skus.length + 1}`;
        server.skus.push({
          id, sku: p.sku, barcode: p.barcode, name: p.name, category_id: p.category_id, unit: p.unit ?? 'pcs',
          cost_price: String(p.cost_price), retail_price: String(p.retail_price), reorder_point: 10, sales_deactivated: false,
          on_hand: '0', available: '0', reserved_total: '0', warehouse_stock: {}, warehouse_sellable: {}, warehouse_reserved: {},
        });
        return { success: true, data: { id } };
      },
      getProduct: async (id: string) => ({ success: true, data: row(id) }),
    },
  };
});
vi.mock('../../../offline/localDb', () => ({
  getAllLocalSkus: async () => [],
  getMirrorWarehouses: async () => [],
  getSyncMeta: async () => null,
  isOfflineMirrorForTenant: async () => false,
}));
vi.mock('../../../offline/syncEngine', () => ({ consumeLastCatalogSyncResult: () => null }));
vi.mock('../../../services/productSyncStore', () => ({
  addPendingProduct: async () => undefined,
  getAllPendingProducts: async () => [],
  saveLocalImageBlob: async () => 'x',
}));
vi.mock('../../../services/productSyncService', () => ({
  isOnline: () => true,
  processPendingProductQueue: async () => ({ succeeded: 0 }),
  subscribeToOnline: () => () => undefined,
}));
vi.mock('../../../services/imageCache', () => ({ fetchAndCacheImage: async () => undefined }));

// The pages' own bodies are replaced by what the owner did in them; the pages and providers are real.
vi.mock('../inventory/StockMaster', async () => {
  const { useInventory } = await import('../../../context/InventoryContext');
  return {
    default: () => {
      const { addItem } = useInventory();
      const create = () =>
        addItem({
          id: '', sku: 'SKU-1773423368404', barcode: '8961014265736', name: 'Jaran', category: 'cat-grocery', unit: 'pcs',
          onHand: 0, available: 0, reserved: 0, inTransit: 0, damaged: 0, costPrice: 100, retailPrice: 120, reorderPoint: 10,
          warehouseStock: {},
        } as InventoryItem);
      return <button onClick={() => void create()}>create SKU</button>;
    },
  };
});
vi.mock('../procurement/PurchaseBillsSection', async () => {
  const { notifyShopInventoryChanged } = await import('../../../utils/shopInventoryEvents');
  return {
    default: React.forwardRef(() => {
      const post = () => {
        // POST /shop/procurement/purchase-bills: 161 units into the Main Store warehouse, then the same notice the real section sends.
        const s = server.skus[0];
        Object.assign(s, { on_hand: '161', available: '161', warehouse_stock: { [WH]: 161 }, warehouse_sellable: { [WH]: 161 }, warehouse_reserved: { [WH]: 0 } });
        notifyShopInventoryChanged({ source: 'procurement' });
      };
      return <button onClick={post}>post purchase bill</button>;
    }),
  };
});
vi.mock('../procurement/ProcurementReports', () => ({ default: () => null }));
vi.mock('../procurement/VendorDirectorySection', () => ({ default: () => null }));
vi.mock('./AddOrEditSkuModal', () => ({ default: () => null }));

const { InventoryProvider, useInventory } = await import('../../../context/InventoryContext');
const InventoryPage = (await import('../InventoryPage')).default;
const ProcurementPage = (await import('../ProcurementPage')).default;

/** The POS grid's catalog rule (ProductSearch productsForPOSCatalog): branch sellable stock, tap to sell. */
const PosScreen: React.FC = () => {
  const { items, applySaleStockDeductions } = useInventory();
  const products = items
    .filter((i) => !i.salesDeactivated)
    .map((i) => ({ item: i, stock: Math.floor(computeBranchStockForPos(i, WH).branchSellable) }));
  return (
    <div>
      <p>Showing: {products.length}</p>
      {products.map(({ item, stock }) => (
        <button
          key={item.id}
          disabled={stock <= 0}
          onClick={() => {
            server.sales.push({ productId: item.id, quantity: 1 }); // POST /shop/sales
            applySaleStockDeductions([{ productId: item.id, quantity: 1 }], WH);
          }}
        >
          {item.name} · {item.retailPrice} · stock {stock}
        </button>
      ))}
    </div>
  );
};

let go: (to: string) => void = () => undefined;
const Nav: React.FC = () => {
  const navigate = useNavigate();
  go = (to) => act(() => navigate(to));
  return null;
};

// As in App.tsx: one InventoryProvider around every route.
const renderApp = () =>
  render(
    <MemoryRouter initialEntries={['/pos']}>
      <Nav />
      <InventoryProvider>
        <Routes>
          <Route path="/pos" element={<PosScreen />} />
          <Route path="/inventory" element={<InventoryPage />} />
          <Route path="/procurement" element={<ProcurementPage />} />
        </Routes>
      </InventoryProvider>
    </MemoryRouter>
  );

describe('POS catalog: create SKU → purchase stock → select in POS → sale, no reload', () => {
  beforeEach(() => {
    server.skus.length = 0;
    server.sales.length = 0;
    server.catalogLoads = 0;
    localStorage.setItem('auth_token', 'test-token');
    localStorage.setItem('tenant_id', 'tenant-uat');
  });

  const flow = async (posLoadedFirst: boolean) => {
    renderApp();
    await screen.findByText('Showing: 0');
    // Owner's case: POS opened and loaded while the shop had no products. Otherwise: left POS before its load ran.
    if (posLoadedFirst) await waitFor(() => expect(server.catalogLoads).toBe(1));
    else expect(server.catalogLoads).toBe(0);

    go('/inventory');
    fireEvent.click(await screen.findByText('create SKU'));
    await waitFor(() => expect(server.skus).toHaveLength(1));

    go('/procurement');
    fireEvent.click(await screen.findByText('post purchase bill'));

    go('/pos');
    const tile = await screen.findByRole('button', { name: 'Jaran · 120 · stock 161' }, { timeout: 3000 });
    expect(screen.getByText('Showing: 1')).toBeInTheDocument();
    expect(tile).toBeEnabled();

    fireEvent.click(tile);
    expect(server.sales).toEqual([{ productId: 'p-1', quantity: 1 }]);
    await screen.findByRole('button', { name: 'Jaran · 120 · stock 160' });
  };

  it('POS loaded while the shop was empty: the new SKU arrives with its purchased stock and sells', () => flow(true));
  it('POS left before its catalog load ran: the load is not lost', () => flow(false));
});
