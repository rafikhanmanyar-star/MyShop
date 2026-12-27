/**
 * Stock master — List view (prototype table: Item · Barcode · Category · Cost · Price · Stock · Reorder · Expiry).
 * Clicking a row opens the item panel. Cloud also shows stock in transit between stores.
 */
import React from 'react';
import { ArrowDown, ArrowUp, ArrowUpDown, ImageOff } from 'lucide-react';
import Badge from '../../../ui/Badge';
import type { InventoryItem } from '../../../../types/inventory';
import { hasPicture, onHandOf, stockTone, type StockSortKey } from './stockMasterFilters';

export const money = (n: unknown) => (Number(n) || 0).toLocaleString(undefined, { maximumFractionDigits: 2 });

export function StockBadge({ item }: { item: InventoryItem }) {
    const tone = stockTone(item);
    const q = onHandOf(item);
    return <Badge tone={tone}>{tone === 'bad' ? 'Out' : tone === 'warn' ? `${q.toLocaleString()} left` : `${q.toLocaleString()} in stock`}</Badge>;
}

export function Thumb({ item, className = 'size-10' }: { item: InventoryItem; className?: string }) {
    return (
        <div className={`${className} shrink-0 overflow-hidden rounded-md border border-border bg-surface-2`}>
            {hasPicture(item) ? (
                <img src={item.imageUrl} alt="" loading="lazy" className="size-full object-cover" />
            ) : (
                <div className="flex size-full items-center justify-center text-fg-subtle" aria-label="No picture">
                    <ImageOff aria-hidden className="size-4" />
                </div>
            )}
        </div>
    );
}

interface Props {
    warehouses?: {id:string;name:string}[];
    rows: InventoryItem[];
    selectedId?: string;
    onSelect: (item: InventoryItem) => void;
    categoryOf: (item: InventoryItem) => string;
    sortKey: StockSortKey | null;
    sortDir: 'asc' | 'desc';
    onSort: (k: StockSortKey) => void;
    showInTransit: boolean;
}

export default function StockListView({ warehouses=[], rows, selectedId, onSelect, categoryOf, sortKey, sortDir, onSort, showInTransit }: Props) {
    const head = (key: StockSortKey | null, label: string, right = false) => (
        <th className={right ? '!text-right' : ''} aria-sort={key && sortKey === key ? (sortDir === 'asc' ? 'ascending' : 'descending') : undefined}>
            {key ? (
                <button type="button" onClick={() => onSort(key)} className={`inline-flex items-center gap-1 hover:text-fg ${right ? 'flex-row-reverse' : ''}`}>
                    {label}
                    {sortKey === key ? (
                        sortDir === 'asc' ? <ArrowUp aria-hidden className="size-3.5 text-brand" /> : <ArrowDown aria-hidden className="size-3.5 text-brand" />
                    ) : (
                        <ArrowUpDown aria-hidden className="size-3.5 opacity-50" />
                    )}
                </button>
            ) : (
                label
            )}
        </th>
    );
    return (
        <section className="overflow-hidden rounded-[14px] border border-border bg-surface-1 shadow-sm" data-testid="stock-list">
            <div className="overflow-x-auto">
                <table className="w-full min-w-[900px] border-collapse text-sm">
                    <thead>
                        <tr className="[&_th]:border-b [&_th]:border-border [&_th]:bg-surface-2 [&_th]:px-3.5 [&_th]:py-2.5 [&_th]:text-left [&_th]:text-caption [&_th]:font-semibold [&_th]:text-fg-muted">
                            {head('name', 'Item')}
                            {head('barcode', 'Barcode')}
                            {head(null, 'Category')}
                            {head('cost', 'Cost', true)}
                            {head('price', 'Price', true)}
                            {head('onHand', 'Stock', true)}
                            {showInTransit && head(null, 'In transit', true)}
                            {head('reorder', 'Reorder', true)}
                            {head(null, 'Nearest expiry')}
                        </tr>
                    </thead>
                    <tbody>
                        {rows.map((item) => {
                            const sel = item.id === selectedId;
                            return (
                                <tr
                                    key={item.id}
                                    onClick={() => onSelect(item)}
                                    className={`cursor-pointer [&_td]:border-b [&_td]:border-border [&_td]:px-3.5 [&_td]:py-2.5 ${sel ? '[&_td]:bg-brand-soft' : 'hover:[&_td]:bg-surface-2'}`}
                                    aria-selected={sel}
                                >
                                    <td>
                                        <div className="flex min-w-0 items-center gap-3">
                                            <Thumb item={item} />
                                            <div className="min-w-0">
                                                <button
                                                    type="button"
                                                    className="block max-w-[280px] truncate text-left font-semibold text-fg hover:text-brand"
                                                    title={item.name}
                                                    onClick={(e) => {
                                                        e.stopPropagation();
                                                        onSelect(item);
                                                    }}
                                                >
                                                    {item.name}
                                                </button>
                                                <div className="flex items-center gap-1.5 text-caption text-fg-subtle">
                                                    <span className="font-mono">{item.sku}</span>
                                                    {hasPicture(item) && <span>· picture</span>}
                                                    {item.salesDeactivated && <Badge tone="muted">Not for sale</Badge>}
                                                </div>
                                            </div>
                                        </div>
                                    </td>
                                    <td className="font-mono text-fg-muted">{item.barcode?.trim() || '—'}</td>
                                    <td className="text-fg-muted">{categoryOf(item)}</td>
                                    <td className="text-right font-mono tabular-nums">{money(item.costPrice)}</td>
                                    <td className="text-right font-mono tabular-nums">{money(item.retailPrice)}</td>
                                    <td className="text-right">
                                        <StockBadge item={item} />
                                    </td>
                                    {showInTransit && <td className="text-right font-mono tabular-nums text-fg-muted">{(Number(item.inTransit) || 0).toLocaleString()}</td>}
                                    <td className="text-right font-mono tabular-nums text-fg-muted">{Number(item.reorderPoint) || 0}</td>
                                    <td className="whitespace-nowrap text-caption text-fg-muted">{item.warehouseExpiry && warehouses.length>1 ?
                                        warehouses.some(w=>item.warehouseExpiry?.[w.id]!=null) ?
                                          warehouses.filter(w=>item.warehouseExpiry?.[w.id]!=null).map(w=>
                                          <div key={w.id}>{w.name} · {item.warehouseExpiry?.[w.id]}</div>) : '—'
                                        : item.nearestExpiry || '—'}</td>
                                </tr>
                            );
                        })}
                    </tbody>
                </table>
            </div>
        </section>
    );
}
