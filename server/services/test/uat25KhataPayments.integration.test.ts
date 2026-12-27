/**
 * UAT25 MD-07: a Khata payment may not exceed what the customer owes (no customer-advance workflow exists), and two
 * payments at the same moment cannot both pass the check. Throwaway PostgreSQL only; bank deposits (no drawer).
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { accountNet, createShop, dropShop, services, Shop } from '../corrections/test/kit.js';

const url = process.env.TEST_DATABASE_URL;

describe.skipIf(!url)('UAT25 MD-07: Khata overpayment', () => {
  let S: Awaited<ReturnType<typeof services>>;
  let s: Shop;
  beforeAll(async () => {
    process.env.DATABASE_URL = url;
    S = await services();
    s = await createShop(S.db, 'uat25-khata');
    await S.khata.addDebit(s.tenantId, s.customerId, null, 300, 'synthetic invoice 1');
    await S.khata.addDebit(s.tenantId, s.customerId, null, 200, 'synthetic invoice 2');
  });
  afterAll(async () => { await dropShop(S.db, s); });

  const pay = (amount: number) => S.khata.receivePayment(s.tenantId, { customerId: s.customerId, amount, bankAccountId: s.bankId, userId: s.owner, userRole: 'admin' } as any);
  const owed = async () => Number((await S.db.query(`SELECT COALESCE(SUM(CASE WHEN type='debit' THEN amount ELSE -amount END),0) v FROM khata_ledger WHERE tenant_id=$1`, [s.tenantId]))[0].v);

  it('D-11: receivables ageing shows the oldest debit as a shop-local business date', async () => {
    const reports = await import('../reporting/reportQueryRunner.js');
    const r = await reports.runReportDataQuery('financial', 'accounts-receivable-aging', { tenantId: s.tenantId, dateFrom: '2000-01-01', dateTo: '2099-12-31', branchId: null, limit: 50, offset: 0 });
    const row = r.rows.find((x) => x[0] === 'Ahmed Khan')!;
    expect(row[1]).toBe(500);
    const tz = await (await import('../../utils/shopTimezone.js')).resolveTenantTimezone(s.tenantId);
    expect(row[2]).toBe((await import('../../utils/shopTimezone.js')).todayYmdInTimezone(tz));
  });

  it('refuses more than the balance owed and records nothing', async () => {
    const before = await S.db.query(`SELECT count(*)::int n FROM journal_entries WHERE tenant_id=$1`, [s.tenantId]);
    await expect(pay(500.01)).rejects.toThrow(/exceeds the balance owed \(500\.00\)/);
    await expect(pay(0)).rejects.toThrow(/positive/);
    await expect(pay(-10)).rejects.toThrow(/positive/);
    expect(await S.db.query(`SELECT count(*)::int n FROM journal_entries WHERE tenant_id=$1`, [s.tenantId])).toEqual(before);
    expect(await owed()).toBe(500);
  });

  it('two payments at once for more than the balance in total: exactly one is recorded', async () => {
    const results = await Promise.allSettled([pay(400), pay(400)]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(String((results.find((r) => r.status === 'rejected') as any).reason)).toMatch(/exceeds the balance owed \(100\.00\)/);
    expect(await owed()).toBe(100);
  });

  it('the exact balance is accepted, and then nothing more; receivables never go negative', async () => {
    await pay(100);
    expect(await owed()).toBe(0);
    await expect(pay(1)).rejects.toThrow(/owes nothing/);
    // Receivables were credited exactly 500 in total (the synthetic debits were added without journals).
    expect(await accountNet(S.db, s.tenantId, '11201')).toBe(-500);
    expect(await accountNet(S.db, s.tenantId, '11102')).toBe(500);
  });
});

describe.skipIf(!url)('UAT25 MD-09 / D-10: return quantities on the server', () => {
  let S: Awaited<ReturnType<typeof services>>;
  let s: Shop;
  beforeAll(async () => {
    process.env.DATABASE_URL = url;
    S = await services();
    s = await createShop(S.db, 'uat25-ret');
  });
  afterAll(async () => { await dropShop(S.db, s); });

  it('half of a whole-unit product is refused; a weighed product returns in fractions; Partial for everything still says use Full', async () => {
    const { purchase } = await import('../corrections/test/kit.js');
    const { sellLines, ensureOpenShift } = await import('../corrections/test/saleKit.js');
    const soap = await s.product('Soap', 50);
    const rice = await s.product('Loose rice', 100);
    await S.db.query(`UPDATE shop_products SET unit='kg' WHERE id=$1`, [rice]);
    await purchase(S.procurement, s, [{ productId: soap, qty: 10, cost: 50 }, { productId: rice, qty: 10, cost: 100 }]);
    const sale = await sellLines(S.shop, s, [[soap, 2, 80], [rice, 2, 150]]);
    const line = async (p: string) => (await S.db.query(`SELECT id FROM shop_sale_items WHERE sale_id=$1 AND product_id=$2`, [sale, p]))[0].id;
    await ensureOpenShift(S.db, s, s.cashier);
    const ret = (items: any[], returnType: 'FULL' | 'PARTIAL' = 'PARTIAL') => S.returns.createReturn(s.tenantId, { originalSaleId: sale, returnType, refundMethod: 'CASH', items, userId: s.cashier, userRole: 'pos_cashier' });
    await expect(ret([{ saleLineItemId: await line(soap), quantity: 0.5 }])).rejects.toThrow(/whole number/);
    const before = await S.db.query(`SELECT count(*)::int n FROM shop_sales_returns WHERE tenant_id=$1`, [s.tenantId]);
    expect(before).toEqual([{ n: 0 }]);
    await expect(ret([{ saleLineItemId: await line(rice), quantity: 0.5 }])).resolves.toBeTruthy();
    await expect(ret([{ saleLineItemId: await line(soap), quantity: 2 }, { saleLineItemId: await line(rice), quantity: 1.5 }])).rejects.toThrow(/Use FULL/);
    await expect(ret([{ saleLineItemId: await line(soap), quantity: 2 }, { saleLineItemId: await line(rice), quantity: 1.5 }], 'FULL')).resolves.toBeTruthy();
    await expect(ret([{ saleLineItemId: await line(soap), quantity: 1 }])).rejects.toThrow(/already fully returned|exceeds/); // fully refunded cannot be returned again
  });
});
