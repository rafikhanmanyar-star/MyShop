/**
 * Stock master tab (prototype PAGES.stock): tool row (search, Low / Out / No picture chips, category, Import,
 * Print labels, Pictures / List, + New item), the Pictures grid or the List table, and the item panel.
 * Stock changes go through the same InventoryContext calls as before (updateStock / requestTransfer / deleteItem).
 */
import Publication from './Publication';
import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { ChevronLeft, ChevronRight, PackageSearch } from 'lucide-react';
import { useNavigate } from 'react-router-dom';
import { useInventory } from '../../../context/InventoryContext';
import SkuPages from './SkuPages';
import {useAuth} from '../../../context/AuthContext';
import { hasFeature,IS_STANDALONE } from '../../../config/edition';
import Button from '../../ui/Button';
import EmptyState from '../../ui/EmptyState';
import { categoryLabel } from '../../categories/categoryTree';
import { useCategoryTree } from '../../categories/useCategoryTree';
import type { InventoryItem } from '../../../types/inventory';
import AddOrEditSkuModal from '../pos/AddOrEditSkuModal';
import StockMasterToolbar, { type StockView } from './stock/StockMasterToolbar';
import StockListView from './stock/StockListView';
import StockPicturesView from './stock/StockPicturesView';
import StockItemPanel from './stock/StockItemPanel';
import { AdjustDialog, HistoryDialog, TransferDialog, type AdjustInput, type TransferInput } from './stock/StockItemDialogs';
import { compareRows, filterCounts, matchesFilter, scopeItems, type StockFilter, type StockSortKey } from './stock/stockMasterFilters';

const PAGE_SIZE = 48;
const VIEW_KEY = 'myshop.inventory.stockView';

const readView = (): StockView => {
    try {
        return localStorage.getItem(VIEW_KEY) === 'list' ? 'list' : 'grid';
    } catch {
        return 'grid';
    }
};

type Dialog = null | 'adjust' | 'add' | 'transfer' | 'history' | 'edit';

