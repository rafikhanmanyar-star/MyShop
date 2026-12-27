/**
 * CB-1: branch attribution of a correction COGS adjustment (migration 094; owner decisions D1–D4, 2026-09-27).
 *
 * A cogs_adjustments row re-costs units of one or more batches that were already consumed when the correction
 * posts (bill reversal or edit: the bill's own batches; return reversal: the return's RET- batch). Each batch is
 * attributed on its own evidence, never pooled with another batch (D1):
 *   - its consumed units are known with the unit cost difference each group was re-costed at (the segments:
 *     replaced from batch X at cost c, or carried to the corrected bill at cost c);
 *   - its consumers are the sale lines recorded in sale_batch_allocations for that batch, of sales that are not
 *     reversed (a reversed sale put its units back, so they are no longer consumed);
 *   - when every consumed unit of the batch has the same cost difference d, the units are interchangeable and the
 *     attribution is exact: a sale line that consumed q units gets q × d, to its sale's branch;
 *   - when the batch's units were re-costed at different differences, which sale's units took which cost is not
 *     recorded, so the batch's whole amount is unallocated, with the differences in the reason. No proportion,
 *     revenue split or consumption order is assumed;
 *   - units consumed with no recorded sale line (sales from before 092, write-offs, units another correction took
 *     as replacements) get a row with branch_id NULL, basis 'unallocated' and the reason;
 *   - a sale with no branch keeps its sale-line row, with branch_id NULL (in the all-branches view, in no branch);
 *   - when the recorded sale lines of a batch exceed its consumed units (a stock record changed by hand), the
 *     batch's split cannot be trusted and its whole amount is unallocated, with the reason.
 * Rows are rounded to 2 decimals and the rounding difference (at most a cent per row) is put on the largest row,
 * so Σ rows = the posted adjustment. If the evidence does not add up to the posted amount, nothing is attributed.
 * Reports then read: branch B = Σ rows with branch_id = B; not attributed = adjustment − Σ rows with a branch.
 */
import { num, round2 } from './types.js';

/** A group of a batch's consumed units re-costed at one unit cost difference (new unit cost − old). */
export interface CostSegment {
  units: number;
  unitDelta: number;
  /** What the units were re-costed with, for the audit reason (e.g. "replaced from batch B-2 at 120"). */
  source: string;
}

export interface AdjustmentSource {
  /** Batches whose consumed units the adjustment re-costs: the units consumed from each (before posting), by cost difference. */
  batches: { batchId: string; consumed: number; segments: CostSegment[] }[];
}

const q3 = (n: number) => Math.round(n * 1000) / 1000;
const d6 = (n: number) => Math.round(n * 1e6) / 1e6;
const money = (n: number) => `${n >= 0 ? '+' : '−'}${Math.abs(n).toFixed(2)}`;

export const REASON_NO_SALE_LINE =
  'Units consumed without a recorded sale line (sold before batch recording, written off, or taken by another correction).';
export const REASON_OVER_RECORDED =
  'The recorded sale lines of this batch exceed the units consumed (the stock record was changed), so the split cannot be trusted.';
export const REASON_NO_BRANCH = 'The sale has no branch.';
export const REASON_MIXED_PREFIX = 'The consumed units of this batch were re-costed at different amounts per unit';
export const REASON_EVIDENCE_MISMATCH =
  'The re-costed units recorded for this correction do not add up to the posted adjustment, so it is not attributed.';

type Row = {
  branchId: string | null;
  saleItemId: string | null;
  batchId: string | null;
  unitDelta: number | null;
  qty: number;
  exact: number;
  basis: 'sale_line' | 'unallocated';
  reason: string | null;
};

