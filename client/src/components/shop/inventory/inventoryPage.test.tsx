/**
 * Items & Stock: the tab bar (seven tabs incl. Expiry, no Dashboard, ?tab= kept, retired tabs fall back to Stock master)
 * and the Stock master tool row (Low / Out / No picture chip counts and filtering, Pictures / List,
 * Print labels shown unavailable, Import goes to Settings → Data).
 */
import React from 'react';
import { render, screen, within, act, cleanup } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { InventoryItem } from '../../../types/inventory';

const inv = vi.hoisted(() => ({ items: [] as unknown[], loadError: null as string | null, refreshItems: vi.fn(), updateStock: vi.fn(), requestTransfer: vi.fn(), deleteItem: vi.fn() }));

vi.mock('../../../context/AuthContext', () => ({ useAuth: () => ({ user: null }) }));
vi.mock('../../../context/InventoryContext', () => ({
    useInventory: () => ({
        items: inv.items,
        loadError: inv.loadError,
        refreshItems: inv.refreshItems,
        warehouses: [{ id: 'wh1', name: 'Main Store', code: 'MAIN', location: '' }],
        updateStock: inv.updateStock,
        requestTransfer: inv.requestTransfer,
        deleteItem: inv.deleteItem,
    }),
}));
vi.mock('../../../config/edition', async (load) => ({
    ...await load<typeof import('../../../config/edition')>(), hasFeature: () => false, IS_STANDALONE: true, isCloud: () => false,
}));
vi.mock('../../categories/useCategoryTree', () => ({ useCategoryTree: () => ({ rows: [], tree: [], loading: false, reload: async () => undefined }) }));
vi.mock('../../categories/CategoryPicker', () => ({ default: () => <select aria-label="Category" /> }));
vi.mock('../pos/AddOrEditSkuModal', () => ({ default: ({ isOpen }: { isOpen: boolean }) => (isOpen ? <div>Item form</div> : null) }));
vi.mock('../../shell/ShellContext', () => ({ useShellAction: () => undefined }));
vi.mock('./StockMovements', () => ({ default: () => <div>Movements body</div> }));
vi.mock('./StockAdjustments', () => ({ default: () => <div>Adjustments body</div> }));
vi.mock('./ExpiryTab', () => ({ default: () => <div>Expiry body</div> }));
vi.mock('./categories/CategoriesTab', () => ({ default: () => <div>Categories body</div> }));
vi.mock('./InventoryBrands', () => ({ default: () => <div>Brands body</div> }));
vi.mock('./IncompleteProductsTab', () => ({ default: () => <div>Incomplete body</div> }));

import InventoryPage from '../InventoryPage';
import { filterCounts, isLow, matchesFilter } from './stock/stockMasterFilters';

const item = (over: Partial<InventoryItem>): InventoryItem =>
    ({
        id: over.sku ?? 'x',
        sku: 'X',
        name: 'Item',
        category: 'General',
        unit: 'pcs',
        onHand: 10,
        available: 10,
        reserved: 0,
        inTransit: 0,
        damaged: 0,
        costPrice: 80,
        retailPrice: 100,
        reorderPoint: 5,
        warehouseStock: { wh1: 10 },
        imageUrl: 'https://img/x.png',
        ...over,
    }) as InventoryItem;

const ITEMS = [
    item({ sku: 'TAP190', name: 'Tapal Danedar', onHand: 24 }),
    item({ sku: 'DAL25', name: 'Dalda 2.5kg', onHand: 3 }), // low
    item({ sku: 'RSK5', name: 'Rice Super Kernel', onHand: 0 }), // out
    item({ sku: 'LAY40', name: 'Lays Masala', onHand: 12, imageUrl: undefined }), // no picture
    item({ sku: 'LB100', name: 'Lifebuoy Soap', onHand: 44, imageUrl: '' }), // no picture
];

function Where() {
    const loc = useLocation();
    return <div data-testid="where">{loc.pathname + loc.search}</div>;
}

const renderAt = (url: string) =>
    render(
        <MemoryRouter initialEntries={[url]}>
            <Routes>
                <Route path="/inventory" element={<><InventoryPage /><Where /></>} />
                <Route path="*" element={<Where />} />
            </Routes>
        </MemoryRouter>
    );

beforeEach(() => {
    inv.items = ITEMS;
    inv.loadError = null;
    try {
        localStorage.clear();
    } catch {
        /* none */
    }
});

describe('a failed load is not an empty shop', () => {
    it('no items and no error: "No items yet"; no items because the request failed: says so, with a retry, never "No items yet"', async () => {
        inv.items = [];
        renderAt('/inventory');
        expect(screen.getByText('No items yet')).toBeInTheDocument();
        cleanup();
        inv.loadError = 'Branch not found or access denied';
        renderAt('/inventory');
        expect(screen.queryByText('No items yet')).toBeNull();
        expect(screen.getByText('The items could not be loaded')).toBeInTheDocument();
        expect(screen.getByText(/This is not an empty shop/)).toBeInTheDocument();
        await userEvent.click(screen.getByRole('button', { name: 'Try again' }));
        expect(inv.refreshItems).toHaveBeenCalledWith({ force: true });
    });
});

