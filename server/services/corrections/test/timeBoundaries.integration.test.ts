/**
 * WP-17b shop-local dates. A sale and a reversal on both sides of 19:00 (Karachi, UTC+5, where the UTC day turns)
 * and across local midnight, read by every reader of sale timestamps: the status bar (daily trend for today's
 * bounds), the day report and its hourly trend, the report runner (single day and range), the dashboard and GL
 * activity. (The executive summary reads a materialized view that is never refreshed, a WP-19 finding.) For each shop-local day, gross activity, correction count and value, and net
 * totals appear on that day, and the daily totals equal the range totals and the GL. The correction posted now
 * keeps its server-derived posting date, a closed Z-slip stays byte-identical, and the readers agree in Simple,
 * Network and Cloud while Network/Cloud sale corrections stay blocked.
 *
 * Runs on any throwaway copy: a Karachi-storage database (desktop PostgreSQL), a UTC-storage one (Cloud, see
 * migration 093) and the older-records copy. The storage zone is read from the database, never assumed.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createShop, dropShop, key, purchase, services, Shop, user } from './kit.js';
import { sellLines, terminal } from './saleKit.js';

const url = process.env.TEST_DATABASE_URL;
const TZ = 'Asia/Karachi';

describe.skipIf(!url)('shop-local days at the 19:00 and midnight boundaries (real PostgreSQL)', () => {
  let S: Awaited<ReturnType<typeof services>>;
  let tz: typeof import('../../../utils/shopTimezone.js');
  let daily: ReturnType<typeof import('../../dailyReportService.js').getDailyReportService>;
  let runner: typeof import('../../reporting/reportQueryRunner.js');
  const shops: Shop[] = [];
  let edition: string | undefined;
  beforeAll(async () => {
    process.env.DATABASE_URL = url;
    edition = process.env.MYSHOP_EDITION;
    process.env.MYSHOP_EDITION = 'simple';
    S = await services();
    tz = await import('../../../utils/shopTimezone.js');
    daily = (await import('../../dailyReportService.js')).getDailyReportService();
    runner = await import('../../reporting/reportQueryRunner.js');
  });
  afterAll(async () => {
    for (const s of shops) await dropShop(S.db, s);
    process.env.MYSHOP_EDITION = edition;
  });

  /** Moves a sale (or reversal) and its lines, stock movement and journals to a shop-local time, as if made then. */
  async function placeAt(saleId: string, ymd: string, hms: string) {
    const at = tz.zonedDateTimeToUtc(ymd, hms, TZ).toISOString();
    // The session is pinned to the storage zone, so this writes the storage wall clock of that instant.
    const wall = `($2::timestamptz AT TIME ZONE current_setting('TimeZone'))`;
    await S.db.query(`UPDATE shop_sales SET created_at = ${wall}, updated_at = ${wall} WHERE id = $1`, [saleId, at]);
    await S.db.query(`UPDATE shop_sale_items SET created_at = ${wall} WHERE sale_id = $1`, [saleId, at]);
    await S.db.query(`UPDATE shop_inventory_movements SET created_at = ${wall} WHERE reference_id = $1`, [saleId, at]);
    await S.db.query(`UPDATE journal_entries SET date = ${wall}, created_at = ${wall} WHERE source_id = $1`, [saleId, at]);
    return at;
  }
  const mirrorOf = async (saleId: string) => (await S.db.query(`SELECT id FROM shop_sales WHERE reverses_id = $1`, [saleId]))[0].id as string;

  /** Every reader, for one shop-local day. */
  async function readDay(s: Shop, ymd: string) {
    const b = tz.calendarDayBoundsIso(TZ, ymd);
    const summary = await daily.getSummary(s.tenantId, ymd, null);
    const hours = await daily.getHourlyTrend(s.tenantId, ymd, null);
    // Exactly what the status bar asks for: the trend over today's bounds, order_count summed.
    const trend: any = await S.accounting.getDailyRevenueTrend(s.tenantId, { from: b.start, to: new Date(new Date(b.end).getTime() - 1).toISOString() });
    const r = await runner.runReportDataQuery('sales', 'daily-sales-report', { tenantId: s.tenantId, dateFrom: ymd, dateTo: ymd, limit: 100, offset: 0 });
    const gl = await S.db.query(
      `SELECT COALESCE(SUM(le.credit) - SUM(le.debit), 0) AS v FROM ledger_entries le
       JOIN journal_entries je ON je.id = le.journal_entry_id AND je.tenant_id = le.tenant_id
       JOIN accounts a ON a.id = le.account_id AND a.tenant_id = le.tenant_id
       WHERE le.tenant_id = $1 AND a.code = '41001' AND je.date >= $2::timestamptz AND je.date < $3::timestamptz`,
      [s.tenantId, b.start, b.end]
    );
    return {
      net: summary.netPosSales,
      pos: summary.posSales,
      corrections: summary.corrections ? { count: summary.corrections.count, value: summary.corrections.salesValue } : null,
      hourly: { revenue: hours.reduce((a, h) => a + h.revenue, 0), orders: hours.reduce((a, h) => a + h.orders, 0), byHour: hours.filter((h) => h.orders || h.revenue).map((h) => [h.hour, h.orders, h.revenue]) },
      statusBar: { orders: trend.pos.reduce((a: number, x: any) => a + Number(x.order_count), 0), revenue: trend.pos.reduce((a: number, x: any) => a + Number(x.revenue), 0) },
      runner: r.rows.map((x: any) => [x[0], Number(x[1]), Number(x[2])]),
      gl: Math.round(Number(gl[0].v) * 100) / 100,
    };
  }

  it('sales and reversals at 18:59/19:00 and 23:59/00:00 land on their shop-local days in every reader; daily = range = GL; posting date and Z-slip unchanged; Network/Cloud blocked', async () => {
    const s = await createShop(S.db, 'wp17b-tz');
    shops.push(s);
    await S.db.query(`UPDATE tenants SET timezone = $2 WHERE id = $1`, [s.tenantId, TZ]);
    tz.invalidateTenantTimezoneCache(s.tenantId);
    const storage = (await S.db.query(`SELECT current_setting('TimeZone') AS z`))[0].z;
    const today = tz.todayYmdInTimezone(TZ);
    const D1 = tz.addDaysYmd(today, -2);
    const D2 = tz.addDaysYmd(today, -1);
    const t = await terminal(S.db, s);
    const p = await s.product('Rice', 50);
    await purchase(S.procurement, s, [{ productId: p, qty: 20, cost: 50 }]);

    // Shift A holds the four dated sales and is closed before any correction.
    const shiftA = await S.shifts.startShift(s.tenantId, s.cashier, t, 0);
    const sell = (price: number) => sellLines(S.shop, s, [[p, 1, price]], { shiftId: shiftA.id, terminalId: t });
    const s1 = await sell(100); await placeAt(s1, D1, '18:59:30'); // before 19:00 (UTC day D1)
    const s2 = await sell(200); await placeAt(s2, D1, '19:00:30'); // after 19:00 (UTC day D1+1, shop day D1)
    const s3 = await sell(400); await placeAt(s3, D1, '23:59:30'); // just before local midnight
    const s4 = await sell(800); await placeAt(s4, D2, '00:00:30'); // just after local midnight
    const stA = await S.shifts.getShiftStats(s.tenantId, shiftA.id);
    await S.shifts.closeShift(s.tenantId, shiftA.id, { closingCashActual: stA.expectedCash });
    const zBefore = (await S.db.query(`SELECT z_snapshot::text AS z FROM cashier_shifts WHERE id = $1`, [shiftA.id]))[0].z;
    const servedBefore = JSON.stringify(await S.shifts.getShiftStats(s.tenantId, shiftA.id));

    // Reversals: s1 reversed at 19:00:30 on D1 (other side of 19:00, same shop day); s3 reversed at 00:00:30 on
    // D2 (other side of midnight). Posted by the engine, then placed at those times as if posted then.
    const owner = user(s, 'owner');
    // Shift A is closed and no drawer is open: the owner pays the reversals from the safe (UAT F12).
    const cashSource = { safe: true, note: 'boundary test: paid from the safe' };
    const rev = async (id: string) => S.engine.submitCorrection(s.tenantId, owner, { entity: 'sale', id, action: 'reverse', reason: 'Boundary test', idempotencyKey: key(), cashSource, previewHash: (await S.engine.previewCorrection(s.tenantId, owner, { entity: 'sale', id, action: 'reverse', cashSource })).previewHash });
    await rev(s1); await placeAt(await mirrorOf(s1), D1, '19:00:30');
    await rev(s3); await placeAt(await mirrorOf(s3), D2, '00:00:30');
    // Today: a sale now (after 19:00 when the test runs in the evening) and s2 reversed now, at its real time.
    const s5 = await sellLines(S.shop, s, [[p, 1, 1600]]);
    const before = Date.now();
    await rev(s2);
    const after = Date.now();
    const m2 = await mirrorOf(s2);
    const posted = (await S.db.query(
      `SELECT (created_at AT TIME ZONE current_setting('TimeZone')) AS at, (SELECT date FROM journal_entries WHERE source_id = $1) AS jdate FROM shop_sales WHERE id = $1`, [m2]))[0];
    // Server-derived posting: the mirror's own time is the moment of the call, and its journal is dated shop-today.
    expect(new Date(posted.at).getTime()).toBeGreaterThanOrEqual(before - 1000);
    expect(new Date(posted.at).getTime()).toBeLessThanOrEqual(after + 1000);
    expect(tz.todayYmdInTimezone(TZ)).toBe(today);
    const nowHour = Number(new Intl.DateTimeFormat('en-GB', { timeZone: TZ, hour: '2-digit', hourCycle: 'h23' }).format(new Date(posted.at)));

    const expected = {
      [D1]: { orders: 3, pos: 600, net: 600, corrections: { count: 1, value: -100 }, hours: [[18, 1, 100], [19, 1, 100], [23, 1, 400]] },
      [D2]: { orders: 1, pos: 400, net: 400, corrections: { count: 1, value: -400 }, hours: [[0, 1, 400]] },
      [today]: { orders: 1, pos: 1400, net: 1400, corrections: { count: 1, value: -200 }, hours: null },
    };
    const results: Record<string, Record<string, any>> = {};
    for (const ed of ['simple', 'network', 'cloud']) {
      process.env.MYSHOP_EDITION = ed;
      for (const day of [D1, D2, today]) {
        const r = await readDay(s, day);
        const x = (expected as any)[day];
        const where = `${ed} ${day} (storage ${storage})`;
        expect(r.pos, `${where}: day report sales`).toBe(x.pos);
        expect(r.net, `${where}: net`).toBe(x.net);
        expect(r.corrections, `${where}: corrections`).toEqual(x.corrections);
        expect(r.hourly, `${where}: hourly`).toMatchObject({ revenue: x.pos, orders: x.orders });
        if (x.hours) expect(r.hourly.byHour, `${where}: hours`).toEqual(x.hours);
        else expect(r.hourly.byHour.map((h: any) => h[0])).toContain(nowHour);
        expect(r.statusBar, `${where}: status bar`).toEqual({ orders: x.orders, revenue: x.pos });
        expect(r.runner, `${where}: runner day`).toEqual([[day, x.orders, x.pos]]);
        expect(r.gl, `${where}: GL revenue`).toBe(x.pos);
        (results[ed] ??= {})[day] = r;
      }
      // The range D1..today equals the days one by one, in the runner and the trend.
      const range = await runner.runReportDataQuery('sales', 'daily-sales-report', { tenantId: s.tenantId, dateFrom: D1, dateTo: today, limit: 100, offset: 0 });
      expect(range.rows.map((x: any) => [x[0], Number(x[1]), Number(x[2])])).toEqual([D1, D2, today].map((d) => results[ed][d].runner[0]));
      const rb = tz.calendarDayBoundsIso(TZ, D1);
      const tb = tz.calendarDayBoundsIso(TZ, today);
      const trend: any = await S.accounting.getDailyRevenueTrend(s.tenantId, { from: rb.start, to: new Date(new Date(tb.end).getTime() - 1).toISOString() });
      expect(trend.pos.map((x: any) => [Number(x.order_count), Number(x.revenue)])).toEqual([[3, 600], [1, 400], [1, 1400]]);
      // The dashboard's "today" is the shop's today.
      (S.shop as any).invalidateDashboardOverviewCache(s.tenantId);
      const dash: any = await S.shop.getDashboardOverview(s.tenantId);
      expect(dash.stats).toMatchObject({ todaySalesCount: 1, todayRevenue: 1400 });
      // Network and Cloud: the same figures, and sale corrections still refused at the server.
      if (ed !== 'simple') {
        const pv = await S.engine.previewCorrection(s.tenantId, owner, { entity: 'sale', id: s4, action: 'reverse' });
        expect(pv.blocking[0].code).toBe('COUNTER_IDENTITY_REQUIRED');
        await expect(S.engine.submitCorrection(s.tenantId, owner, { entity: 'sale', id: s4, action: 'reverse', reason: 'Boundary test', idempotencyKey: key() }))
          .rejects.toMatchObject({ code: 'CORRECTION_BLOCKED' });
      }
    }
    process.env.MYSHOP_EDITION = 'simple';
    expect(results.network).toEqual(results.simple);
    expect(results.cloud).toEqual(results.simple);

    // The closed Z-slip: the stored text and what it serves are unchanged by the corrections and the readers.
    expect((await S.db.query(`SELECT z_snapshot::text AS z FROM cashier_shifts WHERE id = $1`, [shiftA.id]))[0].z).toBe(zBefore);
    expect(JSON.stringify(await S.shifts.getShiftStats(s.tenantId, shiftA.id))).toBe(servedBefore);
    // The mirror's posting time did not move either.
    expect((await S.db.query(`SELECT (created_at AT TIME ZONE current_setting('TimeZone')) AS at FROM shop_sales WHERE id = $1`, [m2]))[0].at).toEqual(posted.at);
    void s5;
  });
});
