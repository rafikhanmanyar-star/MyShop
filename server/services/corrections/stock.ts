/**
 * Stock side of purchase-bill corrections (plan §R.2). Works on the CURRENT batches: the bill's own batch
 * gives back what is still in it; units already sold or written off are taken from other batches of the
 * same product in the same warehouse that carry a reliable cost. Intervening sales and receipts are never
 * changed. When that is not possible the correction is refused (CorrectionBlocked) — stock is never created.
 */
import { CorrectionBlocked, num, round2 } from './types.js';

const q3 = (n: number) => Math.round(n * 1000) / 1000;

export interface BillLineStock {
  itemId: string;
  productId: string;
  productName: string;
  warehouseId: string;
  warehouseName: string;
  batchId: string;
  batchNo: string;
  /** Posted quantity (Q), unit cost (u), still in the bill's batch (r), already consumed (c = Q − r). */
  qty: number;
  unitCost: number;
  remaining: number;
  consumed: number;
}

/** Lock stock rows first, in a fixed order, the same order a sale takes them (inventory, then batches). */
export async function lockInventoryRows(tx: any, tenantId: string, pairs: { productId: string; warehouseId: string }[]): Promise<void> {
  const keys = [...new Set(pairs.map((p) => p.productId + '|' + p.warehouseId))].sort();
  for (const k of keys) {
    const [productId, warehouseId] = k.split('|');
    await tx.query(
      'SELECT 1 FROM shop_inventory WHERE tenant_id = $1 AND product_id = $2 AND warehouse_id = $3 FOR UPDATE',
      [tenantId, productId, warehouseId]
    );
  }
}

/** Match each posted bill line to its batch; refuse when the evidence is missing or disagrees. */
export async function loadBillLineStock(
  tx: any,
  tenantId: string,
  billId: string,
  billNumber: string,
  items: any[]
): Promise<BillLineStock[]> {
  const batches = await tx.query(
    `SELECT b.id, b.product_id, b.warehouse_id, b.batch_no, b.quantity_received, b.quantity_remaining, b.cost_price,
            w.name AS warehouse_name
     FROM inventory_batches b
     LEFT JOIN shop_warehouses w ON w.id = b.warehouse_id AND w.tenant_id = b.tenant_id
     WHERE b.tenant_id = $1 AND b.purchase_bill_id = $2
     ORDER BY b.created_at ASC, b.id ASC
     FOR UPDATE OF b`,
    [tenantId, billId]
  );
  const used = new Set<string>();
  const out: BillLineStock[] = [];
  for (const it of items) {
    const byNo = batches.filter((b: any) => !used.has(b.id) && b.product_id === it.product_id && it.batch_no && b.batch_no === it.batch_no);
    const byProduct = batches.filter((b: any) => !used.has(b.id) && b.product_id === it.product_id);
    const b = byNo[0] ?? (byProduct.length === 1 ? byProduct[0] : undefined);
    const name = it.product_name || 'this item';
    if (!b) {
      throw new CorrectionBlocked({
        code: 'NO_BATCH',
        text: `No stock record (batch) was kept for ${name} on bill ${billNumber}, so its quantity and cost cannot be verified. This bill cannot be corrected automatically.`,
      });
    }
    used.add(b.id);
    const qty = num(it.quantity);
    const u = num(it.unit_cost);
    if (Math.abs(num(b.quantity_received) - qty) > 0.0005 || Math.abs(num(b.cost_price) - u) > 0.005) {
      throw new CorrectionBlocked({
        code: 'BATCH_MISMATCH',
        text: `The stock record for ${name} (batch ${b.batch_no}: ${num(b.quantity_received)} at ${num(b.cost_price)}) does not match bill ${billNumber} (${qty} at ${u}). This bill cannot be corrected automatically.`,
      });
    }
    const remaining = num(b.quantity_remaining);
    out.push({
      itemId: it.id,
      productId: it.product_id,
      productName: name,
      warehouseId: b.warehouse_id,
      warehouseName: b.warehouse_name || 'the warehouse',
      batchId: b.id,
      batchNo: b.batch_no,
      qty,
      unitCost: u,
      remaining,
      consumed: q3(qty - remaining),
    });
  }
  return out;
}

export interface ReplacementLine {
  batchId: string;
  batchNo: string;
  qty: number;
  unitCost: number;
}

/**
 * Other stock of the product in the warehouse, in the order a sale would use it (FEFO, non-expired),
 * with a reliable cost: a purchase batch, or a return batch whose recorded cost is above zero.
 */
