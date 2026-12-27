/**
 * Stock master — Pictures view (prototype .stock-grid): a tile per item with its picture, price and stock,
 * plus "+ Stock" (opens the stock adjustment, set to add) and "Edit" (the item form).
 */
import React from 'react';
import { ImageOff } from 'lucide-react';
import Button from '../../../ui/Button';
import type { InventoryItem } from '../../../../types/inventory';
import { hasPicture } from './stockMasterFilters';
import { money, StockBadge } from './StockListView';

interface Props {
    rows: InventoryItem[];
    selectedId?: string;
    onSelect: (item: InventoryItem) => void;
    onAddStock: (item: InventoryItem) => void;
    onEdit: (item: InventoryItem) => void;
}

export default function StockPicturesView({ rows, selectedId, onSelect, onAddStock, onEdit }: Props) {
    return (
        <div className="grid grid-cols-[repeat(auto-fill,minmax(150px,1fr))] gap-2.5" data-testid="stock-pictures">
            {rows.map((item) => (
                <div
                    key={item.id}
                    className={`flex flex-col overflow-hidden rounded-[12px] border bg-surface-1 shadow-card ${
                        item.id === selectedId ? 'border-brand ring-1 ring-brand' : 'border-border'
                    }`}
                >
                    <button
                        type="button"
                        onClick={() => onSelect(item)}
                        className="flex aspect-[4/3] w-full items-center justify-center overflow-hidden bg-surface-2 text-caption text-fg-subtle"
                        aria-label={`Open ${item.name}`}
                    >
                        {hasPicture(item) ? (
                            <img src={item.imageUrl} alt="" loading="lazy" className="size-full object-cover" />
                        ) : (
                            <span className="flex flex-col items-center gap-1">
                                <ImageOff aria-hidden className="size-5" />
                                no picture
                            </span>
                        )}
                    </button>
                    <div className="flex flex-1 flex-col gap-1.5 p-2.5">
                        <div className="truncate text-sm font-medium text-fg" title={item.name}>
                            {item.name}
                        </div>
                        <div className="flex items-center justify-between gap-1">
                            <span className="font-mono text-sm font-semibold tabular-nums">{money(item.retailPrice)}</span>
                            <StockBadge item={item} />
                        </div>
                        <div className="mt-auto flex gap-1">
                            <Button size="sm" variant="secondary" onClick={() => onAddStock(item)} aria-label={`Add stock to ${item.name}`}>
                                + Stock
                            </Button>
                            <Button size="sm" variant="ghost" onClick={() => onEdit(item)} aria-label={`Edit ${item.name}`}>
                                Edit
                            </Button>
                        </div>
                    </div>
                </div>
            ))}
        </div>
    );
}
