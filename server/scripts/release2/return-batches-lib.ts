/**
 * Stray return batches — READ-ONLY audit (release 2; owner decision 2026-09-29: no automatic historical repair).
 *
 * Since v1.0.107 a sales return of an item whose stock had no batch rows gave it a first batch of just the returned
 * units (batch_no RET-<return id>). Once an item has any batch, only its batches count as sellable, so the other units
 * on hand could no longer be sold. Release 2 stops making such batches; records made before stay as they are.
 *
 * This lists, per item and store, where the FIRST batch is such a return batch: units on hand, units in batches, the
 * units on hand that no batch covers (not sellable now), the returns that made the batches, and what the repair
 * proposal (reports/RETURN-BATCHES-REPAIR-PROPOSAL.md) WOULD add — nothing is written.
 */
export type Q = (sql: string, params?: unknown[]) => Promise<any[]>;

const n = (v: unknown) => Math.round((Number(v) || 0) * 1000) / 1000;
const money = (v: unknown) => Math.round((Number(v) || 0) * 100) / 100;

export interface StrayRecord {
  tenantId: string;
  shop: string | null;
  productId: string;
  item: string | null;
  warehouseId: string;
  store: string | null;
  onHand: number;
  reserved: number;
  inBatches: number;
  sellableNow: number;
  notCovered: number;
  purchaseBatches: number;
  returnBatches: { batchNo: string; received: number; remaining: number; createdAt: string; returnId: string | null; returnNumber: string | null }[];
  proposedRepair: { batchNo: string; quantity: number; unitCost: number; costSource: string } | null;
}

export async function auditReturnBatches(q: Q, opts: { tenantId?: string } = {}) {
  const rows = await q(
    `WITH b AS (
       SELECT tenant_id, product_id, warehouse_id,
              (ARRAY_AGG(batch_no ORDER BY created_at, id))[1] AS first_batch,
              COALESCE(SUM(quantity_remaining), 0) AS in_batches,
              COALESCE(SUM(quantity_remaining) FILTER (WHERE quantity_remaining > 0 AND (expiry_date IS NULL OR expiry_date >= CURRENT_DATE)), 0) AS sellable_batches,
              COUNT(*) FILTER (WHERE purchase_bill_id IS NOT NULL) AS purchase_batches
       FROM inventory_batches
       WHERE ($1::text IS NULL OR tenant_id = $1)
       GROUP BY tenant_id, product_id, warehouse_id
     )
     SELECT b.*, i.quantity_on_hand, i.quantity_reserved, t.name AS shop, p.name AS item, p.cost_price, w.name AS store
     FROM b
     JOIN shop_inventory i ON i.tenant_id = b.tenant_id AND i.product_id = b.product_id AND i.warehouse_id = b.warehouse_id
     LEFT JOIN tenants t ON t.id = b.tenant_id
     LEFT JOIN shop_products p ON p.id = b.product_id AND p.tenant_id = b.tenant_id
     LEFT JOIN shop_warehouses w ON w.id = b.warehouse_id AND w.tenant_id = b.tenant_id
     WHERE b.first_batch LIKE 'RET-%'
     ORDER BY t.name, p.name`,
    [opts.tenantId ?? null]
  );
  const records: StrayRecord[] = [];
  for (const r of rows) {
    const rets = await q(
      `SELECT b.batch_no, b.quantity_received, b.quantity_remaining, b.created_at,
              (SELECT sr.id FROM shop_sales_returns sr WHERE sr.tenant_id = b.tenant_id AND sr.id::text LIKE substring(b.batch_no FROM 5) || '%' LIMIT 1) AS return_id,
              (SELECT sr.return_number FROM shop_sales_returns sr WHERE sr.tenant_id = b.tenant_id AND sr.id::text LIKE substring(b.batch_no FROM 5) || '%' LIMIT 1) AS return_number
       FROM inventory_batches b
       WHERE b.tenant_id = $1 AND b.product_id = $2 AND b.warehouse_id = $3 AND b.batch_no LIKE 'RET-%'
       ORDER BY b.created_at, b.id`,
      [r.tenant_id, r.product_id, r.warehouse_id]
    );
    const onHand = n(r.quantity_on_hand);
    const inBatches = n(r.in_batches);
    const notCovered = Math.max(0, n(onHand - inBatches));
    // The unit cost a legacy (batchless) sale of this item used: the average of its recorded sale movements, else the
    // item's cost price (what fetchUnitCostForProduct falls back to).
    const mv = (await q(
      `SELECT CASE WHEN SUM(ABS(quantity)) > 0 THEN SUM(ABS(total_cost)) / SUM(ABS(quantity)) END AS avg_cost
       FROM shop_inventory_movements WHERE tenant_id = $1 AND product_id = $2 AND total_cost IS NOT NULL AND type IN ('Sale', 'SaleReturn')`,
      [r.tenant_id, r.product_id]
    ))[0];
    const avg = Number(mv?.avg_cost);
    const unitCost = Number.isFinite(avg) && avg > 0 ? money(avg) : money(r.cost_price);
    records.push({
      tenantId: r.tenant_id, shop: r.shop ?? null, productId: r.product_id, item: r.item ?? null, warehouseId: r.warehouse_id, store: r.store ?? null,
      onHand, reserved: n(r.quantity_reserved), inBatches, sellableNow: Math.max(0, n(Number(r.sellable_batches) - Number(r.quantity_reserved))), notCovered,
      purchaseBatches: Number(r.purchase_batches) || 0,
      returnBatches: rets.map((x: any) => ({ batchNo: x.batch_no, received: n(x.quantity_received), remaining: n(x.quantity_remaining), createdAt: new Date(x.created_at).toISOString(), returnId: x.return_id ?? null, returnNumber: x.return_number ?? null })),
      proposedRepair: notCovered > 0
        ? { batchNo: `LEGACY-${String(r.product_id).slice(0, 8)}`, quantity: notCovered, unitCost, costSource: Number.isFinite(avg) && avg > 0 ? 'average cost of its sale movements' : 'item cost price' }
        : null,
    });
  }
  const affected = records.filter((r) => r.notCovered > 0);
  return {
    generatedAt: new Date().toISOString(),
    readOnly: true,
    totals: { records: records.length, withUnitsNotCovered: affected.length, unitsNotCovered: n(affected.reduce((a, r) => a + r.notCovered, 0)), shops: new Set(affected.map((r) => r.tenantId)).size },
    records,
  };
}

