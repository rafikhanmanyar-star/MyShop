/**
 * Owner decisions WP-05-2 and WP-05-7 (Shop Network, real PostgreSQL), and the Simple one-counter sign-in finding.
 * - WP-05-2: money writes only from the Main PC or an approved counter; reads and non-money writes stay available.
 * - WP-05-7: the terminal is derived from the approved device (a terminal named in the request is ignored); a session is
 *   refused on any other PC; revoking keeps the terminal and its sales; re-pairing the same PC restores its terminal.
 * - Simple: a sign-in on the shop's one PC takes the counter over from a user who did not sign out.
 */
import { randomUUID } from 'node:crypto';
import express from 'express';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createShop, dropShop, PASSWORD, purchase, services, Shop } from '../corrections/test/kit.js';

const url = process.env.TEST_DATABASE_URL;

describe.skipIf(!url)('Shop Network devices (real PostgreSQL)', () => {
  let S: Awaited<ReturnType<typeof services>>;
  let G: typeof import('../../api/middleware/networkDeviceGuard.js');
  let server: Server;
  let base = '';
  let edition: string | undefined;
  const shops: Shop[] = [];

  beforeAll(async () => {
    process.env.DATABASE_URL = url;
    edition = process.env.MYSHOP_EDITION;
    process.env.MYSHOP_EDITION = 'network';
    if (!process.env.JWT_SECRET) process.env.JWT_SECRET = `test-${randomUUID()}`; // secret-scan: allow (random per test run; not a real secret)
    S = await services();
    G = await import('../../api/middleware/networkDeviceGuard.js');
    const lan = (await import('../lanService.js')).getLanService();
    const app = express();
    app.use(express.json());
    // The device as the LAN middleware resolves it: from the device headers, never the body.
    app.use(async (req: any, _res, next) => {
      req.device = await lan.resolveDevice(req.headers['x-myshop-device-id'], req.headers['x-myshop-device-token'], '127.0.0.1');
      const token = String(req.headers.authorization || '').replace('Bearer ', '');
      const jwt = (await import('jsonwebtoken')).default;
      const d: any = token ? jwt.decode(token) : null;
      req.tenantId = d?.tenantId;
      req.userId = d?.userId;
      req.userRole = d?.role;
      req.user = { userId: d?.userId, username: d?.username, role: d?.role };
      next();
    });
    app.use('/api/shop', G.networkDeviceGuard(S.db));
    app.use('/api/shop/shifts', (await import('../../api/routes/shifts.js')).default);
    app.use('/api/shop', (await import('../../api/routes/shop.js')).default);
    app.use('/api/shop', (_req, res) => res.json({ ok: true })); // any other route: reached
    server = await new Promise<Server>((resolve) => { const srv = app.listen(0, '127.0.0.1', () => resolve(srv)); });
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/shop`;
  });
  afterAll(async () => {
    server?.close();
    for (const s of shops) await dropShop(S.db, s);
    process.env.MYSHOP_EDITION = edition;
  });

  /** A paired counter: a terminal bound to a device id with a device token (as approval + first contact produce). */
  async function counter(s: Shop, name: string) {
    const deviceId = randomUUID();
    const token = randomUUID().replace(/-/g, '');
    const { createHash } = await import('node:crypto');
    const b = (await S.db.query(`SELECT id FROM shop_branches WHERE tenant_id = $1 LIMIT 1`, [s.tenantId]))[0]
      ?? (await S.db.query(`INSERT INTO shop_branches (tenant_id, name, code) VALUES ($1, 'Main', $2) RETURNING id`, [s.tenantId, `B-${randomUUID().slice(0, 6)}`]))[0];
    const t = (await S.db.query(
      `INSERT INTO shop_terminals (tenant_id, branch_id, name, code, device_id, device_token_hash) VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
      [s.tenantId, b.id, name, `T-${randomUUID().slice(0, 8)}`, deviceId, createHash('sha256').update(token).digest('hex')]
    ))[0].id;
    return { terminalId: t, headers: { 'x-myshop-device-id': deviceId, 'x-myshop-device-token': token } as Record<string, string> };
  }
  const login = async (s: Shop, who: 'owner' | 'cashier' | 'cashier2', device: { terminalId: string } | null) => {
    const user = (await S.db.query(`SELECT username FROM users WHERE id = $1`, [s[who]]))[0];
    const auth = (await import('../authService.js')).getAuthService();
    return (await auth.login({ username: user.username, password: PASSWORD, orgId: s.tenantId, posClient: true, device, lan: true } as any)).token as string;
  };
  const call = async (method: string, path: string, token: string, headers: Record<string, string> = {}, body?: unknown) => {
    const r = await fetch(base + path, { method, headers: { 'content-type': 'application/json', authorization: `Bearer ${token}`, 'Idempotency-Key': `t-${randomUUID()}`, ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: r.status, body: await r.json().catch(() => null) };
  };

  it('money writes need the Main PC or an approved counter; reads and non-money writes do not', () => {
    expect(G.isMoneyWrite('POST', '/sales')).toBe(true);
    expect(G.isMoneyWrite('POST', '/sales/returns')).toBe(true);
    expect(G.isMoneyWrite('POST', '/khata/receive-payment')).toBe(true);
    expect(G.isMoneyWrite('POST', '/procurement/supplier-payments')).toBe(true);
    expect(G.isMoneyWrite('POST', '/procurement/purchase-bills/abc/post')).toBe(true);
    expect(G.isMoneyWrite('POST', '/expenses')).toBe(true);
    expect(G.isMoneyWrite('POST', '/shifts/start')).toBe(true);
    expect(G.isMoneyWrite('POST', '/accounting/journal-entries')).toBe(true);
    expect(G.isMoneyWrite('POST', '/corrections')).toBe(true);
    expect(G.isMoneyWrite('GET', '/sales')).toBe(false);
    expect(G.isMoneyWrite('POST', '/products')).toBe(false);
    expect(G.isMoneyWrite('POST', '/khata/customers')).toBe(false);
    expect(G.isMoneyWrite('POST', '/expenses/categories')).toBe(false);
    expect(G.isMoneyWrite('POST', '/corrections/preview')).toBe(false);
  });

  it('WP-05-2: from an unapproved PC a refund, khata receipt, expense or shift is refused and nothing is written; reads work', async () => {
    const s = await createShop(S.db, 'net-guard');
    shops.push(s);
    const token = await login(s, 'owner', null); // signed in on a back-office PC that is not a counter
    const before = Number((await S.db.query(`SELECT COUNT(*) AS n FROM expenses WHERE tenant_id = $1`, [s.tenantId]))[0].n);
    for (const [m, p] of [['POST', '/khata/receive-payment'], ['POST', '/sales/returns'], ['POST', '/expenses'], ['POST', '/shifts/start'], ['POST', '/procurement/supplier-payments']] as const) {
      const r = await call(m, p, token, {}, { amount: 100 });
      expect(r, `${m} ${p}`).toMatchObject({ status: 403, body: { code: 'DEVICE_NOT_APPROVED' } });
    }
    expect(Number((await S.db.query(`SELECT COUNT(*) AS n FROM expenses WHERE tenant_id = $1`, [s.tenantId]))[0].n)).toBe(before);
    expect((await call('GET', '/anything-to-read', token)).status).toBe(200);
    expect((await call('POST', '/khata/customers', token, {}, { name: 'X' })).status).not.toBe(403);
    // A revoked counter is not approved any more.
    const c = await counter(s, 'Counter 2');
    await (await import('../lanService.js')).getLanService().revoke(s.tenantId, c.terminalId);
    expect((await call('POST', '/expenses', token, c.headers, { amount: 1 })).body?.code).toBe('DEVICE_NOT_APPROVED');
  });

  it('WP-05-7: shift and sale take the device\'s terminal (a terminal in the request is ignored); a session is refused on another PC', async () => {
    const s = await createShop(S.db, 'net-term');
    shops.push(s);
    const a = await counter(s, 'Counter A');
    const b = await counter(s, 'Counter B');
    const p = await s.product('Tea', 100);
    await purchase(S.procurement, s, [{ productId: p, qty: 20, cost: 100 }]);
    const token = await login(s, 'cashier', { terminalId: a.terminalId });
    // Shift opened on A naming B in the body: A's terminal is used.
    const sh = await call('POST', '/shifts/start', token, a.headers, { terminalId: b.terminalId, openingCash: 500 });
    expect(sh.status).toBe(201);
    expect((await S.db.query(`SELECT terminal_id FROM cashier_shifts WHERE id = $1`, [sh.body.id]))[0].terminal_id).toBe(a.terminalId);
    // Sale naming B: recorded on A.
    const sale = await call('POST', '/sales', token, a.headers, {
      saleNumber: `NT-${Date.now()}`, subtotal: 150, taxTotal: 0, discountTotal: 0, grandTotal: 150, totalPaid: 150, changeDue: 0, terminalId: b.terminalId,
      paymentMethod: 'Cash', paymentDetails: [{ method: 'Cash', amount: 150, bankAccountId: s.cashId }],
      items: [{ productId: p, quantity: 1, unitPrice: 150, taxAmount: 0, discountAmount: 0, subtotal: 150 }],
    });
    expect(sale.status).toBe(201);
    expect((await S.db.query(`SELECT terminal_id FROM shop_sales WHERE id = $1`, [sale.body.id]))[0].terminal_id).toBe(a.terminalId);
    // The same session from PC B: refused (one terminal is never active on two PCs).
    expect(await call('GET', '/anything-to-read', token, b.headers)).toMatchObject({ status: 401, body: { code: 'SESSION_ON_OTHER_PC' } });
    // Revoking A keeps its terminal and sales; re-pairing the same PC restores the same terminal.
    const lan = (await import('../lanService.js')).getLanService();
    await lan.revoke(s.tenantId, a.terminalId);
    expect((await S.db.query(`SELECT COUNT(*) AS n FROM shop_terminals WHERE id = $1`, [a.terminalId]))[0].n).toBe('1');
    expect((await S.db.query(`SELECT COUNT(*) AS n FROM shop_sales WHERE terminal_id = $1`, [a.terminalId]))[0].n).toBe('1');
    const dev = (await S.db.query(`SELECT device_id FROM shop_terminals WHERE id = $1`, [a.terminalId]))[0].device_id;
    const req = (await S.db.query(
      `INSERT INTO terminal_pair_requests (id, tenant_id, device_id, device_name, code, status) VALUES ($1, $2, $3, 'PC-A', '123456', 'pending') RETURNING id`, [randomUUID(), s.tenantId, dev]
    ))[0].id;
    const approved = await lan.approve(s.tenantId, req, { decidedBy: s.owner });
    expect(approved.terminalId).toBe(a.terminalId);
  });
});

describe.skipIf(!url)('WP-05-5: moving a counter to another Main computer needs the owner (real PostgreSQL)', () => {
  let S: Awaited<ReturnType<typeof services>>;
  const shops: Shop[] = [];
  beforeAll(async () => {
    process.env.DATABASE_URL = url;
    S = await services();
  });
  afterAll(async () => {
    for (const s of shops) await dropShop(S.db, s);
  });

  it('wrong password or a cashier is refused and audited; the owner is accepted; knownCounter says whether it will pair', async () => {
    const s = await createShop(S.db, 'net-move');
    shops.push(s);
    const lan = (await import('../lanService.js')).getLanService();
    const name = async (id: string) => (await S.db.query(`SELECT username FROM users WHERE id = $1`, [id]))[0].username;
    const deviceId = randomUUID();
    await expect(lan.confirmMainChange({ username: await name(s.owner), password: 'not-the-password', deviceId, fromHost: '192.168.1.10' }, '192.168.1.20'))
      .rejects.toMatchObject({ code: 'OWNER_PASSWORD_WRONG' });
    await expect(lan.confirmMainChange({ username: await name(s.cashier), password: PASSWORD, deviceId }, '192.168.1.20'))
      .rejects.toMatchObject({ code: 'OWNER_PASSWORD_WRONG' });
    await expect(lan.confirmMainChange({ username: '', password: '' }, null)).rejects.toMatchObject({ code: 'OWNER_REQUIRED' });
    expect(await lan.confirmMainChange({ username: await name(s.owner), password: PASSWORD, deviceId, fromHost: '192.168.1.10' }, '192.168.1.20'))
      .toEqual({ ok: true, knownCounter: false });
    const audit = await S.db.query(`SELECT action FROM audit_log WHERE tenant_id = $1 AND entity = 'terminal' AND entity_id = $2 ORDER BY created_at`, [s.tenantId, deviceId]);
    expect(audit.map((a: any) => a.action)).toEqual(['counter_main_change_refused', 'counter_main_change_refused', 'counter_main_change_confirmed']);
  });
});

describe.skipIf(!url)('Simple: one PC, one counter (real PostgreSQL)', () => {
  let S: Awaited<ReturnType<typeof services>>;
  let edition: string | undefined;
  const shops: Shop[] = [];
  beforeAll(async () => {
    process.env.DATABASE_URL = url;
    edition = process.env.MYSHOP_EDITION;
    process.env.MYSHOP_EDITION = 'simple';
    if (!process.env.JWT_SECRET) process.env.JWT_SECRET = `test-${randomUUID()}`; // secret-scan: allow (random per test run; not a real secret)
    S = await services();
  });
  afterAll(async () => {
    for (const s of shops) await dropShop(S.db, s);
    process.env.MYSHOP_EDITION = edition;
  });

  it('a cashier signs in after the owner left without signing out; the owner\'s session gives the counter up', async () => {
    const s = await createShop(S.db, 'simple-take');
    shops.push(s);
    const b = (await S.db.query(`INSERT INTO shop_branches (tenant_id, name, code) VALUES ($1, 'Main', $2) RETURNING id`, [s.tenantId, `B-${randomUUID().slice(0, 6)}`]))[0].id;
    const t = (await S.db.query(`INSERT INTO shop_terminals (tenant_id, branch_id, name, code) VALUES ($1, $2, 'THIS-PC', 'T-MAIN-01') RETURNING id`, [s.tenantId, b]))[0].id;
    const auth = (await import('../authService.js')).getAuthService();
    const name = async (id: string) => (await S.db.query(`SELECT username FROM users WHERE id = $1`, [id]))[0].username;
    const owner = await auth.login({ username: await name(s.owner), password: PASSWORD, orgId: s.tenantId, posClient: true } as any);
    expect(owner.posTerminalId).toBe(t);
    const cashier = await auth.login({ username: await name(s.cashier), password: PASSWORD, orgId: s.tenantId, posClient: true } as any);
    expect(cashier.posTerminalId).toBe(t);
    const held = await S.db.query(`SELECT user_id FROM user_sessions WHERE tenant_id = $1 AND pos_terminal_id = $2`, [s.tenantId, t]);
    expect(held.map((r: any) => r.user_id)).toEqual([s.cashier]);
  });
});
