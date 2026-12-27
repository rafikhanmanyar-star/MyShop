/**
 * A sales return restocks the returned units without making the rest of the stock unsellable (real PostgreSQL).
 * Found by the release-2 Cloud tax comparison (2026-09-29), present since v1.0.107: an item stocked without batches (an
 * adjustment or opening stock — every Cloud shop's items) got a first batch of just the returned units, and since the
 * sellable quantity is the batches' once any exist, the other units on hand could no longer be sold. Items kept in
 * batches (bought on purchase bills) still get their restock batch.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createShop, dropShop, purchase, sell, services, Shop } from '../corrections/test/kit.js';

const url = process.env.TEST_DATABASE_URL;

describe.skipIf(!url)('Sales return restock keeps the other stock sellable (real PostgreSQL)', () => {
  let S: Awaited<ReturnType<typeof services>>;
  let edition: string | undefined;
  const shops: Shop[] = [];
  beforeAll(async () => {
    process.env.DATABASE_URL = url;
    edition = process.env.MYSHOP_EDITION;
    process.env.MYSHOP_EDITION = 'cloud';
    S = await services();
  });
  afterAll(async () => {
    for (const s of shops) await dropShop(S.db, s);
    process.env.MYSHOP_EDITION = edition;
  });

  const sellable = async (s: Shop, p: string) => {
    const { getSellableQuantityForWarehouse } = await import('../inventoryBatchService.js');
    return getSellableQuantityForWarehouse(S.db, s.tenantId, p, s.warehouseId);
  };
  const returnOne = async (s: Shop, saleId: string) => {
    const line = (await S.db.query(`SELECT id FROM shop_sale_items WHERE sale_id = $1`, [saleId]))[0];
    return S.returns.createReturn(s.tenantId, {
      originalSaleId: saleId, returnType: 'PARTIAL', refundMethod: 'BANK', bankAccountId: s.bankId,
      items: [{ saleLineItemId: line.id, quantity: 1 }], userId: s.owner, userRole: 'admin',
    });
  };

  it('stock without batches: the return adds to the on-hand count and everything stays sellable', async () => {
    const s = await createShop(S.db, 'restock-plain');
    shops.push(s);
    const p = await s.product('Tea', 100);
    await S.shop.adjustInventory(s.tenantId, { productId: p, warehouseId: s.warehouseId, quantity: 10, type: 'Adjustment', reason: 'opening stock', userId: s.owner });
    const sale = await sell(S.shop, s, p, 2, 150, 'Bank');
    expect(await sellable(s, p)).toBe(8);
    await returnOne(s, sale.id);
    expect((await S.db.query(`SELECT COUNT(*) AS n FROM inventory_batches WHERE tenant_id = $1 AND product_id = $2`, [s.tenantId, p]))[0].n).toBe('0');
    expect(await sellable(s, p)).toBe(9);
    // And it can be sold again.
    const again = await sell(S.shop, s, p, 9, 150, 'Bank');
    expect(again.id).toBeTruthy();
  });

  it('stock in batches: the return still gets its restock batch', async () => {
    const s = await createShop(S.db, 'restock-batched');
    shops.push(s);
    const p = await s.product('Rice', 100);
    await purchase(S.procurement, s, [{ productId: p, qty: 10, cost: 100 }]);
    const sale = await sell(S.shop, s, p, 2, 150, 'Bank');
    await returnOne(s, sale.id);
    const ret = await S.db.query(`SELECT quantity_remaining FROM inventory_batches WHERE tenant_id = $1 AND product_id = $2 AND batch_no LIKE 'RET-%'`, [s.tenantId, p]);
    expect(ret.map((r: any) => Number(r.quantity_remaining))).toEqual([1]);
    expect(await sellable(s, p)).toBe(9);
  });
});