const StockMaster: React.FC<{ onNewItem?: () => void }> = ({ onNewItem }) => {
    const navigate = useNavigate();
    const {tenant,user}=useAuth();
    const scope=JSON.stringify([tenant?.id||user?.tenantId,user?.id]);
    const { items, warehouses, updateStock, requestTransfer, deleteItem, loadError, refreshItems } = useInventory();
    const { tree } = useCategoryTree();
    const [search, setSearch] = useState('');
    const [debounced, setDebounced] = useState('');
    const [filter, setFilter] = useState<StockFilter>('all');
    const [categoryId, setCategoryId] = useState('');
    const [view, setViewState] = useState<StockView>(readView);
    const [sortKey, setSortKey] = useState<StockSortKey | null>(null);
    const [sortDir, setSortDir] = useState<'asc' | 'desc'>('asc');
    const [page, setPage] = useState(1);
    const [selected, setSelected] = useState<InventoryItem | null>(null);
    const [dialog, setDialog] = useState<Dialog>(null);
    const [deleting, setDeleting] = useState(false);

    const setView = (v: StockView) => {
        setViewState(v);
        try {
            localStorage.setItem(VIEW_KEY, v);
        } catch {
            /* storage unavailable */
        }
    };

    useEffect(() => {
        const t = window.setTimeout(() => setDebounced(search.trim()), 300);
        return () => window.clearTimeout(t);
    }, [search]);

    // Keep the open item in step with catalog updates (stock posted elsewhere, edits).
    useEffect(() => {
        if (!selected?.id) return;
        const next = items.find((i) => i.id === selected.id);
        if (next && next !== selected) setSelected(next);
    }, [items, selected]);

    const scoped = useMemo(() => scopeItems(items, debounced, categoryId), [items, debounced, categoryId]);
    const counts = useMemo(() => filterCounts(scoped), [scoped]);
    const sorted = useMemo(() => {
        const rows = scoped.filter((i) => matchesFilter(i, filter));
        if (sortKey) rows.sort((a, b) => compareRows(a, b, sortKey, sortDir));
        return rows;
    }, [scoped, filter, sortKey, sortDir]);

    const totalPages = Math.max(1, Math.ceil(sorted.length / PAGE_SIZE));
    const current = Math.min(page, totalPages);
    useEffect(() => setPage(1), [debounced, categoryId, filter]);
    const pageRows = useMemo(() => sorted.slice((current - 1) * PAGE_SIZE, current * PAGE_SIZE), [sorted, current]);

    const onSort = useCallback(
        (k: StockSortKey) => {
            if (sortKey === k) setSortDir((d) => (d === 'asc' ? 'desc' : 'asc'));
            else {
                setSortKey(k);
                setSortDir('asc');
            }
        },
        [sortKey]
    );

    const categoryOf = useCallback((i: InventoryItem) => categoryLabel(tree, i.category, i.subcategoryId), [tree]);
    const open = (item: InventoryItem, d: Dialog) => {
        setSelected(item);
        setDialog(d);
    };

    const handleAdjust = async (d: AdjustInput,key:string) => {
        if (!selected) return;
        await updateStock(selected.id, d.warehouseId, d.type === 'Increase' ? d.quantity : -d.quantity, 'Adjustment', key, d.reason);
        setDialog(null);
    };

    const handleTransfer = async (d: TransferInput, key: string) => {
        if (!selected) return;
        await requestTransfer({
            sourceWarehouseId: d.sourceWarehouseId,
            destinationWarehouseId: d.destinationWarehouseId,
            items: [{ itemId: selected.id, quantity: Number(d.quantity), sku: selected.sku, name: selected.name }],
            requestedBy: 'admin-1',
            notes: d.notes,
        }, key);
        setDialog(null);
    };

    const handleDelete = async () => {
        if (!selected || String(selected.id).startsWith('pending-')) return;
        if (!window.confirm(`Delete "${selected.name}" (SKU ${selected.sku})? This cannot be undone.`)) return;
        setDeleting(true);
        try {
            await deleteItem(selected.id);
            setSelected(null);
        } catch (e: any) {
            alert(e?.message ?? 'This item has been used in sales or purchases, so it cannot be deleted.');
        } finally {
            setDeleting(false);
        }
    };

    const rangeLabel = sorted.length
        ? `${((current - 1) * PAGE_SIZE + 1).toLocaleString()}–${Math.min(current * PAGE_SIZE, sorted.length).toLocaleString()} of ${sorted.length.toLocaleString()} items`
        : '0 items';

    return (
        <div className="flex min-h-0 min-w-0 flex-1 flex-col gap-3">
          <Publication />
            <StockMasterToolbar
                search={search}
                onSearch={setSearch}
                filter={filter}
                onFilter={setFilter}
                counts={counts}
                categoryId={categoryId}
                onCategory={setCategoryId}
                view={view}
                onView={setView}
                onImport={() => navigate('/settings/data')}
                onNewItem={() => onNewItem?.()}
            />
            <div className="flex min-h-0 min-w-0 flex-1 gap-3">
                <div className="flex min-h-0 min-w-0 flex-1 flex-col gap-3 overflow-y-auto">
                    {sorted.length === 0 ? (
                        <div className="rounded-[14px] border border-border bg-surface-1">
                            <EmptyState
                                icon={<PackageSearch />}
                                title={items.length === 0 && loadError ? 'The items could not be loaded' : items.length === 0 ? 'No items yet' : 'No items match'}
                                description={items.length === 0 && loadError ? `${loadError} This is not an empty shop: the request failed.` : items.length === 0 ? 'Add your first item, or import items from Excel or a MyShop export.' : 'Try another search, chip or category.'}
                                action={items.length === 0 && loadError ? <Button onClick={() => void refreshItems({ force: true })}>Try again</Button> : items.length === 0 && onNewItem ? <Button onClick={onNewItem}>New item</Button> : undefined}
                            />
                        </div>
                    ) : view === 'grid' ? (
                        <StockPicturesView rows={pageRows} selectedId={selected?.id} onSelect={setSelected} onAddStock={(i) => open(i, 'add')} onEdit={(i) => open(i, 'edit')} />
                    ) : (
                        <StockListView warehouses={warehouses}
                            rows={pageRows}
                            selectedId={selected?.id}
                            onSelect={setSelected}
                            categoryOf={categoryOf}
                            sortKey={sortKey}
                            sortDir={sortDir}
                            onSort={onSort}
                            showInTransit={hasFeature('multiStore')}
                        />
                    )}
                    <div className="flex items-center justify-between gap-3 text-sm text-fg-muted">
                        <span>{rangeLabel}</span>
                        {totalPages > 1 && (
                            <div className="flex items-center gap-1.5">
                                <Button size="icon" variant="secondary" onClick={() => setPage(Math.max(1, current - 1))} disabled={current <= 1} aria-label="Previous page">
                                    <ChevronLeft aria-hidden className="size-4" />
                                </Button>
                                <span className="num">{current} / {totalPages}</span>
                                <Button size="icon" variant="secondary" onClick={() => setPage(Math.min(totalPages, current + 1))} disabled={current >= totalPages} aria-label="Next page">
                                    <ChevronRight aria-hidden className="size-4" />
                                </Button>
                            </div>
                        )}
                    </div>
                </div>
                {selected && (
                    <StockItemPanel
                        item={selected}
                        warehouses={warehouses}
                        categoryLabel={categoryOf(selected)}
                        deleting={deleting}
                        onClose={() => setSelected(null)}
                        onAdjust={() => setDialog('adjust')}
                        onTransfer={() => setDialog('transfer')}
                        onEdit={() => setDialog('edit')}
                        onHistory={() => setDialog('history')}
                        onDelete={() => void handleDelete()}
                    />
                )}
            </div>

            <HistoryDialog item={selected} warehouses={warehouses} open={dialog === 'history'} onClose={() => setDialog(null)} />
            <TransferDialog item={selected} warehouses={warehouses} open={dialog === 'transfer'} onClose={() => setDialog(null)} onConfirm={handleTransfer} />
            <AdjustDialog
                item={selected}
                warehouses={warehouses}
                open={dialog === 'adjust' || dialog === 'add'}
                onClose={() => setDialog(null)}
                onConfirm={handleAdjust}
            />
            {IS_STANDALONE && user?.id ? <SkuPages key={scope} request={dialog==='edit'?selected:null}
                consume={()=>setDialog(null)} saved={item=>setSelected(item)} /> : <AddOrEditSkuModal
                isOpen={dialog === 'edit' && !!selected}
                onClose={() => setDialog(null)}
                initialEditingItem={selected}
                onItemReady={(item) => {
                    setSelected(item);
                    setDialog(null);
                }}
            />}
        </div>
    );
};

export default StockMaster;
