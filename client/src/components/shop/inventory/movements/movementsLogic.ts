/**
 * Stock movements — pure helpers (running before/after per item and location, type filter, CSV).
 * Moved out of StockMovements.tsx unchanged apart from the type filter gaining Adjustments and Returns.
 */
import type { StockMovement } from '../../../../types/inventory';

export type LedgerTab = 'all' | 'sales' | 'purchases' | 'adjustments' | 'returns' | 'mobile' | 'pickup' | 'inspected';

export function movementAffectsOnHand(type: string): boolean {
    const t = (type || '').toLowerCase();
    return t !== 'reserve' && t !== 'releasereserve';
}

export function buildBeforeAfterByMovementId(
    movements: StockMovement[],
    items: { id: string; warehouseStock: Record<string, number> }[]
): Map<string, { before: number; after: number }> {
    const stockFor = (itemId: string, warehouseId: string) => {
        const it = items.find((i) => i.id === itemId);
        return it?.warehouseStock?.[warehouseId] ?? 0;
    };

    const byKey = new Map<string, StockMovement[]>();
    for (const m of movements) {
        if (!movementAffectsOnHand(m.type)) continue;
        const k = `${m.itemId}\x00${m.warehouseId}`;
        if (!byKey.has(k)) byKey.set(k, []);
        byKey.get(k)!.push(m);
    }

    const out = new Map<string, { before: number; after: number }>();
    for (const [, list] of byKey) {
        const sorted = [...list].sort(
            (a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime()
        );
        if (sorted.length === 0) continue;
        const { itemId, warehouseId } = sorted[0];
        const snapshot = sorted[0].warehouseOnHand;
        if (snapshot === null || (snapshot !== undefined && !Number.isFinite(snapshot))) continue;
        // Native Cloud still supplies its balances through the catalog.
        let running = snapshot ?? stockFor(itemId, warehouseId);
        for (const m of sorted) {
            const after = running;
            const before = snapshot === undefined ? after - m.quantity : Number((after - m.quantity).toFixed(4));
            out.set(m.id, { before, after });
            running = before;
        }
    }
    return out;
}

export function matchesLedgerTab(m: StockMovement, tab: LedgerTab): boolean {
    switch (tab) {
        case 'sales':
            return m.type === 'Sale';
        case 'purchases':
            return m.type === 'Purchase';
        case 'adjustments':
            return m.type === 'Adjustment' || m.type === 'Damage' || m.type === 'Shrinkage';
        case 'returns':
            return m.type === 'Return'||m.type==='Hybrid return';
        case 'pickup':return m.type==='Hybrid pickup';
        case 'inspected':return m.type==='Hybrid return';
        case 'mobile':
            return m.type === 'MobileSale';
        default:
            return true;
    }
}

export function escapeCsvCell(v: string): string {
    if (/[",\n\r]/.test(v)) return `"${v.replace(/"/g, '""')}"`;
    return v;
}

export function formatRefDisplay(ref: string): string {
    if (!ref || ref === 'N/A') return '—';
    const trimmed = ref.trim();
    if (trimmed.startsWith('#')) return trimmed;
    return `#${trimmed}`;
}

/** "MobileSale" → "Mobile sale". */
export function typeLabel(type: string): string {
    const s = (type || 'Event').replace(/([a-z])([A-Z])/g, '$1 $2');
    return s.charAt(0).toUpperCase() + s.slice(1).toLowerCase();
}

export type MoveTone = 'bad' | 'ok' | 'info' | 'warn' | 'muted' | 'brand';
export function typeTone(type: string): MoveTone {
    switch (type) {
        case 'Sale':
            return 'bad';
        case 'Purchase':
        case 'Return':
            return 'ok';
        case 'MobileSale':
            return 'brand';
        case 'Transfer':
            return 'info';
        case 'Adjustment':
        case 'Damage':
        case 'Shrinkage':
            return 'warn';
        default:
            return 'muted';
    }
}

export function balancesFor(m: StockMovement, map: Map<string, { before: number; after: number }>): { before: number; after: number } | null {
    const bal = map.get(m.id);
    if (m.warehouseOnHand !== undefined) return bal ?? null;
    if (bal) return { before: Math.round(bal.before), after: Math.round(bal.after) };
    if (movementAffectsOnHand(m.type) && (m.beforeQty !== 0 || m.afterQty !== 0)) {
        return { before: Math.round(m.beforeQty), after: Math.round(m.afterQty) };
    }
    return null;
}
