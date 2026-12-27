/**
 * Offline sale queued before its shift closed, synced after (Simple). Over HTTP with the real shop and shift routers,
 * replaying exactly what the POS offline queue sends (sale number SALE-OFF-…, the shift it was rung in, createdAt):
 * - the replay is HELD (nothing booked), every retry answers the same (no duplicate), the closed Z is unchanged;
 * - the owner sees the evidence and posts it today (rung time kept) as the cash counted in the closed shift's overage
 *   (overage income moved to sales, Cash on Hand unchanged), into an open drawer, into the safe — or declines it;
 * - after posting, the queued sale's next retry is answered with the posted sale (the till removes it);
 * - a posted held sale is never picked up by a later drawer's time window; the settled shift cannot be reopened.
 * Held-sale review is OFF in every edition (owner decision 2026-09-28); this suite switches it on for its own run
 * (MYSHOP_TEST_HELD_SALE_REVIEW=1, honoured only under the test runner) and checks at the end that it is off otherwise.
 * Throwaway PostgreSQL only.
 */
import express from 'express';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { assertBooks, createShop, dropShop, purchase, services, Shop } from './kit.js';
import { terminal } from './saleKit.js';

const url = process.env.TEST_DATABASE_URL;

describe.skipIf(!url)('held offline sales (real PostgreSQL, over HTTP)', () => {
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
      headers: { 'content-type': 'application/json', 'x-test-tenant': s.tenantId, 'x-test-user': s[who], 'x-test-role': roleOf[who] },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: r.status, body: await r.json().catch(() => null) };
  };
  beforeAll(async () => {
    process.env.DATABASE_URL = url;
    edition = process.env.MYSHOP_EDITION;
    process.env.MYSHOP_EDITION = 'simple';
    process.env.MYSHOP_TEST_HELD_SALE_REVIEW = '1';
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
    app.use('/api/shop', (await import('../../../api/routes/shop.js')).default);
    server = await new Promise<Server>((resolve) => { const srv = app.listen(0, '127.0.0.1', () => resolve(srv)); });
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/shop`;
  });
  afterAll(async () => {
    server?.close();
    for (const s of shops) await dropShop(S.db, s);
    process.env.MYSHOP_EDITION = edition;
    delete process.env.MYSHOP_TEST_HELD_SALE_REVIEW;
  });

  const n = (v: unknown) => Math.round((parseFloat(String(v ?? 0)) || 0) * 100) / 100;
  const gl = async (s: Shop, code: string) => n((await S.db.query(
    `SELECT COALESCE(SUM(le.debit - le.credit), 0) AS v FROM ledger_entries le JOIN accounts a ON a.id = le.account_id AND a.tenant_id = le.tenant_id WHERE le.tenant_id = $1 AND a.code = $2`,
    [s.tenantId, code]))[0].v);
  const figures = async (s: Shop, p: string) => ({
    cashLedger: await gl(s, '11101'),
    cashStored: n((await S.db.query(`SELECT balance FROM shop_bank_accounts WHERE id = $1`, [s.cashId]))[0].balance),
    sales: -(await gl(s, '41001')),
    overageIncome: -(await gl(s, '71004')),
    stock: n((await S.db.query(`SELECT SUM(quantity_on_hand) AS v FROM shop_inventory WHERE tenant_id = $1 AND product_id = $2`, [s.tenantId, p]))[0].v),
    salesRows: Number((await S.db.query(`SELECT COUNT(*) AS c FROM shop_sales WHERE tenant_id = $1`, [s.tenantId]))[0].c),
  });
  const zOf = async (shiftId: string) => (await S.db.query(`SELECT md5(z_snapshot::text) AS z, closing_cash_expected, closing_cash_actual, variance_amount FROM cashier_shifts WHERE id = $1`, [shiftId]))[0];
  /** Exactly what the POS offline queue stores and replays (POSContext offlineSaleData). */
  const queued = (s: Shop, p: string, shiftId: string, terminalId: string, amount = 120) => ({
    branchId: null, terminalId, userId: s.cashier, shiftId, customerId: null, saleNumber: `SALE-OFF-sn-${Date.now()}-${Math.random().toString(36).slice(2, 11)}`,
    subtotal: amount, taxTotal: 0, discountTotal: 0, grandTotal: amount, totalPaid: amount, changeDue: 0, paymentMethod: 'Cash',
    paymentDetails: [{ id: 'p1', method: 'Cash', amount, bankAccountId: s.cashId }],
    items: [{ productId: p, quantity: 1, unitPrice: amount, taxAmount: 0, discountAmount: 0, subtotal: amount }],
    createdAt: new Date(Date.now() - 60_000).toISOString(),
  });

  /** A till rings a sale offline; the cashier closes the shift counting its cash (120 over); then the queue syncs. */
  async function scene() {
    const s = await createShop(S.db, 'held-sale');
    shops.push(s);
    const t = await terminal(S.db, s);
    const p = await s.product('Rice', 100);
    await purchase(S.procurement, s, [{ productId: p, qty: 20, cost: 100 }]);
    const shift = await S.shifts.startShift(s.tenantId, s.cashier, t, 500);
    const body = queued(s, p, shift.id, t);
    await S.shifts.closeShift(s.tenantId, shift.id, { closingCashActual: 620, varianceReason: 'counted 120 over' });
    return { s, t, p, shift, body };
  }

  it('the replay after close is held, not booked; every retry answers the same; the closed Z is unchanged', async () => {
    const { s, p, shift, body } = await scene();
    const z0 = await zOf(shift.id);
    const f0 = await figures(s, p);
    const first = await call(s, 'cashier', 'POST', '/sales', body);
    expect(first).toMatchObject({ status: 409, body: { code: 'SALE_HELD_FOR_REVIEW' } });
    expect(first.body.error).toMatch(/^Held for the owner's review, not posted: .*[^.]\. The owner will post or decline it\.$/);
    expect(first.body.error).not.toMatch(/\.\./);
    expect(first.body.heldId).toBeTruthy();
    for (let i = 0; i < 5; i++) expect((await call(s, 'cashier', 'POST', '/sales', body)).body.code).toBe('SALE_HELD_FOR_REVIEW');
    expect(await figures(s, p)).toEqual(f0);
    expect(await zOf(shift.id)).toEqual(z0);
    const [h] = (await call(s, 'owner', 'GET', '/held-sales')).body;
    expect(h).toMatchObject({ saleNumber: body.saleNumber, status: 'held', attempts: 6, grandTotal: 120, cashAmount: 120, reasonCode: 'DRAWER_CLOSED', everPosted: null });
    expect(new Date(h.rungAt).toISOString()).toBe(body.createdAt);
    expect(h.requestedShift).toMatchObject({ id: shift.id, status: 'closed', expectedAtClose: 500, countedAtClose: 620, varianceAtClose: 120, overageAvailable: 120 });
    expect(h.items).toEqual([{ productId: p, name: 'Rice', quantity: 1, unitPrice: 120, subtotal: 120 }]);
    expect((await call(s, 'cashier', 'GET', '/held-sales')).status).toBe(403);
  });

  it('posted as the cash counted in the closed shift\'s overage: sales up, overage income down, Cash on Hand unchanged; the next retry gets the posted sale', async () => {
    const { s, t, p, shift, body } = await scene();
    const heldId = (await call(s, 'cashier', 'POST', '/sales', body)).body.heldId;
    const z0 = await zOf(shift.id);
    const f0 = await figures(s, p);
    expect((await call(s, 'owner', 'POST', `/held-sales/${heldId}/post`, { mode: 'closed_shift', reason: '' })).body.code).toBe('REASON_REQUIRED');
    const posted = await call(s, 'owner', 'POST', `/held-sales/${heldId}/post`, { mode: 'closed_shift', reason: 'Cash was in the till at close (counted 120 over)' });
    expect(posted.status).toBe(200);
    const f1 = await figures(s, p);
    expect({ cash: f1.cashLedger - f0.cashLedger, stored: f1.cashStored - f0.cashStored, sales: f1.sales - f0.sales, over: f1.overageIncome - f0.overageIncome, stock: f1.stock - f0.stock, rows: f1.salesRows - f0.salesRows })
      .toEqual({ cash: 0, stored: 0, sales: 120, over: -120, stock: -1, rows: 1 });
    const sale = (await S.db.query(`SELECT sale_number, shift_id, terminal_id, cash_source, rung_at, held_sale_id FROM shop_sales WHERE id = $1`, [posted.body.saleId]))[0];
    expect(sale).toMatchObject({ sale_number: body.saleNumber, shift_id: null, terminal_id: null, cash_source: 'closed_shift', held_sale_id: heldId });
    expect(new Date(sale.rung_at).toISOString()).toBe(body.createdAt);
    expect(await zOf(shift.id)).toEqual(z0);
    // The queue's next retry is answered with the posted sale (the till removes the job); never a second sale.
    const retry = await call(s, 'cashier', 'POST', '/sales', body);
    expect(retry).toMatchObject({ status: 201, body: { id: posted.body.saleId } });
    expect((await figures(s, p)).salesRows).toBe(f1.salesRows);
    expect((await call(s, 'owner', 'POST', `/held-sales/${heldId}/post`, { mode: 'safe', note: 'again', reason: 'try twice' })).body.code).toBe('ALREADY_RESOLVED');
    // A later shift of the same cashier on the same counter does not pick the posted sale up.
    const later = await S.shifts.startShift(s.tenantId, s.cashier, t, 0);
    expect((await S.shifts.getShiftStats(s.tenantId, later.id)).expectedCash).toBe(0);
    // The overage it used cannot be used again, and that shift cannot be reopened.
    expect((await call(s, 'owner', 'GET', '/held-sales?status=all')).body[0].requestedShift.overageAvailable).toBe(0);
    await expect(S.shifts.reopenShift(s.tenantId, shift.id, s.owner)).rejects.toMatchObject({ statusCode: 409 });
    await assertBooks(S.db, s.tenantId);
  });

  it('posted into an open drawer the owner names, or into the safe; declined posts nothing; the overage cannot cover more than it has', async () => {
    const { s, t, p, shift, body } = await scene();
    const h1 = (await call(s, 'cashier', 'POST', '/sales', body)).body.heldId;
    const b2 = queued(s, p, shift.id, t, 240);
    const h2 = (await call(s, 'cashier', 'POST', '/sales', b2)).body.heldId;
    const b3 = queued(s, p, shift.id, t, 100);
    const h3 = (await call(s, 'cashier', 'POST', '/sales', b3)).body.heldId;
    // 240 is more than the 120 overage.
    expect((await call(s, 'owner', 'POST', `/held-sales/${h2}/post`, { mode: 'closed_shift', reason: 'Counted at close' })).body.code).toBe('OVERAGE_NOT_ENOUGH');
    // Into an open drawer (named by the owner): counted there once.
    const t2 = await terminal(S.db, s);
    const open = await S.shifts.startShift(s.tenantId, s.cashier2, t2, 1000);
    expect((await call(s, 'owner', 'POST', `/held-sales/${h2}/post`, { mode: 'drawer', reason: 'Cashier moved the notes into this drawer' })).body.code).toBe('CASH_NEEDS_SHIFT');
    const inDrawer = await call(s, 'owner', 'POST', `/held-sales/${h2}/post`, { mode: 'drawer', shiftId: open.id, reason: 'Cashier moved the notes into this drawer' });
    expect(inDrawer.status).toBe(200);
    expect((await S.shifts.getShiftStats(s.tenantId, open.id)).expectedCash).toBe(1240);
    // Into the safe: needs a note; in no drawer.
    expect((await call(s, 'owner', 'POST', `/held-sales/${h3}/post`, { mode: 'safe', reason: 'Taken to the safe' })).body.code).toBe('SAFE_NOTE_REQUIRED');
    const f0 = await figures(s, p);
    expect((await call(s, 'owner', 'POST', `/held-sales/${h3}/post`, { mode: 'safe', note: 'notes found in the safe bag', reason: 'Taken to the safe' })).status).toBe(200);
    const f1 = await figures(s, p);
    // Release 2 (WP-21-D5): into the safe means Cash in Safe; the drawer's Cash on Hand and stored balance stay.
    expect([f1.cashLedger - f0.cashLedger, f1.cashStored - f0.cashStored, f1.sales - f0.sales]).toEqual([0, 0, 100]);
    expect((await S.shifts.getShiftStats(s.tenantId, open.id)).expectedCash).toBe(1240);
    // Declined: only for a sale that did not happen. Goods taken, cash kept, or not known yet → refused (stays held);
    // the closed shift's unexplained 120 overage may be its cash → the owner must say it is not.
    const f2 = await figures(s, p);
    const decline = (b: object) => call(s, 'owner', 'POST', `/held-sales/${h1}/decline`, { reason: 'Never happened: test ring', ...b });
    expect((await decline({})).body.code).toBe('DECLINE_GOODS_TAKEN');
    expect((await decline({ goodsTaken: 'yes', cashKept: 'no' })).body.code).toBe('DECLINE_GOODS_TAKEN');
    expect((await decline({ goodsTaken: 'unknown', cashKept: 'no' })).body.code).toBe('DECLINE_GOODS_TAKEN');
    expect((await decline({ goodsTaken: 'no', cashKept: 'yes' })).body.code).toBe('DECLINE_CASH_KEPT');
    expect((await decline({ goodsTaken: 'no', cashKept: 'unknown' })).body.code).toBe('DECLINE_CASH_KEPT');
    const unexplained = await decline({ goodsTaken: 'no', cashKept: 'no' });
    expect(unexplained).toMatchObject({ status: 409, body: { code: 'DECLINE_OVERAGE_UNEXPLAINED' } });
    expect(unexplained.body.error).toMatch(/PKR 120 over/);
    expect((await call(s, 'owner', 'GET', '/held-sales')).body.map((h: any) => h.id)).toEqual([h1]);
    expect((await decline({ goodsTaken: 'no', cashKept: 'no', overageNotThisSale: true })).status).toBe(200);
    expect(await figures(s, p)).toEqual(f2);
    const [declined] = (await call(s, 'owner', 'GET', '/held-sales?status=all')).body.filter((h: any) => h.id === h1);
    expect(declined).toMatchObject({ status: 'declined', resolution: { goodsTaken: 'no', cashKept: 'no', overageAtDecline: 120, overageNotThisSale: true } });
    expect(declined.resolvedAt).toBeTruthy();
    expect((await call(s, 'cashier', 'POST', '/sales', body))).toMatchObject({ status: 409, body: { code: 'SALE_DECLINED' } });
    const audit = await S.db.query(`SELECT action FROM audit_log WHERE tenant_id = $1 AND entity = 'held_sale' ORDER BY created_at`, [s.tenantId]);
    expect(audit.map((a: any) => a.action)).toEqual(['held_sale_posted', 'held_sale_posted', 'held_sale_declined']);
    await assertBooks(S.db, s.tenantId);
  });

  it('a preview books nothing and shows exactly what the post then books (each resolution)', async () => {
    const { s, t, p, shift, body } = await scene();
    const heldId = (await call(s, 'cashier', 'POST', '/sales', body)).body.heldId;
    const z0 = await zOf(shift.id);
    const f0 = await figures(s, p);
    const auditCount = async () => Number((await S.db.query(`SELECT COUNT(*) AS c FROM audit_log WHERE tenant_id = $1 AND entity = 'held_sale'`, [s.tenantId]))[0].c);
    const pv = await call(s, 'owner', 'POST', `/held-sales/${heldId}/preview`, { mode: 'closed_shift' });
    expect(pv.status).toBe(200);
    expect(pv.body).toMatchObject({
      preview: true, mode: 'closed_shift', drawer: null,
      cashOnHand: { before: f0.cashLedger, after: f0.cashLedger },
      storedCash: { before: f0.cashStored, after: f0.cashStored },
      stock: [{ productId: p, name: 'Rice', before: f0.stock, after: f0.stock - 1 }],
      closedShift: { shiftId: shift.id, overageBefore: 120, overageAfter: 0, zUnchanged: true },
    });
    const sum = (code: string) => pv.body.lines.filter((l: any) => l.code === code).reduce((a: number, l: any) => a + l.debit - l.credit, 0);
    expect({ cash: sum('11101'), sales: sum('41001'), over: sum('71004') }).toEqual({ cash: 0, sales: -120, over: 120 });
    expect(pv.body.lines.some((l: any) => l.source === 'HeldSale')).toBe(true);
    // Nothing was booked or recorded by the preview; the sale is still held.
    expect(await figures(s, p)).toEqual(f0);
    expect(await zOf(shift.id)).toEqual(z0);
    expect(await auditCount()).toBe(0);
    expect((await call(s, 'owner', 'GET', '/held-sales')).body[0]).toMatchObject({ id: heldId, status: 'held', requestedShift: { overageAvailable: 120 } });
    // Other resolutions preview their own effect.
    const t2 = await terminal(S.db, s);
    const open = await S.shifts.startShift(s.tenantId, s.cashier2, t2, 1000);
    const pd = (await call(s, 'owner', 'POST', `/held-sales/${heldId}/preview`, { mode: 'drawer', shiftId: open.id })).body;
    expect(pd).toMatchObject({ drawer: { shiftId: open.id, cashIn: 120 }, cashOnHand: { before: f0.cashLedger, after: f0.cashLedger + 120 }, closedShift: { overageAfter: 120, zUnchanged: true } });
    const ps = (await call(s, 'owner', 'POST', `/held-sales/${heldId}/preview`, { mode: 'safe', note: 'bag in the safe' })).body;
    expect(ps).toMatchObject({ drawer: null, cashOnHand: { after: f0.cashLedger }, cashInSafe: { after: ps.cashInSafe.before + 120 } });
    expect((await call(s, 'owner', 'POST', `/held-sales/${heldId}/preview`, { mode: 'safe' })).body.code).toBe('SAFE_NOTE_REQUIRED');
    expect((await S.shifts.getShiftStats(s.tenantId, open.id)).expectedCash).toBe(1000);
    expect(await figures(s, p)).toEqual(f0);
    expect((await call(s, 'cashier', 'POST', `/held-sales/${heldId}/preview`, { mode: 'closed_shift' })).status).toBe(403);
    // The real post books what the preview showed.
    expect((await call(s, 'owner', 'POST', `/held-sales/${heldId}/post`, { mode: 'closed_shift', reason: 'Counted in the overage' })).status).toBe(200);
    const f1 = await figures(s, p);
    expect({ cash: f1.cashLedger, stock: f1.stock }).toEqual({ cash: pv.body.cashOnHand.after, stock: pv.body.stock[0].after });
    expect(await zOf(shift.id)).toEqual(z0);
    expect((await call(s, 'owner', 'POST', `/held-sales/${heldId}/preview`, { mode: 'closed_shift' })).body.code).toBe('ALREADY_RESOLVED');
    await assertBooks(S.db, s.tenantId);
  });

  it('a queued sale sent without its shift is matched (as evidence) to the shift open when it was rung, and can be posted into its overage', async () => {
    const { s, t, p, shift, body } = await scene();
    // The till lost its shift while offline (UAT F17); rung while the shift was open.
    const times = (await S.db.query(`SELECT opening_time, closing_time FROM cashier_shifts WHERE id = $1`, [shift.id]))[0];
    const mid = new Date((new Date(times.opening_time).getTime() + new Date(times.closing_time).getTime()) / 2).toISOString();
    const { shiftId: _dropped, ...rest } = body;
    const noShift = { ...rest, createdAt: mid };
    const held = await call(s, 'cashier', 'POST', '/sales', noShift);
    expect(held).toMatchObject({ status: 409, body: { code: 'SALE_HELD_FOR_REVIEW' } });
    expect(held.body.error).toMatch(/without its shift/);
    const [h] = (await call(s, 'owner', 'GET', '/held-sales')).body;
    expect(h).toMatchObject({ reasonCode: 'CASH_NEEDS_SHIFT', requestedShift: { id: shift.id, status: 'closed', inferred: true, overageAvailable: 120 } });
    // A sale rung when no shift of that cashier on that counter was open is not matched.
    const early = { ...noShift, saleNumber: `SALE-OFF-sn-early-${Date.now()}`, createdAt: new Date(Date.now() - 86_400_000).toISOString() };
    await call(s, 'cashier', 'POST', '/sales', early);
    const e = (await call(s, 'owner', 'GET', '/held-sales')).body.find((x: any) => x.saleNumber === early.saleNumber);
    expect(e.requestedShift).toBeNull();
    const f0 = await figures(s, p);
    expect((await call(s, 'owner', 'POST', `/held-sales/${h.id}/post`, { mode: 'closed_shift', reason: 'Its cash was in that count' })).status).toBe(200);
    const f1 = await figures(s, p);
    expect([f1.cashLedger - f0.cashLedger, f1.sales - f0.sales, f1.overageIncome - f0.overageIncome]).toEqual([0, 120, -120]);
    void t;
    await assertBooks(S.db, s.tenantId);
  });

  it('switched off (the default): a queued sale after close is refused like any sale, nothing is held, the review routes are 404', async () => {
    const { s, p, shift, body } = await scene();
    delete process.env.MYSHOP_TEST_HELD_SALE_REVIEW;
    try {
      const z0 = await zOf(shift.id);
      const f0 = await figures(s, p);
      for (let i = 0; i < 3; i++) expect(await call(s, 'cashier', 'POST', '/sales', body)).toMatchObject({ status: 409, body: { code: 'DRAWER_CLOSED' } });
      expect(Number((await S.db.query(`SELECT COUNT(*) AS c FROM held_sales WHERE tenant_id = $1`, [s.tenantId]))[0].c)).toBe(0);
      expect(await figures(s, p)).toEqual(f0);
      expect(await zOf(shift.id)).toEqual(z0);
      expect((await call(s, 'owner', 'GET', '/held-sales')).status).toBe(404);
      expect((await call(s, 'owner', 'POST', '/held-sales/x/post', { mode: 'closed_shift', reason: 'try it' })).status).toBe(404);
    } finally {
      process.env.MYSHOP_TEST_HELD_SALE_REVIEW = '1';
    }
  });

  it('a live sale (not from the offline queue) into a closed shift is still refused, never held', async () => {
    const { s, body } = await scene();
    const live = { ...body, saleNumber: `SALE-${Date.now()}` };
    expect((await call(s, 'cashier', 'POST', '/sales', live))).toMatchObject({ status: 409, body: { code: 'DRAWER_CLOSED' } });
    expect((await call(s, 'owner', 'GET', '/held-sales')).body).toEqual([]);
  });
});
