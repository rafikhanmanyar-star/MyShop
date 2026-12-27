/**
 * Incomplete items tab: items missing a picture, barcode, name, SKU or unit, with weak pricing, or not for sale.
 * Issue chips with counts, search, category, sale status, CSV export; "Fix" opens the item form.
 */
import React, { useEffect, useMemo, useState } from 'react';
import { ArrowDown, ArrowUp, ArrowUpDown, ChevronLeft, ChevronRight, CircleCheck, Download, ImageOff, Search } from 'lucide-react';
import { useInventory } from '../../../context/InventoryContext';
import type { InventoryItem } from '../../../types/inventory';
import { CURRENCY } from '../../../constants';
import Badge from '../../ui/Badge';
import Button from '../../ui/Button';
import Chip from '../../ui/Chip';
import EmptyState from '../../ui/EmptyState';
import AddOrEditSkuModal from '../pos/AddOrEditSkuModal';
import CategoryPicker from '../../categories/CategoryPicker';
import { categoryLabel, matchesCategory } from '../../categories/categoryTree';
import { useCategoryTree } from '../../categories/useCategoryTree';
import {
    compareIncomplete,
    displayIssueKeys,
    grossMarginPercentOnRetail,
    isIncompleteServerProduct,
    issueBadge,
    issueStats,
    marginTone,
    matchesSummaryFilter,
    rowIssueLabels,
    type SalesStatusFilter,
    type SortKey,
    type SummaryIssueFilter,
} from './incomplete/incompleteLogic';

const PAGE_SIZE = 25;
const fmt = (n: number) => Number(n).toLocaleString(undefined, { maximumFractionDigits: 2 });

const CHIPS: [SummaryIssueFilter, string][] = [
    ['all', 'All issues'],
    ['image', 'No picture'],
    ['barcode', 'No barcode'],
    ['name', 'No name'],
    ['sku', 'No SKU'],
    ['unit', 'No unit'],
    ['weak_pricing', 'Weak pricing'],
    ['deactivated', 'Not for sale'],
];

