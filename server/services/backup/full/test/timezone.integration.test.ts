/**
 * FB-TZ (Full Shop Backup/Restore): a Cloud shop restored into a Standalone database must show exactly the dates and
 * times its Cloud users see today.
 *
 * The Cloud facts (census, 2026-10-15): the database stores UTC wall clock in `timestamp without time zone`, the
 * shop's business zone is Asia/Karachi, and the instant columns hold UTC digits. The approved policy is to copy the
 * values verbatim, declare UTC as the restored database's storage zone, keep date-only values as dates, and run the
 * Standalone process in the database's zone (never Windows').
 *
 * Here one set of rows (Cloud-shaped UTC wall clock, around the Karachi 19:00 UTC day-turn and midnight) is read by
 * the real readers under three configurations:
 *   CLOUD      database zone UTC, no recorded convention, process UTC                (how Cloud runs)
 *   RESTORED   server default zone Karachi, recorded convention UTC, process Karachi (a Windows PC) → pinned to UTC
 *   WRONG      the same PC, but the restore declared the PC's zone (the shift a naive restore causes)
 * RESTORED must equal CLOUD exactly; WRONG must not (the control that proves the test can see a shift).
 */
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createShop, dropShop, purchase, services, type Shop } from '../../../corrections/test/kit.js';
import { sellLines, terminal } from '../../../corrections/test/saleKit.js';

const url = process.env.TEST_DATABASE_URL;
const BIZ = 'Asia/Karachi';
const DAYS = ['2026-10-13', '2026-10-14'];

interface Cfg { name: string; dbZone: string | null; recorded: string | null; processTz: string; pin: boolean }
const CLOUD: Cfg = { name: 'CLOUD', dbZone: 'UTC', recorded: null, processTz: 'UTC', pin: false };
const RESTORED: Cfg = { name: 'RESTORED', dbZone: 'Asia/Karachi', recorded: 'UTC', processTz: 'Asia/Karachi', pin: true };
const WRONG: Cfg = { name: 'WRONG', dbZone: 'Asia/Karachi', recorded: 'Asia/Karachi', processTz: 'Asia/Karachi', pin: true };

