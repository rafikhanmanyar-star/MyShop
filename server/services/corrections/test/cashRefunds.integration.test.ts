/**
 * UAT F10 (Simple): a cash refund is paid from a counted drawer, established by the server.
 * Over HTTP with the real shop and shift routers (so nothing in the request body can choose the user, role, shift or
 * terminal): owner refunds of a cashier's sale, partial and full returns, retries, closed shifts, the owner's
 * reconciliation of a past unaccounted refund, and manual journals keeping the stored cash balance with the ledger.
 * After each action: ledger Cash on Hand, the stored cash balance, each open shift's expected cash and the closed
 * shift's stored figures. Throwaway PostgreSQL only.
 */
import { randomUUID } from 'node:crypto';
import express from 'express';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { assertBooks, createShop, dropShop, purchase, services, Shop } from './kit.js';
import { sellLines, terminal } from './saleKit.js';

const url = process.env.TEST_DATABASE_URL;

describe.skipIf(!url)('cash refunds need the paying drawer (real PostgreSQL, over HTTP)', () => {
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
    app.use('/api/shop/accounting', (await import('../../../api/routes/accounting.js')).default);
    app.use('/api/shop', (await import('../../../api/routes/shop.js')).default);
    server = app.listen(0);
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
  const expected = async (shiftId: string) => (await S.shifts.getShiftStats((await shopOf(shiftId)), shiftId)).expectedCash;
  const shiftTenant = new Map<string, string>();
  const shopOf = async (shiftId: string) => shiftTenant.get(shiftId)!;
  const closedFigures = async (s: Shop, shiftId: string) => JSON.stringify({
    stats: await S.shifts.getShiftStats(s.tenantId, shiftId),
    row: (await S.db.query(`SELECT closing_cash_expected, closing_cash_actual, variance_amount, z_snapshot FROM cashier_shifts WHERE id = $1`, [shiftId]))[0],
  });
  const lineOf = async (saleId: string) => (await S.db.query(`SELECT id FROM shop_sale_items WHERE sale_id = $1 LIMIT 1`, [saleId]))[0].id;
  const refund = (s: Shop, who: Who, saleId: string, lineId: string, qty: number, type: 'FULL' | 'PARTIAL', extra: Record<string, unknown> = {}) =>
    call(s, who, 'POST', '/sales/returns', { originalSaleId: saleId, returnType: type, refundMethod: 'CASH', items: [{ saleLineItemId: lineId, quantity: qty }], ...extra });

  async function counter() {
    const s = await createShop(S.db, 'f10-refund');
    shops.push(s);
    const t1 = await terminal(S.db, s);
    const t2 = await terminal(S.db, s);
    const p = await s.product('Rice', 100);
    await purchase(S.procurement, s, [{ productId: p, qty: 100, cost: 100 }]);
    const cs = await S.shifts.startShift(s.tenantId, s.cashier, t1, 1000);
    shiftTenant.set(cs.id, s.tenantId);
    return { s, t1, t2, p, cs };
  }

  it('owner without a shift is refused; naming the cashier\'s open drawer pays from it, once; the body cannot pick user, shift or terminal', async () => {
    const { s, t1, p, cs } = await counter();
    const sale = await sellLines(S.shop, s, [[p, 4, 150]], { shiftId: cs.id, terminalId: t1 });
    const line = await lineOf(sale);
    expect(await expected(cs.id)).toBe(1600);
    const c0 = await cash(s);

    const refused = await refund(s, 'owner', sale, line, 1, 'PARTIAL');
    expect(refused).toMatchObject({ status: 409, body: { code: 'CASH_REFUND_NEEDS_SHIFT' } });
    // A client-supplied shift, terminal or user does not count as the paying drawer.
    const spoofed = await refund(s, 'owner', sale, line, 1, 'PARTIAL', { shiftId: cs.id, terminalId: t1, userId: s.cashier });
    expect(spoofed).toMatchObject({ status: 409, body: { code: 'CASH_REFUND_NEEDS_SHIFT' } });
    expect((await S.db.query(`SELECT COUNT(*)::int AS c FROM shop_sales_returns WHERE tenant_id = $1`, [s.tenantId]))[0].c).toBe(0);
    expect(await cash(s)).toEqual(c0);
    expect(await expected(cs.id)).toBe(1600);

    // Owner pays 1 × 150 from the cashier's drawer (partial return).
    const ok = await refund(s, 'owner', sale, line, 1, 'PARTIAL', { drawerShiftId: cs.id });
    expect(ok.status).toBe(201);
    const row = (await S.db.query(`SELECT shift_id, terminal_id, created_by FROM shop_sales_returns WHERE id = $1`, [ok.body.id]))[0];
    expect(row).toEqual({ shift_id: cs.id, terminal_id: t1, created_by: s.owner });
    expect(await expected(cs.id)).toBe(1450);
    const c1 = await cash(s);
    expect([c1.ledger - c0.ledger, c1.stored - c0.stored]).toEqual([-150, -150]);

    // The owner's own shift on another counter: the next refund is paid from it, not from the cashier's.
    const tOwner = (await S.db.query(`SELECT terminal_id FROM cashier_shifts WHERE id = $1`, [cs.id]))[0].terminal_id === t1 ? await terminal(S.db, s) : t1;
    const os = await S.shifts.startShift(s.tenantId, s.owner, tOwner, 500);
    shiftTenant.set(os.id, s.tenantId);
    expect((await refund(s, 'owner', sale, line, 1, 'PARTIAL')).status).toBe(201);
    expect([await expected(cs.id), await expected(os.id)]).toEqual([1450, 350]);
    await assertBooks(S.db, s.tenantId);
  });

  it('a cashier pays only from their own shift; full return, retry and a closed shift', async () => {
    const { s, t1, p, cs } = await counter();
    const t3 = await terminal(S.db, s);
    const other = await S.shifts.startShift(s.tenantId, s.cashier2, t3, 200);
    shiftTenant.set(other.id, s.tenantId);
    const sale = await sellLines(S.shop, s, [[p, 2, 150]], { shiftId: cs.id, terminalId: t1 });
    const line = await lineOf(sale);

    expect(await refund(s, 'cashier', sale, line, 2, 'FULL', { drawerShiftId: other.id })).toMatchObject({ status: 403, body: { code: 'NOT_YOUR_DRAWER' } });
    const full = await refund(s, 'cashier', sale, line, 2, 'FULL');
    expect(full.status).toBe(201);
    expect([await expected(cs.id), await expected(other.id)]).toEqual([1000, 200]); // 1000 + 300 sale − 300 refund
    const c1 = await cash(s);

    // Retrying the same full return is refused and counts nothing again.
    const retry = await refund(s, 'cashier', sale, line, 2, 'FULL');
    expect(retry.status).toBe(400);
    expect(await expected(cs.id)).toBe(1000);
    expect(await cash(s)).toEqual(c1);

    // Close the cashier's shift; its figures are final. A refund naming it is refused; later activity leaves it alone.
    await S.shifts.closeShift(s.tenantId, cs.id, { closingCashActual: 1000 });
    const z = await closedFigures(s, cs.id);
    const sale2 = await sellLines(S.shop, s, [[p, 1, 150]], { shiftId: other.id, terminalId: t3, userId: s.cashier2 });
    expect(await refund(s, 'owner', sale2, await lineOf(sale2), 1, 'FULL', { drawerShiftId: cs.id })).toMatchObject({ status: 409, body: { code: 'DRAWER_CLOSED' } });
    expect((await refund(s, 'owner', sale2, await lineOf(sale2), 1, 'FULL', { drawerShiftId: other.id })).status).toBe(201);
    expect(await expected(other.id)).toBe(200);
    expect(await closedFigures(s, cs.id)).toBe(z);
    // Refunds to khata need no shift.
    const k = await sellLines(S.shop, s, [[p, 1, 150]], { customerId: s.customerId, pay: [], paymentMethod: 'Khata' });
    expect((await call(s, 'owner', 'POST', '/sales/returns', { originalSaleId: k, returnType: 'FULL', refundMethod: 'ADJUSTMENT', items: [{ saleLineItemId: await lineOf(k), quantity: 1 }] })).status).toBe(201);
    expect((await cash(s)).gap).toBe(c1.gap);
    await assertBooks(S.db, s.tenantId);
  });

  it('a shift closed before 092 (no stored Z) keeps the figures it closed with', async () => {
    const { s, t1, p, cs } = await counter();
    await sellLines(S.shop, s, [[p, 1, 150]], { shiftId: cs.id, terminalId: t1, customerId: s.customerId, pay: [{ method: 'Khata / Credit', amount: 150 }], paymentMethod: 'Khata / Credit' });
    const { computeLegacyShiftStats } = await import('../../shiftStatsLegacy.js');
    await S.shifts.closeShift(s.tenantId, cs.id, { closingCashActual: 1000 });
    await S.db.query(`UPDATE cashier_shifts SET z_snapshot = NULL, z_snapshot_version = NULL, z_snapshot_at = NULL WHERE id = $1`, [cs.id]);
    const row = (await S.db.query(`SELECT * FROM cashier_shifts WHERE id = $1`, [cs.id]))[0];
    const served = await S.shifts.getShiftStats(s.tenantId, cs.id);
    expect(served).toEqual(await computeLegacyShiftStats(S.db, s.tenantId, row));
    expect(served.expectedCash).toBe(1150); // what such a shift showed at the time (khata counted as cash then)
  });

  it('reconciling a past refund no drawer accounts for: listed, previewed, refused for closed or later shifts, applied once with an audit record', async () => {
    const { s, t1, p, cs } = await counter();
    const sale = await sellLines(S.shop, s, [[p, 2, 150]], { shiftId: cs.id, terminalId: t1 });
    // As before this release: the owner refunded cash with no shift and nothing recorded the drawer.
    process.env.MYSHOP_EDITION = 'network';
    await S.returns.createReturn(s.tenantId, { originalSaleId: sale, returnType: 'PARTIAL', refundMethod: 'CASH', items: [{ saleLineItemId: await lineOf(sale), quantity: 1 }], userId: s.owner });
    process.env.MYSHOP_EDITION = 'simple';
    const list = await call(s, 'owner', 'GET', '/sales/returns/unattributed-cash');
    expect(list.status).toBe(200);
    expect(list.body).toHaveLength(1);
    const r = list.body[0];
    expect(r).toMatchObject({ amount: 150, refunded_by_role: 'admin', canAttribute: true });
    expect(r.drawersOpenAtThatTime.map((d: any) => d.id)).toEqual([cs.id]);
    expect(await expected(cs.id)).toBe(1300); // not in any drawer yet
    expect((await call(s, 'cashier', 'GET', '/sales/returns/unattributed-cash')).status).toBe(403);

    const preview = await call(s, 'owner', 'POST', `/sales/returns/${r.id}/attribute-drawer`, { shiftId: cs.id, dryRun: true });
    expect(preview.body).toMatchObject({ amount: 150, expectedCashBefore: 1300, expectedCashAfter: 1150, applied: false });
    expect(await expected(cs.id)).toBe(1300);
    const later = await S.shifts.startShift(s.tenantId, s.cashier2, await terminal(S.db, s), 0);
    expect((await call(s, 'owner', 'POST', `/sales/returns/${r.id}/attribute-drawer`, { shiftId: later.id, reason: 'counted at close' })).body.code).toBe('DRAWER_NOT_OPEN_THEN');
    expect((await call(s, 'owner', 'POST', `/sales/returns/${r.id}/attribute-drawer`, { shiftId: cs.id, reason: '' })).body.code).toBe('REASON_REQUIRED');

    const applied = await call(s, 'owner', 'POST', `/sales/returns/${r.id}/attribute-drawer`, { shiftId: cs.id, reason: 'Owner took it from the cashier drawer' });
    expect(applied.body).toMatchObject({ applied: true, expectedCashAfter: 1150 });
    expect(await expected(cs.id)).toBe(1150);
    const audit = await S.db.query(`SELECT action, reason, after FROM audit_log WHERE tenant_id = $1 AND entity_id = $2`, [s.tenantId, r.id]);
    expect(audit).toMatchObject([{ action: 'cash_refund_attributed_to_drawer', reason: 'Owner took it from the cashier drawer', after: { shift_id: cs.id } }]);
    expect((await call(s, 'owner', 'POST', `/sales/returns/${r.id}/attribute-drawer`, { shiftId: cs.id, reason: 'again' })).body.code).toBe('ALREADY_COUNTED');
    expect(await expected(cs.id)).toBe(1150);
    expect((await call(s, 'owner', 'GET', '/sales/returns/unattributed-cash')).body).toEqual([]);

    // A closed shift cannot take one.
    await S.shifts.closeShift(s.tenantId, cs.id, { closingCashActual: 1150 });
    process.env.MYSHOP_EDITION = 'network';
    const sale2 = await sellLines(S.shop, s, [[p, 1, 150]], { shiftId: later.id, userId: s.cashier2 });
    await S.returns.createReturn(s.tenantId, { originalSaleId: sale2, returnType: 'FULL', refundMethod: 'CASH', items: [{ saleLineItemId: await lineOf(sale2), quantity: 1 }], userId: s.owner });
    process.env.MYSHOP_EDITION = 'simple';
    const r2 = (await call(s, 'owner', 'GET', '/sales/returns/unattributed-cash')).body[0];
    expect((await call(s, 'owner', 'POST', `/sales/returns/${r2.id}/attribute-drawer`, { shiftId: cs.id, reason: 'from the closed drawer' })).body.code).toBe('DRAWER_CLOSED');
    await assertBooks(S.db, s.tenantId);
  });

  it('manual journals on Cash on Hand move the stored balance with the ledger (post, edit, delete)', async () => {
    const { s } = await counter();
    const cashAcc = (await S.db.query(`SELECT id FROM accounts WHERE tenant_id = $1 AND code = '11101'`, [s.tenantId]))[0].id;
    const other = (await S.accounting.getOrCreateAccountByCode(s.tenantId, '31001', 'Owner Capital', 'Equity'));
    const c0 = await cash(s);
    const lines = (amt: number) => [{ accountId: cashAcc, debit: amt, credit: 0 }, { accountId: other, debit: 0, credit: amt }];
    const posted = await call(s, 'owner', 'POST', '/accounting/journal-entries', { date: '2026-09-27', reference: 'MJ-1', description: 'Owner put cash in', lines: lines(500) });
    expect(posted.status).toBe(201);
    const c1 = await cash(s);
    expect([c1.ledger - c0.ledger, c1.stored - c0.stored]).toEqual([500, 500]);
    expect((await call(s, 'owner', 'PUT', `/accounting/journal-entries/${posted.body.journalId}`, { date: '2026-09-27', reference: 'MJ-1', description: 'corrected', lines: lines(300) })).status).toBe(200);
    const c2 = await cash(s);
    expect([c2.ledger - c0.ledger, c2.stored - c0.stored]).toEqual([300, 300]);
    expect((await call(s, 'owner', 'DELETE', `/accounting/journal-entries/${posted.body.journalId}`)).status).toBe(200);
    expect(await cash(s)).toEqual(c0);
  });
});
