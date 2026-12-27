/**
 * Items & Stock (prototype PAGES.stock, brief §5.4): one tab bar — Stock master · Movements · Adjustments · Expiry ·
 * Categories · Brands · Incomplete items. The tab is kept in `?tab=` so links (e.g. `?tab=categories`) open it;
 * an unknown or retired tab (the old `dashboard`) opens Stock master. "+ New item" and the palette's
 * "Add product" open the same item form as before.
 */
import React, { useMemo, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import SegmentedTabs from '../ui/SegmentedTabs';
import StockMaster from './inventory/StockMaster';
import StockMovements from './inventory/StockMovements';
import StockAdjustments from './inventory/StockAdjustments';
import ExpiryTab from './inventory/ExpiryTab';
import CategoriesTab from './inventory/categories/CategoriesTab';
import InventoryBrands from './inventory/InventoryBrands';
import IncompleteProductsTab from './inventory/IncompleteProductsTab';
import { useShellAction } from '../shell/ShellContext';
import AddOrEditSkuModal from './pos/AddOrEditSkuModal';

export const INVENTORY_TABS = [
    { id: 'stock', label: 'Stock master' },
    { id: 'movements', label: 'Movements' },
    { id: 'adjustments', label: 'Adjustments' },
    { id: 'expiry', label: 'Expiry' },
    { id: 'categories', label: 'Categories' },
    { id: 'brands', label: 'Brands' },
    { id: 'incomplete', label: 'Incomplete items' },
] as const;

export type InventoryTab = (typeof INVENTORY_TABS)[number]['id'];

export function tabFromParam(p: string | null): InventoryTab {
    return (INVENTORY_TABS.find((t) => t.id === p)?.id ?? 'stock') as InventoryTab;
}

const InventoryPage: React.FC = () => {
    const [searchParams, setSearchParams] = useSearchParams();
    const tab = tabFromParam(searchParams.get('tab'));
    const [isNewSkuModalOpen, setIsNewSkuModalOpen] = useState(false);
    // Command palette → "Add product".
    useShellAction('new-item', () => setIsNewSkuModalOpen(true));

    const setTab = (t: InventoryTab) =>
        setSearchParams(
            (prev) => {
                const next = new URLSearchParams(prev);
                if (t === 'stock') next.delete('tab');
                else next.set('tab', t);
                return next;
            },
            { replace: true }
        );

    const items = useMemo(() => INVENTORY_TABS.map((t) => ({ id: t.id as InventoryTab, label: t.label })), []);

    return (
        <div className="flex h-full min-h-0 w-full min-w-0 flex-1 flex-col gap-3">
            <div className="shrink-0 overflow-x-auto">
                <SegmentedTabs label="Inventory sections" idPrefix="inventory" items={items} value={tab} onChange={setTab} />
            </div>
            <div
                role="tabpanel"
                id={`inventory-panel-${tab}`}
                aria-labelledby={`inventory-tab-${tab}`}
                className={`flex min-h-0 min-w-0 flex-1 flex-col ${tab === 'adjustments' ? 'overflow-y-auto' : 'overflow-hidden'}`}
            >
                {tab === 'stock' && <StockMaster onNewItem={() => setIsNewSkuModalOpen(true)} />}
                {tab === 'movements' && <StockMovements />}
                {tab === 'adjustments' && <StockAdjustments />}
                {tab === 'expiry' && <ExpiryTab />}
                {tab === 'categories' && <CategoriesTab />}
                {tab === 'brands' && <InventoryBrands />}
                {tab === 'incomplete' && <IncompleteProductsTab />}
            </div>

            <AddOrEditSkuModal isOpen={isNewSkuModalOpen} onClose={() => setIsNewSkuModalOpen(false)} openInAddMode closeOnBackFromAdd />
        </div>
    );
};

// Uses the app-level InventoryProvider (App.tsx), the same catalog POS sells from. A provider of its own here
// kept a private copy: items created or restocked on this page never reached POS until a full page reload.
export default InventoryPage;
