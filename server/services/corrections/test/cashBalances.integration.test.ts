import {mapSyntheticExpenses} from './kit.js';
/**
 * UAT F05 (Simple): the Cash account's figures agree after every cash posting.
 * - The stored balance (shop_bank_accounts.balance) follows its ledger account for expenses, their reversal and
 *   edit, and shift cash variances (it used to ignore them), including a reopened and re-closed shift.
 * - Shift expected cash counts returns by what they paid out in cash: a fully returned cash sale was counted twice,
 *   a partial cash refund not at all, and a refund to khata was taken out of the drawer.
 * - Migration 095 catches up the moves missed before this release.
 * The kit seeds the cash drawer with 50,000 and no journal, so "agree" means stored − ledger stays constant.
 * Throwaway PostgreSQL only.
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { assertBooks, correct, createShop, dropShop, purchase, services, Shop } from './kit.js';
import { returnLines, sellLines, terminal } from './saleKit.js';

const url = process.env.TEST_DATABASE_URL;

describe.skipIf(!url)('cash account and shift cash (real PostgreSQL)', () => {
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
  const shop = async () => {
    const s = await createShop(S.db, 'f05-cash');
    shops.push(s);
    return s;
  };
  const n = (v: unknown) => Math.round((parseFloat(String(v ?? 0)) || 0) * 100) / 100;
  /** Stored balance, ledger (Cash on Hand) and what the Accounting screen shows (getBankBalances). */
  const cash = async (s: Shop) => {
    const stored = n((await S.db.query(`SELECT balance FROM shop_bank_accounts WHERE id = $1`, [s.cashId]))[0].balance);
    const ledger = n((await S.db.query(
      `SELECT COALESCE(SUM(le.debit - le.credit), 0) AS v FROM ledger_entries le JOIN accounts a ON a.id = le.account_id AND a.tenant_id = le.tenant_id
       WHERE le.tenant_id = $1 AND a.code = '11101'`, [s.tenantId]))[0].v);
    const screen = n((await S.accounting.getBankBalances(s.tenantId)).find((b: any) => b.id === s.cashId)?.balance);
    return { stored, ledger, screen, gap: n(stored - ledger) };
  };
  const expenseAccount = async (s: Shop) => {
    await mapSyntheticExpenses(S,s.tenantId);
    return (await S.db.query(`SELECT id FROM accounts WHERE tenant_id = $1 AND type='Expense' AND posting_role='operating_expense' ORDER BY code LIMIT 1`, [s.tenantId]))[0].id;
  };

  it('a cash expense, its edit and its reversal move the stored balance with the ledger', async () => {
    const s = await shop();
    const c0 = await cash(s);
    const acc = await expenseAccount(s);
    const e = await S.expenses.createExpense(s.tenantId, { expenseDate: '2026-09-27', accountId: acc, amount: 700, paymentAccountId: s.cashId, description: 'Electricity' });
    const c1 = await cash(s);
    expect([c1.ledger - c0.ledger, c1.stored - c0.stored, c1.screen - c0.screen]).toEqual([-700, -700, -700]);
    // Release 2 (WP-21-D5/D7): with no drawer open the owner's correction settles through the safe (Cash in Safe), not
    // Cash on Hand (tested in safeReconciliation). Here the owner's drawer is open, so the cash moves through it.
    await S.shifts.startShift(s.tenantId, s.owner, await terminal(S.db, s), 0);
    const { result } = await correct(S.engine, s, 'owner', 'expense', e.id, 'edit', { edited: { amount: 650 } });
    expect(result.corrected).toBeTruthy();
    const c2 = await cash(s);
    expect([c2.ledger - c0.ledger, c2.stored - c0.stored]).toEqual([-650, -650]);
    await correct(S.engine, s, 'owner', 'expense', result.corrected.id, 'reverse');
    const c3 = await cash(s);
    expect([c3.ledger, c3.stored, c3.gap]).toEqual([c0.ledger, c0.stored, c0.gap]);
    await assertBooks(S.db, s.tenantId);
  });

  it('shift expected cash: full and partial cash returns and a return to khata; the shortage posts to ledger and stored balance alike', async () => {
    const s = await shop();
    const t = await terminal(S.db, s);
    const p = await s.product('Rice', 100);
    await purchase(S.procurement, s, [{ productId: p, qty: 50, cost: 100 }]);
    const shift = await S.shifts.startShift(s.tenantId, s.cashier, t, 1000);
    const expected = async () => (await S.shifts.getShiftStats(s.tenantId, shift.id)).expectedCash;
    const inShift = { shiftId: shift.id, terminalId: t };

    const a = await sellLines(S.shop, s, [[p, 2, 100]], inShift);
    expect(await expected()).toBe(1200);
    await returnLines(S.returns, S.db, s, a, 'CASH', [[p, 2]], 'FULL', s.cashId);
    expect(await expected()).toBe(1000); // was 800: the returned sale dropped out and its refund was taken off as well

    const b = await sellLines(S.shop, s, [[p, 3, 100]], inShift);
    await returnLines(S.returns, S.db, s, b, 'CASH', [[p, 1]], 'PARTIAL', s.cashId);
    expect(await expected()).toBe(1200); // was 1300: a partial cash refund was not taken off

    const k = await sellLines(S.shop, s, [[p, 1, 100]], { ...inShift, customerId: s.customerId, pay: [], paymentMethod: 'Khata' });
    await returnLines(S.returns, S.db, s, k, 'ADJUSTMENT', [[p, 1]], 'FULL');
    const stats = await S.shifts.getShiftStats(s.tenantId, shift.id);
    expect(stats.expectedCash).toBe(1200); // was 1100: a refund to khata was taken out of the drawer
    expect(stats).toMatchObject({ refundCount: 3, totalRefundAmount: 400 });

    // As POS records them: a khata sale ("Khata / Credit") and an online payment bring no cash into the drawer.
    await sellLines(S.shop, s, [[p, 2, 100]], { ...inShift, customerId: s.customerId, pay: [{ method: 'Khata / Credit', amount: 200 }], paymentMethod: 'Khata / Credit' });
    await sellLines(S.shop, s, [[p, 1, 100]], { ...inShift, pay: [{ method: 'Online', amount: 100, bankAccountId: s.bankId }], paymentMethod: 'Online' });
    const after = await S.shifts.getShiftStats(s.tenantId, shift.id);
    expect(after.expectedCash).toBe(1200); // was 1500: both fell through to cash
    expect(after).toMatchObject({ creditSales: 300, bankTransfer: 100 });

    const c0 = await cash(s);
    await S.shifts.closeShift(s.tenantId, shift.id, { closingCashActual: 1160, varianceReason: 'counted short' });
    const c1 = await cash(s);
    expect([c1.ledger - c0.ledger, c1.stored - c0.stored, c1.screen - c0.screen]).toEqual([-40, -40, -40]);
    expect(Number((await S.db.query(`SELECT variance_amount FROM cashier_shifts WHERE id = $1`, [shift.id]))[0].variance_amount)).toBe(-40);

    // Reopened and closed again, 10 short this time: the books hold only the second shortage.
    await S.shifts.reopenShift(s.tenantId, shift.id, s.owner);
    const c2 = await cash(s);
    expect([c2.ledger, c2.stored]).toEqual([c0.ledger, c0.stored]);
    await S.shifts.closeShift(s.tenantId, shift.id, { closingCashActual: 1190, varianceReason: 'recounted' });
    const c3 = await cash(s);
    expect([c3.ledger - c0.ledger, c3.stored - c0.stored]).toEqual([-10, -10]);
    const shortage = await S.db.query(
      `SELECT COALESCE(SUM(le.debit - le.credit), 0) AS v FROM ledger_entries le JOIN accounts a ON a.id = le.account_id AND a.tenant_id = le.tenant_id
       WHERE le.tenant_id = $1 AND a.code = '81006'`, [s.tenantId]);
    expect(n(shortage[0].v)).toBe(10);
    expect(c3.gap).toBe(c0.gap);
    await assertBooks(S.db, s.tenantId);
  });

  it('migration 095 catches up the stored balance for expenses and variances posted before this release', async () => {
    const s = await shop();
    const t = await terminal(S.db, s);
    const gap0 = (await cash(s)).gap;
    const acc = await expenseAccount(s);
    await S.expenses.createExpense(s.tenantId, { expenseDate: '2026-09-27', accountId: acc, amount: 5445, paymentAccountId: s.cashId, description: 'Rent' });
    const shift = await S.shifts.startShift(s.tenantId, s.cashier, t, 0);
    await S.shifts.closeShift(s.tenantId, shift.id, { closingCashActual: 0 - 50, varianceReason: 'short' });
    // As before this release: neither posting had moved the stored balance.
    await S.db.query(`UPDATE shop_bank_accounts SET balance = balance + 5445 + 50 WHERE id = $1`, [s.cashId]);
    expect((await cash(s)).gap).toBe(n(gap0 + 5495));
    // Migration 095, limited to this shop (other test shops share the database).
    const sql = readFileSync(fileURLToPath(new URL('../../../migrations/095-bank-balance-expenses-variances.sql', import.meta.url)), 'utf8')
      .replace(/WHERE sba\.tenant_id = (x|v)\.tenant_id/g, (m) => `${m} AND sba.tenant_id = '${s.tenantId}'`);
    await S.db.query(sql);
    expect((await cash(s)).gap).toBe(gap0);
    await assertBooks(S.db, s.tenantId);
  });
});
