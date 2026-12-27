import {mapSyntheticExpenses} from './kit.js';
/**
 * CB-2 over HTTP (api/middleware/clientUpdateGate.ts; owner decisions 2026-09-27).
 * The gate classifies the client program, separately from authentication:
 *   - an old staff screen: a browser (Sec-Fetch-Site/-Dest, Origin or a Mozilla/ user agent) without
 *     X-MyShop-Client (every bundle from before WP-17, e.g. Cloud v1.1.33), or older than MYSHOP_MIN_CLIENT_VERSION.
 *     With the gate on it gets 401 CLIENT_UPDATE_REQUIRED on every change (posted-record edits and deletes, each
 *     DELETE of the old bulk expense delete, new records, sign-up) and on event streams; 426 with the instruction
 *     when it signs in; the desktop app is told to reopen and install the update. Nothing changes; each refusal
 *     of a signed-in user is recorded;
 *   - reads, sign-out, /api/health and /api/setup/status always pass, so an old screen can show data, detect the
 *     new version and reload;
 *   - a program without the header (script, server-side integration) is never refused for lacking it: its
 *     request goes on to normal authentication and is applied if authorised;
 *   - the mobile, rider and platform APIs are not gated;
 *   - MYSHOP_CLIENT_GATE=audit refuses nothing and records the callers that would be refused, and programs
 *     without the header, once an hour per caller and route.
 * The current screen is not affected, and with the gate off the 17a behaviour (409 USE_CORRECTIONS) is unchanged.
 */
import express from 'express';
import jwt from 'jsonwebtoken';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { counts, createShop, dropShop, purchase, sell, services, Shop } from './kit.js';

const url = process.env.TEST_DATABASE_URL;
const CURRENT = 'app/1.2.0';
const CHROME = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';
const DESKTOP = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) MyShop/1.1.33 Chrome/120.0.0.0 Electron/28.1.0 Safari/537.36';
/** Who sends the request: an old browser tab, the old desktop app, a program (Node fetch as is), or the current app. */
type As = 'old-tab' | 'old-desktop' | 'program' | string;
const browser = (ua: string) => ({ 'user-agent': ua, 'sec-fetch-site': 'same-origin', 'sec-fetch-dest': 'empty', origin: 'http://localhost:3001' });
const headersFor = (as: As): Record<string, string> =>
  as === 'program' ? {} : as === 'old-tab' ? browser(CHROME) : as === 'old-desktop' ? { ...browser(DESKTOP), origin: 'null' } : { ...browser(CHROME), 'x-myshop-client': as };

