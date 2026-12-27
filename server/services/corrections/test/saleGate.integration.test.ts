/**
 * WP-17b server gate (plan §2, §R.2, §R.5): direct engine and HTTP calls that try to bypass each restriction.
 *   T33: Network and Cloud refuse sale and return corrections whatever the session terminal, open shift or body says.
 *   T34: Simple refuses a request that did not arrive on the loopback socket (a forged X-Forwarded-For does not help),
 *        a caller who is not an active user of the shop, and another shop's document.
 *   T3′: Edit of a sale or return is refused in every edition and on every path (preview, submit, send for
 *        approval, approval of a pending request), with 409 EDIT_NOT_AVAILABLE; nothing is written.
 *   Approval from another machine is refused without expiring the request.
 * Throwaway PostgreSQL only.
 */
import express from 'express';
import os from 'node:os';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { cashSourceFor } from './kit.js';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createShop, dropShop, key, purchase, services, Shop, user } from './kit.js';
import { returnLines, rowCounts, sellLines, terminal } from './saleKit.js';

const url = process.env.TEST_DATABASE_URL;
const lanIp = Object.values(os.networkInterfaces()).flat().find((i) => i && i.family === 'IPv4' && !i.internal)?.address;

describe.skipIf(!url)('sale correction gate (real PostgreSQL)', () => {
  let S: Awaited<ReturnType<typeof services>>;
  let server: Server;
  let port = 0;
  const shops: Shop[] = [];
  let edition: string | undefined;
  const roleOf = { owner: 'admin', accountant: 'accountant', cashier: 'pos_cashier', cashier2: 'pos_cashier' } as const;
  const call = async (s: Shop, who: keyof typeof roleOf, method: string, path: string, body?: unknown, o: { host?: string; headers?: Record<string, string> } = {}) => {
    const r = await fetch(`http://${o.host ?? '127.0.0.1'}:${port}${path}`, {
      method,
      headers: { 'content-type': 'application/json', 'x-test-tenant': s.tenantId, 'x-test-user': s[who], 'x-test-role': roleOf[who], ...(o.headers ?? {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: r.status, body: await r.json().catch(() => null) };
  };

  beforeAll(async () => {
    process.env.DATABASE_URL = url;
    edition = process.env.MYSHOP_EDITION;
    S = await services();
    const app = express();
    app.use(express.json());
    app.use((req: any, _res, next) => {
      req.tenantId = req.headers['x-test-tenant'];
      // UAT25 triage: as tenantMiddleware does (req.userId / req.userRole are what the counter-cash rule reads).
      req.userId = req.headers['x-test-user'];
      req.userRole = req.headers['x-test-role'];
      req.user = { userId: req.userId, username: 'u', role: req.userRole };
      next();
    });
    app.use('/api/shop/corrections', (await import('../../../api/routes/corrections.js')).default);
    // All interfaces, so a request can arrive over the LAN address (a non-loopback socket).
    server = app.listen(0, '0.0.0.0');
    await new Promise((r) => server.once('listening', r));
    port = (server.address() as AddressInfo).port;
  });
  afterAll(async () => {
    server?.close();
    for (const s of shops) await dropShop(S.db, s);
    process.env.MYSHOP_EDITION = edition;
  });
  beforeEach(() => {
    process.env.MYSHOP_EDITION = 'simple';
  });

  /** A shop with an open shift, a sale and a return of it. */
  async function scene() {
    const s = await createShop(S.db, 'wp17b-gate');
    shops.push(s);
    const t = await terminal(S.db, s);
    const p = await s.product('Rice', 100);
    await purchase(S.procurement, s, [{ productId: p, qty: 20, cost: 100 }]);
    const shift = await S.shifts.startShift(s.tenantId, s.cashier, t, 1000);
    await S.db.query(`UPDATE user_sessions SET pos_terminal_id = $1 WHERE tenant_id = $2`, [t, s.tenantId]);
    const sale = await sellLines(S.shop, s, [[p, 4, 150]], { shiftId: shift.id, terminalId: t });
    const other = await sellLines(S.shop, s, [[p, 3, 150]], { shiftId: shift.id, terminalId: t });
    const ret = await returnLines(S.returns, S.db, s, other, 'CASH', [[p, 1]], 'PARTIAL');
    return { s, t, shift, sale, ret };
  }

  it.each(['network', 'cloud'])('T33: %s — sale and return corrections refused on the engine and over HTTP, whatever the terminal, shift or body say', async (ed) => {
    const { s, t, shift, sale, ret } = await scene();
    process.env.MYSHOP_EDITION = ed;
    const c0 = await rowCounts(S.db, s.tenantId);
    for (const [entity, id] of [['sale', sale], ['sales_return', ret]] as const) {
      for (const who of ['owner', 'accountant', 'cashier'] as const) {
        const u = { ...user(s, who), terminalId: t };
        const pv = await S.engine.previewCorrection(s.tenantId, u, { entity, id, action: 'reverse', edited: { terminalId: t, shiftId: shift.id }, cashSource: await cashSourceFor(s, who as any) });
        expect(pv.blocking.map((b: any) => b.code)).toEqual(['COUNTER_IDENTITY_REQUIRED']);
        expect(pv.blocking[0].text).toMatch(/paired counter with an open shift/);
        await expect(
          S.engine.submitCorrection(s.tenantId, u, { entity, id, action: 'reverse', reason: 'Wrong entry', idempotencyKey: key(), sendForApproval: true, cashSource: await cashSourceFor(s, who as any) })
        ).rejects.toMatchObject({ code: 'CORRECTION_BLOCKED' });
        const h1 = await call(s, who, 'POST', '/api/shop/corrections/preview', { entity, id, action: 'reverse', terminalId: t, shiftId: shift.id });
        expect(h1.status).toBe(200);
        expect(h1.body.blocking.map((b: any) => b.code)).toEqual(['COUNTER_IDENTITY_REQUIRED']);
        const h2 = await call(s, who, 'POST', '/api/shop/corrections', { entity, id, action: 'reverse', reason: 'Wrong entry', idempotencyKey: key(), terminalId: t, shiftId: shift.id });
        expect(h2.status).toBe(409);
        expect(h2.body.blocking.map((b: any) => b.code)).toEqual(['COUNTER_IDENTITY_REQUIRED']);
      }
    }
    expect(await rowCounts(S.db, s.tenantId)).toEqual(c0);
  });

  it('T34: Simple refuses a non-loopback caller (engine), a forged X-Forwarded-For over the LAN (HTTP), a non-member and another shop\'s document', async () => {
    const { s, sale } = await scene();
    const c0 = await rowCounts(S.db, s.tenantId);
    const lan = await S.engine.previewCorrection(s.tenantId, { ...user(s, 'owner'), remoteAddress: '192.168.1.20' }, { entity: 'sale', id: sale, action: 'reverse' });
    expect(lan.blocking).toEqual([{ code: 'COUNTER_IDENTITY_REQUIRED', text: 'Sale and return corrections are made on the shop computer itself.' }]);
    expect(lan.preview.title.ref).toMatch(/^SALE-17B-/);
    const noOrigin = await S.engine.previewCorrection(s.tenantId, { ...user(s, 'owner'), remoteAddress: undefined }, { entity: 'sale', id: sale, action: 'reverse' });
    expect(noOrigin.blocking[0].code).toBe('COUNTER_IDENTITY_REQUIRED');
    if (lanIp) {
      const forged = await call(s, 'owner', 'POST', '/api/shop/corrections', { entity: 'sale', id: sale, action: 'reverse', reason: 'Wrong entry', idempotencyKey: key() },
        { host: lanIp, headers: { 'x-forwarded-for': '127.0.0.1', 'x-real-ip': '127.0.0.1' } });
      expect(forged.status).toBe(409);
      expect(forged.body.blocking[0].code).toBe('COUNTER_IDENTITY_REQUIRED');
    }
    const loop = await call(s, 'owner', 'POST', '/api/shop/corrections/preview', { entity: 'sale', id: sale, action: 'reverse', cashSource: await cashSourceFor(s, 'owner') });
    expect(loop.body.blocking).toEqual([]);
    const stranger = await S.engine.previewCorrection(s.tenantId, { userId: 'not-a-member', role: 'admin', remoteAddress: '127.0.0.1' }, { entity: 'sale', id: sale, action: 'reverse' }).catch((e: any) => e);
    expect(stranger).toMatchObject({ code: 'FORBIDDEN', statusCode: 403 });
    const other = await createShop(S.db, 'wp17b-gate-other');
    shops.push(other);
    const cross = await S.engine.previewCorrection(other.tenantId, user(other, 'owner'), { entity: 'sale', id: sale, action: 'reverse' }).catch((e: any) => e);
    expect(cross).toMatchObject({ code: 'NOT_FOUND', statusCode: 404 });
    expect(await rowCounts(S.db, s.tenantId)).toEqual(c0);
    if (!lanIp) console.warn('T34: no non-internal IPv4 on this machine; the LAN X-Forwarded-For case was not run');
  });

  it.each(['simple', 'network', 'cloud'])('T3′: %s — Edit of a sale or return is refused on every path with 409 EDIT_NOT_AVAILABLE; nothing written', async (ed) => {
    const { s, sale, ret } = await scene();
    process.env.MYSHOP_EDITION = ed;
    const c0 = await rowCounts(S.db, s.tenantId);
    const edited = { items: [], subtotal: 1, taxTotal: 0, totalAmount: 1 };
    for (const [entity, id] of [['sale', sale], ['sales_return', ret]] as const) {
      for (const who of ['owner', 'accountant', 'cashier'] as const) {
        await expect(S.engine.previewCorrection(s.tenantId, user(s, who), { entity, id, action: 'edit', edited })).rejects.toMatchObject({ code: 'EDIT_NOT_AVAILABLE', statusCode: 409 });
        await expect(
          S.engine.submitCorrection(s.tenantId, user(s, who), { entity, id, action: 'edit', edited, reason: 'Change quantity', idempotencyKey: key(), sendForApproval: true })
        ).rejects.toMatchObject({ code: 'EDIT_NOT_AVAILABLE' });
        const h1 = await call(s, who, 'POST', '/api/shop/corrections/preview', { entity, id, action: 'edit', edited });
        expect(h1).toMatchObject({ status: 409, body: { code: 'EDIT_NOT_AVAILABLE' } });
        const h2 = await call(s, who, 'POST', '/api/shop/corrections', { entity, id, action: 'edit', edited, reason: 'Change quantity', idempotencyKey: key() });
        expect(h2).toMatchObject({ status: 409, body: { code: 'EDIT_NOT_AVAILABLE' } });
      }
    }
    // A pending edit request written by an old or forged client cannot be approved either.
    const req = await S.db.query(
      `INSERT INTO correction_requests (tenant_id, idempotency_key, entity, entity_id, action, status, reason, payload, requested_by, requested_by_name, requested_role)
       VALUES ($1, $2, 'sale', $3, 'edit', 'pending', 'Change quantity', $4::jsonb, $5, 'Bilal', 'pos_cashier') RETURNING id`,
      [s.tenantId, key(), sale, JSON.stringify(edited), s.cashier]
    );
    await expect(S.requests.approveRequest(s.tenantId, user(s, 'owner'), req[0].id)).rejects.toMatchObject({ code: 'EDIT_NOT_AVAILABLE' });
    expect((await S.db.query(`SELECT status FROM correction_requests WHERE id = $1`, [req[0].id]))[0].status).toBe('pending');
    const after = await rowCounts(S.db, s.tenantId);
    expect({ ...after, correction_requests: 0 }).toEqual({ ...c0, correction_requests: 0 });
    expect(after.correction_requests).toBe(c0.correction_requests + 1);
  });

  it('approval from another machine is refused and the request stays waiting; from the shop computer it applies', async () => {
    const { s, sale } = await scene();
    await S.db.query(
      `INSERT INTO shop_settings (tenant_id, approvals) VALUES ($1, $2::jsonb) ON CONFLICT (tenant_id) DO UPDATE SET approvals = EXCLUDED.approvals`,
      [s.tenantId, JSON.stringify({ expenses: false, corrections: true, priceOverride: false, discountsAbovePct: null })]
    );
    const pv = await S.engine.previewCorrection(s.tenantId, user(s, 'cashier'), { entity: 'sale', id: sale, action: 'reverse', cashSource: await cashSourceFor(s, 'cashier') });
    const pending = await S.engine.submitCorrection(s.tenantId, user(s, 'cashier'), {
      entity: 'sale', id: sale, action: 'reverse', reason: 'Customer changed mind', idempotencyKey: key(), sendForApproval: true, previewHash: pv.previewHash,
      cashSource: await cashSourceFor(s, 'cashier'),
    });
    expect(pending.status).toBe('pending');
    const far = await S.requests.approveRequest(s.tenantId, { ...user(s, 'owner'), remoteAddress: '10.0.0.7' }, pending.requestId).catch((e: any) => e);
    expect(far.blocking[0].code).toBe('COUNTER_IDENTITY_REQUIRED');
    expect((await S.db.query(`SELECT status FROM correction_requests WHERE id = $1`, [pending.requestId]))[0].status).toBe('pending');
    const ok = await S.requests.approveRequest(s.tenantId, user(s, 'owner'), pending.requestId);
    expect(ok.status).toBe('applied');
    expect((await S.db.query(`SELECT correction_status FROM shop_sales WHERE id = $1`, [sale]))[0].correction_status).toBe('reversed');
  });
});
