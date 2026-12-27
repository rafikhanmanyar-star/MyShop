/**
 * Price overrides and discounts — the permission matrix (owner decision WP-08-Q4, corrected 2026-09-29), enforced by the
 * server over HTTP (real PostgreSQL). Documented in reports/POS-PERMISSION-MATRIX.md.
 *
 * Approvals OFF (the default for every shop, new and existing): the owner and a cashier may sell at a changed price and
 * give any discount; the accountant cannot sell. Approvals ON (only when the owner switches them on, with the owner's own
 * discount limit): the owner needs no approval; a cashier's changed price, or discount above the limit, needs a one-use
 * approval for exactly those lines from the owner or an accountant (password or PIN); a cashier cannot approve; the
 * accountant still cannot sell. Only the owner changes the switches.
 */
import { randomUUID } from 'node:crypto';
import express from 'express';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createShop, dropShop, PASSWORD, purchase, services, Shop } from '../corrections/test/kit.js';

const url = process.env.TEST_DATABASE_URL;

describe.skipIf(!url)('POS permission matrix: price overrides and discounts (real PostgreSQL, over HTTP)', () => {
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
      headers: { 'content-type': 'application/json', 'x-test-tenant': s.tenantId, 'x-test-user': s[who], 'x-test-role': roleOf[who], ...(method !== 'GET' ? { 'Idempotency-Key': `m-${randomUUID()}` } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: r.status, body: await r.json().catch(() => null) };
  };
  beforeAll(async () => {
    process.env.DATABASE_URL = url;
    edition = process.env.MYSHOP_EDITION;
    process.env.MYSHOP_EDITION = 'cloud'; // Cloud's default: no shift required (the gate is tested elsewhere)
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
    app.use('/api/settings', (await import('../../api/routes/settings.js')).default);
    app.use('/api/shop/pos', (await import('../../api/routes/pos.js')).default);
    app.use('/api/shop', (await import('../../api/routes/shop.js')).default);
    server = await new Promise<Server>((resolve) => { const srv = app.listen(0, '127.0.0.1', () => resolve(srv)); });
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`;
  });
  afterAll(async () => {
    server?.close();
    for (const s of shops) await dropShop(S.db, s);
    process.env.MYSHOP_EDITION = edition;
  });

  let seq = 0;
  async function shop() {
    const s = await createShop(S.db, 'matrix');
    shops.push(s);
    await S.db.query(`DELETE FROM shop_settings WHERE tenant_id = $1`, [s.tenantId]); // no stored switches: the defaults
    const p = await s.product('Tea', 100); // shelf 150
    await purchase(S.procurement, s, [{ productId: p, qty: 100, cost: 100 }]);
    return { s, p };
  }
  const sale = (s: Shop, p: string, price: number, disc = 0, extra: Record<string, unknown> = {}) => ({
    saleNumber: `MX-${Date.now()}-${++seq}`, subtotal: price, taxTotal: 0, discountTotal: disc, grandTotal: price - disc, totalPaid: price - disc, changeDue: 0,
    paymentMethod: 'Bank', paymentDetails: [{ method: 'Bank', amount: price - disc, bankAccountId: s.bankId }],
    items: [{ productId: p, quantity: 1, unitPrice: price, taxAmount: 0, discountAmount: disc, subtotal: price - disc }], ...extra,
  });
  const sell = (s: Shop, p: string, who: Who, price: number, disc = 0, extra: Record<string, unknown> = {}) => call(s, who, 'POST', '/shop/sales', sale(s, p, price, disc, extra));
  const username = async (id: string) => (await S.db.query(`SELECT username FROM users WHERE id = $1`, [id]))[0].username;

  it('approvals OFF (the default): owner and cashier change the price and give any discount; the accountant cannot sell', async () => {
    const { s, p } = await shop();
    expect((await call(s, 'owner', 'GET', '/settings/approvals')).body.approvals).toEqual({ expenses: false, corrections: false, priceOverride: false, discountsAbovePct: null });
    expect((await sell(s, p, 'owner', 120)).status).toBe(201);
    expect((await sell(s, p, 'cashier', 120)).status).toBe(201);
    expect((await sell(s, p, 'cashier', 150, 75)).status).toBe(201); // 50 % discount, no limit set
    expect((await sell(s, p, 'accountant', 150)).status).toBe(403);
  });

  it('approvals ON (owner switches them on with a 10 % limit): owner free; cashier needs an owner or accountant approval; a cashier cannot approve; the accountant still cannot sell', async () => {
    const { s, p } = await shop();
    // Only the owner changes the switches.
    const on = { expenses: false, corrections: false, priceOverride: true, discountsAbovePct: 10 };
    expect((await call(s, 'cashier', 'PUT', '/settings/approvals', { approvals: on })).status).toBe(403);
    expect((await call(s, 'accountant', 'PUT', '/settings/approvals', { approvals: on })).status).toBe(403);
    expect((await call(s, 'owner', 'PUT', '/settings/approvals', { approvals: on })).status).toBe(200);
    // Owner: no approval.
    expect((await sell(s, p, 'owner', 120)).status).toBe(201);
    expect((await sell(s, p, 'owner', 150, 75)).status).toBe(201);
    // Cashier: changed price or a discount above the limit need approval; within the limit does not.
    expect((await sell(s, p, 'cashier', 120)).body).toMatchObject({ code: 'APPROVAL_REQUIRED' });
    expect((await sell(s, p, 'cashier', 150, 30)).body).toMatchObject({ code: 'APPROVAL_REQUIRED' }); // 20 %
    expect((await sell(s, p, 'cashier', 150, 15)).status).toBe(201); // 10 %
    // A cashier cannot approve; an accountant can (password), for exactly those lines, once.
    const lines = [{ productId: p, quantity: 1, unitPrice: 120, taxAmount: 0, discountAmount: 0, subtotal: 120 }];
    expect((await call(s, 'cashier', 'POST', '/shop/pos/approvals', { approver: await username(s.cashier2), secret: PASSWORD, items: lines })).body.code).toBe('APPROVER_INVALID');
    const g = await call(s, 'cashier', 'POST', '/shop/pos/approvals', { approver: await username(s.accountant), secret: PASSWORD, items: lines });
    expect(g.status).toBe(201);
    expect((await sell(s, p, 'cashier', 120, 0, { approvalToken: g.body.approvalToken })).status).toBe(201);
    expect((await sell(s, p, 'cashier', 120, 0, { approvalToken: g.body.approvalToken })).body.code).toBe('APPROVAL_INVALID');
    // The accountant approves but still cannot sell.
    expect((await sell(s, p, 'accountant', 150)).status).toBe(403);
    // Switched off again: checkout is as before.
    expect((await call(s, 'owner', 'PUT', '/settings/approvals', { approvals: { ...on, priceOverride: false, discountsAbovePct: null } })).status).toBe(200);
    expect((await sell(s, p, 'cashier', 120)).status).toBe(201);
  });
});
