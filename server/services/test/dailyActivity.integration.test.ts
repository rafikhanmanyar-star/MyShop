/**
 * 1.2.14: Sales Today / Unique Customers Today, and the server caches that made Dashboard and stock figures late after a return.
 * Runs on a throwaway PostgreSQL (TEST_DATABASE_URL); skipped without it.
 *
 * KPI definition under test (shopService.getDailyActivity):
 *   Sales Today        = completed sales (and sales since fully refunded: the sale happened) on the shop's own business day (Asia/Karachi)
 *   Unique Customers   = COUNT(DISTINCT customer_id) over those sales; a walk-in sale is a sale, never a customer
 *   not counted        = voided sales, the originals a correction reversed, the mirror rows, returns (a return is its own document)
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { correct, createShop, dropShop, purchase, services, type Shop } from '../corrections/test/kit.js';
import { returnLines, sellLines, terminal } from '../corrections/test/saleKit.js';

const url = process.env.TEST_DATABASE_URL;
const TZ = 'Asia/Karachi';

describe.skipIf(!url)('daily activity KPI + immediate server caches (real PostgreSQL)', () => {
  let S: Awaited<ReturnType<typeof services>>;
  let tz: typeof import('../../utils/shopTimezone.js');
  const shops: Shop[] = [];
  let edition: string | undefined;

  beforeAll(async () => {
    process.env.DATABASE_URL = url;
    edition = process.env.MYSHOP_EDITION;
    process.env.MYSHOP_EDITION = 'simple';
    S = await services();
    tz = await import('../../utils/shopTimezone.js');
  });
  afterAll(async () => {
    for (const s of shops) await dropShop(S.db, s);
    process.env.MYSHOP_EDITION = edition;
  });

  async function newShop(prefix: string) {
    const s = await createShop(S.db, prefix);
    shops.push(s);
    await S.db.query(`UPDATE tenants SET timezone = $2 WHERE id = $1`, [s.tenantId, TZ]);
    tz.invalidateTenantTimezoneCache(s.tenantId);
    const custB = `${s.tenantId}-custB`;
    await S.db.query(`INSERT INTO contacts (id, tenant_id, name, type) VALUES ($1, $2, 'Bilal Stores', 'Customer')`, [custB, s.tenantId]);
    const p = await s.product('Rice', 50);
    await purchase(S.procurement, s, [{ productId: p, qty: 100, cost: 50 }]);
    const t = await terminal(S.db, s);
    const shift = await S.shifts.startShift(s.tenantId, s.cashier, t, 0);
    const sell = (customerId: string | null, qty = 1) => sellLines(S.shop, s, [[p, qty, 100]], { shiftId: shift.id, terminalId: t, customerId });
    return { s, p, A: s.customerId, B: custB, sell };
  }

  /** Moves a sale to a shop-local time, as if it had been made then. */
  async function placeAt(saleId: string, ymd: string, hms: string) {
    const at = tz.zonedDateTimeToUtc(ymd, hms, TZ).toISOString();
    const wall = `($2::timestamptz AT TIME ZONE current_setting('TimeZone'))`;
    await S.db.query(`UPDATE shop_sales SET created_at = ${wall}, updated_at = ${wall} WHERE id = $1`, [saleId, at]);
    await S.db.query(`UPDATE shop_sale_items SET created_at = ${wall} WHERE sale_id = $1`, [saleId, at]);
  }
  const kpi = async (tenantId: string) => {
    const d = await S.shop.getDailyActivity(tenantId);
    return { sales: d.salesToday, customers: d.uniqueCustomersToday, anonymous: d.anonymousSalesToday, ySales: d.salesYesterday, yCustomers: d.uniqueCustomersYesterday };
  };

  it('the controlled UAT: Customer A twice + Customer B + one walk-in = Sales Today 4, Unique Customers 2 (the walk-in is a sale, not a customer)', async () => {
    const { s, A, B, sell } = await newShop('kpi-uat');
    expect(await kpi(s.tenantId)).toMatchObject({ sales: 0, customers: 0, anonymous: 0 });
    await sell(A); // Customer A #1
    expect(await kpi(s.tenantId)).toMatchObject({ sales: 1, customers: 1 }); // visible at once: not cached
    await sell(A); // Customer A #2: the same customer again
    expect(await kpi(s.tenantId)).toMatchObject({ sales: 2, customers: 1 });
    await sell(B); // Customer B: a second customer
    expect(await kpi(s.tenantId)).toMatchObject({ sales: 3, customers: 2 });
    await sell(null); // walk-in
    const k = await kpi(s.tenantId);
    expect(k).toMatchObject({ sales: 4, customers: 2, anonymous: 1 });
    const d = await S.shop.getDailyActivity(s.tenantId);
    expect(d.timezone).toBe(TZ);
    expect(d.date).toBe(tz.todayYmdInTimezone(TZ));
  });

  it('repeat purchases by one customer count once; two customers count twice; walk-ins alone give 0 customers', async () => {
    const { s, A, B, sell } = await newShop('kpi-distinct');
    await sell(A); await sell(A); await sell(A);
    expect(await kpi(s.tenantId)).toMatchObject({ sales: 3, customers: 1 });
    await sell(B);
    expect(await kpi(s.tenantId)).toMatchObject({ sales: 4, customers: 2 });
    const w = await newShop('kpi-walkin');
    await w.sell(null); await w.sell(null);
    expect(await kpi(w.s.tenantId)).toMatchObject({ sales: 2, customers: 0, anonymous: 2 });
  });

  it('a voided sale is not a sale of the day (and its customer stops counting when it was their only sale); the mirror row is not counted either', async () => {
    const { s, A, B, sell } = await newShop('kpi-void');
    await sell(A);
    const b1 = await sell(B);
    await sell(null);
    expect(await kpi(s.tenantId)).toMatchObject({ sales: 3, customers: 2 });
    await correct(S.engine, s, 'owner', 'sale', b1, 'reverse'); // owner reverses B's only sale
    expect(await kpi(s.tenantId)).toMatchObject({ sales: 2, customers: 1 }); // original (reversed) and mirror are both out; B no longer counts
    // and the same through the 'Void' status some screens set
    const rows = await S.db.query(`SELECT COUNT(*)::int AS n FROM shop_sales WHERE tenant_id = $1 AND correction_status IS NOT NULL`, [s.tenantId]);
    expect(rows[0].n).toBe(2); // 'reversed' + 'reversal'
    const a2 = await sell(A);
    await S.db.query(`UPDATE shop_sales SET status = 'Void' WHERE id = $1`, [a2]);
    expect(await kpi(s.tenantId)).toMatchObject({ sales: 2, customers: 1 });
  });

  it('a return is never a new sale: partial and full returns leave Sales Today and Unique Customers as they were', async () => {
    const { s, A, B, p, sell } = await newShop('kpi-return');
    const a1 = await sell(A, 2);
    await sell(B);
    expect(await kpi(s.tenantId)).toMatchObject({ sales: 2, customers: 2 });
    await returnLines(S.returns, S.db, s, a1, 'CASH', [[p, 1]], 'PARTIAL');
    expect(await kpi(s.tenantId)).toMatchObject({ sales: 2, customers: 2 });
    await returnLines(S.returns, S.db, s, a1, 'CASH', [[p, 1]], 'FULL'); // the rest: now the whole sale is returned, status Refunded
    expect((await S.db.query(`SELECT status FROM shop_sales WHERE id = $1`, [a1]))[0].status).toBe('Refunded');
    expect(await kpi(s.tenantId)).toMatchObject({ sales: 2, customers: 2 }); // the sale happened; the returns are their own documents
    expect((await S.db.query(`SELECT COUNT(*)::int AS n FROM shop_sales WHERE tenant_id = $1`, [s.tenantId]))[0].n).toBe(2); // no sale row was created by a return
  });

  it('the day is the shop\'s own day (Asia/Karachi), not the UTC date and not the PC\'s: 18:59/19:00 (UTC midnight) and 23:59/00:00 (local midnight)', async () => {
    const { s, A, B, sell } = await newShop('kpi-boundary');
    const today = tz.todayYmdInTimezone(TZ);
    const yesterday = tz.addDaysYmd(today, -1);
    const y2359 = await sell(A); await placeAt(y2359, yesterday, '23:59:30'); // last minute of YESTERDAY (Karachi)
    const t0000 = await sell(A); await placeAt(t0000, today, '00:00:30'); // first minute of TODAY
    const t1859 = await sell(B); await placeAt(t1859, today, '18:59:30'); // before 19:00 = UTC midnight
    const t1900 = await sell(null); await placeAt(t1900, today, '19:00:30'); // after UTC midnight: STILL today's sale in Karachi
    const t2359 = await sell(B); await placeAt(t2359, today, '23:59:30'); // last minute of today
    expect(await kpi(s.tenantId)).toEqual({ sales: 4, customers: 2, anonymous: 1, ySales: 1, yCustomers: 1 });
    // the answer does not move with the PC's own time zone setting
    const before = process.env.TZ;
    process.env.TZ = 'America/Los_Angeles';
    try { expect(await kpi(s.tenantId)).toEqual({ sales: 4, customers: 2, anonymous: 1, ySales: 1, yCustomers: 1 }); } finally { if (before === undefined) delete process.env.TZ; else process.env.TZ = before; }
  });

  it('a branch filter counts only that branch\'s sales', async () => {
    const { s, A, B, sell } = await newShop('kpi-branch');
    const s1 = await sell(A); const s2 = await sell(B);
    const br = await S.db.query(`INSERT INTO shop_branches (tenant_id, name, code) VALUES ($1, 'Second', $2) RETURNING id`, [s.tenantId, `BR-${Date.now()}`]);
    await S.db.query(`UPDATE shop_sales SET branch_id = $2 WHERE id = $1`, [s2, br[0].id]);
    void s1;
    const d = await S.shop.getDailyActivity(s.tenantId, br[0].id);
    expect([d.salesToday, d.uniqueCustomersToday]).toEqual([1, 1]);
    expect((await S.shop.getDailyActivity(s.tenantId)).salesToday).toBe(2);
  });
});