describe.skipIf(!url)('FB-TZ: Cloud-visible historical times reproduce in a restored Standalone (real PostgreSQL)', () => {
  let tenant: Shop;
  let ids: { s1: string; s2: string; s3: string; bill: string; shift: string };
  let original: { dbZone: string | null; recorded: string | null };
  const saved = { TZ: process.env.TZ, PIN: process.env.MYSHOP_PIN_PROCESS_TZ, ED: process.env.MYSHOP_EDITION, DB: process.env.DATABASE_URL };

  const raw = async <T>(fn: (c: pg.Client) => Promise<T>): Promise<T> => {
    const c = new pg.Client({ connectionString: url });
    await c.connect();
    try { return await fn(c); } finally { await c.end(); }
  };
  const dbName = () => raw(async (c) => (await c.query('SELECT current_database() AS n')).rows[0].n as string);

  async function setDb(cfg: { dbZone: string | null; recorded: string | null }) {
    const name = await dbName();
    await raw(async (c) => {
      if (cfg.dbZone) await c.query(`ALTER DATABASE "${name}" SET TimeZone = '${cfg.dbZone}'`);
      else await c.query(`ALTER DATABASE "${name}" RESET TimeZone`);
      if (cfg.recorded === null) await c.query(`DELETE FROM db_conventions WHERE name = 'timestamp_storage_timezone'`);
      else await c.query(`INSERT INTO db_conventions (name, value) VALUES ('timestamp_storage_timezone', $1) ON CONFLICT (name) DO UPDATE SET value = EXCLUDED.value`, [cfg.recorded]);
    });
  }

  /** Run `fn` against a FRESH module graph (fresh pool, fresh zone state) configured as `cfg`. */
  async function withConfig<T>(cfg: Cfg, fn: (S: Awaited<ReturnType<typeof services>>) => Promise<T>): Promise<T> {
    await setDb(cfg);
    process.env.TZ = cfg.processTz;
    process.env.MYSHOP_PIN_PROCESS_TZ = cfg.pin ? '1' : '0';
    process.env.MYSHOP_EDITION = 'simple';
    process.env.DATABASE_URL = url;
    vi.resetModules();
    const S = await services();
    try {
      return await fn(S);
    } finally {
      await S.db.close();
    }
  }

  beforeAll(async () => {
    const name = await dbName();
    original = await raw(async (c) => ({
      dbZone: (await c.query(`SELECT (regexp_match(c, '^TimeZone=(.*)$'))[1] AS z FROM pg_db_role_setting s JOIN pg_database d ON d.oid = s.setdatabase, unnest(s.setconfig) c WHERE d.datname = $1 AND s.setrole = 0 AND c LIKE 'TimeZone=%'`, [name])).rows[0]?.z ?? null,
      recorded: (await c.query(`SELECT value FROM db_conventions WHERE name = 'timestamp_storage_timezone'`)).rows[0]?.value ?? null,
    }));
    // The rows: created once, then every time column is overwritten with explicit UTC wall clock (what Cloud holds).
    await withConfig(CLOUD, async (S) => {
      tenant = await createShop(S.db, 'fbtz');
      await S.db.query(`UPDATE tenants SET timezone = $2 WHERE id = $1`, [tenant.tenantId, BIZ]);
      const t = await terminal(S.db, tenant);
      const p = await tenant.product('Rice', 50);
      await purchase(S.procurement, tenant, [{ productId: p, qty: 20, cost: 50 }]);
      const shift = await S.shifts.startShift(tenant.tenantId, tenant.cashier, t, 0);
      const sell = (price: number) => sellLines(S.shop, tenant, [[p, 1, price]], { shiftId: shift.id, terminalId: t });
      const s1 = await sell(100); const s2 = await sell(200); const s3 = await sell(400);
      const place = async (id: string, wall: string) => {
        await S.db.query(`UPDATE shop_sales SET created_at = $2::timestamp, updated_at = $2::timestamp WHERE id = $1`, [id, wall]);
        await S.db.query(`UPDATE shop_sale_items SET created_at = $2::timestamp WHERE sale_id = $1`, [id, wall]);
        await S.db.query(`UPDATE shop_inventory_movements SET created_at = $2::timestamp WHERE reference_id = $1`, [id, wall]);
        await S.db.query(`UPDATE journal_entries SET date = $2::timestamp, created_at = $2::timestamp WHERE source_id = $1`, [id, wall]);
        await S.db.query(`UPDATE ledger_entries SET created_at = $2::timestamp WHERE journal_entry_id IN (SELECT id FROM journal_entries WHERE source_id = $1)`, [id, wall]);
      };
      await place(s1, '2026-10-13 18:59:30'); // 23:59:30 in Karachi, day 13
      await place(s2, '2026-10-13 19:00:30'); // 00:00:30 in Karachi, day 14 (the UTC day has not turned yet)
      await place(s3, '2026-10-14 16:41:47.711858'); // 21:41:47 in Karachi, day 14
      // a purchase whose DATE was typed in the browser: midnight, a date, not an instant
      const bill = (await S.db.query(`SELECT id FROM purchase_bills WHERE tenant_id = $1 ORDER BY created_at LIMIT 1`, [tenant.tenantId]))[0].id as string;
      await S.db.query(`UPDATE purchase_bills SET bill_date = '2026-10-14 00:00:00'::timestamp, created_at = '2026-10-14 08:16:45'::timestamp, updated_at = '2026-10-14 08:16:45'::timestamp WHERE id = $1`, [bill]);
      await S.db.query(`UPDATE journal_entries SET date = '2026-10-14 00:00:00'::timestamp, created_at = '2026-10-14 08:16:45'::timestamp WHERE source_id = $1 AND source_module = 'Purchases'`, [bill]);
      await S.db.query(`UPDATE cashier_shifts SET opening_time = '2026-10-13 05:11:23'::timestamp, created_at = '2026-10-13 05:11:23'::timestamp WHERE id = $1`, [shift.id]);
      ids = { s1, s2, s3, bill, shift: shift.id };
    });
  });

  afterAll(async () => {
    await setDb(original);
    await withConfig({ ...CLOUD, dbZone: original.dbZone, recorded: original.recorded, processTz: saved.TZ ?? 'UTC', pin: false }, async (S) => { await dropShop(S.db, tenant); }).catch(() => undefined);
    await setDb(original);
    if (saved.TZ === undefined) delete process.env.TZ; else process.env.TZ = saved.TZ;
    if (saved.PIN === undefined) delete process.env.MYSHOP_PIN_PROCESS_TZ; else process.env.MYSHOP_PIN_PROCESS_TZ = saved.PIN;
    if (saved.ED === undefined) delete process.env.MYSHOP_EDITION; else process.env.MYSHOP_EDITION = saved.ED;
    process.env.DATABASE_URL = saved.DB;
  });

  /** Every reader of times, for the shop, as plain data. */
  async function readAll(S: Awaited<ReturnType<typeof services>>) {
    const daily = (await import('../../../dailyReportService.js')).getDailyReportService();
    const runner = await import('../../../reporting/reportQueryRunner.js');
    const tz = await import('../../../../utils/shopTimezone.js');
    const st = await import('../../../../utils/storageTime.js');
    const api = await import('../../../../utils/apiTimestamps.js');
    const policy = (await import('../../../../utils/timezonePolicy.js')).describeTimezonePolicy();
    const perDay: Record<string, unknown> = {};
    for (const day of DAYS) {
      const b = tz.calendarDayBoundsIso(BIZ, day);
      const summary = await daily.getSummary(tenant.tenantId, day, null);
      const hours = await daily.getHourlyTrend(tenant.tenantId, day, null);
      const r = await runner.runReportDataQuery('sales', 'daily-sales-report', { tenantId: tenant.tenantId, dateFrom: day, dateTo: day, limit: 100, offset: 0 });
      const gl = await S.db.query(
        `SELECT COALESCE(SUM(le.credit) - SUM(le.debit), 0)::float AS v FROM ledger_entries le
         JOIN journal_entries je ON je.id = le.journal_entry_id AND je.tenant_id = le.tenant_id
         JOIN accounts a ON a.id = le.account_id AND a.tenant_id = le.tenant_id
         WHERE le.tenant_id = $1 AND a.code = '41001' AND je.date >= $2::timestamptz AND je.date < $3::timestamptz`,
        [tenant.tenantId, b.start, b.end]
      );
      perDay[day] = {
        pos: summary.posSales, net: summary.netPosSales,
        byHour: hours.filter((h: any) => h.orders || h.revenue).map((h: any) => [h.hour, h.orders, h.revenue]),
        runner: r.rows.map((x: any) => [x[0], Number(x[1]), Number(x[2])]),
        gl: gl[0].v,
      };
    }
    const sales = (await S.shop.getSales(tenant.tenantId) as any[]).map((x) => [Number(x.grandTotal), new Date(x.createdAt).toISOString()]).sort((a, b) => a[0] - b[0]);
    const journalDays = await S.db.query(
      `SELECT ${st.localDaySql('je.date', BIZ)} AS d, je.source_module AS m, COUNT(*)::int AS n FROM journal_entries je WHERE je.tenant_id = $1 AND je.source_module IN ('POS', 'Purchases') GROUP BY 1, 2 ORDER BY 1, 2`,
      [tenant.tenantId]
    );
    const apiInstants = (await S.db.query(`SELECT created_at FROM shop_sales WHERE tenant_id = $1 ORDER BY grand_total`, [tenant.tenantId])).map((r: any) => api.toApiInstant(r.created_at));
    const billRow = (await S.db.query(`SELECT bill_date, created_at FROM purchase_bills WHERE id = $1`, [ids.bill]))[0];
    const bill = { billDateInstant: api.toApiInstant(billRow.bill_date), createdAt: api.toApiInstant(billRow.created_at), billShopDay: (await S.db.query(`SELECT ${st.localDaySql('bill_date', BIZ)} AS d FROM purchase_bills WHERE id = $1`, [ids.bill]))[0].d };
    const shiftRow = (await S.db.query(`SELECT opening_time FROM cashier_shifts WHERE id = $1`, [ids.shift]))[0];
    const shift = { openedAt: api.toApiInstant(shiftRow.opening_time) };
    return { policy, perDay, sales, journalDays, apiInstants, bill, shift };
  }

  it('CLOUD reads the expected Karachi business days and instants (the reference)', async () => {
    const cloud = await withConfig(CLOUD, readAll);
    expect(cloud.policy).toMatchObject({ storageZone: 'UTC', processZone: 'UTC' });
    expect(cloud.apiInstants).toEqual(['2026-10-13T18:59:30.000Z', '2026-10-13T19:00:30.000Z', '2026-10-14T16:41:47.711Z']);
    expect(cloud.sales).toEqual([[100, '2026-10-13T18:59:30.000Z'], [200, '2026-10-13T19:00:30.000Z'], [400, '2026-10-14T16:41:47.711Z']]);
    // shop days: 100 on the 13th (23:59:30), 200 + 400 on the 14th (00:00:30 and 21:41:47)
    expect(cloud.perDay['2026-10-13']).toMatchObject({ pos: 100, net: 100, byHour: [[23, 1, 100]], runner: [['2026-10-13', 1, 100]], gl: 100 });
    expect(cloud.perDay['2026-10-14']).toMatchObject({ pos: 600, net: 600, byHour: [[0, 1, 200], [21, 1, 400]], runner: [['2026-10-14', 2, 600]], gl: 600 });
    // date-only values stay dates: the purchase journal typed for the 14th is on the 14th; the POS journals follow their instants
    expect(cloud.journalDays).toEqual([{ d: '2026-10-13', m: 'POS', n: 1 }, { d: '2026-10-14', m: 'POS', n: 2 }, { d: '2026-10-14', m: 'Purchases', n: 1 }]);
    expect(cloud.bill).toEqual({ billDateInstant: '2026-10-14T00:00:00.000Z', createdAt: '2026-10-14T08:16:45.000Z', billShopDay: '2026-10-14' });
    expect(cloud.shift.openedAt).toBe('2026-10-13T05:11:23.000Z');
  });

  it('RESTORED (recorded UTC, Windows-zone process pinned to UTC) shows exactly what CLOUD shows, every reader', async () => {
    const cloud = await withConfig(CLOUD, readAll);
    const restored = await withConfig(RESTORED, readAll);
    expect(restored.policy).toEqual({ storageZone: 'UTC', storageZoneSource: 'recorded', processZone: 'UTC', processZonePinned: true, processMatchesStorage: true });
    const { policy: _a, ...c } = cloud;
    const { policy: _b, ...r } = restored;
    expect(r).toEqual(c);
  });

  it('the process really starts in the Windows zone and is pinned, while the database server default stays Karachi', async () => {
    await withConfig(RESTORED, async (S) => {
      expect(process.env.TZ).toBe('UTC'); // set by the policy from the recorded convention, not by the test
      expect(new Date('2026-10-14T16:41:47Z').getHours()).toBe(16);
      expect((await S.db.query(`SELECT current_setting('TimeZone') AS z`))[0].z).toBe('UTC'); // the session is pinned to the recorded zone, not the server's Karachi default
    });
  });

  it('WRONG (the restore declared the PC zone) shifts every time by 5 hours: the test can see it', async () => {
    const cloud = await withConfig(CLOUD, readAll);
    const wrong = await withConfig(WRONG, readAll);
    expect(wrong.apiInstants).not.toEqual(cloud.apiInstants);
    expect(wrong.apiInstants[0]).toBe('2026-10-13T13:59:30.000Z'); // 5 h earlier than the true instant
    expect(wrong.perDay['2026-10-13']).not.toEqual(cloud.perDay['2026-10-13']);
    expect(wrong.shift.openedAt).toBe('2026-10-13T00:11:23.000Z');
  });

  it('a JS Date written by the Standalone API lands as the same UTC wall clock Cloud would store, pinned or not', async () => {
    for (const pin of [true, false]) {
      await withConfig({ ...RESTORED, pin }, async (S) => {
        await S.db.query(`UPDATE shop_sales SET updated_at = $2 WHERE id = $1`, [ids.s3, new Date('2026-10-14T16:41:47.000Z')]);
        const text = await raw(async (c) => (await c.query(`SELECT updated_at::text AS t FROM shop_sales WHERE id = $1`, [ids.s3])).rows[0].t as string);
        expect(text, `pin=${pin}`).toBe('2026-10-14 16:41:47');
        const now = (await S.db.query(`SELECT NOW()::timestamp::text AS t`))[0].t as string; // NOW() under the pinned session
        expect(Math.abs(new Date(now.replace(' ', 'T') + 'Z').getTime() - Date.now()), `pin=${pin} NOW()`).toBeLessThan(120_000);
      });
    }
    await withConfig(CLOUD, async (S) => { await S.db.query(`UPDATE shop_sales SET updated_at = '2026-10-14 16:41:47.711858'::timestamp WHERE id = $1`, [ids.s3]); });
  });

  it('declareStorageTimezone and rebaseTimestampColumns re-express surviving rows without moving the instant, and are all-or-nothing', async () => {
    await withConfig(RESTORED, async () => {
      const tzp = await import('../../../../utils/timezonePolicy.js');
      await raw(async (c) => {
        await c.query('BEGIN');
        try {
          const q = { query: async (sql: string, params?: any[]) => (await c.query(sql, params)).rows };
          // a row written by the PC during setup, in Karachi wall clock: 21:41:47 Karachi = 16:41:47 UTC
          await c.query(`INSERT INTO system_logs (tenant_id, module, payload, error, created_at) VALUES ($1, 'fbtz', '{}', NULL, '2026-10-14 21:41:47')`, [tenant.tenantId]);
          const res = await tzp.rebaseTimestampColumns(q, 'Asia/Karachi', 'UTC', { onlyTables: ['system_logs'] });
          expect(res.detail).toEqual([{ table: 'system_logs', column: 'created_at', rows: expect.any(Number) }]);
          const row = (await c.query(`SELECT created_at::text AS t FROM system_logs WHERE tenant_id = $1 AND module = 'fbtz'`, [tenant.tenantId])).rows[0];
          expect(row.t).toBe('2026-10-14 16:41:47');
          // same zone: nothing to do
          expect((await tzp.rebaseTimestampColumns(q, 'UTC', 'UTC')).rows).toBe(0);
          expect(await tzp.declareStorageTimezone(q, 'UTC')).toEqual({ before: 'UTC', after: 'UTC' });
          await expect(tzp.declareStorageTimezone(q, 'Not/AZone')).rejects.toThrow(/valid time zone/);
        } finally {
          await c.query('ROLLBACK');
        }
      });
      expect(await raw(async (c) => (await c.query(`SELECT COUNT(*)::int AS n FROM system_logs WHERE module = 'fbtz'`)).rows[0].n)).toBe(0);
    });
  });
});