describe.skipIf(!url)('CB-2: out-of-date screens are stopped before changing anything; other callers are not (real PostgreSQL)', () => {
  let S: Awaited<ReturnType<typeof services>>;
  let server: Server;
  let base = '';
  let gate: typeof import('../../../api/middleware/clientUpdateGate.js');
  const shops: Shop[] = [];
  const env = { gate: process.env.MYSHOP_CLIENT_GATE, min: process.env.MYSHOP_MIN_CLIENT_VERSION, secret: process.env.JWT_SECRET };
  const token = (s: Shop) => jwt.sign({ tenantId: s.tenantId, userId: s.owner, username: 'owner', role: 'admin' }, process.env.JWT_SECRET!);
  const call = async (s: Shop | null, method: string, path: string, body?: unknown, as: As = 'old-tab', at = base, extra: Record<string, string> = {}) => {
    const r = await fetch(at + path, {
      method,
      headers: {
        'content-type': 'application/json',
        ...(s ? { authorization: `Bearer ${token(s)}`, 'x-test-tenant': s.tenantId, 'x-test-user': s.owner, 'x-test-role': 'admin' } : {}),
        ...headersFor(as),
        ...extra,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: r.status, update: r.headers.get('x-myshop-update-required'), body: await r.json().catch(() => null) };
  };

  beforeAll(async () => {
    process.env.DATABASE_URL = url;
    process.env.JWT_SECRET = env.secret || 'cb2-test-secret-not-real';
    S = await services();
    gate = await import('../../../api/middleware/clientUpdateGate.js');
    const app = express();
    app.use(express.json());
    // Mounted as api/app.ts mounts it: before authentication, on the staff paths.
    app.use(['/api/shop', '/api/auth', '/api/setup'], gate.clientUpdateGate);
    app.post('/api/auth/login', (_req, res) => { res.json({ ok: true }); });
    app.post('/api/auth/logout', (_req, res) => { res.json({ ok: true }); });
    app.post('/api/auth/register', (_req, res) => { res.json({ ok: true }); });
    app.get('/api/setup/status', (_req, res) => { res.json({ ok: true }); });
    app.use((req: any, _res, next) => {
      req.tenantId = req.headers['x-test-tenant'];
      // UAT25 triage: as tenantMiddleware does (req.userId / req.userRole are what the counter-cash rule reads).
      req.userId = req.headers['x-test-user'];
      req.userRole = req.headers['x-test-role'];
      req.user = { userId: req.userId, username: 'owner', role: req.userRole };
      next();
    });
    app.use('/api/shop', (await import('../legacyRefusals.js')).legacyRefusalRecorder);
    app.use('/api/shop/corrections', (await import('../../../api/routes/corrections.js')).default);
    app.use('/api/shop/procurement', (await import('../../../api/routes/procurement.js')).default);
    app.use('/api/shop/expenses', (await import('../../../api/routes/expenses.js')).default);
    app.use('/api/shop/khata', (await import('../../../api/routes/khata.js')).default);
    app.use('/api/shop/accounting', (await import('../../../api/routes/accounting.js')).default);
    server = app.listen(0);
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  beforeEach(() => {
    process.env.MYSHOP_CLIENT_GATE = 'on';
    delete process.env.MYSHOP_MIN_CLIENT_VERSION;
  });
  afterAll(async () => {
    server?.close();
    for (const s of shops) await dropShop(S.db, s);
    for (const [k, v] of [['MYSHOP_CLIENT_GATE', env.gate], ['MYSHOP_MIN_CLIENT_VERSION', env.min], ['JWT_SECRET', env.secret]] as const) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  /** A shop with one of each posted record an old screen could try to change. */
  async function records() {
    const s = await createShop(S.db, 'wp17-cb2');
    shops.push(s);
    const p = await s.product('Tea', 100);
    const bill = await purchase(S.procurement, s, [{ productId: p, qty: 10, cost: 100 }]);
    const pay = await S.procurement.recordSupplierPayment(s.tenantId, {
      supplierId: s.vendorId, amount: 100, paymentMethod: 'Cash', bankAccountId: s.cashId, paymentDate: '2026-09-25', allocations: [{ purchaseBillId: bill, amount: 100 }],
    });
    await mapSyntheticExpenses(S,s.tenantId);
    const acc = (await S.db.query(`SELECT id FROM accounts WHERE tenant_id = $1 AND type='Expense' AND posting_role='operating_expense' LIMIT 1`, [s.tenantId]))[0].id;
    const e1 = await S.expenses.createExpense(s.tenantId, { expenseDate: '2026-09-25', accountId: acc, amount: 50, paymentAccountId: s.cashId });
    const e2 = await S.expenses.createExpense(s.tenantId, { expenseDate: '2026-09-25', accountId: acc, amount: 60, paymentAccountId: s.cashId });
    const e3 = await S.expenses.createExpense(s.tenantId, { expenseDate: '2026-09-25', accountId: acc, amount: 70, paymentAccountId: s.cashId });
    await sell(S.shop, s, p, 2, 150, 'Khata', s.customerId);
    const d = (await S.db.query(`SELECT id FROM khata_ledger WHERE tenant_id = $1 AND type = 'debit'`, [s.tenantId]))[0].id;
    const kpay = await S.khata.receivePayment(s.tenantId, { customerId: s.customerId, amount: 100, bankAccountId: s.cashId, applyToLedgerId: d });
    const j = (await S.db.query(`SELECT id FROM journal_entries WHERE tenant_id = $1 AND source_id = $2`, [s.tenantId, bill]))[0].id;
    const newExpense = { expenseDate: '2026-09-25', accountId: acc, amount: 10, paymentAccountId: s.cashId };
    const actions: [string, string, unknown?][] = [
      ['PATCH', `/api/shop/procurement/purchase-bills/${bill}`, { billNumber: 'X', billDate: '2026-09-25', items: [], subtotal: 0, taxTotal: 0, totalAmount: 0 }],
      ['DELETE', `/api/shop/procurement/purchase-bills/${bill}`],
      ['PUT', `/api/shop/procurement/supplier-payments/${pay}`, { amount: 1 }],
      ['DELETE', `/api/shop/procurement/supplier-payments/${pay}`],
      ['DELETE', `/api/shop/expenses/${e1.id}`],
      ['PUT', `/api/shop/khata/ledger/${kpay}`, { type: 'credit', amount: 1 }],
      ['DELETE', `/api/shop/khata/ledger/${kpay}`],
      ['PUT', `/api/shop/accounting/journal-entries/${j}`, { description: 'x' }],
      ['DELETE', `/api/shop/accounting/journal-entries/${j}`],
      ['POST', '/api/shop/corrections', { entity: 'expense', id: e1.id, action: 'reverse', reason: 'old screen', idempotencyKey: 'k-cb2' }],
      ['POST', '/api/shop/expenses', newExpense], // a new record, e.g. an offline expense the old tab replays
      ['POST', '/api/auth/register', { name: 'x' }],
    ];
    return { s, actions, bulk: [e1.id, e2.id, e3.id], newExpense };
  }
  const expenses = (s: Shop) => S.db.query(`SELECT id, amount, correction_status FROM expenses WHERE tenant_id = $1 ORDER BY id`, [s.tenantId]);
  const audits = (s: Shop, action: string) => S.db.query(`SELECT entity_id, actor_id, after FROM audit_log WHERE tenant_id = $1 AND action = $2 ORDER BY created_at`, [s.tenantId, action]);

  it('an old browser tab: every posted-record edit/delete, the bulk expense delete, new records and sign-up get 401 CLIENT_UPDATE_REQUIRED; nothing changes; each refusal is recorded; reads, sign-out and status pass', async () => {
    const { s, actions, bulk } = await records();
    const c0 = await counts(S.db, s.tenantId);
    const e0 = await expenses(s);
    for (const [method, path, body] of actions) {
      const r = await call(s, method, path, body);
      expect(r, `${method} ${path}`).toMatchObject({ status: 401, update: '1', body: { code: 'CLIENT_UPDATE_REQUIRED', error: gate.CLIENT_UPDATE_TEXT } });
    }
    // The old bulk delete: all selected rows at once, as Promise.all of DELETE /expenses/:id.
    const rs = await Promise.all(bulk.map((id) => call(s, 'DELETE', `/api/shop/expenses/${id}`)));
    expect(rs.map((r) => r.status)).toEqual([401, 401, 401]);
    expect(await expenses(s)).toEqual(e0);
    const audit = await audits(s, 'client_update_refused');
    expect(audit.length).toBe(actions.length + bulk.length);
    expect(audit.every((a: any) => a.actor_id === s.owner && a.after.browser === true && a.after.client === null)).toBe(true);
    const c1 = await counts(S.db, s.tenantId);
    expect({ ...c1, audit_log: c0.audit_log }).toEqual(c0); // only the refusal records were added
    // What the old screen needs to show data, sign out, detect the new version and reload is not refused.
    expect((await call(s, 'GET', '/api/shop/expenses')).status).toBe(200);
    expect((await call(s, 'POST', '/api/auth/logout', {})).status).toBe(200);
    expect((await call(null, 'GET', '/api/setup/status')).status).toBe(200);
    // Event streams from the old screen are refused at once: an open stream kept the old service worker busy, so
    // the new one could never take over (found with the real v1.1.33 bundle).
    const stream = async (as: As) => {
      const r = await fetch(base + '/api/shop/realtime/stream', { headers: { authorization: `Bearer ${token(s)}`, accept: 'text/event-stream', ...headersFor(as) } });
      return { status: r.status, body: await r.json().catch(() => null) };
    };
    expect(await stream('old-tab')).toMatchObject({ status: 401, body: { code: 'CLIENT_UPDATE_REQUIRED' } });
    expect((await stream(CURRENT)).status).not.toBe(401); // passes the gate (this test app mounts no stream route: 404)
    expect((await stream('program')).status).not.toBe(401);
  });

  it('signing in again from the old page is refused with the reload instruction; the old desktop app is told to reopen and update; the current page signs in', async () => {
    const s = (await records()).s;
    expect(await call(s, 'POST', '/api/auth/login', { username: 'owner', password: 'x' })).toMatchObject({ status: 426, body: { code: 'CLIENT_UPDATE_REQUIRED', error: gate.CLIENT_UPDATE_TEXT } });
    expect(await call(s, 'POST', '/api/auth/login', { username: 'owner', password: 'x' }, 'old-desktop')).toMatchObject({ status: 426, body: { error: gate.DESKTOP_UPDATE_TEXT } });
    expect(await call(s, 'DELETE', '/api/shop/expenses/x', undefined, 'old-desktop')).toMatchObject({ status: 401, body: { error: gate.DESKTOP_UPDATE_TEXT } });
    expect((await call(s, 'POST', '/api/auth/login', { username: 'owner', password: 'x' }, CURRENT)).status).toBe(200);
  });

  it('a program without the header (script or server-side integration) is not refused: its authorised create is applied; its edit of a posted record gets the normal 409', async () => {
    const { s, actions, newExpense } = await records();
    const n0 = (await expenses(s)).length;
    const created = await call(s, 'POST', '/api/shop/expenses', newExpense, 'program');
    expect(created.status).toBeLessThan(300);
    expect((await expenses(s)).length).toBe(n0 + 1);
    const [, del] = actions;
    expect((await call(s, del[0], del[1], del[2], 'program')).body.code).toBe('USE_CORRECTIONS');
    expect((await call(s, 'POST', '/api/auth/login', { username: 'owner', password: 'x' }, 'program')).status).toBe(200);
    // Node's fetch sends Sec-Fetch-Mode by itself; that alone does not make a caller a browser.
    expect((await call(s, 'POST', '/api/shop/expenses', newExpense, 'program', base, { 'sec-fetch-mode': 'cors' })).status).toBeLessThan(300);
    expect(await audits(s, 'client_update_refused')).toEqual([]);
  });

  it('the current screen is not affected: legacy routes still answer 409 USE_CORRECTIONS, new records are created', async () => {
    const { s, actions, newExpense } = await records();
    const [, del] = actions;
    expect((await call(s, del[0], del[1], del[2], CURRENT)).body.code).toBe('USE_CORRECTIONS');
    expect((await call(s, 'POST', '/api/shop/expenses', newExpense, CURRENT)).status).toBeLessThan(300);
  });

  it('a minimum version: an older current-style screen is stopped too; the minimum and later pass; gate off keeps the 17a behaviour', async () => {
    const { s, actions } = await records();
    const [, del] = actions;
    process.env.MYSHOP_MIN_CLIENT_VERSION = '1.2.0';
    expect((await call(s, del[0], del[1], del[2], 'app/1.1.99')).status).toBe(401);
    expect((await call(s, del[0], del[1], del[2], 'app/1.2.0')).body.code).toBe('USE_CORRECTIONS');
    expect((await call(s, del[0], del[1], del[2], 'app/1.10.0')).body.code).toBe('USE_CORRECTIONS');
    process.env.MYSHOP_CLIENT_GATE = 'off';
    expect((await call(s, del[0], del[1], del[2])).body.code).toBe('USE_CORRECTIONS');
  });

  it('audit mode refuses nothing and records who would be refused, and programs without the header, once per caller and route', async () => {
    process.env.MYSHOP_CLIENT_GATE = 'audit';
    const { s, actions, newExpense } = await records();
    const [, del] = actions;
    expect((await call(s, del[0], del[1], del[2])).body.code).toBe('USE_CORRECTIONS'); // old tab: passes, recorded
    expect((await call(s, del[0], del[1], del[2])).body.code).toBe('USE_CORRECTIONS'); // same caller and route: once
    expect((await call(s, 'POST', '/api/shop/expenses', newExpense, 'program')).status).toBeLessThan(300);
    expect((await call(s, 'POST', '/api/shop/expenses', newExpense, CURRENT)).status).toBeLessThan(300); // not recorded
    const seen = (await audits(s, 'client_gate_observed')).map((a: any) => [a.entity_id, a.after.kind, a.after.browser]);
    expect(seen).toEqual([
      ['DELETE /api/shop/procurement/purchase-bills/:id', 'outdated', true],
      ['POST /api/shop/expenses', 'other', false],
    ]);
    expect(await audits(s, 'client_update_refused')).toEqual([]);
  });
});

describe.skipIf(!url)('CB-2 in the real Cloud app (createApp): the mobile, rider and platform APIs are not gated; version checks pass', () => {
  let server: Server;
  let base = '';
  const env = { gate: process.env.MYSHOP_CLIENT_GATE, edition: process.env.MYSHOP_EDITION, secret: process.env.JWT_SECRET };
  beforeAll(async () => {
    process.env.DATABASE_URL = url;
    process.env.MYSHOP_EDITION = 'cloud';
    process.env.JWT_SECRET = env.secret || 'cb2-test-secret-not-real';
    process.env.MYSHOP_CLIENT_GATE = 'on';
    const { createApp } = await import('../../../api/app.js');
    server = createApp().listen(0);
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(() => {
    server?.close();
    for (const [k, v] of [['MYSHOP_CLIENT_GATE', env.gate], ['MYSHOP_EDITION', env.edition], ['JWT_SECRET', env.secret]] as const) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });
  const post = async (path: string, as: As, body: unknown = {}) => {
    const r = await fetch(base + path, { method: 'POST', headers: { 'content-type': 'application/json', ...headersFor(as) }, body: JSON.stringify(body) });
    return { status: r.status, body: await r.json().catch(() => null) };
  };

  it('a browser without the header (the customer app WebView, the rider PWA, platform admin) reaches its own API; the staff API refuses the old tab', async () => {
    for (const path of ['/api/mobile/auth/login', '/api/rider/auth/login', '/api/platform/auth/login', '/api/mobile/voice-orders']) {
      const r = await post(path, 'old-tab', { phone: '0', password: 'x', username: 'x' });
      expect(r.body?.code, path).not.toBe('CLIENT_UPDATE_REQUIRED');
    }
    expect(await post('/api/shop/expenses', 'old-tab')).toMatchObject({ status: 401, body: { code: 'CLIENT_UPDATE_REQUIRED' } });
    expect((await post('/api/shop/expenses', 'program')).body?.code).not.toBe('CLIENT_UPDATE_REQUIRED'); // 401 from authentication instead
    expect((await post('/api/auth/login', 'old-tab', { username: 'x', password: 'x' })).status).toBe(426);
    for (const path of ['/api/health', '/api/setup/status']) {
      const r = await fetch(base + path, { headers: headersFor('old-tab') });
      expect(r.status, path).toBeLessThan(500);
      expect(((await r.json().catch(() => ({}))) as any).code, path).not.toBe('CLIENT_UPDATE_REQUIRED');
    }
  });
});