describe.skipIf(!url)('after a return, the Dashboard overview and the inventory list are fresh at once (server caches)', () => {
  let S: Awaited<ReturnType<typeof services>>;
  const shops: Shop[] = [];
  let edition: string | undefined;
  beforeAll(async () => {
    process.env.DATABASE_URL = url;
    edition = process.env.MYSHOP_EDITION;
    process.env.MYSHOP_EDITION = 'simple';
    S = await services();
  });
  afterAll(async () => {
    for (const s of shops) await dropShop(S.db, s);
    process.env.MYSHOP_EDITION = edition;
  });

  async function setup(prefix: string) {
    const s = await createShop(S.db, prefix);
    shops.push(s);
    const p = await s.product('Tea', 60);
    await purchase(S.procurement, s, [{ productId: p, qty: 10, cost: 60 }]);
    const t = await terminal(S.db, s);
    const shift = await S.shifts.startShift(s.tenantId, s.cashier, t, 0);
    const sale = await sellLines(S.shop, s, [[p, 3, 100]], { shiftId: shift.id, terminalId: t, customerId: s.customerId });
    return { s, p, sale };
  }
  const onHand = async (tenantId: string, productId: string) => {
    const r: any = await S.shop.listInventorySkus(tenantId, { page: 1, limit: 100, forPos: true });
    const row = (r.items as any[]).find((i) => i.id === productId);
    return Number(row.on_hand);
  };

  it('Dashboard overview: totals read right after a return include it (it used to be served from a 60 s cache)', async () => {
    const { s, p, sale } = await setup('cache-overview');
    const before: any = await S.shop.getDashboardOverview(s.tenantId); // fills the cache
    expect(before.stats.totalReturns).toBe(0);
    await returnLines(S.returns, S.db, s, sale, 'CASH', [[p, 2]], 'PARTIAL');
    const after: any = await S.shop.getDashboardOverview(s.tenantId); // NO manual invalidation: the committed return announced itself
    expect(after.stats.totalReturns).toBe(200);
    expect(after.stats.netRevenue).toBe(before.stats.netRevenue - 200);
  });

  it('inventory list: stock read right after a return includes the restock (it used to be served from a 25 s cache)', async () => {
    const { s, p, sale } = await setup('cache-stock');
    const before = await onHand(s.tenantId, p); // fills the cache (the same call the POS / Items make without skipCache)
    expect(before).toBe(7);
    await returnLines(S.returns, S.db, s, sale, 'CASH', [[p, 2]], 'PARTIAL');
    expect(await onHand(s.tenantId, p)).toBe(9);
  });

  it('a change announced WHILE a list/overview is being computed cannot leave that stale answer in the cache', async () => {
    const { storeOverview, overviewVersion, getCachedOverview, invalidateDashboardOverview } = await import('../dashboardOverviewCache.js');
    const { storeInventorySkuList, inventoryListVersion, getInventorySkuList, invalidateInventorySkuListCache } = await import('../inventorySkuListCache.js');
    const t = `cache-race-${Date.now()}`;
    const v0 = overviewVersion(t);
    invalidateDashboardOverview(t); // a committed change lands while the (older) computation is still running
    expect(storeOverview(t, { stale: true }, v0)).toBe(false);
    expect(getCachedOverview(t)).toBeNull();
    expect(storeOverview(t, { fresh: true }, overviewVersion(t))).toBe(true);
    const k = `${t}:1:50:::all:name:ASC:pos`;
    const l0 = inventoryListVersion(t);
    invalidateInventorySkuListCache(t);
    expect(storeInventorySkuList(k, { stale: true }, l0)).toBe(false);
    expect(getInventorySkuList(k)).toBeNull();
    expect(storeInventorySkuList(k, { fresh: true }, inventoryListVersion(t))).toBe(true);
    // another tenant's change never touches this one
    invalidateInventorySkuListCache(`${t}-other`);
    expect(getInventorySkuList(k)).toEqual({ fresh: true });
  });

  it('every committed-change announcement drops both caches (one rule for sales, returns, purchases, expenses ...); a settings-lock toggle does not', async () => {
    const { notifyDailyReportUpdated } = await import('../dailyReportNotify.js');
    const { overviewVersion } = await import('../dashboardOverviewCache.js');
    const { inventoryListVersion } = await import('../inventorySkuListCache.js');
    const t = `announce-${Date.now()}`;
    const o0 = overviewVersion(t); const i0 = inventoryListVersion(t);
    await notifyDailyReportUpdated(t, 'sales_return_created');
    await notifyDailyReportUpdated(t);
    await notifyDailyReportUpdated(t, 'sale_created');
    expect(overviewVersion(t)).toBe(o0 + 3);
    expect(inventoryListVersion(t)).toBe(i0 + 3);
    await notifyDailyReportUpdated(t, 'settings_edit_lock_changed');
    expect(overviewVersion(t)).toBe(o0 + 3);
  });
});
