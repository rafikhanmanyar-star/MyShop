/**
 * Line-level stock work for a purchase-bill reversal or edit (plan §R.2). Every quantity is taken from the
 * current batches; nothing about intervening sales or receipts is changed.
 */
import { AdapterContext, CorrectionBlocked, round2 } from '../types.js';
import {
  BillLineStock,
  changeOnHand,
  fmtQty,
  insertMovement,
  planReplacement,
  takeFromBatch,
} from '../stock.js';
import { AdjustmentSource, attributeAdjustment, CostSegment } from '../cogsAttribution.js';

export interface LineOutcome {
  line: BillLineStock;
  /** Units already sold that the corrected bill takes over (edit only). */
  carried: number;
  replaced: { batchId: string; batchNo: string; qty: number; unitCost: number }[];
  /** Cost of goods sold correction for the units replaced from other stock (positive = more COGS). */
  cogsDelta: number;
  /** Cost of goods sold correction for the units carried over to the corrected bill at its cost (edit only). */
  carryCogs: number;
  /** CB-1: the consumed units of this line's batch, grouped by the unit cost difference each group was re-costed at. */
  segments: CostSegment[];
  onHandBefore: number;
  onHandAfter: number;
}

/**
 * Take one original bill line out of stock: what is still in its own batch goes back; units already sold
 * are either carried over to the corrected bill (edit, up to `carry`) or taken from other batches with a
 * reliable cost. Refuses (CorrectionBlocked) instead of letting stock go negative.
 */
export async function removeBillLine(
  ctx: AdapterContext,
  line: BillLineStock,
  opts: { mirrorBillId: string; billNumber: string; rvNumber: string; carry: number; billBatchIds: string[]; editing?: boolean }
): Promise<LineOutcome> {
  const { tx, tenantId } = ctx;
  const carried = Math.min(line.consumed, Math.max(0, opts.carry));
  const toReplace = Math.max(0, Math.round((line.consumed - carried) * 1000) / 1000);
  let replaced;
  try {
    replaced = await planReplacement(tx, tenantId, line, toReplace, opts.billBatchIds, opts.billNumber);
  } catch (e) {
    if (e instanceof CorrectionBlocked && e.blocking[0]?.code === 'CONSUMED_NOT_COVERED') {
      const edit = opts.carry > 0 || opts.editing;
      const tail = edit
        ? `The corrected bill must keep at least ${fmtQty(line.consumed)} units of ${line.productName}, the number already sold or written off.`
        : `It can still be edited, as long as the corrected bill keeps at least ${fmtQty(line.consumed)} units of ${line.productName}.`;
      throw new CorrectionBlocked({ code: 'CONSUMED_NOT_COVERED', text: `${e.blocking[0].text.replace(' This bill cannot be reversed.', edit ? '' : ' This bill cannot be reversed.')} ${tail}` });
    }
    throw e;
  }

  await takeFromBatch(tx, tenantId, line.batchId, line.remaining);
  if (line.remaining > 0) {
    await insertMovement(tx, tenantId, {
      productId: line.productId,
      warehouseId: line.warehouseId,
      type: 'PurchaseReversal',
      qty: -line.remaining,
      unitCost: line.unitCost,
      referenceId: opts.mirrorBillId,
      userId: ctx.actor.id,
      reason: `${opts.rvNumber}: reversal of bill ${opts.billNumber}`,
    });
  }
  let replacedValue = 0;
  for (const r of replaced) {
    await takeFromBatch(tx, tenantId, r.batchId, r.qty);
    replacedValue += r.qty * r.unitCost;
    await insertMovement(tx, tenantId, {
      productId: line.productId,
      warehouseId: line.warehouseId,
      type: 'PurchaseReversal',
      qty: -r.qty,
      unitCost: r.unitCost,
      referenceId: opts.mirrorBillId,
      userId: ctx.actor.id,
      reason: `${opts.rvNumber}: replaces ${fmtQty(r.qty)} units of bill ${opts.billNumber} already sold (batch ${r.batchNo})`,
    });
  }
  const removed = line.remaining + toReplace;
  const oh = await changeOnHand(tx, tenantId, line.productId, line.warehouseId, -removed, line.productName);
  const cogsDelta = round2(replacedValue - toReplace * line.unitCost);
  const segments: CostSegment[] = replaced.map((r) => ({ units: r.qty, unitDelta: r.unitCost - line.unitCost, source: `replaced from batch ${r.batchNo} at ${round2(r.unitCost)}` }));
  return { line, carried, replaced, cogsDelta, carryCogs: 0, segments, onHandBefore: oh.before, onHandAfter: oh.after };
}

