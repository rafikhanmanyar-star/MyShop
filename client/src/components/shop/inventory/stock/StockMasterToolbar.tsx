/**
 * Stock master tool row (prototype PAGES.stock): search, filter chips with counts, category select,
 * Import, Print labels (not built yet), Pictures / List switch and + New item.
 */
import React from 'react';
import { Plus, Search } from 'lucide-react';
import Button from '../../../ui/Button';
import Chip from '../../../ui/Chip';
import SegmentedTabs from '../../../ui/SegmentedTabs';
import CategoryPicker from '../../../categories/CategoryPicker';
import type { StockFilter } from './stockMasterFilters';

export type StockView = 'grid' | 'list';

const CHIPS: { id: StockFilter; label: string }[] = [
    { id: 'all', label: 'All' },
    { id: 'low', label: 'Low stock' },
    { id: 'out', label: 'Out' },
    { id: 'nopic', label: 'No picture' },
    { id: 'expiring', label: 'Expiring in 30 days' },
    { id: 'sales_off', label: 'Not for sale' },
];

interface Props {
    search: string;
    onSearch: (v: string) => void;
    filter: StockFilter;
    onFilter: (f: StockFilter) => void;
    counts: Record<StockFilter, number>;
    categoryId: string;
    onCategory: (v: string) => void;
    view: StockView;
    onView: (v: StockView) => void;
    onImport: () => void;
    onNewItem: () => void;
}

export default function StockMasterToolbar(p: Props) {
    return (
        <div className="flex flex-wrap items-center justify-between gap-3" data-testid="stock-master-toolbar">
            <div className="flex min-w-0 flex-wrap items-center gap-2">
                <div className="relative w-[280px] max-w-full">
                    <Search aria-hidden className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-fg-subtle" />
                    <input
                        type="search"
                        className="input h-9 pl-9"
                        placeholder="Search items, barcode…"
                        aria-label="Search items"
                        value={p.search}
                        onChange={(e) => p.onSearch(e.target.value)}
                    />
                </div>
                <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label="Stock filter">
                    {CHIPS.filter((c) => c.id === 'all' || c.id === 'low' || c.id === 'out' || c.id === 'nopic' || p.counts[c.id] > 0 || p.filter === c.id).map((c) => (
                        <Chip
                            key={c.id}
                            selected={p.filter === c.id}
                            onToggle={() => p.onFilter(c.id)}
                            count={c.id === 'all' ? undefined : p.counts[c.id]}
                        >
                            {c.label}
                        </Chip>
                    ))}
                </div>
                <CategoryPicker
                    id="stock-master-category"
                    aria-label="Category"
                    mode="filter"
                    className="h-9 w-[200px]"
                    value={p.categoryId}
                    onChange={(v) => p.onCategory(v)}
                />
            </div>
            <div className="flex flex-wrap items-center gap-2">
                <Button variant="secondary" onClick={p.onImport} title="Import items or stock counts from Excel">
                    Import
                </Button>
                <span className="inline-flex" data-owner="WP-11" title="Not available yet: printing shelf labels">
                    <Button variant="secondary" disabled aria-describedby="print-labels-na">
                        Print labels
                    </Button>
                    <span id="print-labels-na" className="sr-only">
                        Not available yet: printing shelf labels
                    </span>
                </span>
                <SegmentedTabs
                    label="Stock view"
                    items={[
                        { id: 'grid', label: 'Pictures' },
                        { id: 'list', label: 'List' },
                    ]}
                    value={p.view}
                    onChange={p.onView}
                />
                <Button onClick={p.onNewItem}>
                    <Plus aria-hidden className="size-4" />
                    New item
                </Button>
            </div>
        </div>
    );
}
