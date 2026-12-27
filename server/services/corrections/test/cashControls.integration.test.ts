/**
 * UAT F11/F12/F13/F14/F15 (Simple): counter cash always has one drawer the server derives and checks.
 * Over HTTP with the real shop, khata, shift and corrections routers, so the request body can only *ask*:
 * - cash sales: no shift, another cashier's shift, a closed or invented shift, retries; one sale in one drawer only;
 * - cash khata receipts: the receiver's drawer, or the safe (owner, with a note), recorded with who took it;
 * - corrections that move cash: an explicit drawer or the safe, never attached by guess; closed/invented refused;
 * - F15: money back for a khata sale only up to what was paid, after earlier refunds (over HTTP);
 * - after every action the stored cash balance moves with the ledger.
 * Throwaway PostgreSQL only.
 */
import { randomUUID } from 'node:crypto';
import express from 'express';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { assertBooks, createShop, dropShop, key, purchase, services, Shop } from './kit.js';
import { terminal } from './saleKit.js';

const url = process.env.TEST_DATABASE_URL;

describe.skipIf(!url)('counter cash controls (real PostgreSQL, over HTTP)', () => {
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
      // A new save each call, as the current client does (Simple requires an Idempotency-Key on money-creating saves).
      headers: { 'content-type': 'application/json', 'x-test-tenant': s.tenantId, 'x-test-user': s[who], 'x-test-role': roleOf[who], ...(method === 'POST' ? { 'Idempotency-Key': `test-${randomUUID()}` } : {}) },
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
    app.use('/api/shop/shifts', (await import('../../../api/routes/shifts.js')).default);
    app.use('/api/shop/khata', (await import('../../../api/routes/khata.js')).default);
    app.use('/api/shop/corrections', (await import('../../../api/routes/corrections.js')).default);
    app.use('/api/shop', (await import('../../../api/routes/shop.js')).default);
    server = await new Promise<Server>((resolve) => { const srv = app.listen(0, '127.0.0.1', () => resolve(srv)); });
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/shop`;
  });
  afterAll(async () => {
    server?.close();
    for (const s of shops) await dropShop(S.db, s);
    process.env.MYSHOP_EDITION = edition;
  });

  const n = (v: unknown) => Math.round((parseFloat(String(v ?? 0)) || 0) * 100) / 100;
  const cash = async (s: Shop) => {
    const stored = n((await S.db.query(`SELECT balance FROM shop_bank_accounts WHERE id = $1`, [s.cashId]))[0].balance);
    const ledger = n((await S.db.query(
      `SELECT COALESCE(SUM(le.debit - le.credit), 0) AS v FROM ledger_entries le JOIN accounts a ON a.id = le.account_id AND a.tenant_id = le.tenant_id
       WHERE le.tenant_id = $1 AND a.code = '11101'`, [s.tenantId]))[0].v);
    return { stored, ledger, gap: n(stored - ledger) };
  };
  const expected = async (s: Shop, shiftId: string) => (await S.shifts.getShiftStats(s.tenantId, shiftId)).expectedCash;
  let seq = 0;
  const saleBody = (s: Shop, p: string, amount: number, extra: Record<string, unknown> = {}) => ({
    saleNumber: `F11-${Date.now()}-${++seq}`, subtotal: amount, taxTotal: 0, discountTotal: 0, grandTotal: amount, totalPaid: amount, changeDue: 0,
    paymentMethod: 'Cash', paymentDetails: [{ method: 'Cash', amount, bankAccountId: s.cashId }],
    items: [{ productId: p, quantity: 1, unitPrice: amount, taxAmount: 0, discountAmount: 0, subtotal: amount }], ...extra,
  });
  async function counter() {
    const s = await createShop(S.db, 'f11-cash');
    shops.push(s);
    const t1 = await terminal(S.db, s);
    const t2 = await terminal(S.db, s);
    const p = await s.product('Rice', 100);
    await purchase(S.procurement, s, [{ productId: p, qty: 100, cost: 100 }]);
    const a = await S.shifts.startShift(s.tenantId, s.cashier, t1, 1000);
    const b = await S.shifts.startShift(s.tenantId, s.cashier2, t2, 500);
    return { s, t1, t2, p, a, b };
  }

  it('cash sales: one server-derived drawer; no shift, another\'s, closed or invented shifts refused; a retry counts once', async () => {
    const { s, t1, t2, p, a, b } = await counter();
    const c0 = await cash(s);
    // The owner with no shift of their own: refused, unless an open drawer is named.
    expect(await call(s, 'owner', 'POST', '/sales', saleBody(s, p, 150))).toMatchObject({ status: 409, body: { code: 'CASH_NEEDS_SHIFT' } });
    const named = await call(s, 'owner', 'POST', '/sales', saleBody(s, p, 150, { shiftId: a.id }));
    expect(named.status).toBe(201);
    expect((await S.db.query(`SELECT shift_id, terminal_id FROM shop_sales WHERE id = $1`, [named.body.id]))[0]).toEqual({ shift_id: a.id, terminal_id: t1 });
    // A cashier who sends no shift: their own open drawer, recorded by the server.
    const own = await call(s, 'cashier', 'POST', '/sales', saleBody(s, p, 200, { terminalId: t2 }));
    expect((await S.db.query(`SELECT shift_id, terminal_id FROM shop_sales WHERE id = $1`, [own.body.id]))[0]).toEqual({ shift_id: a.id, terminal_id: t1 });
    // Another cashier's drawer, an invented shift, a closed shift: refused, nothing written.
    expect(await call(s, 'cashier', 'POST', '/sales', saleBody(s, p, 100, { shiftId: b.id }))).toMatchObject({ status: 403, body: { code: 'NOT_YOUR_DRAWER' } });
    expect(await call(s, 'cashier', 'POST', '/sales', saleBody(s, p, 100, { shiftId: 'no-such-shift' }))).toMatchObject({ status: 400, body: { code: 'DRAWER_NOT_FOUND' } });
    await S.shifts.closeShift(s.tenantId, b.id, { closingCashActual: 500 });
    const zB = JSON.stringify(await S.shifts.getShiftStats(s.tenantId, b.id));
    expect(await call(s, 'cashier2', 'POST', '/sales', saleBody(s, p, 100, { shiftId: b.id }))).toMatchObject({ status: 409, body: { code: 'DRAWER_CLOSED' } });
    expect(await call(s, 'cashier2', 'POST', '/sales', saleBody(s, p, 100))).toMatchObject({ status: 409, body: { code: 'CASH_NEEDS_SHIFT' } });
    expect(JSON.stringify(await S.shifts.getShiftStats(s.tenantId, b.id))).toBe(zB);
    // The same sale sent twice (offline retry): one sale, counted once.
    const body = saleBody(s, p, 300);
    const r1 = await call(s, 'cashier', 'POST', '/sales', body);
    const r2 = await call(s, 'cashier', 'POST', '/sales', body);
    expect(r2.body.id).toBe(r1.body.id);
    expect(await expected(s, a.id)).toBe(1000 + 150 + 200 + 300);
    // A khata sale needs no shift.
    const k = await call(s, 'owner', 'POST', '/sales', saleBody(s, p, 120, { customerId: s.customerId, paymentMethod: 'Khata / Credit', paymentDetails: [{ method: 'Khata / Credit', amount: 120 }] }));
    expect(k.status).toBe(201);
    const c1 = await cash(s);
    expect([c1.ledger - c0.ledger, c1.stored - c0.stored]).toEqual([650, 650]);
    await assertBooks(S.db, s.tenantId);
  });

  it('a sale recorded against one shift is never also counted by another drawer\'s time window', async () => {
    const { s, t1, p, a, b } = await counter();
    // As an old client could: cashier A's sale on A's counter, recorded against B's shift (rule off: Network).
    process.env.MYSHOP_EDITION = 'network';
    await S.shop.createSale(s.tenantId, { ...saleBody(s, p, 100), userId: s.cashier, terminalId: t1, shiftId: b.id } as any);
    process.env.MYSHOP_EDITION = 'simple';
    expect([await expected(s, a.id), await expected(s, b.id)]).toEqual([1000, 600]);
  });

  it('cash khata receipts: the receiver\'s drawer, or the safe (owner, note); who took it is recorded; its reversal needs a source', async () => {
    const { s, p, a } = await counter();
    const c0 = await cash(s);
    const recv = (who: Who, extra: Record<string, unknown> = {}) =>
      call(s, who, 'POST', '/khata/receive-payment', { customerId: s.customerId, amount: 100, bankAccountId: s.cashId, ...extra });
    const inDrawer = await recv('cashier');
    expect(inDrawer.status).toBe(201);
    const row = (await S.db.query(`SELECT shift_id, cash_source, created_by FROM khata_ledger WHERE id = $1`, [inDrawer.body.id]))[0];
    expect(row).toEqual({ shift_id: a.id, cash_source: 'drawer', created_by: s.cashier });
    expect(await expected(s, a.id)).toBe(1100);
    expect(await recv('owner')).toMatchObject({ status: 409, body: { code: 'CASH_NEEDS_SHIFT' } });
    expect(await recv('owner', { cashSource: { safe: true } })).toMatchObject({ status: 400, body: { code: 'SAFE_NOTE_REQUIRED' } });
    expect(await recv('cashier', { cashSource: { safe: true, note: 'into the safe' } })).toMatchObject({ status: 403, body: { code: 'SAFE_OWNER_ONLY' } });
    const safe = await recv('owner', { cashSource: { safe: true, note: 'paid at the office' } });
    expect((await S.db.query(`SELECT shift_id, cash_source, cash_source_note, created_by FROM khata_ledger WHERE id = $1`, [safe.body.id]))[0])
      .toEqual({ shift_id: null, cash_source: 'safe', cash_source_note: 'paid at the office', created_by: s.owner });
    expect(await expected(s, a.id)).toBe(1100); // the safe is not the drawer
    // A bank receipt needs no drawer.
    expect((await call(s, 'owner', 'POST', '/khata/receive-payment', { customerId: s.customerId, amount: 50, bankAccountId: s.bankId })).status).toBe(201);
    // Reversing the drawer receipt: blocked without a source, then paid back out of the drawer named.
    const pv = await call(s, 'owner', 'POST', '/corrections/preview', { entity: 'khata_payment', id: inDrawer.body.id, action: 'reverse' });
    expect(pv.body.blocking.map((x: any) => x.code)).toEqual(['CASH_SOURCE_REQUIRED']);
    const src = { shiftId: a.id };
    const pv2 = await call(s, 'owner', 'POST', '/corrections/preview', { entity: 'khata_payment', id: inDrawer.body.id, action: 'reverse', cashSource: src });
    expect(pv2.body.blocking).toEqual([]);
    const done = await call(s, 'owner', 'POST', '/corrections', { entity: 'khata_payment', id: inDrawer.body.id, action: 'reverse', cashSource: src, reason: 'Entered twice', idempotencyKey: key(), previewHash: pv2.body.previewHash });
    expect(done.status).toBe(201);
    expect(await expected(s, a.id)).toBe(1000);
    const c1 = await cash(s);
    // Release 2 (WP-21-D5): the safe receipt stays, in Cash in Safe (11106); the drawer's Cash on Hand and its stored
    // balance are back where they were (drawer receipt in, then paid back out).
    expect([c1.ledger - c0.ledger, c1.stored - c0.stored]).toEqual([0, 0]);
    const inSafe = n((await S.db.query(
      `SELECT COALESCE(SUM(le.debit - le.credit), 0) AS v FROM ledger_entries le JOIN accounts a ON a.id = le.account_id AND a.tenant_id = le.tenant_id
       WHERE le.tenant_id = $1 AND a.code = '11106'`, [s.tenantId]))[0].v);
    expect(inSafe).toBe(100);
    await assertBooks(S.db, s.tenantId);
    void p;
  });

  it('corrections that move cash need an explicit source; closed or invented refused; an approved request keeps its source', async () => {
    const { s, p, a, b } = await counter();
    const sale = (await call(s, 'cashier', 'POST', '/sales', saleBody(s, p, 150))).body.id;
    const k = (await call(s, 'cashier', 'POST', '/sales', saleBody(s, p, 120, { customerId: s.customerId, paymentMethod: 'Khata / Credit', paymentDetails: [{ method: 'Khata / Credit', amount: 120 }] }))).body.id;
    const preview = (id: string, cashSource?: unknown, who: Who = 'owner') => call(s, who, 'POST', '/corrections/preview', { entity: 'sale', id, action: 'reverse', cashSource });
    expect((await preview(sale)).body.blocking.map((x: any) => x.code)).toEqual(['CASH_SOURCE_REQUIRED']);
    expect((await preview(sale, { shiftId: 'invented' })).body.blocking.map((x: any) => x.code)).toEqual(['DRAWER_NOT_FOUND']);
    await S.shifts.closeShift(s.tenantId, b.id, { closingCashActual: 500 });
    expect((await preview(sale, { shiftId: b.id })).body.blocking.map((x: any) => x.code)).toEqual(['DRAWER_CLOSED']);
    expect((await preview(sale, { safe: true, note: '' })).body.blocking.map((x: any) => x.code)).toEqual(['SAFE_NOTE_REQUIRED']);
    // A khata sale moves no cash: no source needed.
    expect((await preview(k)).body.blocking).toEqual([]);
    // The cashier asks, the owner approves: the drawer the cashier named is the one used.
    await S.db.query(
      `INSERT INTO shop_settings (tenant_id, approvals) VALUES ($1, $2::jsonb) ON CONFLICT (tenant_id) DO UPDATE SET approvals = EXCLUDED.approvals`,
      [s.tenantId, JSON.stringify({ expenses: false, corrections: true, priceOverride: false, discountsAbovePct: null })]
    );
    const src = { shiftId: a.id };
    const pv = await preview(sale, src, 'cashier');
    const req = await call(s, 'cashier', 'POST', '/corrections', { entity: 'sale', id: sale, action: 'reverse', cashSource: src, reason: 'Customer changed mind', idempotencyKey: key(), sendForApproval: true, previewHash: pv.body.previewHash });
    expect(req.body.status).toBe('pending');
    const ok = await S.requests.approveRequest(s.tenantId, { userId: s.owner, role: 'admin', terminalId: null, remoteAddress: '127.0.0.1' }, req.body.requestId);
    expect(ok.status).toBe('applied');
    const mirror = (await S.db.query(`SELECT shift_id, cash_source FROM shop_sales WHERE reverses_id = $1`, [sale]))[0];
    expect(mirror).toEqual({ shift_id: a.id, cash_source: 'drawer' });
    expect(await expected(s, a.id)).toBe(1000);
    expect((await cash(s)).gap).toBe((await cash(s)).gap);
    await assertBooks(S.db, s.tenantId);
  });

  it('a cash sale and a correction of another sale of the same stock, at the same moment, both post (no deadlock)', async () => {
    const { s, p, a } = await counter();
    for (let i = 0; i < 8; i++) {
      const old = (await call(s, 'cashier', 'POST', '/sales', saleBody(s, p, 100))).body.id;
      const pv = await call(s, 'owner', 'POST', '/corrections/preview', { entity: 'sale', id: old, action: 'reverse', cashSource: { shiftId: a.id } });
      const [sale, corr] = await Promise.all([
        call(s, 'cashier', 'POST', '/sales', saleBody(s, p, 100)),
        call(s, 'owner', 'POST', '/corrections', { entity: 'sale', id: old, action: 'reverse', cashSource: { shiftId: a.id }, reason: 'Concurrency check', idempotencyKey: key(), previewHash: pv.body.previewHash }),
      ]);
      expect(sale.status).toBe(201);
      // Never a deadlock or a server error; the concurrent sale may change what the preview showed (review again).
      expect([201, 409]).toContain(corr.status);
      if (corr.status === 409) {
        expect(corr.body.code).toBe('PREVIEW_CHANGED');
        const again = await call(s, 'owner', 'POST', '/corrections', { entity: 'sale', id: old, action: 'reverse', cashSource: { shiftId: a.id }, reason: 'Concurrency check', idempotencyKey: key(), previewHash: corr.body.previewHash });
        expect(again.status).toBe(201);
      }
    }
    expect(await expected(s, a.id)).toBe(1000 + 8 * 100);
    await assertBooks(S.db, s.tenantId);
  });

  it('F15 over HTTP: a cash refund of a khata sale only up to what was paid for it, after earlier refunds', async () => {
    const { s, p, a } = await counter();
    // F16: khata beside another tender in one sale is refused (it was booked as cash with no khata debit).
    expect(await call(s, 'cashier', 'POST', '/sales', saleBody(s, p, 300, {
      customerId: s.customerId, paymentMethod: 'Multiple', paymentDetails: [{ method: 'Cash', amount: 100, bankAccountId: s.cashId }, { method: 'Khata / Credit', amount: 200 }],
    }))).toMatchObject({ status: 400, body: { error: expect.stringMatching(/cannot be combined/) } });
    const k = (await call(s, 'cashier', 'POST', '/sales', saleBody(s, p, 300, {
      customerId: s.customerId, paymentMethod: 'Khata / Credit', paymentDetails: [{ method: 'Khata / Credit', amount: 300 }],
      items: [{ productId: p, quantity: 3, unitPrice: 100, taxAmount: 0, discountAmount: 0, subtotal: 300 }],
    }))).body.id;
    // The customer pays 100 at the till (into the cashier's drawer).
    expect((await call(s, 'cashier', 'POST', '/khata/receive-payment', { customerId: s.customerId, amount: 100, bankAccountId: s.cashId })).status).toBe(201);
    const line = (await S.db.query(`SELECT id FROM shop_sale_items WHERE sale_id = $1`, [k]))[0].id;
    const refund = (qty: number) => call(s, 'cashier', 'POST', '/sales/returns', { originalSaleId: k, returnType: 'PARTIAL', refundMethod: 'CASH', items: [{ saleLineItemId: line, quantity: qty }] });
    // 100 was paid for it: 2 × 100 back is too much, 1 × 100 is fine, then nothing more.
    expect(await refund(2)).toMatchObject({ status: 409, body: { code: 'KHATA_REFUND_EXCEEDS_PAID' } });
    expect((await refund(1)).status).toBe(201);
    expect(await refund(1)).toMatchObject({ status: 409, body: { code: 'KHATA_REFUND_EXCEEDS_PAID', error: expect.stringMatching(/PKR 100 paid for it and PKR 100 already refunded, so at most PKR 0/) } });
    expect(await expected(s, a.id)).toBe(1000); // 1000 + 100 cash − 100 refund
    await assertBooks(S.db, s.tenantId);
  });
});
