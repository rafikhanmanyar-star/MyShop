/**
 * Stock and tender helpers for sale reversal (WP-17b §4.2). Units go back exactly where the sale took them:
 * the batches recorded in sale_batch_allocations (sales from 092 on), or, for older sales, a correction batch
 * in the warehouse of the sale's own `Sale` movement at the sale line's recorded cost. Tenders are undone
 * exactly the way createSale applied them (the same capped walk and account resolution).
 */
import { AdapterContext, CorrectionBlocked, num, round2 } from './types.js';
import { changeOnHand, fmtQty, insertMovement } from './stock.js';

export interface RestockLine {
  itemId: string;
  productId: string;
  productName: string;
  qty: number;
  unitCost: number;
  /** Batches the units return to; empty for an older sale restocked into a correction batch or on-hand only. */
  allocations: { batchId: string; warehouseId: string; qty: number; unitCost: number }[];
  /** Older sale: the warehouse of its Sale movement, and whether that product/warehouse keeps batches. */
  legacyWarehouseId: string | null;
  legacyHasBatches: boolean;
}

/** Plan the restock of every line; refuses when the units' origin is unknown or their bill was reversed. */
export async function planSaleRestock(tx: any, tenantId: string, saleId: string, saleNumber: string, items: any[]): Promise<RestockLine[]> {
  const out: RestockLine[] = [];
  const usedMovements = new Set<string>();
  for (const it of items) {
    const qty = num(it.quantity);
    const name = it.product_name || 'this item';
    const allocs = await tx.query(
      `SELECT a.batch_id, a.warehouse_id, a.quantity, a.unit_cost, pb.bill_number, pb.correction_status AS bill_status
       FROM sale_batch_allocations a
       JOIN inventory_batches b ON b.id = a.batch_id AND b.tenant_id = a.tenant_id
       LEFT JOIN purchase_bills pb ON pb.id = b.purchase_bill_id AND pb.tenant_id = b.tenant_id
       WHERE a.tenant_id = $1 AND a.sale_item_id = $2 ORDER BY a.created_at, a.id`,
      [tenantId, it.id]
    );
    if (allocs.length) {
      const gone = allocs.find((a: any) => a.bill_status === 'reversed' || a.bill_status === 'corrected');
      if (gone) {
        throw new CorrectionBlocked({
          code: 'SALE_BATCH_REVERSED',
          text: `Units of ${name} on sale ${saleNumber} came from bill ${gone.bill_number}, which has since been corrected or reversed. Putting them back would restore stock of a bill that no longer stands. This sale needs a manual review.`,
        });
      }
      out.push({
        itemId: it.id, productId: it.product_id, productName: name, qty, unitCost: num(it.unit_cost_at_sale),
        allocations: allocs.map((a: any) => ({ batchId: a.batch_id, warehouseId: a.warehouse_id, qty: num(a.quantity), unitCost: num(a.unit_cost) })),
        legacyWarehouseId: null, legacyHasBatches: false,
      });
      continue;
    }
    const mv = await tx.query(
      `SELECT id, warehouse_id, quantity FROM shop_inventory_movements
       WHERE tenant_id = $1 AND reference_id = $2 AND product_id = $3 AND type = 'Sale' ORDER BY created_at, id`,
      [tenantId, saleId, it.product_id]
    );
    const m = mv.find((r: any) => !usedMovements.has(r.id) && Math.abs(num(r.quantity) + qty) < 0.0005) ?? mv.find((r: any) => !usedMovements.has(r.id));
    if (!m) {
      throw new CorrectionBlocked({
        code: 'NO_STOCK_RECORD',
        text: `Where the ${fmtQty(qty)} units of ${name} on sale ${saleNumber} were taken from is not recorded, so they cannot be put back. This sale needs a manual review.`,
      });
    }
    usedMovements.add(m.id);
    const hasBatches = await tx.query(
      `SELECT 1 FROM inventory_batches WHERE tenant_id = $1 AND product_id = $2 AND warehouse_id = $3 LIMIT 1`,
      [tenantId, it.product_id, m.warehouse_id]
    );
    out.push({
      itemId: it.id, productId: it.product_id, productName: name, qty, unitCost: num(it.unit_cost_at_sale),
      allocations: [], legacyWarehouseId: m.warehouse_id, legacyHasBatches: hasBatches.length > 0,
    });
  }
  return out;
}

