/**
 * uat.30 N-3: units on hand before a product's first purchase batch stay sellable. They become an opening batch at the
 * product cost they were booked at; dated batches sell first; cost of goods, the batches and 11301 agree at every step.
 * Expired batches stay unsellable and the last unit is sold once. Throwaway database. Runs in the edition the process starts
 * with (MYSHOP_EDITION simple, then network).
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { accountNet, assertBooks, createShop, dropShop, purchase, services, Shop } from '../corrections/test/kit.js';
import { sellLines } from '../corrections/test/saleKit.js';

const url = process.env.TEST_DATABASE_URL;

const LABEL = process.env.MYSHOP_EDITION || 'simple';
{
  describe.skipIf(!url)(`uat.30 N-3 opening batch: ${LABEL}`, () => {
    let S: Awaited<ReturnType<typeof services>>;
    let s: Shop;
    const q = (sql: string, p: any[] = []) => S.db.query(sql, p);
    const stock = async (productId: string) => {
      const inv = (await q(`SELECT quantity_on_hand::float q FROM shop_inventory WHERE tenant_id = $1 AND product_id = $2 AND warehouse_id = $3`, [s.tenantId, productId, s.warehouseId]))[0]?.q ?? 0;
      const b = (await q(`SELECT COALESCE(SUM(quantity_remaining), 0)::float q, COALESCE(SUM(quantity_remaining * cost_price), 0)::float v FROM inventory_batches WHERE tenant_id = $1 AND product_id = $2`, [s.tenantId, productId]))[0];
      return { onHand: inv, batched: b.q, value: Math.round(b.v * 100) / 100 };
    };
    const adjustIn = (productId: string, quantity: number) =>
      S.shop.adjustInventory(s.tenantId, { productId, warehouseId: s.warehouseId, quantity, type: 'Adjustment', userId: s.owner, reason: 'Opening stock' });
    const sell = (productId: string, qty: number, price = 150) => sellLines(S.shop, s, [[productId, qty, price]]);

    beforeAll(async () => {
      process.env.DATABASE_URL = url;
      S = await services();
      s = await createShop(S.db, `uat30n3-${LABEL}`);
    });
    afterAll(async () => {
      await dropShop(S.db, s);
    });

    it('QA\'s case: 10 opening units at 60, a purchase of 2 at 80, then all 12 sell (2 at 80, then 10 at 60) and the books agree', async () => {
      const p = await s.product('Synthetic Rice', 60);
      const inv0 = await accountNet(S.db, s.tenantId, '11301');
      const cogs0 = await accountNet(S.db, s.tenantId, '51001');
      await adjustIn(p, 10);
      await purchase(S.procurement, s, [{ productId: p, qty: 2, cost: 80 }]);
      const opening = (await q(`SELECT quantity_remaining::float q, cost_price::float c, expiry_date FROM inventory_batches WHERE tenant_id = $1 AND product_id = $2 AND batch_no LIKE 'OPENING-%'`, [s.tenantId, p]));
      expect(opening).toEqual([{ q: 10, c: 60, expiry_date: null }]);
      expect(await stock(p)).toEqual({ onHand: 12, batched: 12, value: 760 });
      expect(await accountNet(S.db, s.tenantId, '11301')).toBeCloseTo(inv0 + 760, 2); // 11301 = value of what is left
      await sell(p, 2);
      expect(await accountNet(S.db, s.tenantId, '51001')).toBeCloseTo(cogs0 + 160, 2); // the dated batch first, at 80
      await sell(p, 10);
      expect(await accountNet(S.db, s.tenantId, '51001')).toBeCloseTo(cogs0 + 760, 2); // then the opening units, at 60
      expect(await stock(p)).toEqual({ onHand: 0, batched: 0, value: 0 });
      expect(await accountNet(S.db, s.tenantId, '11301')).toBeCloseTo(inv0, 2);
      await expect(sell(p, 1)).rejects.toThrow(/Insufficient stock/);
      await assertBooks(S.db, s.tenantId);
    });

    it('an expired batch stays unsellable; the opening units still sell', async () => {
      const p = await s.product('Synthetic Milk', 50);
      await adjustIn(p, 3);
      const bill = await purchase(S.procurement, s, [{ productId: p, qty: 5, cost: 55 }]);
      await q(`UPDATE inventory_batches SET expiry_date = DATE '2020-01-31' WHERE tenant_id = $1 AND purchase_bill_id = $2`, [s.tenantId, bill]); // the batch has since expired
      await sell(p, 3); // the 3 opening units
      await expect(sell(p, 1)).rejects.toThrow(/Insufficient stock/); // the 5 left are expired
      expect(await stock(p)).toEqual({ onHand: 5, batched: 5, value: 275 });
      await assertBooks(S.db, s.tenantId);
    });

    it('two tills selling the last opening unit at once: one sale, one refusal', async () => {
      const p = await s.product('Synthetic Oil', 70);
      await adjustIn(p, 1);
      await purchase(S.procurement, s, [{ productId: p, qty: 1, cost: 90 }]);
      await sell(p, 1); // the purchased unit (dated) goes first
      const r = await Promise.allSettled([sell(p, 1), sell(p, 1)]);
      expect(r.filter((x) => x.status === 'fulfilled')).toHaveLength(1);
      expect(await stock(p)).toEqual({ onHand: 0, batched: 0, value: 0 });
      await assertBooks(S.db, s.tenantId);
    });

    it('N-4: the balance sheet, the dashboard\'s stock value and the valuation report all equal 11301 (QA\'s 32.76 case)', async () => {
      const p = await s.product('Synthetic Flour', 60);
      await adjustIn(p, 10); // 10 at 60
      await purchase(S.procurement, s, [{ productId: p, qty: 2, cost: 80 }]); // average 63.33, batches 2 at 80 + 10 at 60
      await sell(p, 2);
      await adjustIn(p, 10); // a later adjustment at the product's average
      const books = await accountNet(S.db, s.tenantId, '11301');
      const fin: any = await S.accounting.getFinancialSummary(s.tenantId);
      expect(fin.inventoryBooked).toBeCloseTo(books, 2);
      expect(fin.inventoryValuation).toBeCloseTo(books, 2);
      expect(fin.inventoryBookDifference).toBeCloseTo(0, 2);
      expect(fin.inventoryEquityAdjustment).toBe(0); // nothing hidden in assets and equity
      const trend: any = await S.accounting.getInventoryValueTrend(s.tenantId, { from: '2000-01-01', to: '2100-01-01' });
      expect(trend.costNow).toBeCloseTo(books, 2);
      const val: any = await S.procurement.getInventoryValuationReport(s.tenantId);
      expect(Number(val.totalValue)).toBeCloseTo(books, 2);
      // a difference that remains (stock changed outside the books) is shown, not added
      await q(`UPDATE shop_inventory SET quantity_on_hand = quantity_on_hand + 1 WHERE tenant_id = $1 AND product_id = $2`, [s.tenantId, p]);
      const fin2: any = await S.accounting.getFinancialSummary(s.tenantId);
      expect(fin2.inventoryBookDifference).toBeGreaterThan(0);
      expect(fin2.totalAssets).toBeCloseTo(fin.totalAssets, 2);
      await q(`UPDATE shop_inventory SET quantity_on_hand = quantity_on_hand - 1 WHERE tenant_id = $1 AND product_id = $2`, [s.tenantId, p]);
    });

    it('a product bought before any unbatched stock is unchanged: no opening batch', async () => {
      const p = await s.product('Synthetic Tea', 40);
      await purchase(S.procurement, s, [{ productId: p, qty: 4, cost: 40 }]);
      expect((await q(`SELECT COUNT(*)::int n FROM inventory_batches WHERE tenant_id = $1 AND product_id = $2 AND batch_no LIKE 'OPENING-%'`, [s.tenantId, p]))[0].n).toBe(0);
    });
  });
}
