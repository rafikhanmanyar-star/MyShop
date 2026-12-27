/**
 * uat.30 (N-1, N-2, N-6): counter cash outside Simple. In Network, Network with Hybrid and Cloud, a cash khata receipt, a
 * cash expense, a cash supplier payment and a cash refund go through the drawer they were taken from or paid out of, so
 * closing the shift at the counted cash books no false overage (71004) or shortage (81006). Reversals follow the entry they
 * reverse; the owner's safe choice goes to Cash in Safe; with no drawer (or several and none named) the cash is kept,
 * unattached, as before. Simple keeps its own rule and tests (corrections/test/cashControls, payments). Throwaway database.
 * Run once per edition, with the edition set when the process starts (settings read at first load stay as they are):
 * MYSHOP_EDITION=network (MYSHOP_HYBRID_ENABLED=false, then true) and MYSHOP_EDITION=cloud; skipped in Simple.
 * Hybrid rider COD receipts use the rider custody accounts, not a drawer, and are not changed here: QA covers them.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { accountNet, assertBooks, correct, createShop, dropShop, key, purchase, services, Shop, user } from '../corrections/test/kit.js';
import { returnLines, sellLines, terminal } from '../corrections/test/saleKit.js';

const url = process.env.TEST_DATABASE_URL;
const EDITION = process.env.MYSHOP_EDITION ?? '';
const LABEL = EDITION === 'cloud' ? 'Cloud' : process.env.MYSHOP_HYBRID_ENABLED === 'true' ? 'Network with Hybrid' : 'Network';

{
  describe.skipIf(!url || !['network', 'cloud'].includes(EDITION))(`uat.30 counter cash outside Simple: ${LABEL}`, () => {
    let S: Awaited<ReturnType<typeof services>>;
    let s: Shop;
    let p = '';
    let bill = '';
    const q = (sql: string, params: any[] = []) => S.db.query(sql, params);
    const open = async (userId: string, opening: number) => (await S.shifts.startShift(s.tenantId, userId, await terminal(S.db, s), opening)).id as string;
    const shiftRow = async (id: string) => (await q(`SELECT * FROM cashier_shifts WHERE tenant_id = $1 AND id = $2`, [s.tenantId, id]))[0];
    const expected = async (id: string) => {
      const { computeLiveShiftStats } = await import('../shiftService.js');
      return Math.round((await computeLiveShiftStats(S.db, s.tenantId, await shiftRow(id))).expectedCash * 100) / 100;
    };
    const variances = async () => ({ over: await accountNet(S.db, s.tenantId, '71004'), short: await accountNet(S.db, s.tenantId, '81006') });
    const receive = (userId: string, role: string, amount: number, cashSource: any = null) =>
      S.khata.receivePayment(s.tenantId, { userId, userRole: role, customerId: s.customerId, amount, bankAccountId: s.cashId, cashSource } as any);
    const khataSale = (amount: number) => sellLines(S.shop, s, [[p, 1, amount]], { customerId: s.customerId, pay: [], paymentMethod: 'Khata' });
    const expense = async (userId: string, role: string, amount: number, request: any = null) => {
      const acc = (await q(`SELECT id FROM accounts WHERE tenant_id = $1 AND type = 'Expense' AND posting_role = 'operating_expense' ORDER BY code LIMIT 1`, [s.tenantId]))[0].id;
      return S.expenses.createExpense(s.tenantId, {
        expenseDate: new Date().toISOString().slice(0, 10), accountId: acc, amount, paymentAccountId: s.cashId, paymentMethod: 'Cash',
        description: 'uat.30 cash expense', createdBy: userId, counterCash: { role, request },
      } as any);
    };
    const pay = (userId: string, role: string, amount: number, request: any = null) =>
      S.procurement.recordSupplierPayment(s.tenantId, {
        supplierId: s.vendorId, amount, paymentMethod: 'Cash', bankAccountId: s.cashId, paymentDate: new Date().toISOString().slice(0, 10),
        reference: `SP-30-${Date.now()}`, allocations: [{ purchaseBillId: bill, amount }],
      } as any, { counterCash: { userId, role, request } as any });

    beforeAll(async () => {
      process.env.DATABASE_URL = url;
      S = await services();
      s = await createShop(S.db, `uat30-${LABEL.replace(/\W+/g, '').toLowerCase()}`);
      const { mapSyntheticExpenses } = await import('../corrections/test/kit.js');
      await mapSyntheticExpenses(S, s.tenantId);
      p = await s.product('Synthetic Rice', 60);
      bill = await purchase(S.procurement, s, [{ productId: p, qty: 40, cost: 60 }]);
    });
    afterAll(async () => {
      await dropShop(S.db, s);
    });
    // each case starts with no open shift (a failed case must not leave its drawers to the next one)
    afterEach(async () => {
      for (const sh of await q(`SELECT id FROM cashier_shifts WHERE tenant_id = $1 AND status = 'open'`, [s.tenantId])) {
        await S.shifts.closeShift(s.tenantId, sh.id, { closingCashActual: await expected(sh.id), varianceReason: 'test clean-up' }).catch(() => undefined);
      }
    });
    const preview = (who: Parameters<typeof user>[1], entity: string, id: string, cashSource: any = null) =>
      S.engine.previewCorrection(s.tenantId, user(s, who), { entity, id, action: 'reverse', cashSource } as any);

    it('N-1/N-2/N-6: the cashier\'s khata receipt, expense and supplier payment and the owner\'s refund from that drawer all count; closing at the counted cash books no difference', async () => {
      const before = await variances();
      const shift = await open(s.cashier, 500);
      const sale = await sellLines(S.shop, s, [[p, 1, 100]], { shiftId: shift });
      await khataSale(300);
      await receive(s.cashier, 'pos_cashier', 300); // N-1: no choice made, the cashier's only open drawer
      await expense(s.owner, 'admin', 30, { shiftId: shift }); // N-2 (only the owner and the accountant post expenses)
      await pay(s.cashier, 'pos_cashier', 40); // N-2: supplier payment
      const item = (await q(`SELECT id FROM shop_sale_items WHERE sale_id = $1`, [sale]))[0].id;
      await S.returns.createReturn(s.tenantId, { originalSaleId: sale, returnType: 'FULL', refundMethod: 'CASH', items: [{ saleLineItemId: item, quantity: 1 }],
        userId: s.owner, userRole: 'admin', drawerShiftId: shift } as any); // N-6: the owner refunds from the cashier's drawer
      expect(await expected(shift)).toBe(500 + 100 + 300 - 30 - 40 - 100);
      await S.shifts.closeShift(s.tenantId, shift, { closingCashActual: 730 });
      expect(await variances()).toEqual(before);
      await assertBooks(S.db, s.tenantId);
    });

    it('a refund by the shift\'s own cashier is counted once (it now has the shift; the time window only counts returns without one)', async () => {
      const shift = await open(s.cashier, 0);
      const sale = await sellLines(S.shop, s, [[p, 1, 50]], { shiftId: shift });
      const ret = await returnLines(S.returns, S.db, s, sale, 'CASH', [[p, 1]], 'FULL');
      expect((await q(`SELECT shift_id FROM shop_sales_returns WHERE id = $1`, [ret]))[0].shift_id).toBe(shift);
      expect(await expected(shift)).toBe(0);
      await S.shifts.closeShift(s.tenantId, shift, { closingCashActual: 0 });
    });

    it('a reversal follows its original: a drawer entry comes back through a drawer, an entry kept outside any drawer (as before the update) stays outside', async () => {
      const before = await variances();
      const first = await open(s.cashier, 0);
      await khataSale(200);
      const receipt = await receive(s.cashier, 'pos_cashier', 200);
      const exp = await expense(s.owner, 'admin', 20, { shiftId: first });
      expect(await expected(first)).toBe(180);
      await S.shifts.closeShift(s.tenantId, first, { closingCashActual: 180 });
      // reversed later, in the owner's own shift: the receipt's cash goes out of it and the expense's comes back into it
      const second = await open(s.owner, 1000);
      await correct(S.engine, s, 'owner', 'khata_payment', receipt, 'reverse', { cashSource: null });
      await correct(S.engine, s, 'owner', 'expense', exp.id, 'reverse', { cashSource: null });
      expect(await expected(second)).toBe(1000 - 200 + 20);
      // an entry kept outside any drawer: received by the accountant, who has no shift
      await khataSale(70);
      const outside = await receive(s.accountant, 'accountant', 70);
      expect((await q(`SELECT shift_id, cash_source FROM khata_ledger WHERE id = $1`, [outside]))[0]).toEqual({ shift_id: null, cash_source: null });
      await correct(S.engine, s, 'owner', 'khata_payment', outside, 'reverse', { cashSource: null });
      expect(await expected(second)).toBe(820); // unchanged: no new difference
      const mirror = (await q(`SELECT shift_id, cash_source FROM khata_ledger WHERE reverses_id = $1`, [outside]))[0];
      expect(mirror).toEqual({ shift_id: null, cash_source: null });
      await S.shifts.closeShift(s.tenantId, second, { closingCashActual: 820 });
      expect(await variances()).toEqual(before);
      await assertBooks(S.db, s.tenantId);
    });

    it('the owner\'s safe choice goes to Cash in Safe and leaves the drawer alone; a cashier cannot choose the safe (as in Simple)', async () => {
      const shift = await open(s.owner, 0);
      const safe0 = await accountNet(S.db, s.tenantId, '11106');
      const cash0 = await accountNet(S.db, s.tenantId, '11101');
      await khataSale(150);
      const r = await receive(s.owner, 'admin', 150, { safe: true, note: 'Paid at home, kept in the safe' });
      expect((await q(`SELECT cash_source FROM khata_ledger WHERE id = $1`, [r]))[0].cash_source).toBe('safe');
      await expense(s.owner, 'admin', 25, { safe: true, note: 'Paid from the safe' }); // no longer refused outside Simple
      expect(await accountNet(S.db, s.tenantId, '11106')).toBeCloseTo(safe0 + 150 - 25, 2);
      expect(await accountNet(S.db, s.tenantId, '11101')).toBeCloseTo(cash0, 2);
      expect(await expected(shift)).toBe(0);
      await expect(receive(s.cashier, 'pos_cashier', 10, { safe: true, note: 'not allowed for a cashier' })).rejects.toMatchObject({ code: 'SAFE_OWNER_ONLY' });
      await S.shifts.closeShift(s.tenantId, shift, { closingCashActual: 0 });
      await assertBooks(S.db, s.tenantId);
    });

    it('several open shifts: the named one takes the cash; with none named it stays outside any drawer, without a refusal', async () => {
      const a = await open(s.cashier2, 0);
      const b = await open(s.cashier2, 0);
      await khataSale(60);
      const named = await receive(s.cashier2, 'pos_cashier', 40, { shiftId: b });
      expect((await q(`SELECT shift_id FROM khata_ledger WHERE id = $1`, [named]))[0].shift_id).toBe(b);
      const loose = await receive(s.cashier2, 'pos_cashier', 20);
      expect((await q(`SELECT shift_id, cash_source FROM khata_ledger WHERE id = $1`, [loose]))[0]).toEqual({ shift_id: null, cash_source: null });
      expect([await expected(a), await expected(b)]).toEqual([0, 40]);
      await S.shifts.closeShift(s.tenantId, a, { closingCashActual: 0 });
      await S.shifts.closeShift(s.tenantId, b, { closingCashActual: 40 });
      await assertBooks(S.db, s.tenantId);
    });

    it('review D-1: a safe entry goes back through the safe: the owner reverses it (Cash in Safe, no drawer, no stored cash change); anyone else is told', async () => {
      const before = await variances();
      await khataSale(100);
      const r = await receive(s.owner, 'admin', 100, { safe: true, note: 'Taken into the safe' });
      const safe0 = await accountNet(S.db, s.tenantId, '11106');
      const cash0 = await accountNet(S.db, s.tenantId, '11101');
      const stored0 = Number((await q(`SELECT balance FROM shop_bank_accounts WHERE id = $1`, [s.cashId]))[0].balance);
      const shift = await open(s.cashier, 300);
      for (const who of ['cashier', 'accountant'] as const) {
        const blocked = await preview(who, 'khata_payment', r);
        expect(blocked.blocking.map((b: any) => b.code)).toContain('SAFE_ENTRY_NEEDS_SOURCE');
      }
      expect((await preview('owner', 'khata_payment', r, { shiftId: shift })).blocking.map((b: any) => b.code)).toContain('SAFE_ENTRY_NEEDS_SOURCE');
      await correct(S.engine, s, 'owner', 'khata_payment', r, 'reverse', { cashSource: null });
      expect(await accountNet(S.db, s.tenantId, '11106')).toBeCloseTo(safe0 - 100, 2);
      expect(await accountNet(S.db, s.tenantId, '11101')).toBeCloseTo(cash0, 2);
      expect(Number((await q(`SELECT balance FROM shop_bank_accounts WHERE id = $1`, [s.cashId]))[0].balance)).toBeCloseTo(stored0, 2);
      expect(await expected(shift)).toBe(300);
      await S.shifts.closeShift(s.tenantId, shift, { closingCashActual: 300 });
      expect(await variances()).toEqual(before);
      await assertBooks(S.db, s.tenantId);
    });

    it('review 2: a drawer entry reversed by someone with no open shift goes back through the original drawer while it is open', async () => {
      const shift = await open(s.cashier, 0);
      await khataSale(90);
      const r = await receive(s.cashier, 'pos_cashier', 90);
      await correct(S.engine, s, 'owner', 'khata_payment', r, 'reverse', { cashSource: null }); // the owner has no shift
      expect(await expected(shift)).toBe(0);
      await S.shifts.closeShift(s.tenantId, shift, { closingCashActual: 0 });
    });

    it('review 3: a wrong drawer named for an entry kept outside any drawer is refused, as everywhere', async () => {
      const closed = await open(s.cashier, 0);
      await S.shifts.closeShift(s.tenantId, closed, { closingCashActual: 0 });
      await khataSale(30);
      const r = await receive(s.accountant, 'accountant', 30);
      const p = await preview('owner', 'khata_payment', r, { shiftId: closed });
      expect(p.blocking.map((b: any) => b.code)).toContain('DRAWER_CLOSED');
    });

    it('the owner\'s refund with nothing named goes through the owner\'s own open drawer', async () => {
      const shift = await open(s.owner, 200);
      const sale = await sellLines(S.shop, s, [[p, 1, 80]], { shiftId: shift, userId: s.owner });
      const item = (await q(`SELECT id FROM shop_sale_items WHERE sale_id = $1`, [sale]))[0].id;
      const ret = await S.returns.createReturn(s.tenantId, { originalSaleId: sale, returnType: 'FULL', refundMethod: 'CASH', items: [{ saleLineItemId: item, quantity: 1 }], userId: s.owner, userRole: 'admin' } as any);
      expect((await q(`SELECT shift_id FROM shop_sales_returns WHERE id = $1`, [ret.id ?? ret]))[0].shift_id).toBe(shift);
      expect(await expected(shift)).toBe(200);
      await S.shifts.closeShift(s.tenantId, shift, { closingCashActual: 200 });
    });

    it('a retried reversal is applied once, and an edit of an entry kept outside any drawer keeps the new entry outside too', async () => {
      const shift = await open(s.cashier, 0);
      await khataSale(120);
      const r = await receive(s.cashier, 'pos_cashier', 60);
      const u = user(s, 'owner');
      const pv = await S.engine.previewCorrection(s.tenantId, u, { entity: 'khata_payment', id: r, action: 'reverse', cashSource: { shiftId: shift } } as any);
      const body = { entity: 'khata_payment', id: r, action: 'reverse', reason: 'Wrong entry, test retry', idempotencyKey: key(), previewHash: pv.previewHash, cashSource: { shiftId: shift } };
      await S.engine.submitCorrection(s.tenantId, u, body as any);
      await S.engine.submitCorrection(s.tenantId, u, body as any).catch(() => undefined); // the same request again
      expect((await q(`SELECT COUNT(*)::int n FROM khata_ledger WHERE reverses_id = $1`, [r]))[0].n).toBe(1);
      expect(await expected(shift)).toBe(0);
      await khataSale(40);
      const d = (await q(`SELECT id FROM khata_ledger WHERE tenant_id = $1 AND type = 'debit' ORDER BY created_at DESC, id DESC LIMIT 1`, [s.tenantId]))[0].id;
      const outside = await S.khata.receivePayment(s.tenantId, { userId: s.accountant, userRole: 'accountant', customerId: s.customerId, amount: 40, bankAccountId: s.cashId, applyToLedgerId: d } as any);
      await correct(S.engine, s, 'cashier', 'khata_payment', outside, 'edit', { cashSource: null, edited: { amount: 35, bankAccountId: s.cashId, applyToLedgerId: d } });
      const fresh = (await q(`SELECT shift_id, cash_source FROM khata_ledger WHERE corrected_from_id = $1`, [outside]));
      expect(fresh.length).toBeGreaterThan(0);
      expect(fresh.every((x: any) => x.shift_id === null && x.cash_source === null)).toBe(true);
      expect(await expected(shift)).toBe(0); // the cashier's drawer is not touched by the edit
      await S.shifts.closeShift(s.tenantId, shift, { closingCashActual: 0 });
      await assertBooks(S.db, s.tenantId);
    });

    it('E-1 (Network/Cloud): editing a safe expense, supplier payment or khata receipt: the owner\'s new entry stays in the safe (the safe falls by the new amount overall, no drawer, no stored change); anyone else is refused', async () => {
      const acc = (await q(`SELECT id FROM accounts WHERE tenant_id = $1 AND type = 'Expense' AND posting_role = 'operating_expense' ORDER BY code LIMIT 1`, [s.tenantId]))[0].id;
      const start = { safe: await accountNet(S.db, s.tenantId, '11106'), cash: await accountNet(S.db, s.tenantId, '11101'), stored: Number((await q(`SELECT balance FROM shop_bank_accounts WHERE id = $1`, [s.cashId]))[0].balance) };
      const figures = async () => ({ safe: await accountNet(S.db, s.tenantId, '11106'), cash: await accountNet(S.db, s.tenantId, '11101'), stored: Number((await q(`SELECT balance FROM shop_bank_accounts WHERE id = $1`, [s.cashId]))[0].balance) });
      const e = await S.expenses.createExpense(s.tenantId, {
        expenseDate: new Date().toISOString().slice(0, 10), accountId: acc, amount: 60, paymentAccountId: s.cashId, paymentMethod: 'Cash',
        description: 'Safe expense to edit', createdBy: s.owner, counterCash: { role: 'admin', request: { safe: true, note: 'Kept in the safe' } },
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
      } as any, { counterCash: { userId: s.owner, role: 'admin', request: { safe: true, note: 'Kept in the safe' } } as any });
      const payEdit = { amount: 50, paymentMethod: 'Cash', bankAccountId: s.cashId, allocations: [{ purchaseBillId: bill, amount: 50 }] };
      expect(await editCodes('accountant', 'supplier_payment', pay, payEdit)).toContain('SAFE_ENTRY_NEEDS_SOURCE');
      const pe = await correct(S.engine, s, 'owner', 'supplier_payment', pay, 'edit', { edited: payEdit, cashSource: null });
      expect((await q(`SELECT cash_source, shift_id FROM supplier_payments WHERE id = $1`, [pe.result.corrected.id]))[0]).toEqual({ cash_source: 'safe', shift_id: null });
      expect(await figures()).toEqual({ safe: start.safe - 100, cash: start.cash, stored: start.stored });

      await khataSale(100);
      const r = await S.khata.receivePayment(s.tenantId, { userId: s.owner, userRole: 'admin', customerId: s.customerId, amount: 100, bankAccountId: s.cashId, cashSource: { safe: true, note: 'Kept in the safe' } } as any);
      const d = (await q(`SELECT linked_debit_id FROM khata_ledger WHERE id = $1`, [r]))[0].linked_debit_id;
      const ke = await correct(S.engine, s, 'owner', 'khata_payment', r, 'edit', { edited: { amount: 80, bankAccountId: s.cashId, ...(d ? { applyToLedgerId: d } : {}) }, cashSource: null /* outside Simple the default for the owner is the safe */ });
      expect((await q(`SELECT cash_source FROM khata_ledger WHERE id = $1`, [ke.result.corrected.id]))[0].cash_source).toBe('safe');
      expect(await figures()).toEqual({ safe: start.safe - 100 + 80, cash: start.cash, stored: start.stored });
      await assertBooks(S.db, s.tenantId);
    });

    it('F-1: an edit by someone with no open shift keeps the cash in the drawer the original came from (description-only and amount edits, expense and supplier payment)', async () => {
      const before = await variances();
      const shift = await open(s.cashier, 100);
      const e = await expense(s.owner, 'admin', 30, { shiftId: shift }); // out of the cashier's drawer
      expect(await expected(shift)).toBe(70);
      const d1 = await correct(S.engine, s, 'owner', 'expense', e.id, 'edit', { edited: { description: 'Corrected description' }, cashSource: null });
      expect(await expected(shift)).toBe(70);
      await correct(S.engine, s, 'owner', 'expense', d1.result.corrected.id, 'edit', { edited: { amount: 20 }, cashSource: null });
      expect(await expected(shift)).toBe(80);
      const sp = await pay(s.cashier, 'pos_cashier', 40); // the cashier's own drawer
      expect(await expected(shift)).toBe(40);
      await correct(S.engine, s, 'owner', 'supplier_payment', sp, 'edit', {
        edited: { amount: 35, paymentMethod: 'Cash', bankAccountId: s.cashId, allocations: [{ purchaseBillId: bill, amount: 35 }] }, cashSource: null,
      });
      expect(await expected(shift)).toBe(45);
      await S.shifts.closeShift(s.tenantId, shift, { closingCashActual: 45 });
      expect(await variances()).toEqual(before);
      await assertBooks(S.db, s.tenantId);
    });
  });
}
