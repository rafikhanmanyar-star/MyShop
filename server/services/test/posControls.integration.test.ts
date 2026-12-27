/**
 * WP-08 counter controls (real PostgreSQL). Network edition over HTTP (sales, shifts, POS routes; the counter is
 * supplied as req.device like the LAN middleware does); Cloud's default checked on the service.
 * - Q3: a Network counter requires an open shift of the seller on it; per-terminal off; Cloud's default is off.
 * - Q4: price override / discount above the limit need a one-use approval bound to the lines; the owner needs none.
 * - Q2: Quick PIN: set with the password; off until switched on; 5 wrong → locked until a password sign-in; a switch
 *   ends the old session and starts the new one.
 */
import { randomUUID } from 'node:crypto';
import express from 'express';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createShop, dropShop, PASSWORD, purchase, services, Shop } from '../corrections/test/kit.js';
import { terminal } from '../corrections/test/saleKit.js';

const url = process.env.TEST_DATABASE_URL;

describe.skipIf(!url)('WP-08 counter controls (real PostgreSQL)', () => {
  let S: Awaited<ReturnType<typeof services>>;
  let C: typeof import('../pos/posControls.js');
  let server: Server;
  let base = '';
  let edition: string | undefined;
  const shops: Shop[] = [];
  const roleOf = { owner: 'admin', accountant: 'accountant', cashier: 'pos_cashier', cashier2: 'pos_cashier' } as const;
  type Who = keyof typeof roleOf;
  const call = async (s: Shop, who: Who, method: string, path: string, body?: unknown, device?: string) => {
    const r = await fetch(base + path, {
      method,
      headers: { 'content-type': 'application/json', 'x-test-tenant': s.tenantId, 'x-test-user': s[who], 'x-test-role': roleOf[who], ...(device ? { 'x-test-device': device } : {}), ...(method === 'POST' ? { 'Idempotency-Key': `t-${randomUUID()}` } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: r.status, body: await r.json().catch(() => null) };
  };

  beforeAll(async () => {
    process.env.DATABASE_URL = url;
    edition = process.env.MYSHOP_EDITION;
    process.env.MYSHOP_EDITION = 'network';
    // Sessions are signed; a throwaway secret for this test process only (never the server's).
    if (!process.env.JWT_SECRET) process.env.JWT_SECRET = `test-${randomUUID()}`; // secret-scan: allow (random per test run; not a real secret)
    S = await services();
    C = await import('../pos/posControls.js');
    const app = express();
    app.use(express.json());
    app.use((req: any, _res, next) => {
      req.tenantId = req.headers['x-test-tenant'];
      req.userId = req.headers['x-test-user'];
      req.userRole = req.headers['x-test-role'];
      req.user = { userId: req.userId, username: 'u', role: req.userRole };
      if (req.headers['x-test-device']) req.device = { terminalId: req.headers['x-test-device'], terminalName: 'Counter' };
      next();
    });
    app.use('/api/shop/pos', (await import('../../api/routes/pos.js')).default);
    app.use('/api/shop/shifts', (await import('../../api/routes/shifts.js')).default);
    app.use('/api/shop', (await import('../../api/routes/shop.js')).default);
    server = await new Promise<Server>((resolve) => { const srv = app.listen(0, '127.0.0.1', () => resolve(srv)); });
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/shop`;
  });
  afterAll(async () => {
    server?.close();
    for (const s of shops) await dropShop(S.db, s);
    process.env.MYSHOP_EDITION = edition;
  });

  let seq = 0;
  const sale = (s: Shop, p: string, price: number, extra: Record<string, unknown> = {}) => ({
    saleNumber: `WP08-${Date.now()}-${++seq}`, subtotal: price, taxTotal: 0, discountTotal: 0, grandTotal: price, totalPaid: price, changeDue: 0,
    paymentMethod: 'Cash', paymentDetails: [{ method: 'Cash', amount: price, bankAccountId: s.cashId }],
    items: [{ productId: p, quantity: 1, unitPrice: price, taxAmount: 0, discountAmount: 0, subtotal: price }], ...extra,
  });
  async function shop() {
    const s = await createShop(S.db, 'wp08');
    shops.push(s);
    const t = await terminal(S.db, s);
    const p = await s.product('Tea', 100);
    await S.db.query(`UPDATE shop_products SET retail_price = 150 WHERE id = $1`, [p]);
    await purchase(S.procurement, s, [{ productId: p, qty: 50, cost: 100 }]);
    return { s, t, p };
  }

  it('Q3 shift rule: a Network counter needs the seller\'s open shift on it; switchable per terminal; Cloud default off', async () => {
    const { s, t, p } = await shop();
    expect(C.requiresShiftFor(null, 'network')).toBe(true);
    expect(C.requiresShiftFor(null, 'cloud')).toBe(false);
    const r1 = await call(s, 'cashier', 'POST', '/sales', sale(s, p, 150, { terminalId: t }), t);
    expect(r1).toMatchObject({ status: 409, body: { code: 'SHIFT_REQUIRED' } });
    // A shift of this cashier on this counter: the sale goes through.
    await call(s, 'cashier', 'POST', '/shifts/start', { terminalId: t, openingCash: 500 }, t);
    expect((await call(s, 'cashier', 'POST', '/sales', sale(s, p, 150, { terminalId: t }), t)).status).toBe(201);
    // Another cashier's shift does not count for cashier2.
    expect((await call(s, 'cashier2', 'POST', '/sales', sale(s, p, 150, { terminalId: t }), t)).body.code).toBe('SHIFT_REQUIRED');
    // The owner switches the rule off for this counter.
    expect((await call(s, 'owner', 'PUT', '/pos/shift-requirement', { required: false, terminalIds: [t] })).status).toBe(200);
    expect((await call(s, 'owner', 'GET', '/pos/shift-requirement')).body.terminals.find((x: any) => x.id === t)).toMatchObject({ setting: false, effective: false });
    const cashNoShift = sale(s, p, 150, { terminalId: t, paymentMethod: 'Card', paymentDetails: [{ method: 'Card', amount: 150, bankAccountId: s.bankId }] });
    expect((await call(s, 'cashier2', 'POST', '/sales', cashNoShift, t)).status).toBe(201);
    // Cloud: an existing terminal (setting NULL) keeps today's behaviour; switched on, it is enforced.
    process.env.MYSHOP_EDITION = 'cloud';
    try {
      await S.db.query(`UPDATE shop_terminals SET requires_shift = NULL WHERE id = $1`, [t]);
      await expect(C.checkPosSale(s.tenantId, { saleNumber: `c-${seq++}`, items: [], terminalId: t }, { userId: s.cashier2, role: 'pos_cashier' })).resolves.toBeUndefined();
      await S.db.query(`UPDATE shop_terminals SET requires_shift = TRUE WHERE id = $1`, [t]);
      await expect(C.checkPosSale(s.tenantId, { saleNumber: `c-${seq++}`, items: [], terminalId: t }, { userId: s.cashier2, role: 'pos_cashier' })).rejects.toMatchObject({ code: 'SHIFT_REQUIRED' });
    } finally {
      process.env.MYSHOP_EDITION = 'network';
    }
  });

  it('Q4 approvals: a cashier\'s price change or big discount needs a one-use approval for exactly those lines', async () => {
    const { s, t, p } = await shop();
    await S.db.query(`UPDATE shop_terminals SET requires_shift = FALSE WHERE id = $1`, [t]);
    const lines = (price: number, disc = 0) => [{ productId: p, quantity: 1, unitPrice: price, taxAmount: 0, discountAmount: disc, subtotal: price - disc }];
    const sell = (who: Who, price: number, disc = 0, extra: Record<string, unknown> = {}) =>
      call(s, who, 'POST', '/sales', sale(s, p, price - disc, { terminalId: t, items: lines(price, disc), discountTotal: disc, ...extra }), t);
    // Switches off (default): no approval needed.
    expect((await sell('cashier', 120)).status).toBe(201);
    await S.db.query(
      `INSERT INTO shop_settings (tenant_id, approvals) VALUES ($1, $2::jsonb) ON CONFLICT (tenant_id) DO UPDATE SET approvals = EXCLUDED.approvals`,
      [s.tenantId, JSON.stringify({ expenses: false, corrections: false, priceOverride: true, discountsAbovePct: 10 })]
    );
    const refused = await sell('cashier', 120);
    expect(refused).toMatchObject({ status: 403, body: { code: 'APPROVAL_REQUIRED', reasons: [{ kind: 'priceOverride', listPrice: 150, price: 120 }] } });
    expect((await sell('cashier', 150, 30)).body).toMatchObject({ code: 'APPROVAL_REQUIRED', reasons: [{ kind: 'discount', pct: 20, limit: 10 }] });
    expect((await sell('cashier', 150, 10)).status).toBe(201); // 6.7 % is within the limit
    // The owner selling needs no approval.
    expect((await sell('owner', 120)).status).toBe(201);
    // Approval: a cashier can't approve; a wrong password is refused; the owner's password grants a token.
    expect((await call(s, 'cashier', 'POST', '/pos/approvals', { approver: s.cashier2, secret: PASSWORD, items: lines(120) })).body.code).toBe('APPROVER_INVALID');
    const ownerName = (await S.db.query(`SELECT username FROM users WHERE id = $1`, [s.owner]))[0].username;
    expect((await call(s, 'cashier', 'POST', '/pos/approvals', { approver: ownerName, secret: 'wrong', items: lines(120) })).body.code).toBe('APPROVER_SECRET_WRONG');
    const g = await call(s, 'cashier', 'POST', '/pos/approvals', { approver: ownerName, secret: PASSWORD, items: lines(120) });
    expect(g).toMatchObject({ status: 201, body: { reasons: [{ kind: 'priceOverride' }] } });
    const token = g.body.approvalToken;
    // Different lines: refused. The right lines: posted. A retry of that sale number: answered. Reused for another sale: refused.
    expect((await sell('cashier', 110, 0, { approvalToken: token })).body.code).toBe('APPROVAL_INVALID');
    const body = sale(s, p, 120, { terminalId: t, items: lines(120), approvalToken: token });
    expect((await call(s, 'cashier', 'POST', '/sales', body, t)).status).toBe(201);
    expect((await call(s, 'cashier', 'POST', '/sales', body, t)).status).toBe(201);
    expect((await S.db.query(`SELECT COUNT(*)::int AS n FROM shop_sales WHERE tenant_id = $1 AND sale_number = $2`, [s.tenantId, body.saleNumber]))[0].n).toBe(1);
    expect((await sell('cashier', 120, 0, { approvalToken: token })).body.code).toBe('APPROVAL_INVALID');
    const audit = await S.db.query(`SELECT action FROM audit_log WHERE tenant_id = $1 AND action = 'pos_approval_granted'`, [s.tenantId]);
    expect(audit).toHaveLength(1);
  });

  it('Q2 Quick PIN: set with the password, off until switched on, 5 wrong locks it, a password sign-in unlocks, a switch changes the session', async () => {
    const { s } = await shop();
    expect((await call(s, 'cashier', 'GET', '/pos/pin-users')).body).toEqual({ enabled: false, users: [] });
    expect((await call(s, 'cashier', 'POST', '/pos/pin', { pin: '12', currentPassword: PASSWORD })).body.code).toBe('PIN_INVALID');
    expect((await call(s, 'cashier', 'POST', '/pos/pin', { pin: '4321', currentPassword: 'nope' })).body.code).toBe('PASSWORD_WRONG');
    expect((await call(s, 'cashier', 'POST', '/pos/pin', { pin: '4321', currentPassword: PASSWORD })).status).toBe(200);
    expect((await call(s, 'owner', 'POST', '/pos/pin-switch', { userId: s.cashier, pin: '4321' })).body.code).toBe('PIN_OFF');
    await S.db.query(`INSERT INTO pos_settings (tenant_id, quick_pin_enabled) VALUES ($1, TRUE) ON CONFLICT (tenant_id) DO UPDATE SET quick_pin_enabled = TRUE`, [s.tenantId]);
    expect((await call(s, 'owner', 'GET', '/pos/pin-users')).body.users.map((u: any) => u.id)).toEqual([s.cashier]);
    for (let i = 1; i <= 4; i++) expect((await call(s, 'owner', 'POST', '/pos/pin-switch', { userId: s.cashier, pin: '0000' })).body.code).toBe('PIN_WRONG');
    expect((await call(s, 'owner', 'POST', '/pos/pin-switch', { userId: s.cashier, pin: '0000' })).body.code).toBe('PIN_LOCKED');
    expect((await call(s, 'owner', 'POST', '/pos/pin-switch', { userId: s.cashier, pin: '4321' })).body.code).toBe('PIN_LOCKED');
    // A password sign-in unlocks the PIN.
    const username = (await S.db.query(`SELECT username FROM users WHERE id = $1`, [s.cashier]))[0].username;
    // The installed Network login route dispatches to this service. Cloud login has separate session rules.
    const { getAuthService } = await import('../offlineAuthService.js');
    await getAuthService().login({ username, password: PASSWORD, orgId: s.tenantId });
    // The owner is signed in on the counter; the cashier switches in with the PIN.
    const owner = (await S.db.query(`SELECT username FROM users WHERE id = $1`, [s.owner]))[0].username;
    await getAuthService().login({ username: owner, password: PASSWORD, orgId: s.tenantId });
    const sw = await call(s, 'owner', 'POST', '/pos/pin-switch', { userId: s.cashier, pin: '4321' });
    expect(sw).toMatchObject({ status: 200, body: { userId: s.cashier, role: 'pos_cashier', token: expect.any(String) } });
    expect((await S.db.query(`SELECT COUNT(*)::int AS n FROM user_sessions WHERE user_id = $1`, [s.owner]))[0].n).toBe(0);
    expect((await S.db.query(`SELECT COUNT(*)::int AS n FROM user_sessions WHERE user_id = $1`, [s.cashier]))[0].n).toBe(1);
    // The owner resets the cashier's PIN.
    expect((await call(s, 'owner', 'POST', `/pos/pin-reset/${s.cashier}`)).status).toBe(200);
    expect((await call(s, 'owner', 'POST', '/pos/pin-switch', { userId: s.cashier, pin: '4321' })).body.code).toBe('PIN_NOT_SET');
  });
});
