/**
 * Incomplete items — pure rules (moved unchanged from IncompleteProductsTab): missing catalog fields
 * (picture, barcode, name, SKU, unit), weak pricing (price at or below cost, or margin under 5 %), and
 * items switched off for sale. View-only; nothing here changes an item.
 */
import type { InventoryItem } from '../../../../types/inventory';

export type SortKey = 'sku' | 'name' | 'barcode' | 'category' | 'unit' | 'retailPrice' | 'reorderPoint' | 'onHand' | 'missing';
export type SalesStatusFilter = 'active' | 'all' | 'deactivated_only';
export type SummaryIssueFilter = 'all' | 'image' | 'barcode' | 'name' | 'sku' | 'unit' | 'weak_pricing' | 'deactivated';

export function missingLabels(item: InventoryItem): string[] {
    const m: string[] = [];
    if (!item.imageUrl?.trim()) m.push('Image');
    if (!item.barcode?.trim()) m.push('Barcode');
    if (!item.name?.trim()) m.push('Name');
    if (!item.sku?.trim()) m.push('SKU');
    if (!item.unit?.trim()) m.push('Unit');
    return m;
}

export function grossMarginPercentOnRetail(retail: number, cost: number): number {
    if (retail <= 0) return 0;
    return ((retail - cost) / retail) * 100;
}

export function pricingIssueLabels(item: InventoryItem): string[] {
    const retail = item.retailPrice;
    const cost = item.costPrice;
    if (!Number.isFinite(retail) || !Number.isFinite(cost)) return [];
    if (retail < 0 || cost < 0) return [];
    if (retail === 0 && cost === 0) return [];

    if (retail <= cost) {
        return ['Retail ≤ cost'];
    }
    if (retail > 0) {
        const marginPct = grossMarginPercentOnRetail(retail, cost);
        if (marginPct < 5) {
            return ['Margin < 5%'];
        }
    }
    return [];
}

export function allIssueLabels(item: InventoryItem): string[] {
    return [...missingLabels(item), ...pricingIssueLabels(item)];
}

export function rowIssueLabels(item: InventoryItem): string[] {
    const base = allIssueLabels(item);
    if (item.salesDeactivated) {
        return ['Sales off', ...base];
    }
    return base;
}

export function isPricingIssueLabel(label: string): boolean {
    return label === 'Retail ≤ cost' || label === 'Margin < 5%';
}

/** Dedupe display pills: multiple pricing labels → one PRICING */
export function displayIssueKeys(labels: string[]): string[] {
    const out: string[] = [];
    let hasPricing = false;
    for (const l of labels) {
        if (isPricingIssueLabel(l)) {
            hasPricing = true;
            continue;
        }
        if (!out.includes(l)) out.push(l);
    }
    if (hasPricing) out.push('Margin < 5%');
    return out;
}

export function isIncompleteServerProduct(item: InventoryItem): boolean {
    if (item.id.startsWith('pending-')) return false;
    return allIssueLabels(item).length > 0;
}


export function matchesSummaryFilter(item: InventoryItem, filter: SummaryIssueFilter): boolean {
    if (filter === 'all') return true;
    if (filter === 'weak_pricing') return pricingIssueLabels(item).length > 0;
    if (filter === 'deactivated') return false;
    const labelByFilter: Record<Exclude<SummaryIssueFilter, 'all' | 'weak_pricing' | 'deactivated'>, string> = {
        image: 'Image',
        barcode: 'Barcode',
        name: 'Name',
        sku: 'SKU',
        unit: 'Unit',
    };
    return missingLabels(item).includes(labelByFilter[filter]);
}

export function issueStats(incomplete: InventoryItem[], deactivatedCount: number) {
    const s = { totalSkus: incomplete.length, image: 0, barcode: 0, name: 0, sku: 0, unit: 0, weak_pricing: 0, deactivated: deactivatedCount };
    for (const item of incomplete) {
        const field = missingLabels(item);
        if (field.includes('Image')) s.image += 1;
        if (field.includes('Barcode')) s.barcode += 1;
        if (field.includes('Name')) s.name += 1;
        if (field.includes('SKU')) s.sku += 1;
        if (field.includes('Unit')) s.unit += 1;
        if (pricingIssueLabels(item).length) s.weak_pricing += 1;
    }
    return s;
}

/** Plain words for the issue badges. */
export function issueBadge(label: string): { text: string; tone: 'bad' | 'warn' | 'info' | 'muted' } {
    if (label === 'Sales off') return { text: 'Not for sale', tone: 'bad' };
    if (isPricingIssueLabel(label)) return { text: 'Pricing', tone: 'warn' };
    switch (label) {
        case 'Image':
            return { text: 'No picture', tone: 'info' };
        case 'Barcode':
            return { text: 'No barcode', tone: 'warn' };
        case 'Name':
            return { text: 'No name', tone: 'bad' };
        case 'SKU':
            return { text: 'No SKU', tone: 'bad' };
        case 'Unit':
            return { text: 'No unit', tone: 'muted' };
        default:
            return { text: label, tone: 'warn' };
    }
}

export const marginTone = (marginPct: number, retail: number, cost: number): 'muted' | 'bad' | 'ok' | 'warn' =>
    retail <= 0 ? 'muted' : retail <= cost || marginPct < 5 ? 'bad' : marginPct >= 25 ? 'ok' : 'warn';

export function compareIncomplete(a: InventoryItem, b: InventoryItem, key: SortKey, dirAsc: boolean, catOf: (i: InventoryItem) => string): number {
    const dir = dirAsc ? 1 : -1;
    const num = (x: number, y: number) => (x === y ? 0 : x < y ? -dir : dir);
    const str = (x: string, y: string) => x.localeCompare(y, undefined, { sensitivity: 'base' }) * dir;
    switch (key) {
        case 'sku':
            return str(a.sku, b.sku);
        case 'name':
            return str(a.name, b.name);
        case 'barcode':
            return str(a.barcode || '', b.barcode || '');
        case 'category':
            return str(catOf(a), catOf(b));
        case 'unit':
            return str(a.unit || '', b.unit || '');
        case 'retailPrice':
            return num(a.retailPrice, b.retailPrice);
        case 'reorderPoint':
            return num(a.reorderPoint, b.reorderPoint);
        case 'onHand':
            return num(a.onHand, b.onHand);
        case 'missing':
            return str(rowIssueLabels(a).join(', '), rowIssueLabels(b).join(', '));
        default:
            return 0;
    }
}
