/**
 * Stock master filtering, counting and sorting (pure; unit-tested). Filters are view-only: nothing here
 * changes stock. "Low" = in stock but at or below the reorder point; "Out" = nothing on hand.
 */
import { matchesCategory } from '../../../categories/categoryTree';
import type { InventoryItem } from '../../../../types/inventory';

export type StockFilter = 'all' | 'low' | 'out' | 'nopic' | 'expiring' | 'sales_off';
export type StockSortKey = 'name' | 'barcode' | 'cost' | 'price' | 'onHand' | 'reorder';

export const onHandOf = (i: InventoryItem) => Number(i.onHand) || 0;
export const isOut = (i: InventoryItem) => onHandOf(i) <= 0;
export const isLow = (i: InventoryItem) => {
    const rp = Number(i.reorderPoint) || 0;
    return !isOut(i) && rp > 0 && onHandOf(i) <= rp;
};
export const hasPicture = (i: InventoryItem) => Boolean(i.imageUrl && String(i.imageUrl).trim());

export function isExpiringWithinDays(item: InventoryItem, days: number, now = new Date()): boolean {
    if (!item.nearestExpiry) return false;
    const d = new Date(item.nearestExpiry + 'T12:00:00');
    if (Number.isNaN(d.getTime())) return false;
    const today = new Date(now);
    today.setHours(0, 0, 0, 0);
    const until = new Date(today);
    until.setDate(until.getDate() + days);
    return d >= today && d <= until;
}

export function matchesFilter(item: InventoryItem, f: StockFilter): boolean {
    switch (f) {
        case 'low':
            return isLow(item);
        case 'out':
            return isOut(item);
        case 'nopic':
            return !hasPicture(item);
        case 'expiring':
            return isExpiringWithinDays(item, 30);
        case 'sales_off':
            return item.salesDeactivated === true;
        default:
            return true;
    }
}

export function matchesSearch(item: InventoryItem, q: string): boolean {
    const t = q.trim().toLowerCase();
    if (!t) return true;
    return (
        item.name.toLowerCase().includes(t) ||
        item.sku.toLowerCase().includes(t) ||
        Boolean(item.barcode && item.barcode.toLowerCase().includes(t))
    );
}

/** Chip counts follow the search and category, so each chip says how many rows it would show. */
export function filterCounts(items: InventoryItem[]): Record<StockFilter, number> {
    const c: Record<StockFilter, number> = { all: 0, low: 0, out: 0, nopic: 0, expiring: 0, sales_off: 0 };
    for (const i of items) {
        c.all++;
        if (isLow(i)) c.low++;
        if (isOut(i)) c.out++;
        if (!hasPicture(i)) c.nopic++;
        if (isExpiringWithinDays(i, 30)) c.expiring++;
        if (i.salesDeactivated === true) c.sales_off++;
    }
    return c;
}

export function scopeItems(items: InventoryItem[], q: string, categoryId: string): InventoryItem[] {
    return items.filter((i) => matchesSearch(i, q) && matchesCategory(i, categoryId));
}

export function compareRows(a: InventoryItem, b: InventoryItem, key: StockSortKey, dir: 'asc' | 'desc'): number {
    const m = dir === 'asc' ? 1 : -1;
    const num = (x: unknown) => Number(x) || 0;
    switch (key) {
        case 'name': {
            const c = a.name.localeCompare(b.name, undefined, { sensitivity: 'base' });
            return m * (c !== 0 ? c : a.sku.localeCompare(b.sku, undefined, { sensitivity: 'base' }));
        }
        case 'barcode': {
            const as = a.barcode?.trim() ?? '';
            const bs = b.barcode?.trim() ?? '';
            if (!as && !bs) return 0;
            if (!as) return 1;
            if (!bs) return -1;
            return m * as.localeCompare(bs, undefined, { numeric: true, sensitivity: 'base' });
        }
        case 'cost':
            return m * (num(a.costPrice) - num(b.costPrice));
        case 'price':
            return m * (num(a.retailPrice) - num(b.retailPrice));
        case 'onHand':
            return m * (onHandOf(a) - onHandOf(b));
        case 'reorder':
            return m * (num(a.reorderPoint) - num(b.reorderPoint));
        default:
            return 0;
    }
}

export type StockTone = 'ok' | 'warn' | 'bad';
export const stockTone = (i: InventoryItem): StockTone => (isOut(i) ? 'bad' : isLow(i) ? 'warn' : 'ok');