async function batchRows(tx: any, tenantId: string, b: AdjustmentSource['batches'][number]): Promise<Row[]> {
  const consumed = q3(Math.max(0, b.consumed));
  const segs = b.segments.filter((s) => s.units > 0.0005);
  const exact = segs.reduce((a, s) => a + s.units * s.unitDelta, 0);
  if (Math.abs(exact) < 0.000001) return [];
  const un = (qty: number, amount: number, reason: string, unitDelta: number | null = null): Row =>
    ({ branchId: null, saleItemId: null, batchId: b.batchId, unitDelta, qty, exact: amount, basis: 'unallocated', reason });

  const segUnits = q3(segs.reduce((a, s) => a + s.units, 0));
  if (Math.abs(segUnits - consumed) > 0.0005) return [un(consumed, exact, REASON_EVIDENCE_MISMATCH)];
  const deltas = [...new Set(segs.map((s) => d6(s.unitDelta)))];
  if (deltas.length > 1) {
    const parts = segs.map((s) => `${q3(s.units)} ${s.source}, ${money(s.unitDelta)} each`).join('; ');
    return [un(consumed, exact, `${REASON_MIXED_PREFIX} (${parts}); which sale's units took which cost is not recorded.`)];
  }
  const d = deltas[0];
  const lines: { saleItemId: string; branchId: string | null; qty: number }[] = (await tx.query(
    `SELECT a.sale_item_id, s.branch_id, SUM(a.quantity) AS qty
     FROM sale_batch_allocations a
     JOIN shop_sale_items si ON si.id = a.sale_item_id AND si.tenant_id = a.tenant_id
     JOIN shop_sales s ON s.id = si.sale_id AND s.tenant_id = si.tenant_id
     WHERE a.tenant_id = $1 AND a.batch_id = $2
       AND s.correction_status IS NULL AND s.reverses_id IS NULL AND si.reverses_id IS NULL
     GROUP BY a.sale_item_id, s.branch_id
     ORDER BY a.sale_item_id`,
    [tenantId, b.batchId]
  )).map((r: any) => ({ saleItemId: r.sale_item_id, branchId: r.branch_id ?? null, qty: q3(num(r.qty)) }));
  const recorded = q3(lines.reduce((a, l) => a + l.qty, 0));
  if (recorded > consumed + 0.0005) return [un(consumed, exact, REASON_OVER_RECORDED, d)];
  const rows: Row[] = lines.map((l) => ({
    branchId: l.branchId, saleItemId: l.saleItemId, batchId: b.batchId, unitDelta: d, qty: l.qty, exact: l.qty * d,
    basis: 'sale_line', reason: l.branchId ? null : REASON_NO_BRANCH,
  }));
  const rest = q3(consumed - recorded);
  if (rest > 0.0005) rows.push(un(rest, rest * d, REASON_NO_SALE_LINE, d));
  return rows;
}

export async function attributeAdjustment(
  tx: any,
  tenantId: string,
  adjustment: { id: string; amount: number },
  source: AdjustmentSource
): Promise<void> {
  const amount = round2(adjustment.amount);
  let rows: Row[] = [];
  for (const b of source.batches) rows.push(...(await batchRows(tx, tenantId, b)));
  // Each batch's posted amount was rounded to the cent, so evidence and posting may differ by at most a cent a batch.
  const exactTotal = rows.reduce((a, r) => a + r.exact, 0);
  if (!rows.length || Math.abs(exactTotal - amount) > 0.01 * Math.max(1, source.batches.length) + 0.000001) {
    const qty = q3(source.batches.reduce((a, b) => a + Math.max(0, b.consumed), 0));
    rows = [{ branchId: null, saleItemId: null, batchId: null, unitDelta: null, qty, exact: amount, basis: 'unallocated', reason: rows.length ? REASON_EVIDENCE_MISMATCH : REASON_NO_SALE_LINE }];
  }
  // Round each row; the rounding difference goes to the largest row (ties: the first), so Σ = amount exactly.
  const rounded = rows.map((r) => round2(r.exact));
  const diff = round2(amount - rounded.reduce((a, b) => a + b, 0));
  if (Math.abs(diff) >= 0.005) {
    let k = 0;
    for (let i = 1; i < rows.length; i++) if (Math.abs(rows[i].exact) > Math.abs(rows[k].exact)) k = i;
    rounded[k] = round2(rounded[k] + diff);
  }
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    await tx.query(
      `INSERT INTO cogs_adjustment_allocations (tenant_id, adjustment_id, branch_id, sale_item_id, batch_id, unit_cost_difference, quantity, amount, basis, reason)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
      [tenantId, adjustment.id, r.branchId, r.saleItemId, r.batchId, r.unitDelta, r.qty, rounded[i], r.basis, r.reason]
    );
  }
}
