/**
 * WP-17b sales-return Reverse in Simple (plan WP-17b-PLAN.md §3.2, §R.3): the refund undone as posted for every
 * refund method, stock out of the return's own batch (units sold since replaced, or refused), the sale back to
 * Completed after a full return, returnable quantities restored, loyalty, the khata double-refund refusal and
 * failure injection. Throwaway PostgreSQL only.
 */
import { cashSourceFor } from './kit.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { assertBooks, correct, createShop, dropShop, key, purchase, services, Shop, user } from './kit.js';
import { figures, returnLines, rowCounts, sellLines } from './saleKit.js';

const url = process.env.TEST_DATABASE_URL;

describe.skipIf(!url)('sales-return corrections, Simple (real PostgreSQL)', () => {
  let S: Awaited<ReturnType<typeof services>>;
  const shops: Shop[] = [];
  let edition: string | undefined;
  const shop = async () => {
    const s = await createShop(S.db, 'wp17b-ret');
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
  const available = async (s: Shop, sale: string) =>
    ((await S.returns.getReturnEligibility(s.tenantId, sale)) as any).items.map((l: any) => Number(l.availableToReturn));

  it.each([
    ['CASH', 'PARTIAL'],
    ['BANK', 'PARTIAL'],
    ['WALLET', 'PARTIAL'],
    ['CASH', 'FULL'],
  ] as const)('T6: a %s %s return reversed — every figure goes back to before the return; the sale and its returnable quantity come back', async (method, type) => {
    const s = await shop();
    const p = await s.product('Rice', 100);
    await purchase(S.procurement, s, [{ productId: p, qty: 20, cost: 100 }]);
    const sale = await sellLines(S.shop, s, [[p, 5, 150]], { customerId: s.customerId });
    const fSold = await figures(S.db, s);
    const qtyBack = type === 'FULL' ? 5 : 2;
    const ret = await returnLines(S.returns, S.db, s, sale, method, [[p, qtyBack]], type, method === 'BANK' ? s.bankId : undefined);
    if (type === 'FULL') expect((await S.db.query(`SELECT status FROM shop_sales WHERE id = $1`, [sale]))[0].status).toBe('Refunded');
    const { preview: pv, result } = await correct(S.engine, s, 'owner', 'sales_return', ret, 'reverse');
    const f1 = await figures(S.db, s);
    expect(f1).toEqual(fSold);
    expect((await S.db.query(`SELECT status FROM shop_sales WHERE id = $1`, [sale]))[0].status).toBe('Completed');
    expect(await available(s, sale)).toEqual([5]);
    const mirror = (await S.db.query(`SELECT total_return_amount, reverses_id, refund_method FROM shop_sales_returns WHERE id = $1`, [result.reversal.id]))[0];
    expect(mirror).toMatchObject({ reverses_id: ret, refund_method: method });
    expect(Number(mirror.total_return_amount)).toBe(-qtyBack * 150);
    if (type === 'FULL') expect(pv.preview.effects.some((e: any) => /goes back from Refunded to Completed/.test(e.label))).toBe(true);
    // The sale can now be returned again, or reversed.
    await correct(S.engine, s, 'owner', 'sale', sale, 'reverse');
    await assertBooks(S.db, s.tenantId);
  });

  it('T6: an ADJUSTMENT return on a khata sale reversed — the khata credit and the receivables line come back', async () => {
    const s = await shop();
    const p = await s.product('Tea', 100);
    await purchase(S.procurement, s, [{ productId: p, qty: 10, cost: 100 }]);
    const sale = await sellLines(S.shop, s, [[p, 4, 250]], { customerId: s.customerId, pay: [{ method: 'Khata / Credit', amount: 1000 }], paymentMethod: 'Khata / Credit' });
    const fSold = await figures(S.db, s);
    const ret = await returnLines(S.returns, S.db, s, sale, 'ADJUSTMENT', [[p, 1]], 'PARTIAL');
    expect((await figures(S.db, s)).khata).toBe(750);
    // Its khata credit is corrected through the return: the message names the return and links to it.
    const credit = (await S.db.query(`SELECT id FROM khata_ledger WHERE tenant_id = $1 AND type = 'credit'`, [s.tenantId]))[0].id;
    const no = (await S.db.query(`SELECT return_number FROM shop_sales_returns WHERE id = $1`, [ret]))[0].return_number;
    const viaKhata = await S.engine.previewCorrection(s.tenantId, user(s, 'owner'), { entity: 'khata_payment', id: credit, action: 'reverse', cashSource: await cashSourceFor(s, 'owner') });
    expect(viaKhata.blocking).toEqual([{ code: 'RETURN_CREDIT', text: `This credit was written by return ${no}. Correct it by reversing the return.`, links: [{ entity: 'sales_return', id: ret, label: no }] }]);
    await correct(S.engine, s, 'owner', 'sales_return', ret, 'reverse');
    const f1 = await figures(S.db, s);
    expect(f1).toEqual(fSold);
    expect(f1.khata).toBe(1000);
    expect(f1.gl.ar).toBe(1000);
    await assertBooks(S.db, s.tenantId);
  });

  it('T6b: restocked units sold since are replaced from other costed stock (COGS adjustment with the return\'s branch), or the reversal is refused', async () => {
    const s = await shop();
    const p = await s.product('Oil', 100);
    await purchase(S.procurement, s, [{ productId: p, qty: 3, cost: 100 }]);
    const sale = await sellLines(S.shop, s, [[p, 3, 150]]);
    const ret = await returnLines(S.returns, S.db, s, sale, 'CASH', [[p, 2]], 'PARTIAL');
    await sellLines(S.shop, s, [[p, 2, 150]]); // the 2 returned units are sold again
    const c0 = await rowCounts(S.db, s.tenantId);
    const blocked = await S.engine.previewCorrection(s.tenantId, user(s, 'owner'), { entity: 'sales_return', id: ret, action: 'reverse', cashSource: await cashSourceFor(s, 'owner') });
    expect(blocked.blocking[0].code).toBe('CONSUMED_NOT_COVERED');
    expect(blocked.blocking[0].text).toMatch(/^2 units of Oil put back by return SR-\d+ have since been sold or written off, but only 0 units with a recorded cost are in Main Store to take their place\. This return cannot be reversed\.$/);
    expect(await rowCounts(S.db, s.tenantId)).toEqual(c0);

    await purchase(S.procurement, s, [{ productId: p, qty: 5, cost: 120 }]);
    const cogs0 = (await figures(S.db, s)).gl.cogs;
    const { preview: pv } = await correct(S.engine, s, 'owner', 'sales_return', ret, 'reverse');
    expect(pv.preview.warnings.find((w: any) => w.code === 'STOCK_ALREADY_SOLD').text).toMatch(/cost of goods sold rises by 40\.00/);
    const adj = await S.db.query(`SELECT source_entity, quantity, amount FROM cogs_adjustments WHERE tenant_id = $1`, [s.tenantId]);
    expect(adj.map((a: any) => [a.source_entity, Number(a.quantity), Number(a.amount)])).toEqual([['sales_return', 2, 40]]);
    // Returned 2 at 100 reversed: COGS +200 (the mirror of the return's COGS reversal) + 40 re-costing.
    expect((await figures(S.db, s)).gl.cogs - cogs0).toBe(240);
    await assertBooks(S.db, s.tenantId);
  });

  it('T6c: a khata sale refunded in cash that was also credited on khata (posted before the fix) is refused for manual review; nothing written', async () => {
    const s = await shop();
    const p = await s.product('Milk', 100);
    await purchase(S.procurement, s, [{ productId: p, qty: 10, cost: 100 }]);
    const sale = await sellLines(S.shop, s, [[p, 4, 150]], { customerId: s.customerId, pay: [{ method: 'Khata / Credit', amount: 600 }], paymentMethod: 'Khata / Credit' });
    // 150 paid for it (by bank), so the cash refund of one unit is within what was paid (UAT F15).
    await S.khata.receivePayment(s.tenantId, { customerId: s.customerId, amount: 150, bankAccountId: s.bankId, userId: s.owner, userRole: 'admin' });
    const ret = await returnLines(S.returns, S.db, s, sale, 'CASH', [[p, 1]], 'PARTIAL');
    const no = (await S.db.query(`SELECT return_number FROM shop_sales_returns WHERE id = $1`, [ret]))[0].return_number;
    // What the code before 21b0a55 also wrote for this return:
    await S.db.query(`INSERT INTO khata_ledger (tenant_id, customer_id, order_id, type, amount, note) VALUES ($1, $2, $3, 'credit', 150, $4)`, [s.tenantId, s.customerId, sale, `Return ${no}`]);
    const c0 = await rowCounts(S.db, s.tenantId);
    const pv = await S.engine.previewCorrection(s.tenantId, user(s, 'owner'), { entity: 'sales_return', id: ret, action: 'reverse', cashSource: await cashSourceFor(s, 'owner') });
    expect(pv.blocking).toEqual([{ code: 'RETURN_KHATA_MISMATCH', text: `Return ${no} was recorded twice (refunded by cash and credited on khata). It needs a manual accounting review before it can be corrected.` }]);
    await expect(
      S.engine.submitCorrection(s.tenantId, user(s, 'owner'), { entity: 'sales_return', id: ret, action: 'reverse', cashSource: await cashSourceFor(s, 'owner'), reason: 'Wrong return', idempotencyKey: key() })
    ).rejects.toMatchObject({ code: 'CORRECTION_BLOCKED' });
    expect(await rowCounts(S.db, s.tenantId)).toEqual(c0);
  });

  it('loyalty: the points a return took back are given back exactly as recorded', async () => {
    const s = await shop();
    await S.db.query(`INSERT INTO shop_loyalty_members (tenant_id, customer_id, card_number) VALUES ($1, $2, 'LC-2')`, [s.tenantId, s.customerId]);
    const p = await s.product('Ghee', 400);
    await purchase(S.procurement, s, [{ productId: p, qty: 10, cost: 400 }]);
    const sale = await sellLines(S.shop, s, [[p, 4, 500]], { customerId: s.customerId });
    const pts0 = (await figures(S.db, s)).loyalty;
    const ret = await returnLines(S.returns, S.db, s, sale, 'CASH', [[p, 2]], 'PARTIAL');
    expect((await S.db.query(`SELECT loyalty_points_reversed FROM shop_sales_returns WHERE id = $1`, [ret]))[0].loyalty_points_reversed).toBe(10);
    expect((await figures(S.db, s)).loyalty).toBe(pts0 - 10);
    await correct(S.engine, s, 'owner', 'sales_return', ret, 'reverse');
    expect((await figures(S.db, s)).loyalty).toBe(pts0);
    await assertBooks(S.db, s.tenantId);
  });

  const STEPS: [string, string][] = [
    ['mirror return', `CREATE TRIGGER wp17b_rfail BEFORE INSERT ON shop_sales_returns FOR EACH ROW WHEN (NEW.tenant_id = '%T' AND NEW.reverses_id IS NOT NULL) EXECUTE FUNCTION wp17b_rfail()`],
    ['stock out', `CREATE TRIGGER wp17b_rfail BEFORE UPDATE ON inventory_batches FOR EACH ROW WHEN (NEW.tenant_id = '%T' AND NEW.quantity_remaining < OLD.quantity_remaining) EXECUTE FUNCTION wp17b_rfail()`],
    ['GL', `CREATE TRIGGER wp17b_rfail BEFORE INSERT ON journal_entries FOR EACH ROW WHEN (NEW.tenant_id = '%T' AND NEW.reverses_journal_id IS NOT NULL) EXECUTE FUNCTION wp17b_rfail()`],
    ['refund back', `CREATE TRIGGER wp17b_rfail BEFORE UPDATE ON shop_bank_accounts FOR EACH ROW WHEN (NEW.tenant_id = '%T' AND NEW.balance > OLD.balance) EXECUTE FUNCTION wp17b_rfail()`],
    ['sale status', `CREATE TRIGGER wp17b_rfail BEFORE UPDATE ON shop_sales FOR EACH ROW WHEN (NEW.tenant_id = '%T' AND NEW.status = 'Completed' AND OLD.status = 'Refunded') EXECUTE FUNCTION wp17b_rfail()`],
  ];

  it.each(STEPS)('T13b: a failure at the %s step rolls everything back; the return stays posted and a retry succeeds', async (_step, trigger) => {
    const s = await shop();
    const p = await s.product('Soap', 50);
    await purchase(S.procurement, s, [{ productId: p, qty: 10, cost: 50 }]);
    const sale = await sellLines(S.shop, s, [[p, 3, 80]]);
    const ret = await returnLines(S.returns, S.db, s, sale, 'CASH', [[p, 3]], 'FULL');
    await S.db.query(`CREATE OR REPLACE FUNCTION wp17b_rfail() RETURNS trigger AS $$ BEGIN RAISE EXCEPTION 'simulated failure'; END $$ LANGUAGE plpgsql`);
    const table = /ON (\w+)/.exec(trigger)![1];
    const before = await rowCounts(S.db, s.tenantId);
    const f0 = await figures(S.db, s);
    await S.db.query(trigger.replace('%T', s.tenantId));
    try {
      await expect(S.engine.submitCorrection(s.tenantId, user(s, 'owner'), { entity: 'sales_return', id: ret, action: 'reverse', cashSource: await cashSourceFor(s, 'owner'), reason: 'Wrong return', idempotencyKey: key() })).rejects.toThrow(/simulated failure/);
    } finally {
      await S.db.query(`DROP TRIGGER IF EXISTS wp17b_rfail ON ${table}`);
    }
    expect(await rowCounts(S.db, s.tenantId)).toEqual(before);
    expect(await figures(S.db, s)).toEqual(f0);
    expect((await S.db.query(`SELECT status FROM shop_sales WHERE id = $1`, [sale]))[0].status).toBe('Refunded');
    await assertBooks(S.db, s.tenantId);
    await correct(S.engine, s, 'owner', 'sales_return', ret, 'reverse');
    await assertBooks(S.db, s.tenantId);
  });
});