export async function planReplacement(
  tx: any,
  tenantId: string,
  line: Pick<BillLineStock, 'productId' | 'productName' | 'warehouseId' | 'warehouseName'>,
  qty: number,
  excludeBatchIds: string[],
  billNumber: string
): Promise<ReplacementLine[]> {
  if (qty <= 0) return [];
  const ex = excludeBatchIds.length ? excludeBatchIds : ['-'];
  const ph = ex.map((_, i) => `$${i + 4}`).join(', ');
  const rows = await tx.query(
    `SELECT id, batch_no, quantity_remaining, cost_price
     FROM inventory_batches
     WHERE tenant_id = $1 AND product_id = $2 AND warehouse_id = $3
       AND quantity_remaining > 0
       AND (expiry_date IS NULL OR expiry_date >= CURRENT_DATE)
       AND (purchase_bill_id IS NOT NULL OR cost_price > 0)
       AND id NOT IN (${ph})
     ORDER BY expiry_date ASC NULLS LAST, created_at ASC, id ASC
     FOR UPDATE`,
    [tenantId, line.productId, line.warehouseId, ...ex]
  );
  let need = qty;
  const out: ReplacementLine[] = [];
  for (const r of rows) {
    if (need <= 0.0000001) break;
    const take = Math.min(num(r.quantity_remaining), need);
    out.push({ batchId: r.id, batchNo: r.batch_no, qty: q3(take), unitCost: num(r.cost_price) });
    need = q3(need - take);
  }
  if (need > 0.0005) {
    const available = q3(qty - need);
    throw new CorrectionBlocked({
      code: 'CONSUMED_NOT_COVERED',
      text: `${fmtQty(qty)} units of ${line.productName} from bill ${billNumber} have already been sold or written off, but only ${fmtQty(available)} units with a recorded cost are in ${line.warehouseName} to take their place. This bill cannot be reversed.`,
    });
  }
  return out;
}

export async function takeFromBatch(tx: any, tenantId: string, batchId: string, qty: number): Promise<void> {
  if (qty <= 0) return;
  await tx.query(
    `UPDATE inventory_batches SET quantity_remaining = quantity_remaining - $1, updated_at = NOW()
     WHERE id = $2 AND tenant_id = $3`,
    [qty, batchId, tenantId]
  );
}

/** Change shop_inventory.quantity_on_hand; refuse if the row would go below zero or be missing. */
export async function changeOnHand(
  tx: any,
  tenantId: string,
  productId: string,
  warehouseId: string,
  delta: number,
  label: string
): Promise<{ before: number; after: number }> {
  const rows = await tx.query(
    `SELECT quantity_on_hand FROM shop_inventory WHERE tenant_id = $1 AND product_id = $2 AND warehouse_id = $3 FOR UPDATE`,
    [tenantId, productId, warehouseId]
  );
  if (rows.length === 0 && delta < 0) {
    throw new CorrectionBlocked({ code: 'NO_STOCK_ROW', text: `No stock is recorded for ${label} in this warehouse.` });
  }
  const before = rows.length ? num(rows[0].quantity_on_hand) : 0;
  const after = q3(before + delta);
  if (after < -0.0005) {
    throw new CorrectionBlocked({
      code: 'ON_HAND_NEGATIVE',
      text: `Stock on hand for ${label} is ${fmtQty(before)}; removing ${fmtQty(-delta)} would make it negative. This correction cannot be made.`,
    });
  }
  if (rows.length === 0) {
    await tx.query(
      `INSERT INTO shop_inventory (tenant_id, product_id, warehouse_id, quantity_on_hand, updated_at) VALUES ($1, $2, $3, $4, NOW())`,
      [tenantId, productId, warehouseId, after]
    );
  } else {
    await tx.query(
      `UPDATE shop_inventory SET quantity_on_hand = $1, updated_at = NOW() WHERE tenant_id = $2 AND product_id = $3 AND warehouse_id = $4`,
      [after, tenantId, productId, warehouseId]
    );
  }
  return { before, after };
}

/** After removal, sellable stock must still cover what open orders have reserved. */
export async function assertReservationsCovered(
  tx: any,
  tenantId: string,
  productId: string,
  warehouseId: string,
  label: string,
  warehouseName: string
): Promise<void> {
  const inv = await tx.query(
    `SELECT quantity_on_hand, COALESCE(quantity_reserved, 0) AS reserved FROM shop_inventory
     WHERE tenant_id = $1 AND product_id = $2 AND warehouse_id = $3`,
    [tenantId, productId, warehouseId]
  );
  const reserved = num(inv[0]?.reserved);
  if (reserved <= 0) return;
  const b = await tx.query(
    `SELECT COUNT(*) AS n, COALESCE(SUM(CASE WHEN expiry_date IS NULL OR expiry_date >= CURRENT_DATE THEN quantity_remaining ELSE 0 END), 0) AS s
     FROM inventory_batches WHERE tenant_id = $1 AND product_id = $2 AND warehouse_id = $3`,
    [tenantId, productId, warehouseId]
  );
  const sellable = Number(b[0]?.n) > 0 ? num(b[0].s) : num(inv[0]?.quantity_on_hand);
  if (sellable + 0.0005 < reserved) {
    throw new CorrectionBlocked({
      code: 'RESERVED',
      text: `${fmtQty(reserved)} units of ${label} in ${warehouseName} are reserved for open orders; after this correction only ${fmtQty(sellable)} would be left. This correction cannot be made now.`,
    });
  }
}

