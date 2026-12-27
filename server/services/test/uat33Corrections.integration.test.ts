/**
 * uat.33 (Rafi, 27 Dec): the last three corrections, on a throwaway database through the real services and the stock route.
 *  1. Typed stock reasons are losses (51002); count lines read as Reconciliation unless the reason names a loss.
 *  2. Dashboard and Executive net sales take a fully returned sale off once, and equal Profit & Loss and the Daily Report.
 *  3. Stock adjust and transfer are owner only on the server too; counts keep owner and accountant.
 * Runs in the edition the process starts with.
 */
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { randomUUID } from 'node:crypto';
import express from 'express';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { accountNet, correct, createShop, dropShop, purchase, sell, services, Shop } from '../corrections/test/kit.js';
import { sellLines } from '../corrections/test/saleKit.js';

const url = process.env.TEST_DATABASE_URL;
const LABEL = process.env.MYSHOP_EDITION || 'simple';
const CLOUD = LABEL === 'cloud';

describe.skipIf(!url)(`uat.33 corrections: ${LABEL}`, () => {
  let S: Awaited<ReturnType<typeof services>>;
  let server: Server;
  let base = '';
  const shops: Shop[] = [];
  const q = (sql: string, p: any[] = []) => S.db.query(sql, p);
  const newShop = async (tag: string) => { const s = await createShop(S.db, `uat33${tag}-${LABEL}`); shops.push(s); return s; };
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
  const call = async (s: Shop, role: string, userId: string, path: string, body: unknown) => {
    const r = await fetch(base + path, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-test-tenant': s.tenantId, 'x-test-user': userId, 'x-test-role': role, 'Idempotency-Key': `t-${randomUUID()}` },
      body: JSON.stringify(body),
    });
    return { status: r.status, body: await r.json().catch(() => null) };
  };
  const snapshot = async (s: Shop) => (await q(
    `SELECT (SELECT COALESCE(json_agg(json_build_object('w', warehouse_id, 'p', product_id, 'q', quantity_on_hand::float) ORDER BY warehouse_id, product_id), '[]') FROM shop_inventory WHERE tenant_id = $1) inv,
            (SELECT COUNT(*)::int FROM inventory_batches WHERE tenant_id = $1) batches,
            (SELECT COUNT(*)::int FROM shop_inventory_movements WHERE tenant_id = $1) moves,
            (SELECT COUNT(*)::int FROM journal_entries WHERE tenant_id = $1) journals,
            (SELECT COUNT(*)::int FROM shop_count_reviews WHERE tenant_id = $1) counts`, [s.tenantId]))[0];
  const newWarehouse = async (s: Shop, code: string) => (await q(`INSERT INTO shop_warehouses (tenant_id, name, code, is_active) VALUES ($1, $2, $2, TRUE) RETURNING id`, [s.tenantId, code]))[0].id as string;
  /** Count the listed items through the count review as the screens do: prepared by the accountant, confirmed by the owner. */
  const count = async (s: Shop, lines: Array<{ product: string; physical: number; reason: string }>) => {
    const book: any[] = await S.shop.reviewCounts(s.tenantId, s.accountant, { action: 'book', site: s.warehouseId });
    const rows = lines.map((l) => { const b = book.find((x) => x.product === l.product); return { ...b, physical: l.physical, reason: l.reason, lotCounts: [] }; });
    const draft: any = await S.shop.reviewCounts(s.tenantId, s.accountant, { action: 'draft', site: s.warehouseId, rows });
    return S.shop.reviewCounts(s.tenantId, s.owner, { action: 'confirm', confirmed: true, id: draft.id });
  };

  beforeAll(async () => {
    process.env.DATABASE_URL = url;
    S = await services();
    const app = express();
    app.use(express.json());
    app.use((req: any, _res, next) => {
      req.tenantId = req.headers['x-test-tenant'];
      req.user = { userId: req.headers['x-test-user'], username: 'u', role: req.headers['x-test-role'] };
      next();
    });
    app.use('/api/shop', (await import('../../api/routes/shop.js')).default);
    server = app.listen(0);
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/shop`;
  });
  afterAll(async () => {
    server?.close();
    for (const s of shops) { await q(`DELETE FROM shop_count_reviews WHERE tenant_id = $1`, [s.tenantId]); await dropShop(S.db, s); }
  });

  it('1: a typed reason is a loss in either direction, before and after the first sale; first stock in a warehouse stays opening; the codes are unchanged', async () => {
    const s = await newShop('a');
    const a = await s.product('Synthetic Rice', 50); // never bought
    expect(await delta(s, () => adj(s, a, 100, 'Found Stock'))).toEqual({ inv: 5000, obe: 5000, shrink: 0 }); // first stock: opening
    for (const reason of ['Damaged', 'expired', 'Theft', 'damaged goods', 'toota hua', 'Broken: carton']) {
      expect(await delta(s, () => adj(s, a, -2, reason)), reason).toEqual({ inv: -100, obe: 0, shrink: 100 }); // was 31005 before uat.33
    }
    expect(await delta(s, () => adj(s, a, 2, 'mistake, put back'))).toEqual({ inv: 100, obe: 0, shrink: -100 }); // undoes a loss
    expect(await delta(s, () => adj(s, a, -3, 'Other'))).toEqual({ inv: -150, obe: -150, shrink: 0 }); // a code: uat.32 rule
    expect(await delta(s, () => adj(s, a, 5, 'Data Correction: shelf'))).toEqual({ inv: 250, obe: 250, shrink: 0 });
    const wh2 = await newWarehouse(s, 'WH2');
    expect(await delta(s, () => adj(s, a, 6, 'opening qty', wh2))).toEqual({ inv: 300, obe: 300, shrink: 0 }); // first stock there
    await sell(S.shop, s, a, 1);
    expect(await delta(s, () => adj(s, a, -1, 'chuha kha gaya'))).toEqual({ inv: -50, obe: 0, shrink: 50 });
    expect((await q(`SELECT reason FROM shop_inventory_movements WHERE tenant_id = $1 AND reason = 'toota hua'`, [s.tenantId])).length).toBe(1); // text kept
  });

  it.skipIf(CLOUD)('1: count lines post as Reconciliation unless the reason names a loss (any capitals); the typed text is kept', async () => {
    const s = await newShop('b');
    const ids: string[] = [];
    for (const n of ['A', 'B', 'C', 'D', 'E', 'F']) { const p = await s.product(`Synthetic ${n}`, 50); await adj(s, p, 10, 'Found Stock'); ids.push(p); }
    const t = await delta(s, () => count(s, [
      { product: ids[0], physical: 8, reason: 'damaged' },        // loss: 100 to 51002
      { product: ids[1], physical: 8, reason: 'Lost or stolen' }, // loss
      { product: ids[2], physical: 8, reason: 'BROKEN' },         // loss
      { product: ids[3], physical: 8, reason: 'shelf recount' },  // Reconciliation before the first sale: 31005
      { product: ids[4], physical: 11, reason: 'Expiry' },        // a loss word, as an increase: undoes 50 of loss
      { product: ids[5], physical: 9, reason: 'Quality check' },  // the dialog's label for Quality Control: loss
    ]));
    expect(t).toEqual({ inv: -400, obe: -100, shrink: 300 });
    expect((await q(`SELECT reason FROM shop_inventory_movements WHERE tenant_id = $1 AND product_id = $2 AND reference_id LIKE 'count-%'`, [s.tenantId, ids[3]]))[0].reason).toBe('shelf recount');
    await sell(S.shop, s, ids[3], 1);
    expect(await delta(s, () => count(s, [{ product: ids[3], physical: 6, reason: 'shelf recount' }]))).toEqual({ inv: -50, obe: 0, shrink: 50 });
  });

  it('3: adjust and transfer are refused for the accountant and the cashier and write nothing; the owner can; the body cannot claim a count line', async () => {
    const s = await newShop('c');
    const p = await s.product('Synthetic Oil', 50);
    const wh2 = await newWarehouse(s, 'WH2');
    expect((await call(s, 'admin', s.owner, '/inventory/adjust', { productId: p, warehouseId: s.warehouseId, quantity: 10, type: 'Adjustment', reason: 'Found Stock', referenceId: 'o1' })).status).toBe(200);
    const before = await snapshot(s);
    for (const [role, userId] of [['accountant', s.accountant], ['pos_cashier', s.cashier], ['pos_cashier', s.cashier2]] as const) {
      for (const body of [
        { productId: p, warehouseId: s.warehouseId, quantity: -2, type: 'Adjustment', reason: 'Damaged Goods', referenceId: `x-${role}-a` },
        { productId: p, warehouseId: s.warehouseId, destinationWarehouseId: wh2, quantity: 2, type: 'Transfer', referenceId: `x-${role}-t` },
      ]) {
        const r = await call(s, role, userId, '/inventory/adjust', body);
        expect(r.status, `${role} ${body.type}`).toBe(403);
      }
    }
    expect(await snapshot(s)).toEqual(before);
    // the owner still adjusts and transfers
    expect((await call(s, 'admin', s.owner, '/inventory/adjust', { productId: p, warehouseId: s.warehouseId, destinationWarehouseId: wh2, quantity: 2, type: 'Transfer', referenceId: 'o-t' })).status).toBe(200);
    // a typed reason sent with countLine still posts as typed (51002), not as a count's Reconciliation (31005)
    const d = await delta(s, async () => expect((await call(s, 'admin', s.owner, '/inventory/adjust', { productId: p, warehouseId: s.warehouseId, quantity: -1, type: 'Adjustment', reason: 'shelf recount', countLine: true, referenceId: 'o-c' })).status).toBe(200));
    expect(d).toEqual({ inv: -50, obe: 0, shrink: 50 });
    // counts: the cashier is refused; the accountant can prepare one. Cloud has no count review (the route is not offered).
    const site = { action: 'book', site: s.warehouseId };
    expect((await call(s, 'pos_cashier', s.cashier, '/inventory/count', site)).status).toBe(CLOUD ? 404 : 403);
    expect((await call(s, 'accountant', s.accountant, '/inventory/count', site)).status).toBe(CLOUD ? 404 : 200);
    expect((await call(s, 'admin', s.owner, '/inventory/count', site)).status).toBe(CLOUD ? 404 : 200);
  });

  it('2: net sales after full, partial and mixed returns and a voided sale equal Profit & Loss and the Daily Report, also across periods', async () => {
    const s = await newShop('d');
    const a = await s.product('Synthetic Ghee', 60);
    const b = await s.product('Synthetic Oil', 60);
    await purchase(S.procurement, s, [{ productId: a, qty: 60, cost: 60 }, { productId: b, qty: 10, cost: 60 }]);
    const lineOf = async (sale: string) => (await q(`SELECT id FROM shop_sale_items WHERE tenant_id = $1 AND sale_id = $2`, [s.tenantId, sale]))[0].id;
    const ret = async (sale: string, returnType: string, quantity: number, restock: boolean) =>
      S.returns.createReturn(s.tenantId, { originalSaleId: sale, returnType, refundMethod: 'BANK', bankAccountId: s.bankId, items: [{ saleLineItemId: await lineOf(sale), quantity, restock }], userId: s.owner });
    const id = (x: any) => String(x.id ?? x);
    const tz = await import('../../utils/shopTimezone.js');
    const today = tz.todayYmdInTimezone(await tz.resolveTenantTimezone(s.tenantId));
    const yesterday = tz.addDaysYmd(today, -1);

    const early = id(await sell(S.shop, s, a, 6, 100)); // 600, moved to yesterday, fully returned today
    await q(`UPDATE shop_sales SET created_at = created_at - INTERVAL '1 day' WHERE id = $1`, [early]);
    await q(`UPDATE journal_entries SET date = date - INTERVAL '1 day', created_at = created_at - INTERVAL '1 day' WHERE source_id = $1`, [early]);
    const s1 = id(await sell(S.shop, s, a, 10, 100)); // 1000, partial return 300 not restocked
    const s2 = id(await sell(S.shop, s, a, 5, 100));  // 500, full return
    const s3 = await sellLines(S.shop, s, [[a, 2, 100], [b, 2, 100]]); // 400, full return, one line restocked, one not (mixed)
    // 300, voided. A sale is voided (reversed) from the Simple counter only; elsewhere the paired counter does it, so
    // Network and Cloud run without it (sold and voided, it nets to nothing either way).
    const SIMPLE = LABEL === 'simple';
    const s4 = SIMPLE ? id(await sell(S.shop, s, a, 3, 100)) : '';
    await ret(s1, 'PARTIAL', 3, false);
    await ret(s2, 'FULL', 5, true);
    const [l1, l2] = (await q(`SELECT id FROM shop_sale_items WHERE tenant_id = $1 AND sale_id = $2 ORDER BY product_id = $3 DESC`, [s.tenantId, s3, a])).map((x: any) => x.id);
    await S.returns.createReturn(s.tenantId, { originalSaleId: s3, returnType: 'FULL', refundMethod: 'BANK', bankAccountId: s.bankId, userId: s.owner,
      items: [{ saleLineItemId: l1, quantity: 2, restock: true }, { saleLineItemId: l2, quantity: 2, restock: false }] });
    await ret(early, 'FULL', 6, true);
    if (SIMPLE) await correct(S.engine, s, 'owner', 'sale', s4, 'reverse');
    expect((await q(`SELECT status FROM shop_sales WHERE id = ANY($1) ORDER BY grand_total`, [[s2, s3, early]])).map((r: any) => r.status)).toEqual(['Refunded', 'Refunded', 'Refunded']);

    const { getReportingAnalyticsService } = await import('../reporting/reportingAnalyticsService.js');
    const { getDailyReportService } = await import('../dailyReportService.js');
    const exec = async (from: string, to: string) => (await getReportingAnalyticsService().getExecutiveSummary({ tenantId: s.tenantId, dateFrom: from, dateTo: to, status: 'Completed' } as any)).kpis as any;
    const daily = async (d: string) => (await getDailyReportService().getSummary(s.tenantId, d, null)).netTotalSales;
    const ledger = async () => Math.round((-(await accountNet(S.db, s.tenantId, '41001')) - (await accountNet(S.db, s.tenantId, '42001'))) * 100) / 100;

    // Today: 1000 + 500 + 400 + 300 sold, 300 voided (1900); returns 300 + 500 + 400 + 600 (the early sale's) = 1800.
    // Before uat.33 the two fully returned sales of today were left out as well: 1000 - 1800 = -800.
    const t = await exec(today, today);
    expect(t.netSales).toBe(100);
    expect(t.netSales).toBe(await daily(today));
    expect(t.totalSales).toBe(1900); // 2200 sold less the 300 reversal; the fully returned sales count, once
    expect(t.refunds).toBe(1800);
    // Yesterday: the early sale is still a sale on its own day (Profit & Loss posts its return today).
    const y = await exec(yesterday, yesterday);
    expect(y.netSales).toBe(600);
    expect(y.netSales).toBe(await daily(yesterday));
    // Both days, as a longer period (the year view): equal to the ledger, the daily reports and the year overview figure.
    const both = await exec(yesterday, today);
    expect(both.netSales).toBe(700);
    expect(both.netSales).toBe(await ledger());
    expect(both.netSales).toBe((await daily(yesterday)) + (await daily(today)));
    const src: any = await S.accounting.getSalesBySource(s.tenantId, null);
    expect(Number(src.pos.netRevenue)).toBe(700);
  });
});
