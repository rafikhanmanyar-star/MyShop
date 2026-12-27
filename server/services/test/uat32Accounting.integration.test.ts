/**
 * uat.32 (Rafi, 27 Dec): the three accounting and inventory corrections, on a throwaway database through the real services.
 *  1. Stock adjustments: losses to 51002 Inventory Shrinkage, opening stock to 31005 (stockAdjustmentPosting.ts).
 *  2. Returns not put back in stock keep their cost in cost of sales on the profit screens too.
 *  3. The Excel item and stock imports: the signed-in user, all-or-nothing, no duplicates, plain refusals naming the rows.
 * Runs in the edition the process starts with.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { accountNet, createShop, dropShop, purchase, sell, services, Shop } from '../corrections/test/kit.js';

const url = process.env.TEST_DATABASE_URL;
const LABEL = process.env.MYSHOP_EDITION || 'simple';

/** Every journal balances, and stock on hand equals its movements (opening stock has no batch until a purchase: N-3). */
async function assertBooks(db: any, tenantId: string) {
  const unbalanced = await db.query(
    `SELECT journal_entry_id FROM ledger_entries WHERE tenant_id = $1 GROUP BY journal_entry_id HAVING ABS(SUM(debit) - SUM(credit)) >= 0.005`, [tenantId]);
  expect(unbalanced).toEqual([]);
  const off = await db.query(
    `SELECT i.product_id FROM shop_inventory i WHERE i.tenant_id = $1 AND ABS(i.quantity_on_hand - COALESCE((SELECT SUM(m.quantity) FROM shop_inventory_movements m
       WHERE m.tenant_id = i.tenant_id AND m.product_id = i.product_id AND m.warehouse_id = i.warehouse_id), 0)) >= 0.0005`, [tenantId]);
  expect(off).toEqual([]);
}