/** Put one line's units back; returns the warehouse ids touched. */
export async function restockLine(ctx: AdapterContext, line: RestockLine, refs: { mirrorId: string; rvNumber: string; saleNumber: string }): Promise<string[]> {
  const { tx, tenantId } = ctx;
  const touched: string[] = [];
  if (line.allocations.length) {
    for (const a of line.allocations) {
      const r = await tx.query(
        `UPDATE inventory_batches SET quantity_remaining = quantity_remaining + $1, updated_at = NOW()
         WHERE id = $2 AND tenant_id = $3 AND quantity_remaining + $1 <= quantity_received RETURNING id`,
        [a.qty, a.batchId, tenantId]
      );
      if (!r.length) {
        throw new CorrectionBlocked({
          code: 'BATCH_MISMATCH',
          text: `The stock record of ${line.productName} no longer has room for the units sold on ${refs.saleNumber}. This sale needs a manual review.`,
        });
      }
      await changeOnHand(tx, tenantId, line.productId, a.warehouseId, a.qty, line.productName);
      await insertMovement(tx, tenantId, {
        productId: line.productId, warehouseId: a.warehouseId, type: 'SaleReversal', qty: a.qty, unitCost: a.unitCost,
        referenceId: refs.mirrorId, userId: ctx.actor.id, reason: `${refs.rvNumber}: reversal of sale ${refs.saleNumber}`,
      });
      touched.push(a.warehouseId);
    }
    return touched;
  }
  const wh = line.legacyWarehouseId!;
  if (line.legacyHasBatches) {
    await tx.query(
      `INSERT INTO inventory_batches (tenant_id, product_id, warehouse_id, batch_no, expiry_date, quantity_received, quantity_remaining, cost_price, purchase_bill_id)
       VALUES ($1, $2, $3, $4, NULL, $5, $5, $6, NULL)`,
      [tenantId, line.productId, wh, `RVS-${refs.rvNumber}`, line.qty, line.unitCost > 0 ? line.unitCost : 0]
    );
  }
  await changeOnHand(tx, tenantId, line.productId, wh, line.qty, line.productName);
  await insertMovement(tx, tenantId, {
    productId: line.productId, warehouseId: wh, type: 'SaleReversal', qty: line.qty, unitCost: line.unitCost,
    referenceId: refs.mirrorId, userId: ctx.actor.id, reason: `${refs.rvNumber}: reversal of sale ${refs.saleNumber} (original batch not recorded)`,
  });
  return [wh];
}

export interface TenderReplay {
  /** Mirror payment_details: each tender at minus what createSale applied. */
  details: any[];
  /** shop_bank_accounts rows createSale increased, and by how much. */
  bank: { bankId: string; amount: number }[];
}

/** Replays createSale's capped tender walk (shopService.createSale "Only record the actual sale amount"). */
export async function replayTenders(tx: any, tenantId: string, sale: any, saleNumber: string): Promise<TenderReplay> {
  const raw = typeof sale.payment_details === 'string' ? JSON.parse(sale.payment_details) : sale.payment_details;
  const payments = Array.isArray(raw) ? raw : [];
  let remaining = num(sale.grand_total);
  const details: any[] = [];
  const bank: { bankId: string; amount: number }[] = [];
  for (const p of payments) {
    if (remaining <= 0) break;
    const effective = Math.min(num(p.amount), remaining);
    remaining -= effective;
    let bankId: string | undefined = p.bankAccountId || undefined;
    if (!bankId && p.chartAccountId) {
      const linked = await tx.query(
        `SELECT id FROM shop_bank_accounts WHERE tenant_id = $1 AND chart_account_id = $2 AND is_active = TRUE`,
        [tenantId, p.chartAccountId]
      );
      if (linked.length !== 1) {
        throw new CorrectionBlocked({
          code: 'BANK_ACCOUNT_AMBIGUOUS',
          text: `The cash or bank account that sale ${saleNumber} was paid into cannot be identified any more. This sale needs a manual review.`,
        });
      }
      bankId = linked[0].id;
    }
    if (bankId) bank.push({ bankId, amount: round2(effective) });
    details.push({ ...p, amount: -round2(effective), bankAccountId: bankId ?? p.bankAccountId });
  }
  return { details, bank };
}
