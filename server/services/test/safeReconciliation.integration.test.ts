import {mapSyntheticExpenses} from '../corrections/test/kit.js';
/**
 * Owner decision WP-21-D5 — before-and-after reconciliation of every drawer / safe change (Simple, real PostgreSQL,
 * over HTTP with the real day, expense, khata and shop routes). A day: opened with 1,000; a cash sale 500; a khata
 * sale 300; a cash expense 100 from the drawer; a supplier paid 150 in cash and a bill paid 60 in cash (WP-21-D7, both
 * through the drawer); closed with 1,190 counted and no variance. After closing: drawer → safe, bank deposit
 * from the safe, an expense paid from the safe, a khata receipt into the safe, a supplier paid from the safe, the 150
 * supplier payment reversed with its cash back into the safe, a recurring cash expense that waits (no drawer open),
 * safe → drawer, bank deposit from the drawer; and the refusals. At every step: the next opening suggestion (drawer), Cash on Hand (11101), Cash in Safe
 * (11106), bank (11102), each stored cash/bank balance moves exactly with its ledger account, every journal balances,
 * the receivables GL = khata, and the closed day's Z is byte-for-byte unchanged.
 * With RECON_OUT=<file>, the table is written as JSON (reports/RELEASE-2-RECONCILIATION.md is built from it).
 */
import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import express from 'express';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { accountNet, assertBooks, createShop, dropShop, purchase, services, Shop } from '../corrections/test/kit.js';
import { terminal } from '../corrections/test/saleKit.js';

const url = process.env.TEST_DATABASE_URL;