export function toMarkdown(rep: Awaited<ReturnType<typeof auditReturnBatches>>, target: string): string {
  const lines = [
    `# Stray return batches — read-only audit`,
    ``,
    `Target: \`${target}\` · ${rep.generatedAt} · read-only transaction (nothing written).`,
    ``,
    `Items whose first batch is a return-restock batch: **${rep.totals.records}**; with units on hand no batch covers (not sellable now): **${rep.totals.withUnitsNotCovered}** in **${rep.totals.shops}** shop(s), **${rep.totals.unitsNotCovered}** units.`,
    ``,
    `| Shop | Item | Store | On hand | In batches | Sellable now | Not covered | Purchase batches | Return batches (return) | Proposed repair (not applied) |`,
    `|---|---|---|---|---|---|---|---|---|---|`,
  ];
  for (const r of rep.records) {
    const rets = r.returnBatches.map((b) => `${b.batchNo} ${b.remaining}/${b.received} (${b.returnNumber ?? '?'})`).join('; ');
    const fix = r.proposedRepair ? `${r.proposedRepair.batchNo}: ${r.proposedRepair.quantity} @ ${r.proposedRepair.unitCost} (${r.proposedRepair.costSource})` : '—';
    lines.push(`| ${r.shop ?? r.tenantId} | ${r.item ?? r.productId} | ${r.store ?? r.warehouseId} | ${r.onHand} | ${r.inBatches} | ${r.sellableNow} | ${r.notCovered} | ${r.purchaseBatches} | ${rets} | ${fix} |`);
  }
  return lines.join('\n') + '\n';
}