export async function insertMovement(
  tx: any,
  tenantId: string,
  m: { productId: string; warehouseId: string; type: string; qty: number; unitCost: number; referenceId: string; userId: string; reason: string }
): Promise<void> {
  await tx.query(
    `INSERT INTO shop_inventory_movements (tenant_id, product_id, warehouse_id, type, quantity, reference_id, reason, user_id, unit_cost, total_cost)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
    [tenantId, m.productId, m.warehouseId, m.type, q3(m.qty), m.referenceId, m.reason, m.userId, m.unitCost, round2(m.qty * m.unitCost)]
  );
}

export interface CostChange {
  productId: string;
  productName: string;
  avgBefore: number;
  avgAfter: number;
  costBefore: number;
  costAfter: number;
  warning: string | null;
}

/**
 * Recompute a product's average cost and cost price from what remains (plan §R.2 step 5, current state):
 * weighted cost of remaining batches with a reliable cost; else the latest receipt not reversed; else the
 * values recorded on the reversed bill line at receipt; else unchanged, with a warning.
 */
export async function recomputeProductCost(
  tx: any,
  tenantId: string,
  productId: string,
  productName: string,
  prev: { avg: number | null; cost: number | null }
): Promise<CostChange> {
  const p = await tx.query(`SELECT average_cost, cost_price FROM shop_products WHERE id = $1 AND tenant_id = $2 FOR UPDATE`, [productId, tenantId]);
  const avgBefore = num(p[0]?.average_cost);
  const costBefore = num(p[0]?.cost_price);
  const w = await tx.query(
    `SELECT COALESCE(SUM(quantity_remaining * cost_price), 0) AS v, COALESCE(SUM(quantity_remaining), 0) AS q
     FROM inventory_batches WHERE tenant_id = $1 AND product_id = $2 AND quantity_remaining > 0
       AND (purchase_bill_id IS NOT NULL OR cost_price > 0)`,
    [tenantId, productId]
  );
  const latest = await tx.query(
    `SELECT pbi.unit_cost FROM purchase_bill_items pbi
     JOIN purchase_bills pb ON pb.id = pbi.purchase_bill_id AND pb.tenant_id = pbi.tenant_id
     WHERE pbi.tenant_id = $1 AND pbi.product_id = $2 AND pb.is_posted = TRUE
       AND (pb.correction_status IS NULL OR pb.correction_status = 'correction')
     ORDER BY pb.bill_date DESC, pb.created_at DESC LIMIT 1`,
    [tenantId, productId]
  );
  const latestCost = latest.length ? num(latest[0].unit_cost) : null;
  let warning: string | null = null;
  let avgAfter: number;
  let costAfter: number;
  const q = num(w[0]?.q);
  if (q > 0.0005) avgAfter = num(w[0].v) / q;
  else if (latestCost != null) avgAfter = latestCost;
  else if (prev.avg != null) avgAfter = prev.avg;
  else {
    avgAfter = avgBefore;
    warning = `No other cost record exists for ${productName}; its cost stays at ${round2(avgBefore)}. Change it on the item if it is wrong.`;
  }
  if (latestCost != null) costAfter = latestCost;
  else if (prev.cost != null) costAfter = prev.cost;
  else {
    costAfter = costBefore;
    warning = warning ?? `No other cost record exists for ${productName}; its cost price stays at ${round2(costBefore)}.`;
  }
  await tx.query(`UPDATE shop_products SET average_cost = $1, cost_price = $2, updated_at = NOW() WHERE id = $3 AND tenant_id = $4`, [
    avgAfter,
    costAfter,
    productId,
    tenantId,
  ]);
  return { productId, productName, avgBefore, avgAfter, costBefore, costAfter, warning };
}

export function fmtQty(n: number): string {
  const r = q3(n);
  return Number.isInteger(r) ? String(r) : r.toFixed(3).replace(/0+$/, '').replace(/\.$/, '');
}
