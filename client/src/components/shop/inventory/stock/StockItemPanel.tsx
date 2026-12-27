/**
 * Item panel beside the Stock master: picture, status, SKU / barcode (copy), price and cost, stock per
 * location, and the item actions (Adjust, Transfer between locations, Edit, History, Delete).
 */
import React from 'react';
import { ArrowLeftRight, Copy, History, ImageOff, Pencil, SlidersHorizontal, Trash2, X } from 'lucide-react';
import { useNavigate } from 'react-router-dom';
import Badge from '../../../ui/Badge';
import Button from '../../../ui/Button';
import { CURRENCY } from '../../../../constants';
import { hasFeature } from '../../../../config/edition';
import type { InventoryItem, Warehouse } from '../../../../types/inventory';
import { hasPicture, isOut } from './stockMasterFilters';
import { money, StockBadge } from './StockListView';
import { showAppToast } from '../../../../utils/appToast';

interface Props {
    item: InventoryItem;
    warehouses: Warehouse[];
    categoryLabel: string;
    deleting: boolean;
    onClose: () => void;
    onAdjust: () => void;
    onTransfer: () => void;
    onEdit: () => void;
    onHistory: () => void;
    onDelete: () => void;
}

const copy = (label: string, value: string) => {
    const v = value.trim();
    if (!v) {
        showAppToast('Nothing to copy.', 'error');
        return;
    }
    void navigator.clipboard.writeText(v).then(
        () => showAppToast(`${label} copied.`, 'success'),
        () => showAppToast('Could not copy to clipboard.', 'error')
    );
};

function Field({ label, value, onCopy }: { label: string; value: string; onCopy?: () => void }) {
    return (
        <div className="flex items-start justify-between gap-3 rounded-md bg-surface-2 px-3 py-2.5">
            <div className="min-w-0">
                <p className="text-caption text-fg-subtle">{label}</p>
                <p className="mt-0.5 break-all font-mono text-sm font-semibold text-fg">{value || '—'}</p>
            </div>
            {onCopy && (
                <Button size="icon" variant="ghost" onClick={onCopy} disabled={!value} aria-label={`Copy ${label.toLowerCase()}`}>
                    <Copy aria-hidden className="size-4" />
                </Button>
            )}
        </div>
    );
}

export default function StockItemPanel({ item, warehouses, categoryLabel, deleting, onClose, onAdjust, onTransfer, onEdit, onHistory, onDelete }: Props) {
    const navigate = useNavigate();
    const pending = String(item.id).startsWith('pending-');
    const multiLocation = warehouses.length > 1;
    return (
        <aside
            className="flex h-full min-h-0 w-[380px] max-w-full shrink-0 flex-col overflow-hidden rounded-[14px] border border-border bg-surface-1 shadow-soft"
            aria-label={`${item.name} details`}
            data-testid="stock-item-panel"
        >
            <div className="relative aspect-[16/10] w-full shrink-0 overflow-hidden bg-surface-2">
                {hasPicture(item) ? (
                    <img src={item.imageUrl} alt="" className="size-full object-cover" />
                ) : (
                    <div className="flex size-full flex-col items-center justify-center gap-1 text-caption text-fg-subtle">
                        <ImageOff aria-hidden className="size-8" />
                        No picture
                    </div>
                )}
                <Button size="icon" variant="secondary" onClick={onClose} className="absolute right-3 top-3" aria-label="Close panel">
                    <X aria-hidden className="size-4" />
                </Button>
            </div>
            <div className="min-h-0 flex-1 space-y-4 overflow-y-auto p-4">
                <div>
                    <div className="mb-1 flex flex-wrap items-center gap-1.5">
                        {item.salesDeactivated ? <Badge tone="muted">Not for sale</Badge> : <StockBadge item={item} />}
                        <span className="text-caption text-fg-subtle">{categoryLabel}</span>
                    </div>
                    <h2 className="text-lg font-semibold leading-snug text-fg">{item.name}</h2>
                </div>

                {item.salesDeactivated && (
                    <div className="rounded-md border border-warning bg-warning-soft p-3 text-sm text-fg">
                        <p className="font-semibold">Hidden from POS and mobile checkout</p>
                        <p className="mt-1 text-caption text-fg-muted">Turn on “Available for sale” in the item form to sell it again.</p>
                        <Button size="sm" variant="ok" className="mt-2" onClick={onEdit}>
                            Make available for sale
                        </Button>
                    </div>
                )}

                <div className="grid gap-2">
                    <Field label="SKU" value={item.sku} onCopy={() => copy('SKU', item.sku)} />
                    <Field label="Barcode" value={item.barcode?.trim() ?? ''} onCopy={() => copy('Barcode', item.barcode ?? '')} />
                </div>

                <div className="grid grid-cols-3 gap-2">
                    {[
                        ['Price', `${CURRENCY} ${money(item.retailPrice)}`],
                        ['Cost', `${CURRENCY} ${money(item.costPrice)}`],
                        ['Reorder at', String(Number(item.reorderPoint) || 0)],
                    ].map(([l, v]) => (
                        <div key={l} className="rounded-md border border-border px-3 py-2">
                            <p className="text-caption text-fg-subtle">{l}</p>
                            <p className="mt-0.5 font-mono text-sm font-semibold tabular-nums text-fg">{v}</p>
                        </div>
                    ))}
                </div>

                <div>
                    <div className="mb-2 flex items-center justify-between">
                        <p className="text-caption font-semibold text-fg-muted">{multiLocation ? 'Stock by location' : 'Stock'}</p>
                        {hasFeature('multiStore') && (
                            <button type="button" onClick={() => navigate('/multi-store')} className="text-caption font-semibold text-brand hover:underline">
                                Manage stores
                            </button>
                        )}
                    </div>
                    <ul className="divide-y divide-border rounded-md border border-border">
                        {warehouses.map((wh) => (
                            <li key={wh.id} className="flex items-center justify-between px-3 py-2 text-sm">
                                <span className="truncate text-fg">{wh.name}</span>
                                <span className={`font-mono font-semibold tabular-nums ${isOut(item) ? 'text-danger' : 'text-fg'}`}>
                                    {item.warehouseStock?.[wh.id] ?? 0}
                                </span>
                            </li>
                        ))}
                        {Number(item.reserved) > 0 && (
                            <li className="flex items-center justify-between px-3 py-2 text-caption text-fg-muted">
                                <span>Reserved for orders</span>
                                <span className="font-mono tabular-nums">{Number(item.reserved)}</span>
                            </li>
                        )}
                    </ul>
                </div>
            </div>
            <div className="grid shrink-0 grid-cols-2 gap-2 border-t border-border p-3">
                <Button variant="secondary" onClick={onAdjust}>
                    <SlidersHorizontal aria-hidden className="size-4" />
                    Adjust stock
                </Button>
                <Button variant="secondary" onClick={onEdit}>
                    <Pencil aria-hidden className="size-4" />
                    Edit item
                </Button>
                {multiLocation && (
                    <Button variant="secondary" onClick={onTransfer}>
                        <ArrowLeftRight aria-hidden className="size-4" />
                        Transfer
                    </Button>
                )}
                <Button variant="ghost" onClick={onHistory}>
                    <History aria-hidden className="size-4" />
                    History
                </Button>
                {!pending && (
                    <Button variant="ghost" className="text-danger hover:text-danger" onClick={onDelete} disabled={deleting} aria-label="Delete item">
                        <Trash2 aria-hidden className="size-4" />
                        Delete
                    </Button>
                )}
            </div>
        </aside>
    );
}
