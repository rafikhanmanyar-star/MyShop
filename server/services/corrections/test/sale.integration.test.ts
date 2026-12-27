/**
 * WP-17b sale Reverse in Simple (plan WP-17b-PLAN.md §4, §R.1): stock back into the batches the sale took it
 * from, the POS journal mirrored, tenders undone as createSale applied them, khata, loyalty, shift attachment,
 * refusals, retry and failure injection. Every scenario ends with assertBooks. Throwaway PostgreSQL only.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { cashSourceFor, assertBooks, correct, createShop, dropShop, key, purchase, services, Shop, user } from './kit.js';
import { figures, returnLines, rowCounts, sellLines, terminal, legacySplitKhataSale } from './saleKit.js';

const url = process.env.TEST_DATABASE_URL;

describe.skipIf(!url)('sale corrections, Simple (real PostgreSQL)', () => {
  let S: Awaited<ReturnType<typeof services>>;
  const shops: Shop[] = [];
  let edition: string | undefined;
  const shop = async () => {
    const s = await createShop(S.db, 'wp17b-sale');
    shops.push(s);
    return s;
  };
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
  const reverse = (s: Shop, id: string, who: Parameters<typeof user>[1] = 'owner') => correct(S.engine, s, who, 'sale', id, 'reverse');
  // cashSource undefined: as the counter would choose it (kit); null: none given.
  const preview = async (s: Shop, id: string, who: Parameters<typeof user>[1] = 'owner', cashSource?: any) =>
    S.engine.previewCorrection(s.tenantId, user(s, who), { entity: 'sale', id, action: 'reverse', cashSource: cashSource === undefined ? await cashSourceFor(s, who) : cashSource });

  it('T1: a cash sale in the open shift — stock back into its own batch, revenue/COGS/cash undone, shift cash reduced, original kept', async () => {
    const s = await shop();
    const t = await terminal(S.db, s);
    const p = await s.product('Rice', 100);
    await purchase(S.procurement, s, [{ productId: p, qty: 20, cost: 100 }]);
    const shift = await S.shifts.startShift(s.tenantId, s.cashier, t, 1000);
    const f0 = await figures(S.db, s);
    const sale = await sellLines(S.shop, s, [[p, 5, 150]], { shiftId: shift.id, terminalId: t });
    const alloc = await S.db.query(`SELECT batch_id, quantity FROM sale_batch_allocations WHERE tenant_id = $1`, [s.tenantId]);
    expect(alloc.map((a: any) => Number(a.quantity))).toEqual([5]);
    const statsSold = await S.shifts.getShiftStats(s.tenantId, shift.id);
    expect(statsSold.expectedCash).toBe(1750);

    const { preview: pv, result } = await reverse(s, sale);
    // The dialog's own date style ("26 Sep 09:05"), not ICU's "26 Sept, 09:05".
    // UAT F12: the cash goes back out through the drawer the correction names (the kit names Bilal's open shift).
    expect(pv.preview.effects.find((e: any) => /drawer of/.test(e.label)).label).toMatch(/^Cash PKR 750 through the drawer of Bilal \(opened \d{1,2} [A-Z][a-z]{2} \d{2}:\d{2}\)$/);
    expect(result.reversal.number).toMatch(/^RV-\d+$/);
    const f1 = await figures(S.db, s);
    expect({ ...f1, gl: undefined }).toEqual({ ...f0, gl: undefined }); // stock, batches, cash back to before the sale
    expect(f1.gl).toEqual(f0.gl); // every GL account back
    expect(Number((await S.db.query(`SELECT quantity_remaining FROM inventory_batches WHERE id = $1`, [alloc[0].batch_id]))[0].quantity_remaining)).toBe(20);
    const orig = (await S.db.query(`SELECT status, correction_status, reversed_by_id, grand_total FROM shop_sales WHERE id = $1`, [sale]))[0];
    expect(orig).toMatchObject({ status: 'Completed', correction_status: 'reversed', reversed_by_id: result.reversal.id, grand_total: '750.00' });
    const mirror = (await S.db.query(`SELECT shift_id, grand_total, payment_details, reverses_id, original_shift_id FROM shop_sales WHERE id = $1`, [result.reversal.id]))[0];
    expect(mirror).toMatchObject({ shift_id: shift.id, grand_total: '-750.00', reverses_id: sale, original_shift_id: shift.id });
    expect(mirror.payment_details.map((d: any) => d.amount)).toEqual([-750]);

    const stats = await S.shifts.getShiftStats(s.tenantId, shift.id);
    expect(stats.totalTransactions).toBe(1); // gross activity: the original sale only
    expect(stats.totalSales).toBe(0); // 750 − 750
    expect(stats.expectedCash).toBe(1000);
    expect(stats.corrections).toMatchObject({ count: 1, salesValue: -750, cashEffect: -750 });
    await assertBooks(S.db, s.tenantId);
  });

  it('T1b: an older sale with no batch record goes back into a correction batch in its movement warehouse, with a note', async () => {
    const s = await shop();
    const p = await s.product('Tea', 100);
    await purchase(S.procurement, s, [{ productId: p, qty: 10, cost: 100 }]);
    const sale = await sellLines(S.shop, s, [[p, 4, 150]]);
    await S.db.query(`DELETE FROM sale_batch_allocations WHERE tenant_id = $1`, [s.tenantId]); // as sales made before 092
    const f0 = await figures(S.db, s);
    const { preview: pv, result } = await reverse(s, sale);
    expect(pv.preview.warnings.map((w: any) => w.code)).toContain('ORIGINAL_BATCH_UNKNOWN');
    const b = await S.db.query(`SELECT batch_no, quantity_remaining, cost_price, expiry_date FROM inventory_batches WHERE tenant_id = $1 AND batch_no LIKE 'RVS-%'`, [s.tenantId]);
    expect(b.map((r: any) => [r.batch_no, Number(r.quantity_remaining), Number(r.cost_price), r.expiry_date])).toEqual([[`RVS-${result.reversal.number}`, 4, 100, null]]);
    const f1 = await figures(S.db, s);
    expect(f1.onHand - f0.onHand).toBe(4);
    expect(f1.gl.sales - f0.gl.sales).toBe(600);
    await assertBooks(S.db, s.tenantId);
  });

  it('T1c: no open shift — a separately identified correction on today; a shift opened later does not pick it up; the day report lists it', async () => {
    const s = await shop();
    const t = await terminal(S.db, s);
    const p = await s.product('Soap', 50);
    await purchase(S.procurement, s, [{ productId: p, qty: 10, cost: 50 }]);
    const sale = await sellLines(S.shop, s, [[p, 2, 80]], { terminalId: t });
    // The sale's till shift closes; with no drawer open, the cash of the reversal needs an explicit source (UAT F12).
    const till = (await S.db.query(`SELECT shift_id FROM shop_sales WHERE id = $1`, [sale]))[0].shift_id;
    await S.shifts.closeShift(s.tenantId, till, { closingCashActual: (await S.shifts.getShiftStats(s.tenantId, till)).expectedCash });
    const none = await preview(s, sale, 'owner', null);
    expect(none.blocking.map((b: any) => b.code)).toEqual(['CASH_SOURCE_REQUIRED']);
    expect(none.blocking[0].text).toMatch(/moves PKR 160 in cash.*\(none is open\), or the safe with a note/);
    expect((await preview(s, sale, 'owner', { shiftId: till })).blocking.map((b: any) => b.code)).toEqual(['DRAWER_CLOSED']);
    const { preview: pv, result } = await correct(S.engine, s, 'owner', 'sale', sale, 'reverse', { cashSource: { safe: true, note: 'Paid back from the safe' } });
    expect(pv.preview.effects.some((e: any) => /Cash PKR 160 to or from the safe: Paid back from the safe/.test(e.label))).toBe(true);
    expect((await S.db.query(`SELECT shift_id, cash_source, cash_source_note FROM shop_sales WHERE id = $1`, [result.reversal.id]))[0])
      .toEqual({ shift_id: null, cash_source: 'safe', cash_source_note: 'Paid back from the safe' });
    const later = await S.shifts.startShift(s.tenantId, s.owner, t, 500);
    const stats = await S.shifts.getShiftStats(s.tenantId, later.id);
    expect(stats.corrections).toBeUndefined();
    expect(stats.expectedCash).toBe(500);
    const daily = await import('../../dailyReportService.js');
    const { todayYmdInTimezone, resolveTenantTimezone } = await import('../../../utils/shopTimezone.js');
    const day = todayYmdInTimezone(await resolveTenantTimezone(s.tenantId));
    const sum = await daily.getDailyReportService().getSummary(s.tenantId, day, null);
    expect(sum.corrections, JSON.stringify({ day, sum })).toMatchObject({ count: 1, salesCount: 1, salesValue: -160, netEffect: -160 });
    expect(sum.posSales).toBe(0); // 160 on its day, −160 as the correction the same day
    await assertBooks(S.db, s.tenantId);
  });

  it('T1d: several open shifts — the actor\'s own shift, else refused; nothing written', async () => {
    const s = await shop();
    const t = await terminal(S.db, s);
    const p = await s.product('Oil', 100);
    await purchase(S.procurement, s, [{ productId: p, qty: 10, cost: 100 }]);
    await S.shifts.startShift(s.tenantId, s.cashier, t, 0);
    await S.shifts.startShift(s.tenantId, s.cashier2, t, 0);
    const sale = await sellLines(S.shop, s, [[p, 1, 150]]);
    const c0 = await rowCounts(S.db, s.tenantId);
    const pv = await preview(s, sale, 'owner', null);
    expect(pv.blocking.map((b: any) => b.code)).toEqual(['CASH_SOURCE_REQUIRED']);
    expect(await rowCounts(S.db, s.tenantId)).toEqual(c0);
    const { result } = await reverse(s, sale, 'cashier');
    const mine = (await S.db.query(`SELECT c.cashier_id FROM shop_sales m JOIN cashier_shifts c ON c.id = m.shift_id WHERE m.id = $1`, [result.reversal.id]))[0];
    expect(mine.cashier_id).toBe(s.cashier);
    await assertBooks(S.db, s.tenantId);
  });

  it('T4: a khata sale with a payment applied — the debit is reversed, the payment stays on account, khata = receivables', async () => {
    const s = await shop();
    const p = await s.product('Flour', 100);
    await purchase(S.procurement, s, [{ productId: p, qty: 10, cost: 100 }]);
    const sale = await sellLines(S.shop, s, [[p, 5, 200]], { customerId: s.customerId, pay: [{ method: 'Khata / Credit', amount: 1000 }], paymentMethod: 'Khata / Credit' });
    const debit = (await S.db.query(`SELECT id FROM khata_ledger WHERE tenant_id = $1 AND type = 'debit'`, [s.tenantId]))[0].id;
    // Cash received into the Cash account goes to a drawer or the safe (UAT F11): the owner takes it to the safe here.
    await S.khata.receivePayment(s.tenantId, { customerId: s.customerId, amount: 400, bankAccountId: s.cashId, applyToLedgerId: debit, userId: s.owner, userRole: 'admin', cashSource: { safe: true, note: 'paid at the office' } });
    const f0 = await figures(S.db, s);
    expect(f0.khata).toBe(600);
    const { preview: pv } = await reverse(s, sale);
    expect(pv.preview.warnings.map((w: any) => w.code)).toContain('PAYMENT_UNAPPLIED');
    const f1 = await figures(S.db, s);
    expect(f1.khata).toBe(-400); // the payment is now the customer's credit
    expect(f1.gl.ar).toBe(-400);
    expect(f1.cash).toBe(f0.cash); // the khata payment's cash stays where it is
    expect((await S.db.query(`SELECT correction_status FROM khata_ledger WHERE id = $1`, [debit]))[0].correction_status).toBe('reversed');
    await assertBooks(S.db, s.tenantId);
  });

  it('T5: a sale with active returns is refused with each return listed; once they are reversed the sale reverses, with no double restock', async () => {
    const s = await shop();
    const p = await s.product('Milk', 100);
    await purchase(S.procurement, s, [{ productId: p, qty: 20, cost: 100 }]);
    const f0 = await figures(S.db, s);
    const sale = await sellLines(S.shop, s, [[p, 6, 150]]);
    const r1 = await returnLines(S.returns, S.db, s, sale, 'CASH', [[p, 1]], 'PARTIAL');
    const r2 = await returnLines(S.returns, S.db, s, sale, 'CASH', [[p, 2]], 'PARTIAL');
    const c0 = await rowCounts(S.db, s.tenantId);
    const pv = await preview(s, sale);
    expect(pv.blocking[0].code).toBe('SALE_HAS_RETURNS');
    expect(pv.blocking[0].links.map((l: any) => l.id)).toEqual([r1, r2]);
    expect(pv.blocking[0].text).toMatch(/^Reverse these returns first: SR-\d+ \(.+, Rs 150\), SR-\d+ \(.+, Rs 300\)\. Then this sale can be reversed\.$/);
    expect(await rowCounts(S.db, s.tenantId)).toEqual(c0);
    await expect(
      S.engine.submitCorrection(s.tenantId, user(s, 'owner'), { entity: 'sale', id: sale, action: 'reverse', reason: 'Wrong customer', idempotencyKey: key(), cashSource: await cashSourceFor(s, 'owner') })
    ).rejects.toMatchObject({ code: 'CORRECTION_BLOCKED' });
    await correct(S.engine, s, 'owner', 'sales_return', r2, 'reverse');
    await correct(S.engine, s, 'owner', 'sales_return', r1, 'reverse');
    await reverse(s, sale);
    const f1 = await figures(S.db, s);
    expect(f1.onHand).toBe(f0.onHand);
    expect(f1.cash).toBe(f0.cash);
    expect(f1.gl).toEqual(f0.gl);
    await assertBooks(S.db, s.tenantId);
  });

  it('loyalty: the points and spend the sale earned are taken back', async () => {
    const s = await shop();
    await S.db.query(`INSERT INTO shop_loyalty_members (tenant_id, customer_id, card_number) VALUES ($1, $2, 'LC-1')`, [s.tenantId, s.customerId]);
    const p = await s.product('Ghee', 400);
    await purchase(S.procurement, s, [{ productId: p, qty: 10, cost: 400 }]);
    const sale = await sellLines(S.shop, s, [[p, 3, 600]], { customerId: s.customerId });
    const m0 = (await S.db.query(`SELECT points_balance, total_spend, visit_count FROM shop_loyalty_members WHERE tenant_id = $1`, [s.tenantId]))[0];
    expect(m0).toMatchObject({ points_balance: 18, visit_count: 1 });
    await reverse(s, sale);
    const m1 = (await S.db.query(`SELECT points_balance, total_spend, visit_count FROM shop_loyalty_members WHERE tenant_id = $1`, [s.tenantId]))[0];
    expect(m1).toMatchObject({ points_balance: 0, visit_count: 0 });
    expect(Number(m1.total_spend)).toBe(0);
    await assertBooks(S.db, s.tenantId);
  });

  it('refusals with a precise message and nothing written: split tender with khata, units from a reversed bill, already reversed, a mirror', async () => {
    const s = await shop();
    const p = await s.product('Sugar', 100);
    const billA = await purchase(S.procurement, s, [{ productId: p, qty: 10, cost: 100 }]);
    const split = await legacySplitKhataSale(S.shop, S.db, s, p); // new ones are refused since UAT F16
    const c0 = await rowCounts(S.db, s.tenantId);
    expect((await preview(s, split)).blocking.map((b: any) => b.code)).toEqual(['SPLIT_KHATA_LEGACY']);
    expect(await rowCounts(S.db, s.tenantId)).toEqual(c0);

    const fromA = await sellLines(S.shop, s, [[p, 2, 150]]);
    await purchase(S.procurement, s, [{ productId: p, qty: 10, cost: 110 }]);
    await correct(S.engine, s, 'owner', 'purchase_bill', billA, 'reverse'); // its sold units re-costed from the second bill
    const c1 = await rowCounts(S.db, s.tenantId);
    const pv = await preview(s, fromA);
    expect(pv.blocking[0].code).toBe('SALE_BATCH_REVERSED');
    expect(pv.blocking[0].text).toMatch(/came from bill PB-\d+, which has since been corrected or reversed/);
    expect(await rowCounts(S.db, s.tenantId)).toEqual(c1);

    const ok = await sellLines(S.shop, s, [[p, 1, 150]]);
    const { result } = await reverse(s, ok);
    expect((await preview(s, ok)).blocking[0].code).toBe('ALREADY_REVERSED');
    expect((await preview(s, result.reversal.id)).blocking[0].code).toBe('IS_REVERSAL');
    await assertBooks(S.db, s.tenantId);
  });

  it('T14b: the same request sent twice at once posts one reversal and both calls get the same result', async () => {
    const s = await shop();
    const p = await s.product('Rice', 100);
    await purchase(S.procurement, s, [{ productId: p, qty: 10, cost: 100 }]);
    const sale = await sellLines(S.shop, s, [[p, 2, 150]]);
    const pv = await preview(s, sale);
    const k = key();
    const body = { entity: 'sale', id: sale, action: 'reverse' as const, reason: 'Duplicate sale', idempotencyKey: k, previewHash: pv.previewHash, cashSource: await cashSourceFor(s, 'owner') };
    const [a, b] = await Promise.all([S.engine.submitCorrection(s.tenantId, user(s, 'owner'), body), S.engine.submitCorrection(s.tenantId, user(s, 'owner'), body)]);
    expect(a.reversal.id).toBe(b.reversal.id);
    expect((await S.db.query(`SELECT COUNT(*)::int AS c FROM shop_sales WHERE tenant_id = $1 AND correction_status = 'reversal'`, [s.tenantId]))[0].c).toBe(1);
    await assertBooks(S.db, s.tenantId);
  });

  const STEPS: [string, string][] = [
    ['mirror sale', `CREATE TRIGGER wp17b_fail BEFORE INSERT ON shop_sales FOR EACH ROW WHEN (NEW.tenant_id = '%T' AND NEW.reverses_id IS NOT NULL) EXECUTE FUNCTION wp17b_fail()`],
    ['stock back', `CREATE TRIGGER wp17b_fail BEFORE UPDATE ON inventory_batches FOR EACH ROW WHEN (NEW.tenant_id = '%T' AND NEW.quantity_remaining > OLD.quantity_remaining) EXECUTE FUNCTION wp17b_fail()`],
    ['stock movement', `CREATE TRIGGER wp17b_fail BEFORE INSERT ON shop_inventory_movements FOR EACH ROW WHEN (NEW.tenant_id = '%T' AND NEW.type = 'SaleReversal') EXECUTE FUNCTION wp17b_fail()`],
    ['GL', `CREATE TRIGGER wp17b_fail BEFORE INSERT ON journal_entries FOR EACH ROW WHEN (NEW.tenant_id = '%T' AND NEW.reverses_journal_id IS NOT NULL) EXECUTE FUNCTION wp17b_fail()`],
    ['cash balance', `CREATE TRIGGER wp17b_fail BEFORE UPDATE ON shop_bank_accounts FOR EACH ROW WHEN (NEW.tenant_id = '%T' AND NEW.balance < OLD.balance) EXECUTE FUNCTION wp17b_fail()`],
    ['khata', `CREATE TRIGGER wp17b_fail BEFORE INSERT ON khata_ledger FOR EACH ROW WHEN (NEW.tenant_id = '%T' AND NEW.reverses_id IS NOT NULL) EXECUTE FUNCTION wp17b_fail()`],
    ['audit', `CREATE TRIGGER wp17b_fail BEFORE INSERT ON audit_log FOR EACH ROW WHEN (NEW.tenant_id = '%T') EXECUTE FUNCTION wp17b_fail()`],
  ];

  it.each(STEPS)('T13b: a failure at the %s step rolls everything back; the sale stays posted and a retry succeeds', async (_step, trigger) => {
    const s = await shop();
    const p = await s.product('Tea', 100);
    await purchase(S.procurement, s, [{ productId: p, qty: 10, cost: 100 }]);
    const sale = await sellLines(S.shop, s, [[p, 3, 150]], { customerId: s.customerId, pay: [{ method: 'Khata / Credit', amount: 450 }], paymentMethod: 'Khata / Credit' });
    const cashSale = await sellLines(S.shop, s, [[p, 1, 150]]);
    await S.db.query(`CREATE OR REPLACE FUNCTION wp17b_fail() RETURNS trigger AS $$ BEGIN RAISE EXCEPTION 'simulated failure'; END $$ LANGUAGE plpgsql`);
    const table = /ON (\w+)/.exec(trigger)![1];
    const target = /khata/.test(_step) ? sale : cashSale;
    const before = await rowCounts(S.db, s.tenantId);
    const f0 = await figures(S.db, s);
    await S.db.query(trigger.replace('%T', s.tenantId));
    try {
      await expect(S.engine.submitCorrection(s.tenantId, user(s, 'owner'), { entity: 'sale', id: target, action: 'reverse', reason: 'Wrong entry', idempotencyKey: key(), cashSource: await cashSourceFor(s, 'owner') })).rejects.toThrow(/simulated failure/);
    } finally {
      await S.db.query(`DROP TRIGGER IF EXISTS wp17b_fail ON ${table}`);
    }
    expect(await rowCounts(S.db, s.tenantId)).toEqual(before);
    expect(await figures(S.db, s)).toEqual(f0);
    expect((await S.db.query(`SELECT correction_status FROM shop_sales WHERE id = $1`, [target]))[0].correction_status).toBeNull();
    await assertBooks(S.db, s.tenantId);
    const ok = await correct(S.engine, s, 'owner', 'sale', target, 'reverse');
    expect(ok.result.status).toBe('applied');
    await assertBooks(S.db, s.tenantId);
  });
});