describe.skipIf(!url)(`uat.32 accounting corrections: ${LABEL}`, () => {
  let S: Awaited<ReturnType<typeof services>>;
  const q = (sql: string, p: any[] = []) => S.db.query(sql, p);
  const shops: Shop[] = [];
  const newShop = async (tag: string) => { const s = await createShop(S.db, `uat32${tag}-${LABEL}`); shops.push(s); return s; };
  const adj = (s: Shop, productId: string, quantity: number, reason: string, warehouseId = s.warehouseId) =>
    S.shop.adjustInventory(s.tenantId, { productId, warehouseId, quantity, type: 'Adjustment', userId: s.owner, reason });
  const nets = async (s: Shop) => ({
    inv: await accountNet(S.db, s.tenantId, '11301'),
    obe: await accountNet(S.db, s.tenantId, '31005'),
    shrink: await accountNet(S.db, s.tenantId, '51002'),
  });
  /** Change in 11301, 31005 (credit positive) and 51002 (debit positive) caused by `fn`. */
  const delta = async (s: Shop, fn: () => Promise<unknown>) => {
    const a = await nets(s); await fn(); const b = await nets(s);
    const r = (n: number) => Math.round(n * 100) / 100 || 0;
    return { inv: r(b.inv - a.inv), obe: r(-(b.obe - a.obe)), shrink: r(b.shrink - a.shrink) };
  };

  beforeAll(async () => {
    process.env.DATABASE_URL = url;
    S = await services();
  });
  afterAll(async () => {
    for (const s of shops) await dropShop(S.db, s);
  });

  it('1: before the shop\'s first sale, opening stock and its corrections go to 31005; damage always to 51002; a bought item\'s count differences to 51002 unless Data Correction', async () => {
    const s = await newShop('a');
    const a = await s.product('Synthetic Rice', 50);
    expect(await delta(s, () => adj(s, a, 100, 'Found Stock'))).toEqual({ inv: 5000, obe: 5000, shrink: 0 }); // first stock: opening
    expect(await delta(s, () => adj(s, a, 20, 'Reconciliation: second shelf'))).toEqual({ inv: 1000, obe: 1000, shrink: 0 }); // opening in steps
    expect(await delta(s, () => adj(s, a, -3, 'Other'))).toEqual({ inv: -150, obe: -150, shrink: 0 }); // correcting the opening entry
    for (const reason of ['Damaged Goods', 'Theft/Loss', 'Expired Items: batch 4', 'Quality Control']) {
      expect(await delta(s, () => adj(s, a, -2, reason))).toEqual({ inv: -100, obe: 0, shrink: 100 }); // always a loss
    }
    expect(await delta(s, () => adj(s, a, 1, 'Damaged Goods'))).toEqual({ inv: 50, obe: 0, shrink: -50 }); // undoes a loss

    const b = await s.product('Synthetic Oil', 50);
    await purchase(S.procurement, s, [{ productId: b, qty: 10, cost: 50 }]);
    expect(await delta(s, () => adj(s, b, -2, 'count'))).toEqual({ inv: -100, obe: 0, shrink: 100 }); // bought: a real shortage
    expect(await delta(s, () => adj(s, b, 2, 'Found Stock'))).toEqual({ inv: 100, obe: 0, shrink: -100 }); // found again: no net loss
    expect(await delta(s, () => adj(s, b, 3, 'Data Correction: opening shelf'))).toEqual({ inv: 150, obe: 150, shrink: 0 });
    expect(await delta(s, () => adj(s, b, -1, 'Data Correction'))).toEqual({ inv: -50, obe: -50, shrink: 0 });
    await assertBooks(S.db, s.tenantId);
  });

  it('1: after the shop\'s first sale, differences go to 51002; a product\'s first stock in a warehouse is still opening; transfers and voids', async () => {
    const s = await newShop('b');
    const a = await s.product('Synthetic Tea', 50);
    const slow = await s.product('Synthetic Salt', 50); // never sold
    await adj(s, a, 10, 'Found Stock');
    await adj(s, slow, 10, 'Found Stock');
    await sell(S.shop, s, a, 1); // the shop's first sale ends opening for the whole shop
    expect(await delta(s, () => adj(s, slow, -2, 'Reconciliation'))).toEqual({ inv: -100, obe: 0, shrink: 100 }); // unsold item too
    expect(await delta(s, () => adj(s, slow, 2, 'Found Stock'))).toEqual({ inv: 100, obe: 0, shrink: -100 });
    expect(await delta(s, () => adj(s, slow, -1, 'Data Correction'))).toEqual({ inv: -50, obe: 0, shrink: 50 });
    const c = await s.product('Synthetic Soap', 50); // a product added later
    expect(await delta(s, () => adj(s, c, 4, 'Other'))).toEqual({ inv: 200, obe: 200, shrink: 0 }); // its opening quantity
    expect(await delta(s, () => adj(s, c, 1, 'Other'))).toEqual({ inv: 50, obe: 0, shrink: -50 }); // known case (a): later steps are gains
    const wh2 = (await q(`INSERT INTO shop_warehouses (tenant_id, name, code, is_active) VALUES ($1, 'Second Store', 'WH2', TRUE) RETURNING id`, [s.tenantId]))[0].id;
    expect(await delta(s, () => adj(s, a, 6, 'Found Stock', wh2))).toEqual({ inv: 300, obe: 300, shrink: 0 }); // first stock there
    expect(await delta(s, () => adj(s, a, -1, 'count', wh2))).toEqual({ inv: -50, obe: 0, shrink: 50 });
    // a transfer: both legs through 31005, no profit effect
    const t = await delta(s, async () => {
      await S.shop.adjustInventory(s.tenantId, { productId: a, warehouseId: s.warehouseId, quantity: -2, type: 'Transfer', userId: s.owner, referenceId: 'tr-1', reason: 'Transfer to WH2' });
      await S.shop.adjustInventory(s.tenantId, { productId: a, warehouseId: wh2, quantity: 2, type: 'Transfer', userId: s.owner, referenceId: 'tr-1', reason: 'Transfer from MAIN' });
    });
    expect(t).toEqual({ inv: 0, obe: 0, shrink: 0 });
    // a voided first sale does not reopen opening stock
    await q(`UPDATE shop_sales SET status = 'Void' WHERE tenant_id = $1`, [s.tenantId]);
    expect(await delta(s, () => adj(s, slow, -1, 'Other'))).toEqual({ inv: -50, obe: 0, shrink: 50 });
    await assertBooks(S.db, s.tenantId);
  });

  it('1: the HTTP body cannot claim an opening load; an item with no cost posts nothing', async () => {
    const s = await newShop('c');
    const a = await s.product('Synthetic Dal', 0);
    await q(`UPDATE shop_products SET cost_price = 0, average_cost = 0 WHERE id = $1`, [a]);
    expect(await delta(s, () => adj(s, a, 5, 'Found Stock'))).toEqual({ inv: 0, obe: 0, shrink: 0 });
    const src = await import('node:fs').then((fs) => fs.readFileSync(new URL('../../api/routes/shop.ts', import.meta.url), 'utf8'));
    expect(src).toMatch(/openingLoad: _openingLoad, countLine: _countLine, \.\.\.body/);
  });

  it('2: a return not put back in stock keeps its cost; the profit figures equal the ledger (gross profit, and stock losses)', async () => {
    const s = await newShop('d');
    const a = await s.product('Synthetic Ghee', 50);
    await purchase(S.procurement, s, [{ productId: a, qty: 20, cost: 50 }]);
    const lineOf = async (sale: any) => (await q(`SELECT id FROM shop_sale_items WHERE tenant_id = $1 AND sale_id = $2`, [s.tenantId, sale.id ?? sale]))[0].id;
    const sale = await sell(S.shop, s, a, 8, 100); // 800, cost 400
    await S.returns.createReturn(s.tenantId, { originalSaleId: sale.id ?? sale, returnType: 'PARTIAL', refundMethod: 'BANK', bankAccountId: s.bankId, items: [{ saleLineItemId: await lineOf(sale), quantity: 2, restock: true }], userId: s.owner });
    await S.returns.createReturn(s.tenantId, { originalSaleId: sale.id ?? sale, returnType: 'PARTIAL', refundMethod: 'BANK', bankAccountId: s.bankId, items: [{ saleLineItemId: await lineOf(sale), quantity: 1, restock: false }], userId: s.owner });
    await adj(s, a, -2, 'Damaged Goods'); // a stock loss of 100 in the same period
    const from = new Date(Date.now() - 86400000).toISOString();
    const to = new Date(Date.now() + 86400000).toISOString();
    const { getDailyReportService } = await import('../dailyReportService.js');
    const r: any = await getDailyReportService().getProfitForRange(s.tenantId, from, to, null);
    const income = -(await accountNet(S.db, s.tenantId, '41001')) - (await accountNet(S.db, s.tenantId, '42001'));
    const cogs = await accountNet(S.db, s.tenantId, '51001');
    expect(income).toBeCloseTo(500, 2); // 800 - 200 - 100
    expect(cogs).toBeCloseTo(300, 2); // 400 - 100 put back; the unrestocked unit's 50 stays
    expect(r.totalProfit).toBeCloseTo(income - cogs, 2); // 200, was 250 before uat.32
    expect(r.stockLosses).toBeCloseTo(100, 2);
    expect(await accountNet(S.db, s.tenantId, '51002')).toBeCloseTo(100, 2);
    const day: any = await getDailyReportService().getSummary(s.tenantId, new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Karachi' }), null);
    expect(day.netProfitDaily).toBeCloseTo(200, 2); // Day Summary line margin = gross profit
    await assertBooks(S.db, s.tenantId);
  });

  describe('3: Excel imports', () => {
    let s: Shop;
    let imp: any;
    const counts = async () => (await q(
      `SELECT (SELECT COUNT(*)::int FROM shop_products WHERE tenant_id = $1) p,
              (SELECT COUNT(*)::int FROM categories WHERE tenant_id = $1) c,
              (SELECT COUNT(*)::int FROM shop_inventory_movements WHERE tenant_id = $1) m,
              (SELECT COUNT(*)::int FROM journal_entries WHERE tenant_id = $1) j,
              (SELECT COALESCE(SUM(quantity_on_hand), 0)::float FROM shop_inventory WHERE tenant_id = $1) q,
              (SELECT COUNT(*)::int FROM purchase_bills WHERE tenant_id = $1) b`, [s.tenantId]))[0];
    beforeAll(async () => {
      s = await newShop('e');
      imp = (await import('../dataImportService.js')).getDataImportService();
    });

    it('items: the whole file or nothing; duplicate SKUs in any case, duplicate barcodes and text numbers are refused with their rows', async () => {
      const good = [
        { Name: 'Basmati 1kg', SKU: 'BAS-1', Barcode: '0012345', Category: 'Grocery', 'Cost Price': 200, 'Retail Price': 260 },
        { Name: 'چاول 5kg', SKU: 'BAS-5', Barcode: '', Category: 'Grocery', Subcategory: 'Rice', 'Cost Price': '950', 'Retail Price': 1200 },
      ];
      const before = await counts();
      const bad = [...good, { Name: 'Basmati 1kg again', SKU: 'bas-1', 'Cost Price': 10 }];
      let r = await imp.validateAndImportSkus(s.tenantId, bad, { canCreateCategories: true });
      expect(r.success).toBe(false);
      expect(r.errors).toEqual([expect.objectContaining({ row: 4, field: 'SKU' })]);
      r = await imp.validateAndImportSkus(s.tenantId, [...good, { Name: 'Other', SKU: 'OTH', Barcode: '0012345' }], { canCreateCategories: true });
      expect(r.errors).toEqual([expect.objectContaining({ row: 4, field: 'Barcode' })]);
      r = await imp.validateAndImportSkus(s.tenantId, [...good, { Name: 'Other', SKU: 'OTH', 'Cost Price': 'twelve' }], { canCreateCategories: true });
      expect(r.errors).toEqual([expect.objectContaining({ row: 4, field: 'Cost Price', message: 'Cost Price must be a number.' })]);
      // a failure part-way (the database refuses row 4) leaves no item and no category
      r = await imp.validateAndImportSkus(s.tenantId, [...good, { Name: 'Too dear', SKU: 'HUGE', 'Retail Price': 1e15 }], { canCreateCategories: true });
      expect(r.success).toBe(false);
      expect(await counts()).toEqual(before);
      r = await imp.validateAndImportSkus(s.tenantId, good, { canCreateCategories: true });
      expect(r).toMatchObject({ success: true, imported: 2 });
      expect((await q(`SELECT barcode FROM shop_products WHERE tenant_id = $1 AND sku = 'BAS-1'`, [s.tenantId]))[0].barcode).toBe('0012345');
      r = await imp.validateAndImportSkus(s.tenantId, good, { canCreateCategories: true }); // the same file again
      expect(r.success).toBe(false);
      expect(r.errors.map((e: any) => e.row)).toEqual([2, 2, 3]); // SKU and barcode of row 2, SKU of row 3
    });

    it('stock: posted as the signed-in user to 31005 with no purchase bill; refusals name the rows and write nothing; the same file twice is refused', async () => {
      const wh2 = (await q(`INSERT INTO shop_warehouses (tenant_id, name, code, is_active) VALUES ($1, 'Back Store', 'BACK', TRUE) RETURNING id`, [s.tenantId]))[0].id;
      expect(wh2).toBeTruthy();
      const file = [
        { SKU: 'bas-1', 'Warehouse Code': '', Quantity: 12.5 },
        { SKU: 'BAS-5', 'Warehouse Code': 'back', Quantity: '4' },
        { SKU: 'BAS-5', Quantity: 0 },
      ];
      const before = await counts();
      const refuse = async (rows: any[], row: number, field: string, msg: RegExp) => {
        const r = await imp.validateAndImportInventory(s.tenantId, rows, s.owner);
        expect(r.success).toBe(false);
        expect(r.errors).toEqual([expect.objectContaining({ row, field, message: expect.stringMatching(msg) })]);
        expect(await counts()).toEqual(before);
      };
      await refuse([...file, { SKU: 'BAS-1', Quantity: -1, 'Warehouse Code': 'BACK' }], 5, 'Quantity', /negative/);
      await refuse([...file, { SKU: 'BAS-1', Quantity: 2, 'Warehouse Code': 'NOPE' }], 5, 'Warehouse Code', /"NOPE" not found/);
      await refuse([...file, { SKU: 'BAS-1', Quantity: 'ten', 'Warehouse Code': 'BACK' }], 5, 'Quantity', /number/);
      await refuse([...file, { SKU: 'BAS-1', Quantity: 1 }], 5, 'SKU', /already in this file/);
      await refuse([...file, { SKU: 'NOPE-1', Quantity: 1 }], 5, 'SKU', /not found/);
      expect((await imp.validateAndImportInventory(s.tenantId, file, undefined)).success).toBe(false); // no signed-in user

      const obe0 = await accountNet(S.db, s.tenantId, '31005');
      const r = await imp.validateAndImportInventory(s.tenantId, file, s.owner);
      expect(r).toMatchObject({ success: true, imported: 2 });
      const after = await counts();
      expect(after.q).toBeCloseTo(16.5, 3);
      expect(after.b).toBe(before.b); // no purchase bill
      expect(after.m - before.m).toBe(2);
      expect(after.j - before.j).toBe(2);
      expect((await q(`SELECT DISTINCT user_id FROM shop_inventory_movements WHERE tenant_id = $1 AND reason = 'Opening stock (Excel import)'`, [s.tenantId])).map((x: any) => x.user_id)).toEqual([s.owner]);
      expect(-(await accountNet(S.db, s.tenantId, '31005')) + obe0).toBeCloseTo(12.5 * 200 + 4 * 950, 2);
      expect(await accountNet(S.db, s.tenantId, '51002')).toBeCloseTo(0, 2);

      const again = await imp.validateAndImportInventory(s.tenantId, file, s.owner); // the same file again
      expect(again.success).toBe(false);
      expect(again.errors.map((e: any) => e.row)).toEqual([2, 3]);
      expect(again.errors[0].message).toMatch(/already has stock .* use a stock count/);
      expect(await counts()).toEqual(after);
      // a later file for other items is still accepted
      await imp.validateAndImportSkus(s.tenantId, [{ Name: 'Sugar 1kg', SKU: 'SUG-1', 'Cost Price': 150 }], { canCreateCategories: true });
      expect((await imp.validateAndImportInventory(s.tenantId, [{ SKU: 'SUG-1', Quantity: 3 }], s.owner)).success).toBe(true);
      await assertBooks(S.db, s.tenantId);
    });

    it('stock: a failure part-way leaves nothing', async () => {
      await imp.validateAndImportSkus(s.tenantId, [{ Name: 'Flour', SKU: 'FL-1', 'Cost Price': 90 }, { Name: 'Salt', SKU: 'SA-1', 'Cost Price': 30 }], {});
      const before = await counts();
      const shop: any = S.shop;
      const real = shop.adjustLocked;
      let n = 0;
      shop.adjustLocked = async function (...args: any[]) { if (++n === 2) throw new Error('disk full'); return real.apply(this, args); };
      try {
        const r = await imp.validateAndImportInventory(s.tenantId, [{ SKU: 'FL-1', Quantity: 5 }, { SKU: 'SA-1', Quantity: 5 }], s.owner);
        expect(r).toEqual({ success: false, errors: [{ row: 3, message: 'disk full. Nothing was imported.' }] });
      } finally { shop.adjustLocked = real; }
      expect(await counts()).toEqual(before);
    });
  });
});
