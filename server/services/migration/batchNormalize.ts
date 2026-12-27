/**
 * Stale-batch normalization (1.2.10). In the real shop the stock count (`shop_inventory.quantity_on_hand`) is the official quantity that the
 * reports and the books use, while the batch rows had drifted (a legacy sale path reduced the stock count but never the batches). The migration
 * therefore NEVER changes the stock count, the cost basis or the reported inventory value to suit the batches: the batches are rebuilt to the count.
 *
 *   batches add up to MORE than the stock   the excess is legacy consumption: take it off the batches in the order the application sells them
 *                                           (earliest expiry first, no expiry last, then the earliest created), until the total equals the stock
 *   stock is 0                              no positive stale batch quantity survives
 *   stock is NEGATIVE                       the negative position is preserved as it is (no negative batch is ever invented); stale positive batches go to 0
 *   batches add up to LESS than the stock   one clearly identified migration batch (MIG-NORM-n) is added for the difference, at the stock line's cost basis
 *
 * Pure and exact (scaled integers); the preview shows every figure and the owner must acknowledge the rebuild.
 */
import { fmt, mul, parseDec, sumDec, sumWide, type Dec, type Wide } from './decimal.js';
import { canonDec, type PkgBatch } from './packageFormat.js';

export type NormalizationKind = 'trim' | 'zero' | 'negative' | 'shortfall';

export interface BatchNormalization {
  kind: NormalizationKind;
  /** The authoritative stock count of the line (kept exactly). */
  stock: Dec;
  /** What the source batches add up to. */
  originalQty: Dec;
  /** Excess (+) or shortfall (−) of the source batches against the quantity they should hold: original − max(stock, 0). For stock 0 or negative the whole stale quantity is excess. */
  difference: Dec;
  /** What the batches add up to after the rebuild (never negative). */
  normalizedQty: Dec;
  batchesAffected: number;
  originalValue: Wide;
  normalizedValue: Wide;
  affected: { batchNo: string; before: string; after: string }[];
}

const d = (v: unknown): Dec => parseDec(v) ?? 0n;
export const batchValue = (b: PkgBatch): Wide => mul(d(b.remaining), d(b.cost));

/** The order the application sells batches in (services/inventoryBatchService.ts: expiry_date ASC NULLS LAST, created_at ASC), ties by position. */
export function fefoOrder(batches: PkgBatch[]): number[] {
  return batches
    .map((b, i) => ({ b, i }))
    .sort((x, y) => {
      const ex = x.b.expiry ?? '￿';
      const ey = y.b.expiry ?? '￿';
      if (ex !== ey) return ex < ey ? -1 : 1;
      const cx = x.b.createdAt ?? '￿';
      const cy = y.b.createdAt ?? '￿';
      if (cx !== cy) return cx < cy ? -1 : 1;
      return x.i - y.i;
    })
    .map((x) => x.i);
}

export function normalizeBatches(stock: Dec, unitCost: Dec, batches: PkgBatch[], lineNo: number, who: { sku: string; warehouse: string }): { batches: PkgBatch[]; norm: BatchNormalization | null } {
  const originalQty = sumDec(batches.map((b) => d(b.remaining)));
  const originalValue = sumWide(batches.map(batchValue));
  if (stock > 0n && originalQty === stock) return { batches, norm: null };
  if (stock <= 0n && originalQty === 0n) return { batches, norm: null };

  const mk = (kind: NormalizationKind, out: PkgBatch[], affected: BatchNormalization['affected']): { batches: PkgBatch[]; norm: BatchNormalization } => ({
    batches: out,
    norm: {
      kind, stock, originalQty, difference: originalQty - (stock > 0n ? stock : 0n), normalizedQty: sumDec(out.map((b) => d(b.remaining))), batchesAffected: affected.length,
      originalValue, normalizedValue: sumWide(out.map(batchValue)), affected,
    },
  });

  if (stock <= 0n) {
    return mk(stock < 0n ? 'negative' : 'zero', [], batches.map((b) => ({ batchNo: b.batchNo, before: canonDec(d(b.remaining)), after: '0' })));
  }
  if (originalQty > stock) {
    let excess = originalQty - stock;
    const out = batches.map((b) => ({ ...b }));
    const affected: BatchNormalization['affected'] = [];
    for (const i of fefoOrder(batches)) {
      if (excess <= 0n) break;
      const rem = d(out[i].remaining);
      const take = rem < excess ? rem : excess;
      if (take <= 0n) continue;
      out[i].remaining = fmt(rem - take, 4);
      excess -= take;
      affected.push({ batchNo: out[i].batchNo, before: canonDec(rem), after: canonDec(rem - take) });
    }
    return mk('trim', out.filter((b) => d(b.remaining) > 0n), affected);
  }
  // shortfall: one identified migration batch for the difference only
  const gap = stock - originalQty;
  const extra: PkgBatch = {
    sku: who.sku, warehouse: who.warehouse, batchNo: `MIG-NORM-${lineNo}`, expiry: null,
    received: canonDec(gap), remaining: canonDec(gap), cost: canonDec(unitCost), createdAt: null, synthetic: true,
  };
  return mk('shortfall', [...batches, extra], [{ batchNo: extra.batchNo, before: '0', after: canonDec(gap) }]);
}
