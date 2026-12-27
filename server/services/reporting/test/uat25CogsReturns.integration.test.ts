/**
 * UAT25 D-03: the Cost of Goods Sold report follows the ledger after partial, full, damaged and reversed returns.
 * After every step the report total equals the 51001 ledger balance, per SKU as expected. Throwaway PostgreSQL only.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { accountNet, correct, createShop, dropShop, purchase, services, Shop } from '../../corrections/test/kit.js';
import { ensureOpenShift, sellLines } from '../../corrections/test/saleKit.js';

const url = process.env.TEST_DATABASE_URL;
const WIDE = { dateFrom: '2000-01-01', dateTo: '2099-12-31' };

describe.skipIf(!url)('UAT25 D-03: COGS report nets restocked returns, as the ledger does', () => {
  let S: Awaited<ReturnType<typeof services>>;
  let reports: typeof import('../reportQueryRunner.js');
  let s: Shop;
  let rice = '', tea = '', riceSku = '', teaSku = '';
  let edition: string | undefined;

  beforeAll(async () => {
    process.env.DATABASE_URL = url;
    edition = process.env.MYSHOP_EDITION;
    process.env.MYSHOP_EDITION = 'simple';
    S = await services();
    reports = await import('../reportQueryRunner.js');
    s = await createShop(S.db, 'uat25-cogs');
    rice = await s.product('Rice', 100);
    tea = await s.product('Tea', 180);
    await purchase(S.procurement, s, [{ productId: rice, qty: 20, cost: 100 }, { productId: tea, qty: 20, cost: 180 }]);
    riceSku = (await S.db.query(`SELECT sku FROM shop_products WHERE id=$1`, [rice]))[0].sku;
    teaSku = (await S.db.query(`SELECT sku FROM shop_products WHERE id=$1`, [tea]))[0].sku;
  });
  afterAll(async () => {
    await dropShop(S.db, s);
    process.env.MYSHOP_EDITION = edition;
  });

  const cogsReport = async () => {
    const r = await reports.runReportDataQuery('financial', 'cost-of-goods-sold', { tenantId: s.tenantId, ...WIDE, branchId: null, limit: 500, offset: 0 });
    const bySku = Object.fromEntries(r.rows.map((row) => [row[0], Number(row[1])]));
    const total = Math.round(r.rows.reduce((t, row) => t + Number(row[1]), 0) * 100) / 100;
    return { bySku, total, notes: r.notes ?? [] };
  };
  const ret = async (sale: string, lines: [string, number, boolean][], type: 'FULL' | 'PARTIAL') => {
    const items = [];
    for (const [productId, quantity, restock] of lines) {
      const line = (await S.db.query(`SELECT id FROM shop_sale_items WHERE sale_id=$1 AND product_id=$2 AND reverses_id IS NULL`, [sale, productId]))[0].id;
      items.push({ saleLineItemId: line, quantity, restock, reason: restock ? 'Changed mind' : 'Damaged' });
    }
    await ensureOpenShift(S.db, s, s.cashier);
    return (await S.returns.createReturn(s.tenantId, { originalSaleId: sale, returnType: type, refundMethod: 'CASH', items, userId: s.cashier, userRole: 'pos_cashier' })).id as string;
  };
  const tiesToLedger = async () => {
    const rep = await cogsReport();
    expect(rep.total).toBe(await accountNet(S.db, s.tenantId, '51001'));
    return rep;
  };

  let partialReturn = '';
  it('2 items sold, 1 returned to stock: the report drops by the returned cost (QA F2-cogs-net)', async () => {
    const sale = await sellLines(S.shop, s, [[rice, 1, 150], [tea, 1, 250]]);
    expect((await tiesToLedger()).total).toBe(280);
    partialReturn = await ret(sale, [[tea, 1, true]], 'PARTIAL');
    const rep = await tiesToLedger();
    expect(rep.bySku[riceSku]).toBe(100);
    expect(rep.bySku[teaSku]).toBeUndefined();
    expect(rep.total).toBe(100);
    expect(rep.notes[0]).toMatch(/returned items put back in stock/);
  });

  it('a damaged (not restocked) return stays in cost of sales, as in the ledger', async () => {
    const sale = await sellLines(S.shop, s, [[tea, 2, 250]]);
    await ret(sale, [[tea, 1, false]], 'PARTIAL');
    const rep = await tiesToLedger();
    expect(rep.bySku[teaSku]).toBe(360);
  });

  it('a full return of a sale (status Refunded) nets to zero for that sale', async () => {
    const before = (await cogsReport()).bySku[riceSku];
    const sale = await sellLines(S.shop, s, [[rice, 3, 150]]);
    expect((await cogsReport()).bySku[riceSku]).toBe(before + 300);
    await ret(sale, [[rice, 3, true]], 'FULL');
    expect((await S.db.query(`SELECT status FROM shop_sales WHERE id=$1`, [sale]))[0].status).toBe('Refunded');
    const rep = await tiesToLedger();
    expect(rep.bySku[riceSku]).toBe(before);
  });

  it('multiple returns of one line and a reversed return keep the report equal to the ledger', async () => {
    const sale = await sellLines(S.shop, s, [[rice, 4, 150]]);
    await ret(sale, [[rice, 1, true]], 'PARTIAL');
    await ret(sale, [[rice, 1, true]], 'PARTIAL');
    await tiesToLedger();
    await correct(S.engine, s, 'owner', 'sales_return', partialReturn, 'reverse');
    const rep = await tiesToLedger();
    expect(rep.bySku[teaSku]).toBe(540); // 180 back from the reversed return + 360 damaged
  });

  it('a date window that excludes everything shows nothing', async () => {
    const r = await reports.runReportDataQuery('financial', 'cost-of-goods-sold', { tenantId: s.tenantId, dateFrom: '2001-01-01', dateTo: '2001-01-02', branchId: null, limit: 500, offset: 0 });
    expect(r.rows).toEqual([]);
  });
});