/**
 * The corrected bill received its lines in full; units already sold that it takes over leave its new batch
 * straight away (they were sold before). Returns the COGS change: carried × (new cost − old cost).
 */
export async function applyCarry(
  ctx: AdapterContext,
  out: LineOutcome,
  target: { batchId: string; unitCost: number; billId: string; billNumber: string; oldBillNumber: string }
): Promise<number> {
  if (out.carried <= 0) return 0;
  const { tx, tenantId } = ctx;
  await takeFromBatch(tx, tenantId, target.batchId, out.carried);
  await changeOnHand(tx, tenantId, out.line.productId, out.line.warehouseId, -out.carried, out.line.productName);
  await insertMovement(tx, tenantId, {
    productId: out.line.productId,
    warehouseId: out.line.warehouseId,
    type: 'PurchaseCorrection',
    qty: -out.carried,
    unitCost: target.unitCost,
    referenceId: target.billId,
    userId: ctx.actor.id,
    reason: `${target.billNumber}: ${fmtQty(out.carried)} units already sold carried over from bill ${target.oldBillNumber}`,
  });
  return round2(out.carried * (target.unitCost - out.line.unitCost));
}

/**
 * One cogs_adjustments row per product and warehouse for the COGS lines of the reversal journal, so the
 * sale-line profit reports (which read each sale's cost at the time of sale) agree with the GL. The sales
 * themselves are never changed.
 */
export async function recordCogsAdjustments(
  ctx: AdapterContext,
  outcomes: LineOutcome[],
  refs: { billId: string; mirrorId: string; journalId: string }
): Promise<void> {
  const byKey = new Map<string, { productId: string; warehouseId: string; qty: number; amount: number; batches: AdjustmentSource['batches'] }>();
  for (const o of outcomes) {
    const qty = o.carried + o.replaced.reduce((s, r) => s + r.qty, 0);
    const amount = o.cogsDelta + o.carryCogs;
    const k = `${o.line.productId}|${o.line.warehouseId}`;
    const cur = byKey.get(k) ?? { productId: o.line.productId, warehouseId: o.line.warehouseId, qty: 0, amount: 0, batches: [] };
    cur.qty += qty;
    cur.amount += amount;
    cur.batches.push({ batchId: o.line.batchId, consumed: o.line.consumed, segments: o.segments });
    byKey.set(k, cur);
  }
  for (const a of byKey.values()) {
    const amount = round2(a.amount);
    if (Math.abs(amount) < 0.005) continue;
    const row = await ctx.tx.query(
      `INSERT INTO cogs_adjustments (tenant_id, product_id, warehouse_id, quantity, amount, source_entity, source_id, reversal_id,
         journal_entry_id, correction_request_id, posted_at)
       VALUES ($1, $2, $3, $4, $5, 'purchase_bill', $6, $7, $8, $9, clock_timestamp()) RETURNING id`,
      [ctx.tenantId, a.productId, a.warehouseId, Math.round(a.qty * 1000) / 1000, amount, refs.billId, refs.mirrorId, refs.journalId, ctx.requestId ?? null]
    );
    // CB-1: each batch's re-costed units to the sale lines that consumed them, by branch (cogsAttribution.ts).
    await attributeAdjustment(ctx.tx, ctx.tenantId, { id: row[0].id, amount }, { batches: a.batches });
  }
}

export function describeConsumption(out: LineOutcome, billNumber: string): string | null {
  const c = out.line.consumed;
  if (c <= 0) return null;
  const parts: string[] = [`${fmtQty(c)} of ${fmtQty(out.line.qty)} units of ${out.line.productName} from bill ${billNumber} have already been sold or written off.`];
  if (out.carried > 0) parts.push(`${fmtQty(out.carried)} stay with the corrected bill.`);
  if (out.replaced.length) {
    const src = out.replaced.map((r) => `${fmtQty(r.qty)} from batch ${r.batchNo} at ${round2(r.unitCost)}`).join(', ');
    parts.push(`Their place is taken by other stock in ${out.line.warehouseName} (${src}).`);
  }
  const cogs = round2(out.cogsDelta + out.carryCogs);
  if (Math.abs(cogs) >= 0.005) {
    parts.push(`Cost of goods sold ${cogs > 0 ? 'rises' : 'falls'} by ${Math.abs(cogs).toFixed(2)}.`);
  }
  return parts.join(' ');
}
