import {mapSyntheticExpenses} from './kit.js';
/**
 * T19 (17a kinds): report readers net a correction without code changes. The original stays on its date and
 * the mirror is dated today (negative amounts / opposite khata type), so reversing today's documents brings
 * every figure back to where it started; reversing an older document moves today's figures by −amount.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { correct, createShop, dropShop, purchase, sell, services, Shop } from './kit.js';

import { readEdition } from '../../../config/edition.js';
import { terminal } from './saleKit.js';
const standalone = readEdition() !== 'cloud';
const url = process.env.TEST_DATABASE_URL;

describe.skipIf(!url)('report readers net corrections (real PostgreSQL)', () => {
  let S: Awaited<ReturnType<typeof services>>;
  let s: Shop;
  let daily: any;
  let runner: any;
  let today = '';

  const figures = async () => {
    const d = await daily.getSummary(s.tenantId, today, null);
    const rq = async (cat: string, slug: string) =>
      (await runner.runReportDataQuery(cat, slug, { tenantId: s.tenantId, dateFrom: '2000-01-01', dateTo: '2100-01-01', limit: 100, offset: 0 })).rows;
    const vendor = await rq('suppliers', 'supplier-ledger');
    const ledger = await S.procurement.getSupplierLedger(s.tenantId);
    const khata = await S.khata.getSummaryByCustomer(s.tenantId);
    const tb = await runner.runReportDataQuery('financial', 'trial-balance', { tenantId: s.tenantId, dateFrom: '2000-01-01', dateTo: '2100-01-01', limit: 500, offset: 0 });
    return {
      totalExpenses: d.totalExpenses,
      vendorPaymentsTotal: d.vendorPaymentsTotal,
      khataNetChange: d.khataNetChange,
      vendorBilledOpen: vendor.filter((r: any) => typeof r[1] === 'number').map((r: any) => [r[1], r[3]]),
      outstanding: ledger.outstandingBySupplier[s.vendorId] ?? 0,
      khataBalance: khata.reduce((a: number, r: any) => a + r.balance, 0),
      trialBalanceRows: tb.rows.length,
    };
  };

  beforeAll(async () => {
    process.env.DATABASE_URL = url;
    S = await services();
    daily = (await import('../../dailyReportService.js')).getDailyReportService();
    runner = await import('../../reporting/reportQueryRunner.js');
    s = await createShop(S.db, 'wp17-read');
    if (standalone) await S.shifts.startShift(s.tenantId, s.cashier, await terminal(S.db, s), 0);
    today = await (await import('../../../utils/shopTimezone.js')).tenantTodayYmd(s.tenantId);
  });
  afterAll(async () => dropShop(S.db, s));

  it('reversing today\'s bill, supplier payment, expense and khata payment nets every figure back', async () => {
    const p = await s.product('Sugar', 100);
    await purchase(S.procurement, s, [{ productId: p, qty: 30, cost: 100 }]); // stock for the khata sale
    await sell(S.shop, s, p, 2, 150, 'Khata', s.customerId);
    const before = await figures();

    const bill = await purchase(S.procurement, s, [{ productId: p, qty: 10, cost: 100 }]);
    const pay = await S.procurement.recordSupplierPayment(s.tenantId, {
      supplierId: s.vendorId, amount: 400, paymentMethod: 'Cash', bankAccountId: s.cashId, paymentDate: today, allocations: [{ purchaseBillId: bill, amount: 400 }],
    });
    await mapSyntheticExpenses(S,s.tenantId);
    const acc = (await S.db.query(`SELECT id FROM accounts WHERE tenant_id = $1 AND type='Expense' AND posting_role='operating_expense' LIMIT 1`, [s.tenantId]))[0].id;
    const exp = await S.expenses.createExpense(s.tenantId, { expenseDate: today, accountId: acc, amount: 750, paymentAccountId: s.cashId });
    const d = (await S.db.query(`SELECT id FROM khata_ledger WHERE tenant_id = $1 AND type = 'debit'`, [s.tenantId]))[0].id;
    const kpay = await S.khata.receivePayment(s.tenantId, { userId: s.cashier, userRole: 'pos_cashier', customerId: s.customerId, amount: 200, bankAccountId: s.cashId, applyToLedgerId: d });
    const during = await figures();
    expect(during.totalExpenses).toBe(before.totalExpenses + 750);
    expect(during.vendorPaymentsTotal).toBe(before.vendorPaymentsTotal + 400);

    await correct(S.engine, s, 'owner', 'supplier_payment', pay, 'reverse');
    await correct(S.engine, s, 'owner', 'purchase_bill', bill, 'reverse');
    await correct(S.engine, s, 'owner', 'expense', exp.id, 'reverse');
    await correct(S.engine, s, 'owner', 'khata_payment', kpay, 'reverse');
    const after = await figures();
    expect({ ...after, trialBalanceRows: 0 }).toEqual({ ...before, trialBalanceRows: 0 });
  });
});
