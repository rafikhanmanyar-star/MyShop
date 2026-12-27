/**
 * Read-only audit of stray return batches (scripts/release2/return-batches-lib.ts), real PostgreSQL. A shop's item is
 * stocked without batches, sold and partly returned; the batch the frozen build would have made for that return is
 * written as it did (RET-<return id>, just the returned units). The audit finds it, shows the units no batch covers
 * and the repair it would propose — and changes nothing. An item kept in purchase batches is not listed.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createShop, dropShop, purchase, sell, services, Shop } from '../corrections/test/kit.js';
import { auditReturnBatches } from '../../scripts/release2/return-batches-lib.js';

const url = process.env.TEST_DATABASE_URL;

describe.skipIf(!url)('stray return batches: read-only audit (real PostgreSQL)', () => {
  let S: Awaited<ReturnType<typeof services>>;
  const shops: Shop[] = [];
  beforeAll(async () => {
    process.env.DATABASE_URL = url;
    S = await services();
  });
  afterAll(async () => {
    for (const s of shops) await dropShop(S.db, s);
  });

  it('lists the item whose first batch is a return batch, with the units not covered; writes nothing', async () => {
    const s = await createShop(S.db, 'ret-audit');
    shops.push(s);
    const tea = await s.product('Tea', 100);
    await S.shop.adjustInventory(s.tenantId, { productId: tea, warehouseId: s.warehouseId, quantity: 10, type: 'Adjustment', reason: 'opening stock', userId: s.owner });
    const rice = await s.product('Rice', 80);
    await purchase(S.procurement, s, [{ productId: rice, qty: 10, cost: 80 }]);
    const sale = await sell(S.shop, s, tea, 2, 150, 'Bank');
    const line = (await S.db.query(`SELECT id FROM shop_sale_items WHERE sale_id = $1`, [sale.id]))[0];
    const ret = await S.returns.createReturn(s.tenantId, {
      originalSaleId: sale.id, returnType: 'PARTIAL', refundMethod: 'BANK', bankAccountId: s.bankId,
      items: [{ saleLineItemId: line.id, quantity: 1 }], userId: s.owner, userRole: 'admin',
    });
    // What the frozen build wrote for that return (insertReturnRestockBatch before the fix).
    await S.db.query(
      `INSERT INTO inventory_batches (tenant_id, product_id, warehouse_id, batch_no, expiry_date, quantity_received, quantity_remaining, cost_price, purchase_bill_id)
       VALUES ($1, $2, $3, $4, NULL, 1, 1, 100, NULL)`,
      [s.tenantId, tea, s.warehouseId, `RET-${String(ret.id).slice(0, 8)}`]
    );
    const snapshot = async () => (await S.db.query(
      `SELECT (SELECT md5(string_agg(id || ':' || quantity_remaining, '|' ORDER BY id)) FROM inventory_batches WHERE tenant_id = $1) AS b,
              (SELECT md5(string_agg(product_id || ':' || quantity_on_hand, '|' ORDER BY product_id)) FROM shop_inventory WHERE tenant_id = $1) AS i,
              (SELECT COUNT(*) FROM ledger_entries WHERE tenant_id = $1) AS l`, [s.tenantId]))[0];
    const before = await snapshot();

    const rep = await auditReturnBatches((sql, p = []) => S.db.query(sql, p as any[]), { tenantId: s.tenantId });
    expect(rep.records).toHaveLength(1); // Rice (purchase batches) is not listed
    const r = rep.records[0];
    expect(r).toMatchObject({ productId: tea, onHand: 9, inBatches: 1, sellableNow: 1, notCovered: 8, purchaseBatches: 0 });
    expect(r.returnBatches).toEqual([expect.objectContaining({ returnId: ret.id, received: 1, remaining: 1 })]);
    expect(r.proposedRepair).toMatchObject({ quantity: 8 });
    expect(r.proposedRepair!.unitCost).toBeGreaterThan(0);
    expect(rep.totals).toMatchObject({ records: 1, withUnitsNotCovered: 1, unitsNotCovered: 8, shops: 1 });
    expect(await snapshot()).toEqual(before);
  });
});
