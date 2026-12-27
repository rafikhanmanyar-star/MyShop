/**
 * uat.30, Simple: an entry made through the safe (a khata receipt, an expense) is reversed through the safe. Cash in Safe
 * moves back, Cash on Hand and the cash account's stored balance do not move, no drawer is touched; naming a drawer for it
 * is refused (it would leave Cash on Hand high and Cash in Safe low). Throwaway database; runs in Simple.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { accountNet, assertBooks, correct, createShop, dropShop, mapSyntheticExpenses, purchase, services, Shop, user } from '../corrections/test/kit.js';
import { sellLines, terminal } from '../corrections/test/saleKit.js';

const url = process.env.TEST_DATABASE_URL;

describe.skipIf(!url || (process.env.MYSHOP_EDITION ?? 'simple') !== 'simple')('uat.30 Simple: reversing an entry made through the safe', () => {
  let S: Awaited<ReturnType<typeof services>>;
  let s: Shop;
  let p = '';
  const q = (sql: string, params: any[] = []) => S.db.query(sql, params);
  const stored = async () => Number((await q(`SELECT balance FROM shop_bank_accounts WHERE id = $1`, [s.cashId]))[0].balance);
  const figures = async () => ({ safe: await accountNet(S.db, s.tenantId, '11106'), cash: await accountNet(S.db, s.tenantId, '11101'), stored: await stored() });
  const safe = { safe: true, note: 'Through the safe (test)' };

  beforeAll(async () => {
    process.env.DATABASE_URL = url;
    S = await services();
    s = await createShop(S.db, 'uat30-simple-safe');
    await mapSyntheticExpenses(S, s.tenantId);
    p = await s.product('Synthetic Rice', 60);
    await purchase(S.procurement, s, [{ productId: p, qty: 10, cost: 60 }]);
  });
  afterAll(async () => { await dropShop(S.db, s); });

  it('the day is open; a khata receipt into the safe: the cashier (drawer or safe), the owner choosing nothing and the owner naming the day\'s drawer are refused; through the safe everything returns to where it was', async () => {
    const days = (await import('../dayService.js')).getDayService();
    await terminal(S.db, s); // the shop's counter
    await days.open(s.tenantId, { id: s.owner, role: 'admin' }, { openingCash: 200 });
    const day = (await q(`SELECT * FROM cashier_shifts WHERE tenant_id = $1 AND is_day AND status = 'open'`, [s.tenantId]))[0];
    const { computeLiveShiftStats } = await import('../shiftService.js');
    const expected = async () => Math.round((await computeLiveShiftStats(S.db, s.tenantId, day)).expectedCash * 100) / 100;
    await sellLines(S.shop, s, [[p, 1, 100]], { customerId: s.customerId, pay: [], paymentMethod: 'Khata' });
    const before = await figures();
    const r = await S.khata.receivePayment(s.tenantId, { userId: s.owner, userRole: 'admin', customerId: s.customerId, amount: 100, bankAccountId: s.cashId, cashSource: safe } as any);
    expect(await figures()).toEqual({ safe: before.safe + 100, cash: before.cash, stored: before.stored });
    expect(await expected()).toBe(200);
    const tryWith = async (who: 'cashier' | 'owner', cashSource: any) =>
      (await S.engine.previewCorrection(s.tenantId, user(s, who), { entity: 'khata_payment', id: r, action: 'reverse', cashSource } as any)).blocking.map((b: any) => b.code);
    expect(await tryWith('cashier', { shiftId: day.id })).toContain('SAFE_ENTRY_NEEDS_SOURCE'); // the day's drawer, as the counter defaults
    expect(await tryWith('cashier', safe)).toContain('SAFE_OWNER_ONLY');
    expect(await tryWith('owner', null)).toContain('CASH_SOURCE_REQUIRED'); // no choice: the picker is shown
    expect(await tryWith('owner', { shiftId: day.id })).toContain('SAFE_ENTRY_NEEDS_SOURCE');
    await correct(S.engine, s, 'owner', 'khata_payment', r, 'reverse', { cashSource: safe });
    expect(await figures()).toEqual(before);
    expect(await expected()).toBe(200);
    await days.close(s.tenantId, { id: s.owner, role: 'admin' }, { dayId: day.id, countedCash: 200 });
    expect((await q(`SELECT COALESCE(variance_amount, 0)::float v FROM cashier_shifts WHERE id = $1`, [day.id]))[0].v).toBe(0);
    await assertBooks(S.db, s.tenantId);
  });

  it('an expense paid from the safe, reversed through the safe: the same', async () => {
    const before = await figures();
    const acc = (await q(`SELECT id FROM accounts WHERE tenant_id = $1 AND type = 'Expense' AND posting_role = 'operating_expense' ORDER BY code LIMIT 1`, [s.tenantId]))[0].id;
    const e = await S.expenses.createExpense(s.tenantId, {
      expenseDate: new Date().toISOString().slice(0, 10), accountId: acc, amount: 40, paymentAccountId: s.cashId, paymentMethod: 'Cash',
      description: 'Paid from the safe', createdBy: s.owner, counterCash: { role: 'admin', request: safe },
    } as any);
    expect(await figures()).toEqual({ safe: before.safe - 40, cash: before.cash, stored: before.stored });
    await correct(S.engine, s, 'owner', 'expense', e.id, 'reverse', { cashSource: safe });
    expect(await figures()).toEqual(before);
    await assertBooks(S.db, s.tenantId);
  });

  it('S-3: a supplier payment from the safe can be reversed (through the safe), and the books and stored balance return', async () => {
    const before = await figures();
    const bill = await purchase(S.procurement, s, [{ productId: p, qty: 1, cost: 60 }]);
    const pay = await S.procurement.recordSupplierPayment(s.tenantId, {
      supplierId: s.vendorId, amount: 60, paymentMethod: 'Cash', bankAccountId: s.cashId, paymentDate: new Date().toISOString().slice(0, 10),
      reference: `SP-SAFE-${Date.now()}`, allocations: [{ purchaseBillId: bill, amount: 60 }],
    } as any, { counterCash: { userId: s.owner, role: 'admin', request: safe } as any });
    expect(await figures()).toEqual({ safe: before.safe - 60, cash: before.cash, stored: before.stored });
    await correct(S.engine, s, 'owner', 'supplier_payment', pay, 'reverse', { cashSource: safe });
    expect(await figures()).toEqual(before);
    await assertBooks(S.db, s.tenantId);
  });

  it('E-1 (Simple): editing a safe expense, supplier payment or khata receipt: the owner\'s new entry stays in the safe (the safe falls by the new amount overall, no drawer, no stored change); anyone else is refused', async () => {
    const acc = (await q(`SELECT id FROM accounts WHERE tenant_id = $1 AND type = 'Expense' AND posting_role = 'operating_expense' ORDER BY code LIMIT 1`, [s.tenantId]))[0].id;
    const start = await figures();
    const e = await S.expenses.createExpense(s.tenantId, {
      expenseDate: new Date().toISOString().slice(0, 10), accountId: acc, amount: 60, paymentAccountId: s.cashId, paymentMethod: 'Cash',
      description: 'Safe expense to edit', createdBy: s.owner, counterCash: { role: 'admin', request: safe },
    } as any);
    const editCodes = async (who: 'accountant' | 'owner', entity: string, id: string, edited: any) =>
      (await S.engine.previewCorrection(s.tenantId, user(s, who), { entity, id, action: 'edit', edited, cashSource: null } as any)).blocking.map((b: any) => b.code);
    expect(await editCodes('accountant', 'expense', e.id, { amount: 50 })).toContain('SAFE_ENTRY_NEEDS_SOURCE');
    const ex = await correct(S.engine, s, 'owner', 'expense', e.id, 'edit', { edited: { amount: 50 }, cashSource: null });
    expect((await q(`SELECT cash_source FROM expenses WHERE id = $1`, [ex.result.corrected.id]))[0].cash_source).toBe('safe');
    expect((await q(`SELECT COUNT(*)::int n FROM shift_expenses WHERE expense_id = $1`, [ex.result.corrected.id]))[0].n).toBe(0);
    expect(await figures()).toEqual({ safe: start.safe - 50, cash: start.cash, stored: start.stored });

    const bill = await purchase(S.procurement, s, [{ productId: p, qty: 1, cost: 60 }]);
    const pay = await S.procurement.recordSupplierPayment(s.tenantId, {
      supplierId: s.vendorId, amount: 60, paymentMethod: 'Cash', bankAccountId: s.cashId, paymentDate: new Date().toISOString().slice(0, 10),
      reference: `SP-E1-${Date.now()}`, allocations: [{ purchaseBillId: bill, amount: 60 }],
    } as any, { counterCash: { userId: s.owner, role: 'admin', request: safe } as any });
    const payEdit = { amount: 50, paymentMethod: 'Cash', bankAccountId: s.cashId, allocations: [{ purchaseBillId: bill, amount: 50 }] };
    expect(await editCodes('accountant', 'supplier_payment', pay, payEdit)).toContain('SAFE_ENTRY_NEEDS_SOURCE');
    const pe = await correct(S.engine, s, 'owner', 'supplier_payment', pay, 'edit', { edited: payEdit, cashSource: null });
    expect((await q(`SELECT cash_source, shift_id FROM supplier_payments WHERE id = $1`, [pe.result.corrected.id]))[0]).toEqual({ cash_source: 'safe', shift_id: null });
    expect(await figures()).toEqual({ safe: start.safe - 100, cash: start.cash, stored: start.stored });

    await sellLines(S.shop, s, [[p, 1, 100]], { customerId: s.customerId, pay: [], paymentMethod: 'Khata' });
    const r = await S.khata.receivePayment(s.tenantId, { userId: s.owner, userRole: 'admin', customerId: s.customerId, amount: 100, bankAccountId: s.cashId, cashSource: safe } as any);
    const d = (await q(`SELECT linked_debit_id FROM khata_ledger WHERE id = $1`, [r]))[0].linked_debit_id;
    const ke = await correct(S.engine, s, 'owner', 'khata_payment', r, 'edit', { edited: { amount: 80, bankAccountId: s.cashId, ...(d ? { applyToLedgerId: d } : {}) }, cashSource: safe /* Simple: the owner chooses the safe */ });
    expect((await q(`SELECT cash_source FROM khata_ledger WHERE id = $1`, [ke.result.corrected.id]))[0].cash_source).toBe('safe');
    expect(await figures()).toEqual({ safe: start.safe - 100 + 80, cash: start.cash, stored: start.stored });
    await assertBooks(S.db, s.tenantId);
  });
});
