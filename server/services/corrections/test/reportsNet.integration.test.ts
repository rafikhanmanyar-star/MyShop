/**
 * WP-17b correction-aware reports (plan §R.4, §R.6), T19b. After a correction posts, the canonical financial figures
 * carry its effect (never clamped away); transaction counts stay gross activity (the original on its historical day,
 * never the mirror); the correction count and value are shown separately; figures agree with the GL. Without a
 * correction every output is unchanged (the Cloud baseline comparison proves that part). Throwaway PostgreSQL only.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { assertBooks, correct, createShop, dropShop, purchase, services, Shop } from './kit.js';
import { figures, sellLines } from './saleKit.js';

const url = process.env.TEST_DATABASE_URL;

describe.skipIf(!url)('correction-aware reports (real PostgreSQL)', () => {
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

  it('T19b: a sale made yesterday and reversed today — yesterday keeps the sale, today shows the correction; counts gross; net unclamped; GL agrees', async () => {
    const s = await createShop(S.db, 'wp17b-rep');
    shops.push(s);
    const p = await s.product('Rice', 100);
    await purchase(S.procurement, s, [{ productId: p, qty: 20, cost: 100 }]);
    const sale = await sellLines(S.shop, s, [[p, 5, 150]]);
    const today = tz.todayYmdInTimezone(await tz.resolveTenantTimezone(s.tenantId));
    const yesterday = tz.addDaysYmd(today, -1);
    // The sale and its journal belong to yesterday (as if made then).
    await S.db.query(`UPDATE shop_sales SET created_at = created_at - INTERVAL '1 day' WHERE id = $1`, [sale]);
    await S.db.query(`UPDATE journal_entries SET date = date - INTERVAL '1 day', created_at = created_at - INTERVAL '1 day' WHERE source_id = $1`, [sale]);
    const yBefore = await daily.getSummary(s.tenantId, yesterday, null);
    expect(yBefore.netPosSales).toBe(750);
    expect(yBefore.netProfitDaily).toBe(250);

    const f0 = await figures(S.db, s);
    await correct(S.engine, s, 'owner', 'sale', sale, 'reverse');
    const f1 = await figures(S.db, s);

    // Yesterday is unchanged: the original stays on its historical day.
    expect(await daily.getSummary(s.tenantId, yesterday, null)).toEqual(yBefore);
    // Today: the correction, unclamped, and listed separately.
    const t = await daily.getSummary(s.tenantId, today, null);
    expect(t.posSales).toBe(-750);
    expect(t.netPosSales).toBe(-750); // the old clamp would have shown 0 and hidden the correction
    expect(t.netTotalSales).toBe(-750);
    expect(t.netProfitDaily).toBe(-250); // −750 revenue, −500 cost
    expect(t.corrections).toEqual({ count: 1, salesCount: 1, returnsCount: 0, salesValue: -750, returnsValue: 0, netEffect: -750 });
    // The GL moved by exactly the same amounts.
    expect(f1.gl.sales - f0.gl.sales).toBe(750);
    expect(f1.gl.cogs - f0.gl.cogs).toBe(-500);
    // Hourly trend: today's revenue is negative; no order is counted for the reversal.
    const hours = await daily.getHourlyTrend(s.tenantId, today, null);
    expect(hours.reduce((a, h) => a + h.revenue, 0)).toBe(-750);
    expect(hours.reduce((a, h) => a + h.orders, 0)).toBe(0);

    // Report runner, both days: gross orders = 1 (yesterday); revenue nets to 0; the note names the correction.
    const range = { tenantId: s.tenantId, dateFrom: yesterday, dateTo: today, limit: 100, offset: 0 };
    const dsr = await runner.runReportDataQuery('sales', 'daily-sales-report', range);
    const orders = dsr.rows.reduce((a: number, r: any) => a + Number(r[1]), 0);
    const revenue = dsr.rows.reduce((a: number, r: any) => a + Number(r[2]), 0);
    expect([orders, revenue]).toEqual([1, 0]);
    expect(dsr.notes?.[0]).toMatch(/^Includes 1 correction posted in this period: 1 sale reversal \(−Rs 750\) and 0 return reversals/);
    const onlyYesterday = await runner.runReportDataQuery('sales', 'daily-sales-report', { ...range, dateTo: yesterday });
    expect(onlyYesterday.notes).toBeUndefined();

    // Dashboard and accounting summaries: gross counts, net carries the correction.
    (S.shop as any).invalidateDashboardOverviewCache(s.tenantId);
    const dash: any = await S.shop.getDashboardOverview(s.tenantId);
    expect(dash.stats).toMatchObject({ totalSales: 1, totalRevenue: 0, netRevenue: 0 });
    const src: any = await S.accounting.getSalesBySource(s.tenantId, null);
    expect(src.pos).toMatchObject({ netRevenue: 0 });
    await assertBooks(S.db, s.tenantId);
  });
});
