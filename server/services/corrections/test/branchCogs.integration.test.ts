/**
 * CB-1 (tracker §5): branch attribution of correction COGS (migration 094, cogsAttribution.ts, cogsReads.ts).
 * Owner decision D1 (2026-09-27): each batch is attributed on its own evidence; a batch's units are split by sale
 * line only when they were all re-costed at the same unit cost difference, otherwise the batch is unallocated.
 * Two branches sell units of the same bill batch; one sale is reversed first; one unit is written off. Reverse,
 * Edit and a return reversal then re-cost consumed units. For every view:
 *   branch A + branch B + not attributed = all branches, for profit, COGS by SKU and inventory turns;
 *   all branches = the GL COGS the corrections posted = Σ adjustments = Σ allocation rows;
 * units without a recorded sale line, and a split that cannot be trusted, are recorded as not attributed with
 * their reason, never put into a branch. Closed Z-slips are unchanged. Throwaway PostgreSQL only.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { accountNet, assertBooks, correct, createShop, dropShop, purchase, services, Shop } from './kit.js';
import { returnLines, sellLines, terminal } from './saleKit.js';

const url = process.env.TEST_DATABASE_URL;

describe.skipIf(!url)('branch attribution of correction COGS (real PostgreSQL)', () => {
  let S: Awaited<ReturnType<typeof services>>;
  let runner: typeof import('../../reporting/reportQueryRunner.js');
  let daily: ReturnType<typeof import('../../dailyReportService.js').getDailyReportService>;
  let tz: typeof import('../../../utils/shopTimezone.js');
  const shops: Shop[] = [];
  let edition: string | undefined;
  beforeAll(async () => {
    process.env.DATABASE_URL = url;
    edition = process.env.MYSHOP_EDITION;
    process.env.MYSHOP_EDITION = 'simple';
    S = await services();
    runner = await import('../../reporting/reportQueryRunner.js');
    daily = (await import('../../dailyReportService.js')).getDailyReportService();
    tz = await import('../../../utils/shopTimezone.js');
  });
  afterAll(async () => {
    for (const s of shops) await dropShop(S.db, s);
    process.env.MYSHOP_EDITION = edition;
  });

  async function shopWithBranches() {
    const s = await createShop(S.db, 'wp17-cb1');
    shops.push(s);
    const branch = async (name: string) =>
      (await S.db.query(`INSERT INTO shop_branches (tenant_id, name, code) VALUES ($1, $2, $3) RETURNING id`, [s.tenantId, name, `${name}-${Date.now()}`]))[0].id as string;
    return { s, A: await branch('A'), B: await branch('B') };
  }

  /** Every view that carries correction COGS, for today: profit, COGS by SKU, inventory turns — per branch and all. */
  async function views(s: Shop, branches: string[]) {
    const today = tz.todayYmdInTimezone(await tz.resolveTenantTimezone(s.tenantId));
    const range = { tenantId: s.tenantId, dateFrom: today, dateTo: today, limit: 500, offset: 0 };
    const one = async (b: string | null) => {
      const sum = await daily.getSummary(s.tenantId, today, b);
      const cogs = await runner.runReportDataQuery('financial', 'cost-of-goods-sold', { ...range, branchId: b });
      const turns = await runner.runReportDataQuery('inventory', 'inventory-turnover', { ...range, branchId: b });
      const bySku = Object.fromEntries(cogs.rows.map((r: any) => [r[0], Number(r[1])]));
      return { profit: sum.netProfitDaily, correctionCogs: sum.correctionCogs ?? null, bySku, turnsCogs: Number(turns.rows[0][0]), notes: [...(cogs.notes ?? []), ...(turns.notes ?? [])] };
    };
    const out: Record<string, any> = { all: await one(null) };
    for (const b of branches) out[b] = await one(b);
    // Per SKU, the part of the correction adjustments in no branch (from the same reader the reports use).
    const { calendarDayBoundsIso } = tz;
    const bounds = calendarDayBoundsIso(await tz.resolveTenantTimezone(s.tenantId), today);
    const perProduct = await (await import('../cogsReads.js')).correctionCogsByProduct(S.db, s.tenantId, bounds.start, bounds.end, null);
    out.unBySku = Object.fromEntries([...perProduct.values()].map((x) => [x.sku, x.unallocated]));
    return out;
  }

  const r2 = (n: number) => Math.round(n * 100) / 100;
  /** Σ branches + not attributed = all branches, in every view; returns the not-attributed amount. */
  function reconciles(v: Record<string, any>, branches: string[], label: string) {
    const un = v.all.correctionCogs?.unallocated ?? 0;
    const sum = (f: (x: any) => number) => r2(branches.reduce((a, b) => a + f(v[b]), 0));
    expect(r2(sum((x) => x.profit) - un), `${label}: profit`).toBe(r2(v.all.profit));
    expect(r2(sum((x) => x.turnsCogs) + un), `${label}: inventory turns COGS`).toBe(r2(v.all.turnsCogs));
    for (const sku of Object.keys(v.all.bySku)) {
      expect(r2(sum((x) => x.bySku[sku] ?? 0) + (v.unBySku[sku] ?? 0)), `${label}: COGS of ${sku}`).toBe(r2(v.all.bySku[sku]));
    }
    for (const b of branches) expect(v[b].correctionCogs?.unallocated ?? 0, `${label}: branch ${b} reports the same not-attributed amount`).toBe(un);
    return un;
  }

  async function allocations(s: Shop) {
    return (await S.db.query(
      `SELECT x.branch_id, x.basis, x.reason, SUM(x.quantity) AS q, SUM(x.amount) AS amt
       FROM cogs_adjustment_allocations x JOIN cogs_adjustments a ON a.id = x.adjustment_id AND a.tenant_id = x.tenant_id
       WHERE a.tenant_id = $1 GROUP BY x.branch_id, x.basis, x.reason ORDER BY x.branch_id NULLS LAST, x.basis`,
      [s.tenantId]
    )).map((r: any) => [r.branch_id, r.basis, Number(r.q), Number(r.amt), r.reason]);
  }

  it('Reverse: units of one bill sold in two branches, a reversed sale and a write-off — split by units, the write-off not attributed; every view reconciles with the GL; Z-slip unchanged', async () => {
    const { s, A, B } = await shopWithBranches();
    const t = await terminal(S.db, s);
    const p = await s.product('Rice', 100);
    const bill1 = await purchase(S.procurement, s, [{ productId: p, qty: 10, cost: 100 }]);
    const shift = await S.shifts.startShift(s.tenantId, s.cashier, t, 0);
    await sellLines(S.shop, s, [[p, 3, 150]], { branchId: A, shiftId: shift.id, terminalId: t });
    await sellLines(S.shop, s, [[p, 2, 150]], { branchId: B, shiftId: shift.id, terminalId: t });
    const undone = await sellLines(S.shop, s, [[p, 1, 150]], { branchId: B, shiftId: shift.id, terminalId: t });
    const st = await S.shifts.getShiftStats(s.tenantId, shift.id);
    await S.shifts.closeShift(s.tenantId, shift.id, { closingCashActual: st.expectedCash });
    const z = (await S.db.query(`SELECT z_snapshot::text AS z FROM cashier_shifts WHERE id = $1`, [shift.id]))[0].z;
    await correct(S.engine, s, 'owner', 'sale', undone, 'reverse'); // its unit goes back into bill 1's batch
    await S.shop.adjustInventory(s.tenantId, { productId: p, warehouseId: s.warehouseId, quantity: -1, type: 'Adjustment', reason: 'Damaged', userId: s.owner });
    await purchase(S.procurement, s, [{ productId: p, qty: 10, cost: 120 }]); // replacement stock
    const before = await views(s, [A, B]);
    const glBefore = await accountNet(S.db, s.tenantId, '51001');

    await correct(S.engine, s, 'owner', 'purchase_bill', bill1, 'reverse'); // 6 consumed units re-costed 100 → 120

    const after = await views(s, [A, B]);
    expect(r2((await accountNet(S.db, s.tenantId, '51001')) - glBefore), 'GL COGS').toBe(120);
    const byBranch = (rows: any[]) => [...rows].sort((x, y) => String(x[0] === A ? 'A' : x[0] === B ? 'B' : 'Z').localeCompare(y[0] === A ? 'A' : y[0] === B ? 'B' : 'Z'));
    expect(byBranch(await allocations(s))).toEqual([
      [A, 'sale_line', 3, 60, null],
      [B, 'sale_line', 2, 40, null],
      [null, 'unallocated', 1, 20, 'Units consumed without a recorded sale line (sold before batch recording, written off, or taken by another correction).'],
    ]);
    expect(r2(after[A].profit - before[A].profit)).toBe(-60);
    expect(r2(after[B].profit - before[B].profit)).toBe(-40);
    expect(r2(after.all.profit - before.all.profit)).toBe(-120);
    expect(after.all.correctionCogs).toEqual({ total: 120, unallocated: 20, branch: 120 });
    expect(after[A].correctionCogs).toEqual({ total: 120, unallocated: 20, branch: 60 });
    expect(r2(after.all.bySku[`${s.tenantId}-Rice`] ?? Object.values(after.all.bySku)[0]) - r2(Object.values(before.all.bySku)[0] ?? 0)).toBe(120);
    expect(r2(Object.values(after[A].bySku)[0] - Object.values(before[A].bySku)[0])).toBe(60);
    expect(r2(Object.values(after[B].bySku)[0] - Object.values(before[B].bySku)[0])).toBe(40);
    expect(reconciles(after, [A, B], 'after reverse')).toBe(20);
    expect(after[A].notes.join(' ')).toMatch(/Rs 20 of correction cost adjustments in this period is not attributed to any branch/);
    expect(after.all.notes.join(' ')).toMatch(/Rs 20 of the correction cost adjustments included here is not attributed to any branch/);
    expect((await S.db.query(`SELECT z_snapshot::text AS z FROM cashier_shifts WHERE id = $1`, [shift.id]))[0].z).toBe(z);
    await assertBooks(S.db, s.tenantId);
  });

  it('Edit: units carried to the corrected bill at the new cost go to the branch that sold them; a return reversal goes to the branch that bought the returned units', async () => {
    const { s, A, B } = await shopWithBranches();
    const tea = await s.product('Tea', 100);
    const billT = await purchase(S.procurement, s, [{ productId: tea, qty: 10, cost: 100 }]);
    await sellLines(S.shop, s, [[tea, 4, 150]], { branchId: A });
    const before = await views(s, [A, B]);
    const edited = { items: [{ productId: tea, quantity: 10, unitCost: 90, taxAmount: 0, subtotal: 900, expiryDate: '2099-12-31' }], subtotal: 900, taxTotal: 0, totalAmount: 900 };
    const gl0 = await accountNet(S.db, s.tenantId, '51001');
    await correct(S.engine, s, 'owner', 'purchase_bill', billT, 'edit', { edited }); // 4 carried at 90: −40
    const mid = await views(s, [A, B]);
    expect(r2((await accountNet(S.db, s.tenantId, '51001')) - gl0)).toBe(-40);
    expect(r2(mid[A].profit - before[A].profit)).toBe(40);
    expect(r2(mid[B].profit - before[B].profit)).toBe(0);
    expect(mid.all.correctionCogs).toEqual({ total: -40, unallocated: 0, branch: -40 });
    expect(reconciles(mid, [A, B], 'after edit')).toBe(0);

    // Return reversal: A sells 3 Oil, 2 come back into the return's batch and B sells them; reversing the return
    // re-costs those 2 from other stock (bill at 130): +60, B's.
    const oil = await s.product('Oil', 100);
    await purchase(S.procurement, s, [{ productId: oil, qty: 3, cost: 100 }]);
    const sale = await sellLines(S.shop, s, [[oil, 3, 150]], { branchId: A });
    const ret = await returnLines(S.returns, S.db, s, sale, 'CASH', [[oil, 2]], 'PARTIAL');
    await sellLines(S.shop, s, [[oil, 2, 150]], { branchId: B });
    await purchase(S.procurement, s, [{ productId: oil, qty: 5, cost: 130 }]);
    const m1 = await views(s, [A, B]);
    const gl1 = await accountNet(S.db, s.tenantId, '51001');
    await correct(S.engine, s, 'owner', 'sales_return', ret, 'reverse');
    const m2 = await views(s, [A, B]);
    const glDelta = r2((await accountNet(S.db, s.tenantId, '51001')) - gl1);
    const adj = (await S.db.query(`SELECT amount FROM cogs_adjustments WHERE tenant_id = $1 AND source_entity = 'sales_return'`, [s.tenantId]))[0];
    expect(Number(adj.amount)).toBe(60);
    const retAlloc = (await allocations(s)).filter((a) => a[3] === 60);
    expect(retAlloc).toEqual([[B, 'sale_line', 2, 60, null]]);
    expect(r2(m2[B].correctionCogs!.branch - (m1[B].correctionCogs?.branch ?? 0))).toBe(60);
    expect(r2(m2.all.correctionCogs!.total - m1.all.correctionCogs!.total)).toBe(60);
    expect(glDelta).toBe(r2(200 + 60)); // the return's COGS reversal (2 × 100) plus the re-costing
    expect(reconciles(m2, [A, B], 'after return reversal')).toBe(0);
    await assertBooks(S.db, s.tenantId);
  });

  /** Allocation rows with their evidence: branch, batch, unit cost difference, units, amount. */
  async function evidence(s: Shop) {
    return (await S.db.query(
      `SELECT x.branch_id, x.batch_id, x.unit_cost_difference AS d, x.quantity AS q, x.amount, x.basis, x.reason
       FROM cogs_adjustment_allocations x WHERE x.tenant_id = $1 ORDER BY x.amount`,
      [s.tenantId]
    )).map((r: any) => ({ branch: r.branch_id, batch: r.batch_id, d: r.d == null ? null : Number(r.d), q: Number(r.q), amount: Number(r.amount), basis: r.basis, reason: r.reason }));
  }
  const batchOf = async (bill: string, cost: number) =>
    (await S.db.query(`SELECT id FROM inventory_batches WHERE purchase_bill_id = $1 AND cost_price = $2`, [bill, cost]))[0].id as string;

  it('D1, one adjustment over two batches with different cost differences: each branch gets exactly its own units × its batch difference, not a pooled proportion; views and GL reconcile', async () => {
    const { s, A, B } = await shopWithBranches();
    const p = await s.product('Rice', 100);
    // One bill, two lines of the same product and warehouse (one cogs_adjustments row): X 4 @ 100 expires first, Y 4 @ 80.
    const bill1 = await purchase(S.procurement, s, [
      { productId: p, qty: 4, cost: 100, expiry: '2098-01-01' },
      { productId: p, qty: 4, cost: 80, expiry: '2099-12-31' },
    ]);
    const [X, Y] = [await batchOf(bill1, 100), await batchOf(bill1, 80)];
    await sellLines(S.shop, s, [[p, 4, 150]], { branchId: A }); // FEFO: all of X
    await sellLines(S.shop, s, [[p, 3, 150]], { branchId: B }); // then 3 of Y
    const rec = await S.db.query(`SELECT batch_id, SUM(quantity) AS q FROM sale_batch_allocations WHERE tenant_id = $1 GROUP BY batch_id`, [s.tenantId]);
    expect(Object.fromEntries(rec.map((r: any) => [r.batch_id, Number(r.q)]))).toEqual({ [X]: 4, [Y]: 3 });
    await purchase(S.procurement, s, [{ productId: p, qty: 20, cost: 120 }]); // replacement stock
    const before = await views(s, [A, B]);
    const gl0 = await accountNet(S.db, s.tenantId, '51001');

    await correct(S.engine, s, 'owner', 'purchase_bill', bill1, 'reverse'); // X: 4 × (+20) = 80; Y: 3 × (+40) = 120

    const adj = await S.db.query(`SELECT amount FROM cogs_adjustments WHERE tenant_id = $1`, [s.tenantId]);
    expect(adj.map((a: any) => Number(a.amount))).toEqual([200]);
    expect(r2((await accountNet(S.db, s.tenantId, '51001')) - gl0), 'GL COGS').toBe(200);
    expect((await evidence(s)).map(({ reason, ...r }) => r)).toEqual([
      { branch: A, batch: X, d: 20, q: 4, amount: 80, basis: 'sale_line' },
      { branch: B, batch: Y, d: 40, q: 3, amount: 120, basis: 'sale_line' },
    ]); // a pooled split by units would have given A 114.29 and B 85.71
    const after = await views(s, [A, B]);
    expect(r2(after[A].profit - before[A].profit)).toBe(-80);
    expect(r2(after[B].profit - before[B].profit)).toBe(-120);
    expect(r2(after.all.profit - before.all.profit)).toBe(-200);
    expect(after.all.correctionCogs).toEqual({ total: 200, unallocated: 0, branch: 200 });
    expect(reconciles(after, [A, B], 'two batches')).toBe(0);
    await assertBooks(S.db, s.tenantId);
  });

  it('D1, one batch re-costed at different differences (Reverse from two replacement batches; Edit that carries some units and replaces the rest): unallocated with the evidence in the reason; branches get nothing they cannot prove; views and GL reconcile', async () => {
    const { s, A, B } = await shopWithBranches();
    // Reverse: 5 of bill 1's 6 units sold (3 in A, 2 in B); replaced by 2 @ 120 (expires first) and 3 @ 130.
    const salt = await s.product('Salt', 100);
    const bill1 = await purchase(S.procurement, s, [{ productId: salt, qty: 6, cost: 100 }]);
    await sellLines(S.shop, s, [[salt, 3, 150]], { branchId: A });
    await sellLines(S.shop, s, [[salt, 2, 150]], { branchId: B });
    await purchase(S.procurement, s, [{ productId: salt, qty: 2, cost: 120, expiry: '2098-06-01' }]);
    await purchase(S.procurement, s, [{ productId: salt, qty: 10, cost: 130 }]);
    const X = await batchOf(bill1, 100);
    const before = await views(s, [A, B]);
    const gl0 = await accountNet(S.db, s.tenantId, '51001');
    await correct(S.engine, s, 'owner', 'purchase_bill', bill1, 'reverse'); // 2 × 20 + 3 × 30 = 130
    expect(r2((await accountNet(S.db, s.tenantId, '51001')) - gl0), 'GL COGS after reverse').toBe(130);
    let ev = await evidence(s);
    expect(ev.map(({ reason, ...r }) => r)).toEqual([{ branch: null, batch: X, d: null, q: 5, amount: 130, basis: 'unallocated' }]);
    expect(ev[0].reason).toMatch(/^The consumed units of this batch were re-costed at different amounts per unit \(2 replaced from batch .+ at 120, \+20\.00 each; 3 replaced from batch .+ at 130, \+30\.00 each\); which sale's units took which cost is not recorded\.$/);
    const mid = await views(s, [A, B]);
    expect(r2(mid[A].profit - before[A].profit)).toBe(0);
    expect(r2(mid[B].profit - before[B].profit)).toBe(0);
    expect(r2(mid.all.profit - before.all.profit)).toBe(-130);
    expect(mid.all.correctionCogs).toEqual({ total: 130, unallocated: 130, branch: 130 });
    expect(mid[A].correctionCogs).toEqual({ total: 130, unallocated: 130, branch: 0 });
    expect(reconciles(mid, [A, B], 'mixed reverse')).toBe(130);
    expect(mid[A].notes.join(' ')).toMatch(/Rs 130 of correction cost adjustments in this period is not attributed to any branch/);

    // Edit: 4 of bill 2's 10 Tea sold in A; the corrected bill keeps 2 units at 90, so 2 are carried (−10 each)
    // and 2 are replaced from stock at 120 (+20 each): +20, which no sale line can be shown to carry.
    const tea = await s.product('Tea', 100);
    const bill2 = await purchase(S.procurement, s, [{ productId: tea, qty: 10, cost: 100 }]);
    await sellLines(S.shop, s, [[tea, 4, 150]], { branchId: A });
    await purchase(S.procurement, s, [{ productId: tea, qty: 10, cost: 120 }]);
    const T = await batchOf(bill2, 100);
    const preEdit = await views(s, [A, B]);
    const gl1 = await accountNet(S.db, s.tenantId, '51001');
    const edited = { items: [{ productId: tea, quantity: 2, unitCost: 90, taxAmount: 0, subtotal: 180, expiryDate: '2099-12-31' }], subtotal: 180, taxTotal: 0, totalAmount: 180 };
    await correct(S.engine, s, 'owner', 'purchase_bill', bill2, 'edit', { edited });
    expect(r2((await accountNet(S.db, s.tenantId, '51001')) - gl1), 'GL COGS after edit').toBe(20);
    ev = (await evidence(s)).filter((r) => r.batch === T);
    expect(ev.map(({ reason, ...r }) => r)).toEqual([{ branch: null, batch: T, d: null, q: 4, amount: 20, basis: 'unallocated' }]);
    expect(ev[0].reason).toMatch(/\(2 replaced from batch .+ at 120, \+20\.00 each; 2 carried to bill .+ at 90, −10\.00 each\)/);
    const after = await views(s, [A, B]);
    expect(r2(after[A].profit - preEdit[A].profit)).toBe(0);
    expect(r2(after.all.profit - preEdit.all.profit)).toBe(-20);
    expect(after.all.correctionCogs).toEqual({ total: 150, unallocated: 150, branch: 150 });
    expect(reconciles(after, [A, B], 'mixed edit')).toBe(150);
    await assertBooks(S.db, s.tenantId);
  });

  it('a split that cannot be trusted (recorded sales exceed the units consumed) and an adjustment from before 094 are not attributed; branch totals exclude them and still reconcile', async () => {
    const { s, A, B } = await shopWithBranches();
    const p = await s.product('Salt', 100);
    const bill = await purchase(S.procurement, s, [{ productId: p, qty: 10, cost: 100 }]);
    await sellLines(S.shop, s, [[p, 4, 150]], { branchId: A });
    await purchase(S.procurement, s, [{ productId: p, qty: 10, cost: 110 }]);
    // The stock record was changed by hand: the batch shows only 2 consumed while 4 were sold from it.
    await S.db.query(`UPDATE inventory_batches SET quantity_remaining = 8 WHERE purchase_bill_id = $1`, [bill]);
    await S.db.query(`UPDATE shop_inventory SET quantity_on_hand = quantity_on_hand + 2 WHERE tenant_id = $1 AND product_id = $2`, [s.tenantId, p]);
    await correct(S.engine, s, 'owner', 'purchase_bill', bill, 'reverse'); // 2 re-costed: +20
    const rows = await allocations(s);
    expect(rows).toEqual([[null, 'unallocated', 2, 20, 'The recorded sale lines of this batch exceed the units consumed (the stock record was changed), so the split cannot be trusted.']]);
    // An adjustment posted before 094 has no allocation rows; migration 094 records it as unallocated, and the
    // readers count it as not attributed even without a row.
    const old = await S.db.query(
      `INSERT INTO cogs_adjustments (tenant_id, product_id, warehouse_id, quantity, amount, source_entity, source_id) VALUES ($1, $2, $3, 3, 15, 'purchase_bill', 'old-bill') RETURNING id`,
      [s.tenantId, p, s.warehouseId]
    );
    let v = await views(s, [A, B]);
    expect(v.all.correctionCogs).toEqual({ total: 35, unallocated: 35, branch: 35 });
    expect(v[A].correctionCogs).toEqual({ total: 35, unallocated: 35, branch: 0 });
    reconciles(v, [A, B], 'untrusted and pre-094');
    const sql = fs.readFileSync(path.resolve(__dirname, '../../../migrations/094-cogs-adjustment-allocations.sql'), 'utf8');
    const backfill = sql.slice(sql.indexOf('INSERT INTO cogs_adjustment_allocations'), sql.indexOf('DO $$'));
    await S.db.query(backfill);
    const oldRow = await S.db.query(`SELECT branch_id, basis, quantity, amount, reason FROM cogs_adjustment_allocations WHERE adjustment_id = $1`, [old[0].id]);
    expect(oldRow.map((r: any) => [r.branch_id, r.basis, Number(r.quantity), Number(r.amount)])).toEqual([[null, 'unallocated', 3, 15]]);
    expect(oldRow[0].reason).toMatch(/^Posted before branch attribution \(migration 094\)/);
    v = await views(s, [A, B]);
    expect(v.all.correctionCogs).toEqual({ total: 35, unallocated: 35, branch: 35 });
  });
});
