import {mapSyntheticExpenses} from './kit.js';
/**
 * WP-17a supplier payment, expense and khata corrections against a real PostgreSQL migrated to 091.
 * Run: TEST_DATABASE_URL=postgres://…/throwaway npx vitest run services/corrections/test
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { accountNet, assertBooks, correct, createShop, dropShop, purchase, sell, services, Shop, snapshot, user, cashSourceFor } from './kit.js';

import { readEdition } from '../../../config/edition.js';
import { terminal } from './saleKit.js';
const standalone = readEdition() !== 'cloud';
const url = process.env.TEST_DATABASE_URL;

describe.skipIf(!url)('supplier payment, expense and khata corrections (real PostgreSQL)', () => {
  let S: Awaited<ReturnType<typeof services>>;
  const shops: Shop[] = [];
  const shop = async (operator: 'cashier' | 'accountant' = 'cashier') => {
    const s = await createShop(S.db, 'wp17-pay');
    shops.push(s);
    if (standalone) await S.shifts.startShift(s.tenantId, s[operator], await terminal(S.db, s), 0);
    return s;
  };
  const bal = async (id: string) => Number((await S.db.query(`SELECT balance FROM shop_bank_accounts WHERE id = $1`, [id]))[0].balance);
  const bill = async (id: string) => (await S.db.query(`SELECT * FROM purchase_bills WHERE id = $1`, [id]))[0];

  beforeAll(async () => {
    process.env.DATABASE_URL = url;
    S = await services();
  });
  afterAll(async () => {
    for (const s of shops) await dropShop(S.db, s);
  });

  it('T10: reverses a supplier payment applied to two bills — both bills reopen, bank and GL restored', async () => {
    const s = await shop();
    const p = await s.product('Soap', 50);
    const b1 = await purchase(S.procurement, s, [{ productId: p, qty: 20, cost: 50 }]);
    const b2 = await purchase(S.procurement, s, [{ productId: p, qty: 10, cost: 50 }]);
    const pay = await S.procurement.recordSupplierPayment(s.tenantId, {
      supplierId: s.vendorId, amount: 1300, paymentMethod: 'Bank', bankAccountId: s.bankId, paymentDate: '2026-09-20', reference: 'CHQ-77',
      allocations: [{ purchaseBillId: b1, amount: 1000 }, { purchaseBillId: b2, amount: 300 }],
    });
    expect((await bill(b1)).status).toBe('Paid');
    const bank0 = await bal(s.bankId);
    const gl0 = await accountNet(S.db, s.tenantId, '11102');
    const before = await snapshot(S.db, 'supplier_payments', [pay]);
    const { result, preview } = await correct(S.engine, s, 'owner', 'supplier_payment', pay, 'reverse');
    expect(preview.preview.effects.filter((e: any) => e.group === 'links')).toHaveLength(2);
    expect((await bill(b1))).toMatchObject({ status: 'Posted' });
    expect(Number((await bill(b1)).balance_due)).toBe(1000);
    expect(Number((await bill(b2)).balance_due)).toBe(500);
    expect(await bal(s.bankId)).toBeCloseTo(bank0 + 1300, 2);
    expect(await accountNet(S.db, s.tenantId, '11102')).toBeCloseTo(gl0 + 1300, 2);
    expect(await snapshot(S.db, 'supplier_payments', [pay])).toEqual(before);
    const m = (await S.db.query(`SELECT * FROM supplier_payments WHERE id = $1`, [result.reversal.id]))[0];
    expect(Number(m.amount)).toBe(-1300);
    await assertBooks(S.db, s.tenantId);
  });

  it('edits a supplier payment: new amount and allocation, strict checks against the bill balance', async () => {
    const s = await shop();
    const p = await s.product('Biscuits', 20);
    const b1 = await purchase(S.procurement, s, [{ productId: p, qty: 50, cost: 20 }]);
    const pay = await S.procurement.recordSupplierPayment(s.tenantId, {
      supplierId: s.vendorId, amount: 600, paymentMethod: 'Cash', bankAccountId: s.cashId, paymentDate: '2026-09-21', reference: 'SP-9',
      allocations: [{ purchaseBillId: b1, amount: 600 }],
    });
    const cash0 = await bal(s.cashId);
    const billNumber = (await bill(b1)).bill_number;
    const tooMuch = { amount: 1200, paymentMethod: 'Cash', bankAccountId: s.cashId, allocations: [{ purchaseBillId: b1, amount: 1200 }] };
    await expect(
      S.engine.previewCorrection(s.tenantId, user(s, 'owner'), { entity: 'supplier_payment', id: pay, action: 'edit', cashSource: standalone ? await cashSourceFor(s, 'owner') : null, edited: tooMuch })
    ).rejects.toThrow(/more than its open balance/);
    const edited = { amount: 800, paymentMethod: 'Cash', bankAccountId: s.cashId, allocations: [{ purchaseBillId: b1, amount: 800 }] };
    // Cloud needs no cash source: the cash account moves, as the Cloud dialog posts it. (The
    // kit's default for an owner with no drawer open is the safe, which moves Cash in Safe instead: WP-21-D5.)
    const { result, preview } = await correct(S.engine, s, 'owner', 'supplier_payment', pay, 'edit', { edited, cashSource: standalone ? await cashSourceFor(s, 'owner') : null });
    expect(result.corrected.number).toBe('SP-9-A');
    // Before → after of the bill's open balance, measured (not derived): 1000 − 600 = 400 → 1000 − 800 = 200.
    expect(preview.preview.effects.find((e: any) => e.group === 'links' && e.label === 'Bill ' + billNumber + ' open balance')).toMatchObject({ before: 400, after: 200 });
    expect(Number((await bill(b1)).balance_due)).toBe(200);
    expect(await bal(s.cashId)).toBeCloseTo(cash0 + 600 - 800, 2);
    await assertBooks(S.db, s.tenantId);
  });

  it('after its bill is reversed, a payment lists no applications (the edit form never re-offers a reversed bill)', async () => {
    const s = await shop();
    const p = await s.product('Ghee', 400);
    const b1 = await purchase(S.procurement, s, [{ productId: p, qty: 5, cost: 400 }]);
    const pay = await S.procurement.recordSupplierPayment(s.tenantId, {
      supplierId: s.vendorId, amount: 1000, paymentMethod: 'Cash', bankAccountId: s.cashId, paymentDate: '2026-09-21', reference: 'SP-31',
      allocations: [{ purchaseBillId: b1, amount: 1000 }],
    });
    await correct(S.engine, s, 'owner', 'purchase_bill', b1, 'reverse');
    expect((await S.procurement.getSupplierPaymentById(s.tenantId, pay)).allocations).toEqual([]);
    const row = (await S.procurement.getSupplierPayments(s.tenantId)).find((r: any) => r.id === pay);
    expect(row.allocated_bill_numbers).toBe('');
    // Applying it to the reversed bill is a plain 400 with the reason, not a server error.
    await expect(
      S.engine.previewCorrection(s.tenantId, user(s, 'owner'), {
        entity: 'supplier_payment', id: pay, action: 'edit', cashSource: standalone ? await cashSourceFor(s, 'owner') : null, edited: { amount: 900, paymentMethod: 'Cash', bankAccountId: s.cashId, allocations: [{ purchaseBillId: b1, amount: 900 }] },
      })
    ).rejects.toMatchObject({ statusCode: 400, code: 'INVALID_EDIT', message: expect.stringMatching(/has been reversed/) });
    await assertBooks(S.db, s.tenantId);
  });

  it('T11: reverses and edits an expense; the original journal is kept (no phantom credit)', async () => {
    const s = await shop('accountant');
    await mapSyntheticExpenses(S,s.tenantId);
    const acc = (await S.db.query(`SELECT id FROM accounts WHERE tenant_id = $1 AND type='Expense' AND posting_role='operating_expense' ORDER BY code LIMIT 1`, [s.tenantId]))[0].id;
    const e = await S.expenses.createExpense(s.tenantId, { expenseDate: '2026-09-22', accountId: acc, amount: 2500, paymentAccountId: s.cashId, description: 'Electric bill' });
    const exp0 = await accountNet(S.db, s.tenantId, (await S.db.query(`SELECT code FROM accounts WHERE id = $1`, [acc]))[0].code);
    const { result } = await correct(S.engine, s, 'accountant', 'expense', e.id, 'reverse');
    expect((await S.db.query(`SELECT 1 FROM journal_entries WHERE id = $1`, [e.journalEntryId])).length).toBe(1);
    const code = (await S.db.query(`SELECT code FROM accounts WHERE id = $1`, [acc]))[0].code;
    expect(await accountNet(S.db, s.tenantId, code)).toBeCloseTo(exp0 - 2500, 2);
    const mirror = (await S.db.query(`SELECT amount, reference_number, reverses_id FROM expenses WHERE id = $1`, [result.reversal.id]))[0];
    expect(Number(mirror.amount)).toBe(-2500);
    const list = await S.expenses.listExpenses(s.tenantId, {});
    expect(list.rows.reduce((a: number, r: any) => a + r.amount, 0)).toBe(0);

    const e2 = await S.expenses.createExpense(s.tenantId, { expenseDate: '2026-09-22', accountId: acc, amount: 900, paymentAccountId: s.cashId, referenceNumber: 'EXP-12' });
    const { result: r2 } = await correct(S.engine, s, 'owner', 'expense', e2.id, 'edit', { edited: { amount: 950 }, cashSource: standalone ? await cashSourceFor(s, 'owner') : null });
    expect(r2.corrected.number).toBe('EXP-12-A');
    expect(await accountNet(S.db, s.tenantId, code)).toBeCloseTo(exp0 - 2500 + 950, 2); // 900 posted, reversed, 950 posted
    await assertBooks(S.db, s.tenantId);
  });

  it('T12: reverses a khata payment over two invoices — invoices reopen, customer balance, bank and receivables restored', async () => {
    const s = await shop();
    const p = await s.product('Milk', 100);
    await purchase(S.procurement, s, [{ productId: p, qty: 50, cost: 100 }]);
    await sell(S.shop, s, p, 3, 150, 'Khata', s.customerId);
    await sell(S.shop, s, p, 2, 150, 'Khata', s.customerId);
    const debits = await S.db.query(`SELECT id FROM khata_ledger WHERE tenant_id = $1 AND type = 'debit' ORDER BY created_at`, [s.tenantId]);
    const head = await S.khata.receivePayment(s.tenantId, { userId: s.cashier, userRole: 'pos_cashier',
      customerId: s.customerId, amount: 600, bankAccountId: s.cashId,
      allocations: [{ debitLedgerId: debits[0].id, amount: 450 }, { debitLedgerId: debits[1].id, amount: 150 }],
    });
    expect(await S.khata.getBalance(s.tenantId, s.customerId)).toBe(150);
    const cash0 = await bal(s.cashId);
    const { preview } = await correct(S.engine, s, 'owner', 'khata_payment', head, 'reverse', { cashSource: standalone ? await cashSourceFor(s, 'owner') : null });
    expect(preview.preview.title.amount).toBe(600);
    expect(await S.khata.getBalance(s.tenantId, s.customerId)).toBe(750);
    expect(await bal(s.cashId)).toBeCloseTo(cash0 - 600, 2);
    const ledger = await S.khata.getLedger(s.tenantId, s.customerId);
    const open = ledger.filter((r: any) => r.type === 'debit' && !r.correction_status).map((r: any) => r.remaining_debit);
    expect(open.sort()).toEqual([300, 450]);
    await assertBooks(S.db, s.tenantId);
  });

  it('edits a khata payment and a legacy payment (no group id) is matched through its journal', async () => {
    const s = await shop();
    const p = await s.product('Bread', 80);
    await purchase(S.procurement, s, [{ productId: p, qty: 50, cost: 80 }]);
    await sell(S.shop, s, p, 5, 120, 'Khata', s.customerId);
    const d = (await S.db.query(`SELECT id FROM khata_ledger WHERE tenant_id = $1 AND type = 'debit'`, [s.tenantId]))[0].id;
    const head = await S.khata.receivePayment(s.tenantId, { userId: s.cashier, userRole: 'pos_cashier', customerId: s.customerId, amount: 400, bankAccountId: s.cashId, applyToLedgerId: d });
    // Pretend it was recorded before 091: no group id, journal id or deposit account on the row.
    await S.db.query(`UPDATE khata_ledger SET payment_group_id = NULL, journal_entry_id = NULL, bank_account_id = NULL WHERE id = $1`, [head]);
    const { result } = await correct(S.engine, s, 'cashier', 'khata_payment', head, 'edit', {
      edited: { amount: 500, bankAccountId: s.cashId, applyToLedgerId: d },
    });
    expect(result.corrected.id).toBeTruthy();
    expect(await S.khata.getBalance(s.tenantId, s.customerId)).toBe(100);
    await assertBooks(S.db, s.tenantId);
  });

  it('a manual khata entry (WP-09 shape, seeded) is reversed; sale and order debits are refused with a pointer', async () => {
    const s = await shop();
    const ar = await S.accounting.getOrCreateAccountByCode(s.tenantId, '11201', 'Trade Receivables', 'Asset');
    const inc = await S.accounting.getOrCreateAccountByCode(s.tenantId, '41001', 'Retail Sales', 'Income');
    const j = await S.db.query(`INSERT INTO journal_entries (tenant_id, date, reference, description, source_module, status) VALUES ($1, NOW(), 'KH-OPEN', 'Opening', 'Khata', 'Posted') RETURNING id`, [s.tenantId]);
    await S.db.query(`INSERT INTO ledger_entries (tenant_id, journal_entry_id, account_id, debit, credit) VALUES ($1, $2, $3, 700, 0), ($1, $2, $4, 0, 700)`, [s.tenantId, j[0].id, ar, inc]);
    const k = await S.db.query(
      `INSERT INTO khata_ledger (tenant_id, customer_id, type, amount, note, entry_source, journal_entry_id) VALUES ($1, $2, 'debit', 700, 'Opening balance', 'manual', $3) RETURNING id`,
      [s.tenantId, s.customerId, j[0].id]
    );
    await correct(S.engine, s, 'owner', 'khata_entry', k[0].id, 'reverse');
    expect(await S.khata.getBalance(s.tenantId, s.customerId)).toBe(0);
    const p = await s.product('Eggs', 10);
    await purchase(S.procurement, s, [{ productId: p, qty: 30, cost: 10 }]);
    await sell(S.shop, s, p, 2, 15, 'Khata', s.customerId);
    const saleDebit = (await S.db.query(`SELECT id FROM khata_ledger WHERE tenant_id = $1 AND order_id IS NOT NULL`, [s.tenantId]))[0].id;
    const r = await S.engine.previewCorrection(s.tenantId, user(s, 'owner'), { entity: 'khata_entry', id: saleDebit, action: 'reverse' });
    expect(r.blocking[0].code).toBe('SALE_DEBIT');
    // The message names the sale and links to it; the sale's own dialog does the correction (WP-17b).
    const saleRow = (await S.db.query(`SELECT id, sale_number FROM shop_sales WHERE tenant_id = $1`, [s.tenantId]))[0];
    expect(r.blocking[0]).toEqual({ code: 'SALE_DEBIT', text: `This entry was written by khata sale ${saleRow.sale_number}. Correct it by reversing the sale.`, links: [{ entity: 'sale', id: saleRow.id, label: saleRow.sale_number }] });
    await assertBooks(S.db, s.tenantId);
  });
});