describe('Items & Stock tab bar', () => {
    it('shows the six tabs in prototype order, without Dashboard, Stock master first', () => {
        renderAt('/inventory');
        const tabs = within(screen.getByRole('tablist', { name: 'Inventory sections' })).getAllByRole('tab');
        expect(tabs.map((t) => t.textContent)).toEqual(['Stock master', 'Movements', 'Adjustments', 'Expiry', 'Categories', 'Brands', 'Incomplete items']);
        expect(screen.getByRole('tab', { name: 'Stock master' })).toHaveAttribute('aria-selected', 'true');
        expect(screen.queryByRole('tab', { name: /dashboard/i })).toBeNull();
        expect(screen.queryByText(/optimize space/i)).toBeNull();
    });

    it('switching tabs updates ?tab= and shows that body; ?tab=categories opens Categories', async () => {
        renderAt('/inventory');
        await userEvent.click(screen.getByRole('tab', { name: 'Movements' }));
        expect(screen.getByText('Movements body')).toBeInTheDocument();
        expect(screen.getByTestId('where')).toHaveTextContent('/inventory?tab=movements');
        await userEvent.click(screen.getByRole('tab', { name: 'Stock master' }));
        expect(screen.getByTestId('where')).toHaveTextContent(/^\/inventory$/);
    });

    it('a link to a tab opens it, and the retired dashboard tab opens Stock master', () => {
        const { unmount } = renderAt('/inventory?tab=categories');
        expect(screen.getByText('Categories body')).toBeInTheDocument();
        unmount();
        renderAt('/inventory?tab=dashboard');
        expect(screen.getByRole('tab', { name: 'Stock master' })).toHaveAttribute('aria-selected', 'true');
        expect(screen.getByTestId('stock-master-toolbar')).toBeInTheDocument();
    });
});

describe('Stock master tool row', () => {
    it('chips count Low stock, Out and No picture, and filter the list', async () => {
        vi.useFakeTimers({ shouldAdvanceTime: true });
        renderAt('/inventory');
        const group = screen.getByRole('group', { name: 'Stock filter' });
        const chip = (name: RegExp) => within(group).getByRole('button', { name });
        expect(chip(/^Low stock/)).toHaveTextContent('Low stock1');
        expect(chip(/^Out/)).toHaveTextContent('Out1');
        expect(chip(/^No picture/)).toHaveTextContent('No picture2');
        expect(chip(/^All/)).toHaveAttribute('aria-pressed', 'true');

        // Pictures view is the default: one tile per item.
        const grid = screen.getByTestId('stock-pictures');
        expect(within(grid).getAllByRole('button', { name: /^Open / })).toHaveLength(5);

        await userEvent.click(chip(/^Out/));
        expect(within(screen.getByTestId('stock-pictures')).getAllByRole('button', { name: /^Open / }).map((b) => b.getAttribute('aria-label'))).toEqual(['Open Rice Super Kernel']);

        await userEvent.click(chip(/^No picture/));
        expect(within(screen.getByTestId('stock-pictures')).getAllByRole('button', { name: /^Open / })).toHaveLength(2);

        // Search narrows the counts too.
        await userEvent.type(screen.getByRole('searchbox', { name: 'Search items' }), 'lays');
        await act(async () => {
            vi.advanceTimersByTime(400);
        });
        expect(chip(/^No picture/)).toHaveTextContent('No picture1');
        vi.useRealTimers();
    });

    it('List view shows the item table; Print labels is unavailable; Import opens Settings → Data', async () => {
        renderAt('/inventory');
        await userEvent.click(screen.getByRole('tab', { name: 'List' }));
        const table = screen.getByTestId('stock-list');
        expect(within(table).getAllByRole('columnheader').map((h) => h.textContent)).toEqual(['Item', 'Barcode', 'Category', 'Cost', 'Price', 'Stock', 'Reorder', 'Nearest expiry']);
        expect(within(table).getByText('Out')).toBeInTheDocument();
        expect(within(table).getByText('3 left')).toBeInTheDocument();

        const print = screen.getByRole('button', { name: 'Print labels' });
        expect(print).toBeDisabled();
        expect(print.closest('[data-owner]')).toHaveAttribute('title', expect.stringMatching(/^Not available yet/));

        await userEvent.click(screen.getByRole('button', { name: 'Import' }));
        expect(screen.getByTestId('where')).toHaveTextContent('/settings/data');
    });

    it('"+ Stock" on a tile opens the stock adjustment for that item', async () => {
        renderAt('/inventory');
        await userEvent.click(screen.getByRole('button', { name: 'Add stock to Dalda 2.5kg' }));
        expect(screen.getByText('Adjust stock — Dalda 2.5kg')).toBeInTheDocument();
    });
});

describe('stock filters', () => {
    it('low excludes out-of-stock and items without a reorder point', () => {
        expect(isLow(item({ onHand: 0 }))).toBe(false);
        expect(isLow(item({ onHand: 3, reorderPoint: 0 }))).toBe(false);
        expect(isLow(item({ onHand: 5, reorderPoint: 5 }))).toBe(true);
        expect(matchesFilter(item({ salesDeactivated: true }), 'sales_off')).toBe(true);
        expect(filterCounts(ITEMS)).toMatchObject({ all: 5, low: 1, out: 1, nopic: 2 });
    });
});