const IncompleteProductsTab: React.FC = () => {
    const { items } = useInventory();
    const { tree } = useCategoryTree();
    const [search, setSearch] = useState('');
    const [issue, setIssue] = useState<SummaryIssueFilter>('all');
    const [categoryFilter, setCategoryFilter] = useState('');
    const [salesStatus, setSalesStatus] = useState<SalesStatusFilter>('active');
    const [sortKey, setSortKey] = useState<SortKey>('sku');
    const [sortAsc, setSortAsc] = useState(true);
    const [editing, setEditing] = useState<InventoryItem | null>(null);
    const [page, setPage] = useState(1);

    useEffect(() => setPage(1), [search, issue, categoryFilter, salesStatus]);

    const catOf = (i: InventoryItem) => categoryLabel(tree, i.category, i.subcategoryId);
    const incomplete = useMemo(() => items.filter(isIncompleteServerProduct), [items]);
    const deactivated = useMemo(() => items.filter((i) => !i.id.startsWith('pending-') && i.salesDeactivated === true), [items]);
    const stats = useMemo(() => issueStats(incomplete, deactivated.length), [incomplete, deactivated]);

    const filtered = useMemo(() => {
        const q = search.trim().toLowerCase();
        let rows = issue === 'deactivated' ? deactivated : incomplete.filter((i) => matchesSummaryFilter(i, issue));
        if (categoryFilter) rows = rows.filter((i) => matchesCategory(i, categoryFilter));
        if (issue !== 'deactivated') {
            if (salesStatus === 'active') rows = rows.filter((i) => !i.salesDeactivated);
            else if (salesStatus === 'deactivated_only') rows = rows.filter((i) => i.salesDeactivated === true);
        }
        if (!q) return rows;
        return rows.filter((i) => i.sku.toLowerCase().includes(q) || i.name.toLowerCase().includes(q) || (i.barcode && i.barcode.toLowerCase().includes(q)));
    }, [incomplete, deactivated, search, issue, categoryFilter, salesStatus]);

    // eslint-disable-next-line react-hooks/exhaustive-deps
    const sorted = useMemo(() => [...filtered].sort((a, b) => compareIncomplete(a, b, sortKey, sortAsc, catOf)), [filtered, sortKey, sortAsc, tree]);
    const [selected,setSelected]=useState<string[]>([]);
    const [review,setReview]=useState<string[]>([]);
    const visibleSelected=sorted.filter(item=>selected.includes(item.id));
    // Review one item at a time with the existing editor and its rights,
    // validation, failed-save recovery and draft handling. No bulk POST.
    const beginReview=()=>{
        setReview(visibleSelected.map(item=>item.id));
        setEditing(visibleSelected[0]??null);
    };
    const saved=(item:InventoryItem,action?:'created'|'updated')=>{
        if(action!=='updated'||item.id!==editing?.id)return;
        setSelected(ids=>ids.filter(id=>id!==item.id));
        if(review[0]!==item.id)return;
        const pending=review.slice(1).filter(id=>items.some(i=>i.id===id));
        setReview(pending);
        setEditing(items.find(i=>i.id===pending[0])??null);
    };
    const totalPages = Math.max(1, Math.ceil(sorted.length / PAGE_SIZE));
    const safePage = Math.min(Math.max(1, page), totalPages);
    const pageRows = sorted.slice((safePage - 1) * PAGE_SIZE, safePage * PAGE_SIZE);

    const toggleSort = (k: SortKey) => {
        if (sortKey === k) setSortAsc((v) => !v);
        else {
            setSortKey(k);
            setSortAsc(true);
        }
    };

    const exportCsv = () => {
        const q = (s: string) => `"${s.replace(/"/g, '""')}"`;
        const lines = [
            ['SKU', 'Name', 'Barcode', 'Category', 'Unit', 'Retail', 'Cost', 'Stock', 'Issues'].join(','),
            ...sorted.map((i) => [i.sku, q(i.name || ''), i.barcode || '', q(catOf(i)), i.unit || '', i.retailPrice, i.costPrice, i.onHand, q(rowIssueLabels(i).join('; '))].join(',')),
        ];
        const url = URL.createObjectURL(new Blob([lines.join('\n')], { type: 'text/csv;charset=utf-8' }));
        const a = document.createElement('a');
        a.href = url;
        a.download = `incomplete-items-${new Date().toISOString().slice(0, 10)}.csv`;
        a.click();
        URL.revokeObjectURL(url);
    };

    const th = (label: string, k: SortKey | null, right = false) => (
        <th className={right ? '!text-right' : ''}>
            {k ? (
                <button type="button" onClick={() => toggleSort(k)} className="inline-flex items-center gap-1 hover:text-fg">
                    {label}
                    {sortKey === k ? (sortAsc ? <ArrowUp aria-hidden className="size-3.5 text-brand" /> : <ArrowDown aria-hidden className="size-3.5 text-brand" />) : <ArrowUpDown aria-hidden className="size-3.5 opacity-50" />}
                </button>
            ) : (
                label
            )}
        </th>
    );

    const nothing = issue === 'deactivated' ? deactivated.length === 0 : incomplete.length === 0;

    return (
        <div className="flex min-h-0 flex-1 flex-col gap-3">
            <p className="text-sm text-fg-muted">
                {stats.totalSkus.toLocaleString()} items need attention. Fixing one field often clears other issues too.
            </p>
            <div className="flex flex-wrap gap-1.5" role="group" aria-label="Issue">
                {CHIPS.map(([id, label]) => (
                    <Chip key={id} selected={issue === id} onToggle={() => setIssue(id)} count={id === 'all' ? stats.totalSkus : stats[id]}>
                        {label}
                    </Chip>
                ))}
            </div>
            <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-2">
                    <div className="relative w-[260px] max-w-full">
                        <Search aria-hidden className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-fg-subtle" />
                        <input type="search" className="input h-9 pl-9" placeholder="Name, SKU or barcode…" aria-label="Search incomplete items" value={search} onChange={(e) => setSearch(e.target.value)} />
                    </div>
                    <CategoryPicker aria-label="Category filter" mode="filter" className="h-9 w-[200px]" value={categoryFilter} onChange={(v) => setCategoryFilter(v)} />
                    <select
                        aria-label="Sale status"
                        className="input h-9 w-[170px]"
                        disabled={issue === 'deactivated'}
                        value={salesStatus}
                        onChange={(e) => setSalesStatus(e.target.value as SalesStatusFilter)}
                    >
                        <option value="active">For sale</option>
                        <option value="all">For sale or not</option>
                        <option value="deactivated_only">Not for sale only</option>
                    </select>
                </div>
                {visibleSelected.length>0 && <>
                    <Button onClick={beginReview}>Fix selected ({visibleSelected.length})</Button>
                    <Button variant="secondary" onClick={()=>setSelected([])}>Clear selection</Button>
                </>}
                <Button variant="secondary" onClick={exportCsv} disabled={!sorted.length}>
                    <Download aria-hidden className="size-4" />
                    Export
                </Button>
            </div>

            <section className="flex min-h-0 flex-1 flex-col overflow-hidden rounded-[14px] border border-border bg-surface-1 shadow-sm">
                {pageRows.length === 0 ? (
                    <EmptyState
                        icon={<CircleCheck />}
                        title={nothing ? (issue === 'deactivated' ? 'Every item is for sale' : 'Nothing to fix') : 'No items match'}
                        description={nothing ? (issue === 'deactivated' ? undefined : 'Every item has its details, and prices cover cost.') : 'Try another search, chip or category.'}
                    />
                ) : (
                    <div className="min-h-0 flex-1 overflow-auto">
                        <table className="w-full min-w-[960px] border-collapse text-sm">
                            <thead>
                                <tr className="[&_th]:sticky [&_th]:top-0 [&_th]:z-10 [&_th]:border-b [&_th]:border-border [&_th]:bg-surface-2 [&_th]:px-3.5 [&_th]:py-2.5 [&_th]:text-left [&_th]:text-caption [&_th]:font-semibold [&_th]:text-fg-muted">
                                    {th('Item', 'name')}
                                    {th('Barcode', 'barcode')}
                                    {th('Category', 'category')}
                                    {th('Unit', 'unit')}
                                    {th('Price / cost', 'retailPrice', true)}
                                    {th('Stock', 'onHand', true)}
                                    {th('Reorder', 'reorderPoint', true)}
                                    {th('Issues', 'missing')}
                                    <th />
                                </tr>
                            </thead>
                            <tbody>
                                {pageRows.map((item) => {
                                    const badges = displayIssueKeys(rowIssueLabels(item)).map(issueBadge);
                                    const margin = grossMarginPercentOnRetail(item.retailPrice, item.costPrice);
                                    const missing = <span className="font-semibold text-danger">Missing</span>;
                                    return (
                                        <tr key={item.id} className="[&_td]:border-b [&_td]:border-border [&_td]:px-3.5 [&_td]:py-2.5 hover:[&_td]:bg-surface-2">
                                            <td>
                                                <div className="flex items-center gap-3">
                                                    <input type="checkbox" aria-label={'Select '+(item.name || item.sku)}
                                                      checked={selected.includes(item.id)}
                                                      onChange={e=>setSelected(ids=>ids.includes(item.id)?ids.filter(id=>id!==item.id):[...ids,item.id])}/>
                                                    <div className="flex size-10 shrink-0 items-center justify-center overflow-hidden rounded-md border border-border bg-surface-2">
                                                        {item.imageUrl ? <img src={item.imageUrl} alt="" className="size-full object-cover" /> : <ImageOff aria-hidden className="size-4 text-fg-subtle" />}
                                                    </div>
                                                    <div className="min-w-0">
                                                        <p className="max-w-[240px] truncate font-semibold text-fg">{item.name || '—'}</p>
                                                        <p className="font-mono text-caption text-fg-subtle">{item.sku || '—'}</p>
                                                    </div>
                                                </div>
                                            </td>
                                            <td className="font-mono">{item.barcode?.trim() || missing}</td>
                                            <td className="text-fg-muted">{catOf(item)}</td>
                                            <td>{item.unit?.trim() || missing}</td>
                                            <td className="text-right">
                                                <div className="font-mono tabular-nums text-fg">{CURRENCY} {fmt(item.retailPrice)}</div>
                                                <div className="flex items-center justify-end gap-1.5 text-caption text-fg-subtle">
                                                    <span className="font-mono">cost {fmt(item.costPrice)}</span>
                                                    <Badge tone={marginTone(margin, item.retailPrice, item.costPrice)}>{item.retailPrice > 0 ? `${margin >= 0 ? '+' : ''}${margin.toFixed(1)}%` : '—'}</Badge>
                                                </div>
                                            </td>
                                            <td className="text-right font-mono tabular-nums">{item.onHand}</td>
                                            <td className="text-right font-mono tabular-nums text-fg-muted">{item.reorderPoint}</td>
                                            <td>
                                                <div className="flex max-w-[240px] flex-wrap gap-1">
                                                    {badges.map((b, i) => (
                                                        <Badge key={`${b.text}-${i}`} tone={b.tone}>{b.text}</Badge>
                                                    ))}
                                                </div>
                                            </td>
                                            <td className="text-right">
                                                <Button size="sm" onClick={() => setEditing(items.find((i) => i.id === item.id) ?? item)}>
                                                    Fix
                                                </Button>
                                            </td>
                                        </tr>
                                    );
                                })}
                            </tbody>
                        </table>
                    </div>
                )}
                {sorted.length > 0 && (
                    <div className="flex shrink-0 items-center justify-between border-t border-border px-4 py-2.5 text-caption text-fg-muted">
                        <span>
                            {(safePage - 1) * PAGE_SIZE + 1}–{Math.min(safePage * PAGE_SIZE, sorted.length)} of {sorted.length.toLocaleString()} items
                        </span>
                        <div className="flex items-center gap-1">
                            <Button size="icon" variant="ghost" disabled={safePage <= 1} onClick={() => setPage(safePage - 1)} aria-label="Previous page">
                                <ChevronLeft aria-hidden className="size-4" />
                            </Button>
                            <span className="num">{safePage} / {totalPages}</span>
                            <Button size="icon" variant="ghost" disabled={safePage >= totalPages} onClick={() => setPage(safePage + 1)} aria-label="Next page">
                                <ChevronRight aria-hidden className="size-4" />
                            </Button>
                        </div>
                    </div>
                )}
            </section>

            <AddOrEditSkuModal key={editing?.id ?? 'sku-edit'} isOpen={!!editing} onClose={() => {setEditing(null);setReview([])}} onItemReady={saved} initialEditingItem={editing} />
        </div>
    );
};

export default IncompleteProductsTab;