describe.skipIf(!url)('WP-21-D5 safe and after-close moves: reconciliation (real PostgreSQL, over HTTP)', () => {
  let S: Awaited<ReturnType<typeof services>>;
  let server: Server;
  let base = '';
  let edition: string | undefined;
  const shops: Shop[] = [];
  const roleOf = { owner: 'admin', accountant: 'accountant', cashier: 'pos_cashier', cashier2: 'pos_cashier' } as const;
  type Who = keyof typeof roleOf;
  const call = async (s: Shop, who: Who, method: string, path: string, body?: unknown) => {
    const r = await fetch(base + path, {
      method,
      headers: { 'content-type': 'application/json', 'x-test-tenant': s.tenantId, 'x-test-user': s[who], 'x-test-role': roleOf[who], ...(method === 'POST' ? { 'Idempotency-Key': `rc-${randomUUID()}` } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: r.status, body: await r.json().catch(() => null) };
  };

  beforeAll(async () => {
    process.env.DATABASE_URL = url;
    edition = process.env.MYSHOP_EDITION;
    process.env.MYSHOP_EDITION = 'simple';
    S = await services();
    const app = express();
    app.use(express.json());
    app.use((req: any, _res, next) => {
      req.tenantId = req.headers['x-test-tenant'];
      req.userId = req.headers['x-test-user'];
      req.userRole = req.headers['x-test-role'];
      req.user = { userId: req.userId, username: 'u', role: req.userRole };
      next();
    });
    app.use('/api/shop/day', (await import('../../api/routes/day.js')).default);
    app.use('/api/shop/expenses', (await import('../../api/routes/expenses.js')).default);
    app.use('/api/shop/khata', (await import('../../api/routes/khata.js')).default);
    app.use('/api/shop/procurement', (await import('../../api/routes/procurement.js')).default);
    app.use('/api/shop/corrections', (await import('../../api/routes/corrections.js')).default);
    app.use('/api/shop', (await import('../../api/routes/shop.js')).default);
    server = await new Promise<Server>((resolve) => { const srv = app.listen(0, '127.0.0.1', () => resolve(srv)); });
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/shop`;
  });
  afterAll(async () => {
    server?.close();
    for (const s of shops) await dropShop(S.db, s);
    process.env.MYSHOP_EDITION = edition;
  });

  it('every move is reconciled before and after; the closed Z never changes', async () => {
    const s = await createShop(S.db, 'd5-recon');
    shops.push(s);
    await terminal(S.db, s);
    const p = await s.product('Tea', 100);
    await purchase(S.procurement, s, [{ productId: p, qty: 50, cost: 100 }]);
    const n = (v: unknown) => Math.round(Number(v) * 100) / 100;
    const stored = async (id: string) => n((await S.db.query(`SELECT balance FROM shop_bank_accounts WHERE id = $1`, [id]))[0].balance);
    const figures = async () => {
      const cur = (await call(s, 'owner', 'GET', '/day/current')).body;
      return {
        drawer: cur?.day ? null : n(cur?.suggestion?.amount ?? 0), // the next opening suggestion while no day is open
        cashOnHand: await accountNet(S.db, s.tenantId, '11101'),
        cashInSafe: await accountNet(S.db, s.tenantId, '11106'),
        bank: await accountNet(S.db, s.tenantId, '11102'),
        storedCash: await stored(s.cashId),
        storedBank: await stored(s.bankId),
        receivables: await accountNet(S.db, s.tenantId, '11201'),
      };
    };
    const rows: any[] = [];
    let zBefore = '';
    let dayId = '';
    const zNow = async () => (await S.db.query(`SELECT md5(z_snapshot::text) AS z FROM cashier_shifts WHERE id = $1`, [dayId]))[0]?.z ?? '';
    const step = async (label: string, act: () => Promise<{ status: number; body: any }>, want: Partial<Record<'drawer' | 'cashOnHand' | 'cashInSafe' | 'bank' | 'receivables', number>>) => {
      const before = await figures();
      const r = await act();
      expect(r.status, `${label}: ${JSON.stringify(r.body)}`).toBeLessThan(300);
      const after = await figures();
      const delta = (k: keyof typeof before) => n((after[k] ?? 0) - (before[k] ?? 0));
      for (const [k, v] of Object.entries(want)) expect(delta(k as any), `${label}: ${k}`).toBeCloseTo(v as number, 2);
      // Stored balances move exactly with their ledger accounts.
      expect(delta('storedCash'), `${label}: stored cash = ledger`).toBeCloseTo(delta('cashOnHand'), 2);
      expect(delta('storedBank'), `${label}: stored bank = ledger`).toBeCloseTo(delta('bank'), 2);
      await assertBooks(S.db, s.tenantId);
      const z = dayId ? await zNow() : '';
      if (zBefore) expect(z, `${label}: the closed day's Z is unchanged`).toBe(zBefore);
      rows.push({ step: label, before, after, zUnchanged: zBefore ? z === zBefore : null });
      return r;
    };
    const sale = (amount: number, extra: Record<string, unknown> = {}) => ({
      saleNumber: `D5-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`, subtotal: amount, taxTotal: 0, discountTotal: 0, grandTotal: amount, totalPaid: amount, changeDue: 0,
      paymentMethod: 'Cash', paymentDetails: [{ method: 'Cash', amount, bankAccountId: s.cashId }],
      items: [{ productId: p, quantity: amount / 100, unitPrice: 100, taxAmount: 0, discountAmount: 0, subtotal: amount }], ...extra,
    });
    await mapSyntheticExpenses(S,s.tenantId);
    const heads = (await call(s, 'owner', 'GET', '/expenses/categories')).body;
    const head = (Array.isArray(heads) ? heads : [])[0]?.accountId;
    const expense = (amount: number, extra: Record<string, unknown> = {}) => ({
      expenseDate: new Date().toISOString().slice(0, 10), accountId: head, amount, paymentAccountId: s.cashId, paymentMethod: 'CASH', description: 'Shopping bags', ...extra,
    });

    // The day.
    const opened = await step('open the day with 1,000', () => call(s, 'owner', 'POST', '/day/open', { openingCash: 1000 }), { cashOnHand: 0, cashInSafe: 0 });
    dayId = opened.body.day.id;
    await step('cash sale 500', () => call(s, 'owner', 'POST', '/sales', sale(500)), { cashOnHand: 500 });
    await step('khata sale 300 (no cash)', () => call(s, 'owner', 'POST', '/sales', sale(300, { customerId: s.customerId, paymentMethod: 'Khata / Credit', paymentDetails: [{ method: 'Khata / Credit', amount: 300 }] })), { cashOnHand: 0, receivables: 300 });
    await step('cash expense 100 from the drawer', () => call(s, 'owner', 'POST', '/expenses', expense(100)), { cashOnHand: -100 });
    // WP-21-D7: supplier cash goes through the drawer.
    const today = new Date().toISOString().slice(0, 10);
    const pay150 = await step('supplier paid 150 in cash from the drawer', () => call(s, 'owner', 'POST', '/procurement/supplier-payments', { supplierId: s.vendorId, amount: 150, paymentMethod: 'Cash', bankAccountId: s.cashId, paymentDate: today, allocations: [] }), { cashOnHand: -150 });
    await step('bill paid 60 in cash when posted', () => call(s, 'owner', 'POST', '/procurement/purchase-bills', {
      supplierId: s.vendorId, billNumber: `PB-D7-${Date.now()}`, billDate: today, paymentStatus: 'Paid', paidAmount: 60, bankAccountId: s.cashId,
      items: [{ productId: p, quantity: 1, unitCost: 60, taxAmount: 0, subtotal: 60, expiryDate: '2030-01-01' }], subtotal: 60, taxTotal: 0, totalAmount: 60,
    }), { cashOnHand: -60 });
    const drawerRows = await S.db.query(`SELECT amount, supplier_payment_id FROM shift_expenses WHERE tenant_id = $1 AND shift_id = $2 AND supplier_payment_id IS NOT NULL ORDER BY created_at`, [s.tenantId, dayId]);
    expect(drawerRows.map((r: any) => Number(r.amount))).toEqual([150, 60]);
    await step('close the day: 1,190 counted (1,000 + 500 − 100 − 150 − 60, no variance)', () => call(s, 'owner', 'POST', '/day/close', { countedCash: 1190 }), { cashOnHand: 0, drawer: 1190 });
    const closed = (await S.db.query(`SELECT variance_amount FROM cashier_shifts WHERE id = $1`, [dayId]))[0];
    expect(Number(closed.variance_amount), 'the drawer expected the supplier cash: no shortage at close').toBeCloseTo(0, 2);
    zBefore = await zNow();
    expect(zBefore).toMatch(/^[0-9a-f]{32}$/);

    // After closing.
    await step('drawer → safe 1,000', () => call(s, 'owner', 'POST', '/day/transfers', { kind: 'to_safe', amount: 1000, note: 'Night cash to the safe' }), { drawer: -1000, cashOnHand: -1000, cashInSafe: 1000 });
    await step('bank deposit 800 from the safe', () => call(s, 'owner', 'POST', '/day/transfers', { kind: 'deposit', from: 'safe', bankAccountId: s.bankId, amount: 800, note: 'Deposited at HBL' }), { drawer: 0, cashInSafe: -800, bank: 800 });
    await step('expense 50 paid from the safe (owner, note)', () => call(s, 'owner', 'POST', '/expenses', expense(50, { cashSource: { safe: true, note: 'Paid the plumber from the safe' } })), { drawer: 0, cashOnHand: 0, cashInSafe: -50 });
    await step('khata receipt 200 into the safe (owner, note)', () => call(s, 'owner', 'POST', '/khata/receive-payment', { customerId: s.customerId, amount: 200, bankAccountId: s.cashId, cashSource: { safe: true, note: 'Customer paid at home, kept in the safe' } }), { drawer: 0, cashOnHand: 0, cashInSafe: 200, receivables: -200 });
    await step('supplier paid 40 from the safe (owner, note)', () => call(s, 'owner', 'POST', '/procurement/supplier-payments', { supplierId: s.vendorId, amount: 40, paymentMethod: 'Cash', bankAccountId: s.cashId, paymentDate: today, allocations: [], cashSource: { safe: true, note: 'Paid the milkman from the safe' } }), { drawer: 0, cashOnHand: 0, cashInSafe: -40 });
    // A correction puts the 150 paid from the drawer back: into the safe (no drawer is open after closing).
    const src = { safe: true, note: 'Supplier returned the cash; kept in the safe' };
    const pv = await call(s, 'owner', 'POST', '/corrections/preview', { entity: 'supplier_payment', id: pay150.body.id, action: 'reverse', cashSource: src });
    expect(pv.status, JSON.stringify(pv.body)).toBe(200);
    // The preview shows what the post books: the lines moving the cash into the safe, Cash in Safe +150, and the
    // drawer's Cash on Hand ending where it was.
    expect(pv.body.preview.journalLines.filter((l: any) => l.memo === 'cash to / from the safe').map((l: any) => `${l.accountCode} Dr ${l.debit} Cr ${l.credit}`)).toEqual(['11101 Dr 0 Cr 150', '11106 Dr 150 Cr 0']);
    const safeRow = pv.body.preview.effects.find((e: any) => e.label === 'Cash in Safe');
    expect(safeRow.after - safeRow.before).toBeCloseTo(150, 2);
    const drawerRow = pv.body.preview.effects.find((e: any) => e.label === 'Cash on Hand (after the safe move)');
    expect(drawerRow.after).toBeCloseTo(drawerRow.before, 2);
    expect(pv.body.preview.warnings.map((w: any) => w.code)).toContain('CASH_VIA_SAFE');
    await step('reverse the 150 supplier payment: cash back into the safe', () => call(s, 'owner', 'POST', '/corrections', { entity: 'supplier_payment', id: pay150.body.id, action: 'reverse', cashSource: src, reason: 'Paid twice by mistake', idempotencyKey: `k-${randomUUID()}`, previewHash: pv.body.previewHash }), { drawer: 0, cashOnHand: 0, cashInSafe: 150 });
    // A recurring cash expense due now does not post by itself with no drawer open: it waits.
    await S.db.query(`INSERT INTO recurring_expenses (tenant_id, category_id, amount, frequency, next_run_date, auto_generate, payment_account_id, payment_method, description)
      SELECT $1, id, 70, 'monthly', $2::date, TRUE, $3, 'CASH', 'Guard salary' FROM expense_categories WHERE tenant_id = $1 AND is_system AND sort_order=2 LIMIT 1`, [s.tenantId, today, s.cashId]);
    const due = await step('recurring cash expense due with no drawer open: waits (nothing posted)', () => call(s, 'owner', 'POST', '/expenses/recurring/process-due', {}), { drawer: 0, cashOnHand: 0, cashInSafe: 0 });
    expect(due.body).toMatchObject({ created: 0 });
    expect(due.body.waiting).toHaveLength(1);
    await step('safe → drawer 300', () => call(s, 'owner', 'POST', '/day/transfers', { kind: 'from_safe', amount: 300, note: 'Change for tomorrow' }), { drawer: 300, cashOnHand: 300, cashInSafe: -300 });
    await step('bank deposit 100 from the drawer', () => call(s, 'owner', 'POST', '/day/transfers', { kind: 'deposit', from: 'drawer', bankAccountId: s.bankId, amount: 100, note: 'Deposited at HBL' }), { drawer: -100, cashOnHand: -100, bank: 100 });

    // Refusals change nothing.
    const safeNow = await accountNet(S.db, s.tenantId, '11106');
    expect(safeNow).toBeCloseTo(160, 2); // 1,000 − 800 − 50 + 200 − 40 + 150 − 300
    expect(await call(s, 'owner', 'POST', '/day/transfers', { kind: 'from_safe', amount: 161, note: 'More than the safe holds' })).toMatchObject({ status: 409, body: { code: 'TRANSFER_EXCEEDS_SAFE' } });
    expect(await call(s, 'owner', 'POST', '/day/transfers', { kind: 'to_safe', amount: 391, note: 'More than the drawer holds' })).toMatchObject({ status: 409, body: { code: 'TRANSFER_EXCEEDS_DRAWER' } });
    expect(await call(s, 'owner', 'POST', '/day/transfers', { kind: 'deposit', from: 'drawer', amount: 10, note: 'No bank chosen here' })).toMatchObject({ status: 400, body: { code: 'DEPOSIT_BANK_REQUIRED' } });
    expect(await call(s, 'owner', 'POST', '/day/transfers', { kind: 'deposit', from: 'drawer', bankAccountId: s.cashId, amount: 10, note: 'A cash account is not a bank' })).toMatchObject({ status: 400, body: { code: 'DEPOSIT_BANK_REQUIRED' } });
    expect((await call(s, 'cashier', 'POST', '/day/transfers', { kind: 'to_safe', amount: 10, note: 'Cashier tries it' })).status).toBe(403);
    expect(await accountNet(S.db, s.tenantId, '11106')).toBeCloseTo(160, 2);
    expect(await zNow()).toBe(zBefore);

    // Day Summary lists the moves and the safe balance; the next opening suggestion is 1,190 − 1,000 + 300 − 100 = 390.
    const sum = (await call(s, 'owner', 'GET', '/day/summary')).body;
    expect(sum.cashInSafe).toBeCloseTo(160, 2);
    const moves = sum.days.find((d: any) => d.day.id === dayId).transfersAfterClose;
    expect(moves.map((m: any) => `${m.kind}:${m.source}:${m.amount}`)).toEqual(['to_safe:drawer:1000', 'deposit:safe:800', 'from_safe:safe:300', 'deposit:drawer:100']);
    expect(moves.every((m: any) => !!m.journalEntryId)).toBe(true);
    expect((await call(s, 'owner', 'GET', '/day/current')).body.suggestion.amount).toBeCloseTo(390, 2);
    const audit = await S.db.query(`SELECT action FROM audit_log WHERE tenant_id = $1 AND entity = 'day' AND action LIKE 'cash_%after_close' ORDER BY created_at`, [s.tenantId]);
    expect(audit.map((a: any) => a.action)).toEqual(['cash_taken_out_after_close', 'cash_deposited_after_close', 'cash_put_back_after_close', 'cash_deposited_after_close']);

    if (process.env.RECON_OUT) fs.writeFileSync(process.env.RECON_OUT, JSON.stringify({ zMd5: zBefore, rows }, null, 2));
  });

  it('WP-21-D7 with the day open: a due recurring cash expense posts into the day; a reversed cash expense puts its cash back in the drawer', async () => {
    const s = await createShop(S.db, 'd7-open');
    shops.push(s);
    await terminal(S.db, s);
    const today = new Date().toISOString().slice(0, 10);
    const d = (await call(s, 'owner', 'POST', '/day/open', { openingCash: 500 })).body.day;
    await mapSyntheticExpenses(S,s.tenantId);
    await call(s, 'owner', 'GET', '/expenses/categories');
    await S.db.query(
      `INSERT INTO recurring_expenses (tenant_id, category_id, amount, frequency, next_run_date, auto_generate, payment_account_id, payment_method, description)
       SELECT $1, id, 70, 'monthly', $2::date, TRUE, $3, 'CASH', 'Guard salary' FROM expense_categories WHERE tenant_id = $1 AND is_system AND sort_order=2 LIMIT 1`,
      [s.tenantId, today, s.cashId]
    );
    const due = await call(s, 'owner', 'POST', '/expenses/recurring/process-due', {});
    expect(due.body).toMatchObject({ created: 1, waiting: [] });
    const posted = (await S.db.query(`SELECT id, cash_source FROM expenses WHERE tenant_id = $1 AND amount = 70`, [s.tenantId]))[0];
    expect(posted.cash_source).toBe('drawer');
    expect((await S.db.query(`SELECT amount FROM shift_expenses WHERE shift_id = $1`, [d.id])).map((r: any) => Number(r.amount))).toEqual([70]);
    // Reverse it through the day's drawer: a negative cash-out row, so the drawer expects the 70 back.
    const src = { shiftId: d.id };
    const pv = await call(s, 'owner', 'POST', '/corrections/preview', { entity: 'expense', id: posted.id, action: 'reverse', cashSource: src });
    expect(pv.status, JSON.stringify(pv.body)).toBe(200);
    const done = await call(s, 'owner', 'POST', '/corrections', { entity: 'expense', id: posted.id, action: 'reverse', cashSource: src, reason: 'Posted twice', idempotencyKey: `k-${randomUUID()}`, previewHash: pv.body.previewHash });
    expect(done.status, JSON.stringify(done.body)).toBeLessThan(300);
    expect((await S.db.query(`SELECT amount FROM shift_expenses WHERE shift_id = $1 ORDER BY created_at`, [d.id])).map((r: any) => Number(r.amount))).toEqual([70, -70]);
    // The drawer holds the 500 it opened with: closing with 500 counted has no variance.
    const close = await call(s, 'owner', 'POST', '/day/close', { countedCash: 500 });
    expect(close.status, JSON.stringify(close.body)).toBeLessThan(300);
    expect(Number((await S.db.query(`SELECT variance_amount FROM cashier_shifts WHERE id = $1`, [d.id]))[0].variance_amount)).toBeCloseTo(0, 2);
    await assertBooks(S.db, s.tenantId);
  });
});
