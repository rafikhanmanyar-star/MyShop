/**
 * WP-17a review item 1: a partly sold bill, followed by a later receipt, a later sale and a payment on the later
 * bill, then Reverse / Edit. Every report that shows cost of goods sold, profit, inventory value or what the shop
 * owes the supplier is measured before and after; the changes must match the correction's own journal, and the
 * intervening transactions must be untouched. Throwaway PostgreSQL only.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { accountNet, assertBooks, correct, createShop, dropShop, purchase, sell, services, Shop, snapshot } from './kit.js';

const url = process.env.TEST_DATABASE_URL;
const WIDE = { dateFrom: '2000-01-01', dateTo: '2099-12-31' };

describe.skipIf(!url)('consumed stock in reports (real PostgreSQL)', () => {
  let S: Awaited<ReturnType<typeof services>>;
  let reports: typeof import('../../reporting/reportQueryRunner.js');
  let daily: ReturnType<typeof import('../../dailyReportService.js').getDailyReportService>;
  let tz: typeof import('../../../utils/shopTimezone.js');
  const shops: Shop[] = [];

  beforeAll(async () => {
    process.env.DATABASE_URL = url;
    S = await services();
    reports = await import('../../reporting/reportQueryRunner.js');
    daily = (await import('../../dailyReportService.js')).getDailyReportService();
    tz = await import('../../../utils/shopTimezone.js');
  });
  afterAll(async () => {
    for (const s of shops) await dropShop(S.db, s);
  });

  const report = (s: Shop, cat: string, slug: string, branchId: string | null = null) =>
    reports.runReportDataQuery(cat, slug, { tenantId: s.tenantId, ...WIDE, branchId, limit: 500, offset: 0 });

  /** Every figure a shop owner sees for cost, profit, stock value and the supplier, in one object. */
  async function measure(s: Shop, productId: string) {
    const sku = (await S.db.query(`SELECT sku FROM shop_products WHERE id = $1`, [productId]))[0].sku;
    const today = tz.todayYmdInTimezone(await tz.resolveTenantTimezone(s.tenantId));
    const fin = await S.accounting.getFinancialSummary(s.tenantId);
    const cogsRep = await report(s, 'financial', 'cost-of-goods-sold');
    const turns = await report(s, 'inventory', 'inventory-turnover');
    const valuation = await report(s, 'inventory', 'inventory-valuation');
    const pl = await report(s, 'financial', 'profit-loss');
    const plRow = (t: string) => pl.rows.find((r) => r[0] === t)!;
    const sup = await report(s, 'suppliers', 'supplier-ledger');
    expect(sup.columns.slice(3)).toEqual(['Debit', 'Credit', 'Payable balance']);
    const supplierLines = sup.rows.filter((r) => r[0] === 'Al-Noor Traders');
    expect(supplierLines.length).toBeGreaterThan(0);
    const ledger = await S.procurement.getSupplierLedger(s.tenantId, s.vendorId);
    const batch = await S.db.query(`SELECT COALESCE(SUM(quantity_remaining * cost_price), 0) AS v FROM inventory_batches WHERE tenant_id = $1`, [s.tenantId]);
    const lastCost = await S.db.query(
      `SELECT COALESCE(SUM(i.quantity_on_hand * p.cost_price), 0) AS v FROM shop_inventory i
       JOIN shop_products p ON p.id = i.product_id AND p.tenant_id = i.tenant_id WHERE i.tenant_id = $1`,
      [s.tenantId]
    );
    const revenue = await S.db.query(`SELECT COALESCE(SUM(subtotal), 0) AS r FROM shop_sale_items WHERE tenant_id = $1`, [s.tenantId]);
    return {
      glCogs: await accountNet(S.db, s.tenantId, '51001'),
      glInventory: await accountNet(S.db, s.tenantId, '11301'),
      glPayables: -(await accountNet(S.db, s.tenantId, '21101')),
      summaryCogs: fin.totalCOGS,
      summaryGrossProfit: fin.grossProfit,
      summaryInventoryValue: fin.inventoryValuation,
      plExpense: Number(plRow('Cost of goods sold')[1]),
      plIncome: Number(plRow('Income')[1]),
      reportCogsSku: Number(cogsRep.rows.find((r) => r[0] === sku)?.[1] ?? 0),
      reportCogsNotes: cogsRep.notes ?? [],
      turnsCogs: Number(turns.rows[0][0]),
      turnsNotes: turns.notes ?? [],
      valuationReport: valuation.rows.reduce((a, r) => { expect(valuation.columns[4]).toBe('Cost'); expect(r[4]).not.toBeNull(); return a + Number(r[4]); }, 0),
      dailyProfit: (await daily.getSummary(s.tenantId, today, null)).netProfitDaily,
      rangeProfit: (await daily.getProfitForRange(s.tenantId, '2000-01-01T00:00:00.000Z', '2100-01-01T00:00:00.000Z', null)).totalProfit,
      batchValue: Number(batch[0].v),
      onHandAtCostPrice: Number(lastCost[0].v),
      onHand: Number((await S.db.query(`SELECT COALESCE(SUM(quantity_on_hand), 0) AS q FROM shop_inventory WHERE tenant_id = $1`, [s.tenantId]))[0].q),
      revenue: Number(revenue[0].r),
      supplierOutstanding: Number(ledger.outstandingBySupplier[s.vendorId] ?? 0),
      supplierReportBilled: supplierLines.reduce((sum, line) => sum + Number(line[4]), 0),
      supplierReportOpen: Number(supplierLines.at(-1)![5]),
    };
  }
  type M = Awaited<ReturnType<typeof measure>>;
  const delta = (a: M, b: M, k: keyof M) => Math.round(((b[k] as number) - (a[k] as number)) * 100) / 100;

  /**
   * Bill A 20 @ 100 → sale 12 (from A) → bill B 15 @ 120 → sale 2 (FEFO: A) → payment 500 on B.
   * A is then 14 of 20 sold, 6 left; B is untouched with 15.
   */
  async function scenario() {
    const s = await createShop(S.db, 'wp17-consumed');
    shops.push(s);
    const p = await s.product('Nido 400g', 100);
    const billA = await purchase(S.procurement, s, [{ productId: p, qty: 20, cost: 100 }]);
    await sell(S.shop, s, p, 12, 150);
    const billB = await purchase(S.procurement, s, [{ productId: p, qty: 15, cost: 120 }]);
    await sell(S.shop, s, p, 2, 150);
    const pay = await S.procurement.recordSupplierPayment(s.tenantId, {
      supplierId: s.vendorId, amount: 500, paymentMethod: 'Cash', bankAccountId: s.cashId,
      paymentDate: new Date().toISOString().slice(0, 10), allocations: [{ purchaseBillId: billB, amount: 500 }],
    });
    const intervening = async () => ({
      sales: await S.db.query(`SELECT * FROM shop_sales WHERE tenant_id = $1 ORDER BY id`, [s.tenantId]),
      saleItems: await S.db.query(`SELECT * FROM shop_sale_items WHERE tenant_id = $1 ORDER BY id`, [s.tenantId]),
      billB: await snapshot(S.db, 'purchase_bills', [billB]),
      billBRow: (await S.db.query(`SELECT paid_amount, balance_due, correction_status FROM purchase_bills WHERE id = $1`, [billB]))[0],
      billBItems: await S.db.query(`SELECT * FROM purchase_bill_items WHERE purchase_bill_id = $1 ORDER BY id`, [billB]),
      payment: await S.db.query(`SELECT * FROM supplier_payments WHERE id = $1`, [pay]),
      allocations: await S.db.query(`SELECT * FROM purchase_bill_payments WHERE supplier_payment_id = $1 ORDER BY id`, [pay]),
      saleJournals: await S.db.query(
        `SELECT je.id, je.reference, je.date, le.account_id, le.debit, le.credit FROM journal_entries je
         JOIN ledger_entries le ON le.journal_entry_id = je.id WHERE je.tenant_id = $1 AND je.source_module <> 'Purchases' ORDER BY je.id, le.id`,
        [s.tenantId]
      ),
    });
    return { s, p, billA, billB, intervening };
  }

  /** What every scenario must satisfy after the correction, whatever the case. */
  async function reconciles(s: Shop, m: M) {
    // Sale-line COGS (sale cost at the time + correction adjustments) = the GL; profit = revenue − that COGS.
    expect(m.reportCogsSku).toBeCloseTo(m.glCogs, 2);
    expect(m.turnsCogs).toBeCloseTo(m.glCogs, 2);
    expect(m.summaryCogs).toBeCloseTo(m.glCogs, 2);
    expect(m.rangeProfit).toBeCloseTo(m.revenue - m.glCogs, 2);
    expect(m.dailyProfit).toBeCloseTo(m.revenue - m.glCogs, 2);
    // Stock value: batches = GL inventory (no tax on these bills) = average-cost summary (average cost is
    // recomputed from the batches). The historical report should reflect the recorded movement costs.
    expect(m.glInventory).toBeCloseTo(m.batchValue, 2);
    // average_cost is stored to 2 decimals, so on hand × average cost is within half a paisa per unit.
    expect(Math.abs(m.summaryInventoryValue - m.batchValue)).toBeLessThanOrEqual(0.005 * m.onHand + 0.005);
    expect(m.valuationReport).toBeCloseTo(m.batchValue, 2);
    // Supplier: open balance in the ledger, the report and the GL agree.
    expect(m.supplierOutstanding).toBeCloseTo(m.supplierReportOpen, 2);
    expect(m.glPayables).toBeCloseTo(m.supplierReportOpen, 2);
    await assertBooks(S.db, s.tenantId);
  }

  it('T22b: Reverse — the 14 sold units are re-costed from bill B (+280); every report moves by exactly that; later sales, bill B and its payment untouched', async () => {
    const { s, p, billA, intervening } = await scenario();
    const before = await measure(s, p);
    const i0 = await intervening();
    expect(before.reportCogsNotes).toEqual([]); // no correction yet: no adjustment and no note
    expect(before.glCogs).toBe(1400);
    // Before any correction: the last-cost report (21 × 120) already differs from the batches (6 × 100 + 15 × 120).
    expect([before.onHandAtCostPrice, before.valuationReport, before.batchValue]).toEqual([2520, 2400, 2400]);

    const { preview } = await correct(S.engine, s, 'owner', 'purchase_bill', billA, 'reverse');
    expect(preview.preview.warnings.find((w: any) => w.code === 'STOCK_ALREADY_SOLD').text).toMatch(/14 of 20 units.*14 from batch .* at 120.*rises by 280\.00/);
    const after = await measure(s, p);

    expect(delta(before, after, 'glCogs')).toBe(280);
    expect(delta(before, after, 'summaryCogs')).toBe(280);
    expect(delta(before, after, 'plExpense')).toBe(280);
    expect(delta(before, after, 'reportCogsSku')).toBe(280);
    expect(delta(before, after, 'turnsCogs')).toBe(280);
    expect(delta(before, after, 'dailyProfit')).toBe(-280);
    expect(delta(before, after, 'rangeProfit')).toBe(-280);
    expect(delta(before, after, 'summaryGrossProfit')).toBe(-280);
    expect(delta(before, after, 'plIncome')).toBe(0);
    expect(delta(before, after, 'revenue')).toBe(0);
    // 6 left of A (600) + 14 of B used in their place (1680) leave stock; GL inventory moves the same.
    expect(delta(before, after, 'batchValue')).toBe(-2280);
    expect(delta(before, after, 'glInventory')).toBe(-2280);
    expect(after.batchValue).toBe(120); // 1 unit of B left
    expect(delta(before, after, 'supplierOutstanding')).toBe(-2000);
    expect(delta(before, after, 'supplierReportOpen')).toBe(-2000);
    expect(delta(before, after, 'supplierReportBilled')).toBe(-2000);
    expect(delta(before, after, 'glPayables')).toBe(-2000);
    // CB-1: this scenario's sales have no branch, so the adjustment is in no branch and the all-branches view says so.
    const unattributed = 'Rs 280 of the correction cost adjustments included here is not attributed to any branch, so branch views add up to this total less that amount.';
    expect(after.reportCogsNotes).toEqual([reports.COGS_ADJUSTMENT_NOTE, unattributed]);
    expect(after.turnsNotes).toEqual([reports.COGS_ADJUSTMENT_NOTE, unattributed, expect.stringContaining('closing inventory across shop warehouses')]);

    const adj = await S.db.query(`SELECT product_id, quantity, amount, source_id FROM cogs_adjustments WHERE tenant_id = $1`, [s.tenantId]);
    expect(adj.map((a: any) => [a.product_id, Number(a.quantity), Number(a.amount), a.source_id])).toEqual([[p, 14, 280, billA]]);
    const i1 = await intervening();
    expect(i1).toEqual(i0);
    await reconciles(s, after);
  });

  it('T25b: Edit the cost to 90 — the 14 sold units stay with A-A at 90 (−140); reports move by exactly that; intervening untouched', async () => {
    const { s, p, billA, intervening } = await scenario();
    const before = await measure(s, p);
    const i0 = await intervening();
    const edited = {
      items: [{ productId: p, quantity: 20, unitCost: 90, taxAmount: 0, subtotal: 1800, expiryDate: '2099-12-31' }],
      subtotal: 1800, taxTotal: 0, totalAmount: 1800,
    };
    const { preview } = await correct(S.engine, s, 'owner', 'purchase_bill', billA, 'edit', { edited });
    expect(preview.preview.warnings.find((w: any) => w.code === 'STOCK_ALREADY_SOLD').text).toMatch(/14 stay with the corrected bill.*falls by 140\.00/);
    const after = await measure(s, p);
    for (const k of ['glCogs', 'summaryCogs', 'plExpense', 'reportCogsSku', 'turnsCogs'] as const) expect(delta(before, after, k), k).toBe(-140);
    for (const k of ['dailyProfit', 'rangeProfit', 'summaryGrossProfit'] as const) expect(delta(before, after, k), k).toBe(140);
    // 6 left of A move from 100 to 90 (−60); the sold 14 leave A-A at 90 and the COGS line puts 140 back.
    expect(delta(before, after, 'batchValue')).toBe(-60);
    expect(after.valuationReport).toBe(2340);
    expect(after.onHandAtCostPrice).toBe(21 * 90); // last purchase cost is now A-A's 90
    expect(delta(before, after, 'glInventory')).toBe(-60);
    for (const k of ['supplierOutstanding', 'supplierReportOpen', 'glPayables'] as const) expect(delta(before, after, k), k).toBe(-200);
    const adj = await S.db.query(`SELECT quantity, amount FROM cogs_adjustments WHERE tenant_id = $1`, [s.tenantId]);
    expect(adj.map((a: any) => [Number(a.quantity), Number(a.amount)])).toEqual([[14, -140]]);
    expect(await intervening()).toEqual(i0);
    await reconciles(s, after);
  });

  it('T25c: Edit to 10 units (fewer than the 14 sold) — 10 carried at 100, 4 re-costed from bill B (+80); reports agree', async () => {
    const { s, p, billA, intervening } = await scenario();
    const before = await measure(s, p);
    const i0 = await intervening();
    const edited = {
      items: [{ productId: p, quantity: 10, unitCost: 100, taxAmount: 0, subtotal: 1000, expiryDate: '2099-12-31' }],
      subtotal: 1000, taxTotal: 0, totalAmount: 1000,
    };
    await correct(S.engine, s, 'owner', 'purchase_bill', billA, 'edit', { edited });
    const after = await measure(s, p);
    for (const k of ['glCogs', 'reportCogsSku', 'turnsCogs', 'summaryCogs'] as const) expect(delta(before, after, k), k).toBe(80);
    expect(delta(before, after, 'rangeProfit')).toBe(-80);
    expect(delta(before, after, 'batchValue')).toBe(-1080); // A's 6 (600) + 4 of B (480)
    expect(delta(before, after, 'glInventory')).toBe(-1080);
    expect(delta(before, after, 'supplierOutstanding')).toBe(-1000);
    expect(await intervening()).toEqual(i0);
    await reconciles(s, after);
    // Then Reverse the corrected bill A-A: its 10 sold units are re-costed from bill B too (10 × 20 more).
    const corrected = (await S.db.query(`SELECT id FROM purchase_bills WHERE corrected_from_id = $1`, [billA]))[0].id;
    const m1 = after;
    await correct(S.engine, s, 'owner', 'purchase_bill', corrected, 'reverse');
    const m2 = await measure(s, p);
    expect(delta(m1, m2, 'glCogs')).toBe(200);
    expect(delta(m1, m2, 'reportCogsSku')).toBe(200);
    expect(delta(m1, m2, 'rangeProfit')).toBe(-200);
    expect(delta(m1, m2, 'supplierOutstanding')).toBe(-1000);
    await reconciles(s, m2);
  });

  it('CB-1: sales without a branch — the adjustment is in no branch, said so in branch and all-branches views; the all-branches view includes it', async () => {
    const { s, p, billA } = await scenario();
    await correct(S.engine, s, 'owner', 'purchase_bill', billA, 'reverse');
    const branch = await report(s, 'financial', 'cost-of-goods-sold', 'some-branch');
    expect(branch.notes?.[0]).toBe(reports.COGS_ADJUSTMENT_BRANCH_NOTE);
    expect(branch.notes?.[1]).toMatch(/of correction cost adjustments in this period is not attributed to any branch, so it is not in this branch's figures/);
    await expect(report(s, 'inventory', 'inventory-turnover', 'some-branch')).rejects.toThrow(/This branch has no stock location of its own/);
    const turns = await report(s, 'inventory', 'inventory-turnover', s.warehouseId);
    expect(turns.notes?.[1]).toMatch(/not attributed to any branch/);
    expect(Number(turns.rows[0][0])).toBe(0);
    const reasons = await S.db.query(
      `SELECT DISTINCT x.basis, x.reason FROM cogs_adjustment_allocations x JOIN cogs_adjustments a ON a.id = x.adjustment_id WHERE a.tenant_id = $1`,
      [s.tenantId]
    );
    expect(reasons.map((r: any) => r.reason)).toContain('The sale has no branch.');
    const all = await measure(s, p);
    expect(all.reportCogsSku).toBeCloseTo(all.glCogs, 2);
  });
});
