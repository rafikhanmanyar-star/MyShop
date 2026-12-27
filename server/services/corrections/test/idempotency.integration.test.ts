import {mapSyntheticExpenses} from './kit.js';
/**
 * Durable idempotency for money-creating saves (Option A follow-up). For each save, the same request is sent again as a
 * till does after a lost answer ("Not confirmed"):
 *  - with the same Idempotency-Key → the original answer comes back (Idempotent-Replayed) and ONE record exists;
 *  - two attempts in parallel with the same key → one record;
 *  - a refused request records no key, so the corrected repeat is processed;
 *  - the same key for a different request → 422;
 *  - without a key → behaviour as before (the second request records again) — the client always sends one now.
 * Real PostgreSQL over HTTP with the real routers. Throwaway database only.
 */
import express from 'express';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { assertBooks, createShop, dropShop, purchase, sell, services, Shop } from './kit.js';

const url = process.env.TEST_DATABASE_URL;

describe.skipIf(!url)('idempotent money-creating saves (real PostgreSQL, over HTTP)', () => {
  let S: Awaited<ReturnType<typeof services>>;
  let server: Server;
  let base = '';
  let s: Shop;
  let p = '';
  let expenseAcc = '';
  let bankChart = '';
  beforeAll(async () => {
    process.env.DATABASE_URL = url;
    S = await services();
    const app = express();
    app.use(express.json());
    app.use((req: any, _res, next) => {
      req.tenantId = req.headers['x-test-tenant'];
      req.userId = req.headers['x-test-user'];
      req.userRole = 'admin';
      req.user = { userId: req.userId, username: 'owner', role: 'admin' };
      next();
    });
    app.use('/api/shop/accounting', (await import('../../../api/routes/accounting.js')).default);
    app.use('/api/shop/expenses', (await import('../../../api/routes/expenses.js')).default);
    app.use('/api/shop/procurement', (await import('../../../api/routes/procurement.js')).default);
    app.use('/api/shop/khata', (await import('../../../api/routes/khata.js')).default);
    app.use('/api/shop', (await import('../../../api/routes/shop.js')).default);
    server = await new Promise<Server>((resolve) => { const srv = app.listen(0, '127.0.0.1', () => resolve(srv)); });
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/shop`;
    s = await createShop(S.db, 'idem');
    p = await s.product('Rice', 100);
    await purchase(S.procurement, s, [{ productId: p, qty: 50, cost: 100 }]);
    await mapSyntheticExpenses(S,s.tenantId);
    expenseAcc = (await S.db.query(`SELECT id FROM accounts WHERE tenant_id = $1 AND type='Expense' AND posting_role='operating_expense' AND COALESCE(level, 4) = 4 ORDER BY (code LIKE '6%') DESC, code LIMIT 1`, [s.tenantId]))[0].id;
    bankChart = (await S.db.query(`SELECT chart_account_id FROM shop_bank_accounts WHERE id = $1`, [s.bankId]))[0].chart_account_id;
  });
  afterAll(async () => {
    server?.close();
    await dropShop(S.db, s);
  });

  const post = async (path: string, body: unknown, key?: string) => {
    const r = await fetch(base + path, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-test-tenant': s.tenantId, 'x-test-user': s.owner, ...(key ? { 'Idempotency-Key': key } : {}) },
      body: JSON.stringify(body),
    });
    return { status: r.status, replayed: r.headers.get('idempotent-replayed') === 'true', body: await r.json().catch(() => null) };
  };
  const count = async (sql: string, args: unknown[]) => Number((await S.db.query(sql, args))[0].c);
  const today = new Date().toISOString().slice(0, 10);

  type Case = { name: string; path: string; body: (tag: string) => Promise<any> | any; rows: (tag: string) => Promise<number> };
  const cases: Case[] = [
    { name: 'expense', path: '/expenses', body: (t) => ({ expenseDate: today, accountId: expenseAcc, amount: 11, paymentAccountId: s.bankId, paymentMethod: 'Bank', description: t }),
      rows: (t) => count(`SELECT COUNT(*) AS c FROM expenses WHERE tenant_id = $1 AND description = $2`, [s.tenantId, t]) },
    { name: 'purchase bill', path: '/procurement/purchase-bills',
      body: (t) => ({ supplierId: s.vendorId, billNumber: t, billDate: today, items: [{ productId: p, quantity: 1, unitCost: 100, taxAmount: 0, subtotal: 100, expiryDate: '2030-01-01' }], subtotal: 100, taxTotal: 0, totalAmount: 100, paymentStatus: 'Credit' }),
      rows: (t) => count(`SELECT COUNT(*) AS c FROM purchase_bills WHERE tenant_id = $1 AND bill_number = $2`, [s.tenantId, t]) },
    { name: 'supplier payment', path: '/procurement/supplier-payments',
      body: async (t) => {
        const bill = await purchase(S.procurement, s, [{ productId: p, qty: 1, cost: 100 }]);
        return { supplierId: s.vendorId, amount: 10, paymentMethod: 'Bank', chartAccountId: bankChart, bankAccountId: s.bankId, paymentDate: today, reference: t, allocations: [{ purchaseBillId: bill, amount: 10 }] };
      },
      rows: (t) => count(`SELECT COUNT(*) AS c FROM supplier_payments WHERE tenant_id = $1 AND reference = $2`, [s.tenantId, t]) },
    // UAT25 MD-07: a payment may not exceed what the customer owes, so each case first gives the customer a 100 debit.
    { name: 'khata payment received', path: '/khata/receive-payment', body: async (t) => {
        await sell(S.shop, s, p, 1, 100, 'Khata / Credit', s.customerId); // a real khata sale, so the books stay balanced
        return { customerId: s.customerId, amount: 5, note: t, bankAccountId: s.bankId };
      },
      rows: (t) => count(`SELECT COUNT(*) AS c FROM khata_ledger WHERE tenant_id = $1 AND note = $2`, [s.tenantId, t]) },
    { name: 'sales return (bank refund)', path: '/sales/returns',
      body: async (t) => {
        const sold: any = await sell(S.shop, s, p, 5, 150, 'Cash');
        const saleId = sold?.id ?? sold;
        const line = (await S.db.query(`SELECT id FROM shop_sale_items WHERE sale_id = $1 LIMIT 1`, [saleId]))[0].id;
        return { originalSaleId: saleId, returnType: 'PARTIAL', refundMethod: 'BANK', bankAccountId: s.bankId, items: [{ saleLineItemId: line, quantity: 1, restock: true }], notes: t };
      },
      rows: (t) => count(`SELECT COUNT(*) AS c FROM shop_sales_returns WHERE tenant_id = $1 AND notes = $2`, [s.tenantId, t]) },
    { name: 'manual journal entry', path: '/accounting/journal-entries',
      body: (t) => ({ date: today, reference: t, description: t, lines: [{ accountId: expenseAcc, debit: 3, credit: 0 }, { accountId: bankChart, debit: 0, credit: 3 }] }),
      rows: (t) => count(`SELECT COUNT(*) AS c FROM journal_entries WHERE tenant_id = $1 AND reference = $2`, [s.tenantId, t]) },
  ];

  for (const c of cases) {
    it(`${c.name}: repeat after a lost answer → the original answer, one record; parallel repeat → one record; key reuse → 422`, async () => {
      const tag = `idem-${c.name.replace(/\W+/g, '-')}-${randomUUID().slice(0, 8)}`;
      const body = await c.body(tag);
      const key = randomUUID();
      const first = await post(c.path, body, key);
      expect(first.status, JSON.stringify(first.body)).toBeLessThan(300);
      const again = await post(c.path, body, key);
      expect(again).toMatchObject({ status: first.status, replayed: true });
      expect(again.body).toEqual(first.body);
      expect(await c.rows(tag)).toBe(1);
      // the same key for a different save
      expect((await post(c.path, { ...body, reference: 'other', note: 'other', description: 'other', notes: 'other', billNumber: `${tag}-x` }, key)).status).toBe(422);

      // two attempts at once with one key
      const tag2 = `${tag}-par`;
      const body2 = await c.body(tag2);
      const key2 = randomUUID();
      const [a, b] = await Promise.all([post(c.path, body2, key2), post(c.path, body2, key2)]);
      expect([a.status, b.status].filter((x) => x < 300).length, JSON.stringify([a, b])).toBeGreaterThanOrEqual(1);
      expect(await c.rows(tag2)).toBe(1);
      const settled = await post(c.path, body2, key2);
      expect(settled.status).toBeLessThan(300);
      expect(await c.rows(tag2)).toBe(1);
    });
  }

  it('a refused request keeps no key: the corrected save with the same key is recorded once', async () => {
    const key = randomUUID();
    const tag = `idem-refused-${randomUUID().slice(0, 8)}`;
    const bad = await post('/expenses', { expenseDate: today, accountId: expenseAcc, amount: -5, paymentAccountId: s.bankId, paymentMethod: 'Bank', description: tag }, key);
    expect(bad.status).toBeGreaterThanOrEqual(400);
    expect(await count(`SELECT COUNT(*) AS c FROM idempotency_keys WHERE tenant_id = $1 AND idem_key = $2`, [s.tenantId, key])).toBe(0);
    const again = await post('/expenses', { expenseDate: today, accountId: expenseAcc, amount: -5, paymentAccountId: s.bankId, paymentMethod: 'Bank', description: tag }, key);
    expect(again.status).toBeGreaterThanOrEqual(400);
    expect(await count(`SELECT COUNT(*) AS c FROM expenses WHERE tenant_id = $1 AND description = $2`, [s.tenantId, tag])).toBe(0);
  });

  it('Simple / Network: every money-creating save without a key is refused (428, "update this page"), nothing recorded; Cloud still accepts', async () => {
    const prev = process.env.MYSHOP_EDITION;
    try {
      for (const edition of ['simple', 'network']) {
        process.env.MYSHOP_EDITION = edition;
        for (const c of cases) {
          const tag = `idem-nokey-${edition}-${c.name.replace(/\W+/g, '-')}-${randomUUID().slice(0, 6)}`;
          const r = await post(c.path, await c.body(tag));
          expect(r.status, `${edition} ${c.name}`).toBe(428);
          expect(r.body).toMatchObject({ code: 'CLIENT_UPDATE_REQUIRED' });
          expect(r.body.error).toMatch(/^Not recorded: this page is out of date\. Reload it .* Nothing was saved\.$/);
          expect(await c.rows(tag), `${edition} ${c.name}`).toBe(0);
        }
      }
      process.env.MYSHOP_EDITION = 'cloud';
      const tag = `idem-cloud-nokey-${randomUUID().slice(0, 6)}`;
      expect((await post('/expenses', { expenseDate: today, accountId: expenseAcc, amount: 9, paymentAccountId: s.bankId, paymentMethod: 'Bank', description: tag })).status).toBe(201);
    } finally {
      if (prev === undefined) delete process.env.MYSHOP_EDITION; else process.env.MYSHOP_EDITION = prev;
    }
  });

  it('a key already used for one save, sent with different details, is refused — never answered with the other record', async () => {
    const key = randomUUID();
    const tag = `idem-reuse-${randomUUID().slice(0, 8)}`;
    const first = await post('/expenses', { expenseDate: today, accountId: expenseAcc, amount: 30, paymentAccountId: s.bankId, paymentMethod: 'Bank', description: tag }, key);
    expect(first.status).toBe(201);
    const other = await post('/khata/receive-payment', { customerId: s.customerId, amount: 30, note: tag, bankAccountId: s.bankId }, key);
    expect(other).toMatchObject({ status: 422, body: { code: 'IDEMPOTENCY_KEY_REUSED' } });
    expect(other.body.id).toBeUndefined();
    const changed = await post('/expenses', { expenseDate: today, accountId: expenseAcc, amount: 31, paymentAccountId: s.bankId, paymentMethod: 'Bank', description: tag }, key);
    expect(changed).toMatchObject({ status: 422, body: { code: 'IDEMPOTENCY_KEY_REUSED' } });
    expect(await count(`SELECT COUNT(*) AS c FROM expenses WHERE tenant_id = $1 AND description = $2`, [s.tenantId, tag])).toBe(1);
    expect(await count(`SELECT COUNT(*) AS c FROM khata_ledger WHERE tenant_id = $1 AND note = $2`, [s.tenantId, tag])).toBe(0);
  });

  // UAT25 triage: the documented contract changed (services/idempotency.ts, WP-06): Simple and Network refuse a money
  // save without a key (428 CLIENT_UPDATE_REQUIRED) and record nothing; this test predates that rule.
  it('without a key Simple refuses the save (428) and records nothing, so a repeat can never record twice', async () => {
    const tag = `idem-nokey-${randomUUID().slice(0, 8)}`;
    const body = { expenseDate: today, accountId: expenseAcc, amount: 7, paymentAccountId: s.bankId, paymentMethod: 'Bank', description: tag };
    expect((await post('/expenses', body)).status).toBe(428);
    expect((await post('/expenses', body)).status).toBe(428);
    expect(await count(`SELECT COUNT(*) AS c FROM expenses WHERE tenant_id = $1 AND description = $2`, [s.tenantId, tag])).toBe(0);
    await assertBooks(S.db, s.tenantId);
  });
});
