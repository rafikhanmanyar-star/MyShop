/**
 * WP-17b stored Z-slip figures (plan §6, §R.1, §R.4). T2: a closed shift's figures are stored in the close
 * transaction and served byte-identically after a sale and a return of that shift are reversed from a later shift;
 * a shift closed before 092 (no snapshot) is frozen before a correction could change its live figures; reopening
 * keeps the old snapshot in the audit log. Throwaway PostgreSQL only.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { assertBooks, correct, createShop, dropShop, purchase, services, Shop } from './kit.js';
import { returnLines, sellLines, terminal } from './saleKit.js';

const url = process.env.TEST_DATABASE_URL;

describe.skipIf(!url)('stored Z figures (real PostgreSQL)', () => {
  let S: Awaited<ReturnType<typeof services>>;
  let runner: typeof import('../../reporting/reportQueryRunner.js');
  const shops: Shop[] = [];
  let edition: string | undefined;
  beforeAll(async () => {
    process.env.DATABASE_URL = url;
    edition = process.env.MYSHOP_EDITION;
    process.env.MYSHOP_EDITION = 'simple';
    S = await services();
    runner = await import('../../reporting/reportQueryRunner.js');
  });
  afterAll(async () => {
    for (const s of shops) await dropShop(S.db, s);
    process.env.MYSHOP_EDITION = edition;
  });

  /** Everything a closed shift serves: its stats, its row in the shift list, and its Z and X report rows. */
  async function served(s: Shop, shiftId: string) {
    const range = { tenantId: s.tenantId, dateFrom: '2000-01-01', dateTo: '2099-12-31', limit: 100, offset: 0 };
    return JSON.stringify({
      stats: await S.shifts.getShiftStats(s.tenantId, shiftId),
      row: (await S.shifts.listShifts(s.tenantId, {})).find((r: any) => r.id === shiftId),
      // This shift's rows in the Z and X listings (a shift opened later is listed too, but it is not this one).
      z: (await runner.runReportDataQuery('cash_shift', 'shift-closing-z-report', range)).rows.filter((r: any) => r[r.length - 1] === 'closed'),
      x: (await runner.runReportDataQuery('cash_shift', 'interim-shift-report-x-report', range)).rows.filter((r: any) => r[r.length - 1] === 'closed'),
    });
  }

  async function dayOfShift() {
    const s = await createShop(S.db, 'wp17b-z');
    shops.push(s);
    const t = await terminal(S.db, s);
    const p = await s.product('Rice', 100);
    await purchase(S.procurement, s, [{ productId: p, qty: 30, cost: 100 }]);
    const a = await S.shifts.startShift(s.tenantId, s.cashier, t, 1000);
    const sale1 = await sellLines(S.shop, s, [[p, 3, 150]], { shiftId: a.id, terminalId: t });
    const sale2 = await sellLines(S.shop, s, [[p, 4, 150]], { shiftId: a.id, terminalId: t });
    const ret = await returnLines(S.returns, S.db, s, sale2, 'CASH', [[p, 4]], 'FULL');
    const statsA = await S.shifts.getShiftStats(s.tenantId, a.id);
    await S.shifts.closeShift(s.tenantId, a.id, { closingCashActual: statsA.expectedCash });
    return { s, t, p, a, sale1, sale2, ret, statsA };
  }

  it('T2: close stores the figures; reversing a sale and a full return of the closed shift from a later shift leaves everything it serves byte-identical', async () => {
    const { s, t, a, sale1, ret, statsA } = await dayOfShift();
    const snap = (await S.db.query(`SELECT z_snapshot FROM cashier_shifts WHERE id = $1`, [a.id]))[0].z_snapshot;
    expect(snap).toMatchObject({ version: 1, source: 'close', stats: statsA, closing: { expected: statsA.expectedCash, actual: statsA.expectedCash, variance: 0 } });
    const before = await served(s, a.id);
    const b = await S.shifts.startShift(s.tenantId, s.cashier, t, 500);
    await correct(S.engine, s, 'owner', 'sales_return', ret, 'reverse'); // its sale goes back to Completed
    await correct(S.engine, s, 'owner', 'sale', sale1, 'reverse');
    expect(JSON.parse(await served(s, a.id))).toEqual(JSON.parse(before));
    expect(await served(s, a.id)).toBe(before);
    const statsB = await S.shifts.getShiftStats(s.tenantId, b.id);
    // Shift B carries both corrections: −450 cash for the sale; the return's 600 comes back into this drawer.
    expect(statsB.corrections).toMatchObject({ count: 2, salesValue: -450, returnsValue: -600, cashEffect: 150 });
    expect(statsB.expectedCash).toBe(650);
    const since = await S.shifts.getCorrectionsSince(s.tenantId, a.id);
    // The return was paid from shift A's drawer (UAT F10: a cash refund records its shift), so its reversal is listed too.
    expect(since.corrections.map((c: any) => c.kind)).toEqual(['sale', 'sales_return']);
    await assertBooks(S.db, s.tenantId);
  });

  it('T2: a shift closed before 092 has no snapshot; it is frozen before a return reversal flips its sale, and serves the same figures after', async () => {
    const { s, t, a, ret } = await dayOfShift();
    await S.db.query(`UPDATE cashier_shifts SET z_snapshot = NULL, z_snapshot_version = NULL, z_snapshot_at = NULL WHERE id = $1`, [a.id]); // as closed before 092
    const before = await served(s, a.id);
    await S.shifts.startShift(s.tenantId, s.cashier, t, 0);
    await correct(S.engine, s, 'owner', 'sales_return', ret, 'reverse');
    expect((await S.db.query(`SELECT z_snapshot->>'source' AS src FROM cashier_shifts WHERE id = $1`, [a.id]))[0].src).toBe('frozen-before-correction');
    expect(JSON.parse(await served(s, a.id))).toEqual(JSON.parse(before));
    expect(await served(s, a.id)).toBe(before);
    await assertBooks(S.db, s.tenantId);
  });

  it('reopening a shift keeps its stored figures in the audit log and clears them; the re-close stores new ones', async () => {
    const { s, a, statsA } = await dayOfShift();
    await S.shifts.reopenShift(s.tenantId, a.id, s.owner);
    const row = (await S.db.query(`SELECT status, z_snapshot FROM cashier_shifts WHERE id = $1`, [a.id]))[0];
    expect(row).toEqual({ status: 'open', z_snapshot: null });
    const audit = await S.db.query(`SELECT before FROM audit_log WHERE tenant_id = $1 AND action = 'shift_reopened'`, [s.tenantId]);
    expect(audit[0].before.z_snapshot.stats).toEqual(statsA);
    await S.shifts.closeShift(s.tenantId, a.id, { closingCashActual: statsA.expectedCash });
    expect((await S.db.query(`SELECT z_snapshot->>'source' AS src FROM cashier_shifts WHERE id = $1`, [a.id]))[0].src).toBe('close');
  });
});
